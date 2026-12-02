// Native side of the Budget Tracker Android app.
// Gives the shared web app (budget-app/index.html) the same capability shapes the
// claude.ai runtime provides: sample()/sample.json() for Claude, downloads.save() for files.
import Anthropic from "@anthropic-ai/sdk";
import { Filesystem, Directory, Encoding } from "@capacitor/filesystem";
import { Share } from "@capacitor/share";
import { App } from "@capacitor/app";
import { StatusBar, Style } from "@capacitor/status-bar";
import { Camera, CameraResultType, CameraSource } from "@capacitor/camera";

// Native camera / photo picker: returns image Blobs, [] if the user backs out.
async function takePhotos(src) {
  const size = { quality: 80, width: 1600, height: 1600, correctOrientation: true };
  try {
    if (src === "cam") {
      const p = await Camera.getPhoto({ ...size, source: CameraSource.Camera, resultType: CameraResultType.Uri, saveToGallery: false });
      return [await (await fetch(p.webPath)).blob()];
    }
    const r = await Camera.pickImages({ ...size, limit: 0 });
    return Promise.all(r.photos.map(async (p) => (await fetch(p.webPath)).blob()));
  } catch (e) {
    if (/cancel/i.test(String(e?.message || e))) return [];
    throw e;
  }
}

// "Scan receipt" launcher shortcut opens budgettracker://scan
const wantsScan = (url) => /^budgettracker:\/\/scan/.test(url || "");
function scanSoon() { setTimeout(() => window.__btScan && window.__btScan(), 350); }

const KEY = "bt:apikey";
const MODEL = "bt:model";
const BEST = "claude-opus-5-5";
const FAST = "claude-haiku-5-5";

const ls = {
  get: (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } },
  set: (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch {} },
};

let client = null;
function makeClient() {
  const apiKey = ls.get(KEY);
  // The key belongs to the phone's owner and never leaves the device except to Anthropic.
  client = apiKey ? new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 }) : null;
}

function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(",")[1]);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}

function mapError(e, text) {
  const out = (code) => ({ code, message: e?.message || code, text });
  if (e instanceof Anthropic.APIUserAbortError) return out("cancelled");
  if (e instanceof Anthropic.AuthenticationError) return out("bad_key");
  if (e instanceof Anthropic.PermissionDeniedError) return out("bad_key");
  if (e instanceof Anthropic.RateLimitError) return out("rate_limited");
  if (e instanceof Anthropic.BadRequestError) {
    return /credit balance/i.test(e.message || "") ? out("no_credit") : out("invalid_request");
  }
  if (e instanceof Anthropic.APIConnectionError) return out("offline");
  if (e instanceof Anthropic.APIError) return out("upstream_error");
  if (e && e.code) return e;
  return out("upstream_error");
}

// Which model and effort each kind of call uses:
//  "quick"   = first read of a receipt -> the model picked in Settings
//  "default" = "Read again"            -> Opus at high effort
//  undefined = questions in Insights   -> the model picked in Settings
function pick(tier) {
  const fast = ls.get(MODEL) === "fast";
  if (tier === "default") return { model: BEST, effort: "high" };
  if (tier === "quick") return fast ? { model: FAST, effort: "low" } : { model: BEST, effort: "low" };
  return fast ? { model: FAST, effort: "medium" } : { model: BEST, effort: "medium" };
}

async function run(prompt, opts = {}) {
  if (!client) throw { code: "not_granted", message: "No API key" };
  const { model, effort } = pick(opts.modelTier);
  const content = [];
  for (const img of opts.images || []) {
    const type = /^image\/(jpeg|png|webp|gif)$/.test(img.type) ? img.type : "image/jpeg";
    content.push({ type: "image", source: { type: "base64", media_type: type, data: await blobToBase64(img) } });
  }
  content.push({ type: "text", text: prompt });

  const params = {
    model,
    max_tokens: 16000,
    output_config: { effort },
    messages: [{ role: "user", content }],
  };
  // Opus 5.5 can decline a request; let the API retry it on a fallback model automatically.
  if (model === BEST) {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }

  let text = "";
  try {
    const stream = client.beta.messages.stream(params, { signal: opts.signal });
    stream.on("text", (delta) => {
      text += delta;
      if (opts.onText) { try { opts.onText({ text, delta }); } catch {} }
    });
    const msg = await stream.finalMessage();
    if (msg.stop_reason === "refusal") throw { code: "refused", message: "Claude declined" };
    if (!text.trim()) throw { code: "empty_completion", message: "No text" };
    return { text, truncated: msg.stop_reason === "max_tokens" };
  } catch (e) {
    throw mapError(e, text || undefined);
  }
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch {}
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }
  const a = text.search(/[{[]/), b = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  if (a > -1 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch {} }
  throw { code: "invalid_json", message: "Reply was not JSON", text };
}

function sample() {
  if (!client) return null;
  const fn = (prompt, opts) => run(prompt, opts);
  fn.json = async (prompt, opts) => parseJSON((await run(prompt, opts)).text);
  return fn;
}

const downloads = {
  async save({ filename, data }) {
    const str = typeof data === "string" ? data : await new Response(data).text();
    const res = await Filesystem.writeFile({ path: filename, data: str, directory: Directory.Cache, encoding: Encoding.UTF8 });
    await Share.share({ title: filename, url: res.uri, dialogTitle: "Save or send " + filename });
    return { status: "saved" };
  },
};

// Status bar follows the page: the purple band on Today, the page background elsewhere.
let lastBar = "";
function toHex(c) {
  const m = String(c).match(/d+(.d+)?/g);
  if (!m || m.length < 3) return null;
  return "#" + m.slice(0, 3).map((n) => Math.round(+n).toString(16).padStart(2, "0")).join("");
}
function setBar(color) {
  const hex = toHex(color);
  if (!hex || hex === lastBar) return;
  lastBar = hex;
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const light = 0.299 * r + 0.587 * g + 0.114 * b > 150;
  StatusBar.setBackgroundColor({ color: hex }).catch(() => {});
  StatusBar.setStyle({ style: light ? Style.Light : Style.Dark }).catch(() => {});
}
function themeBars() {
  const band = document.querySelector(".band");
  setBar(getComputedStyle(band || document.body).backgroundColor);
}

window.NativeCaps = {
  async init() {
    makeClient();
    themeBars();
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => setTimeout(themeBars, 50));
    App.addListener("backButton", () => {
      if (!(window.__btBack && window.__btBack())) App.exitApp();
    });
    App.addListener("appUrlOpen", (e) => { if (wantsScan(e.url)) scanSoon(); });
    App.getLaunchUrl().then((l) => { if (l && wantsScan(l.url)) scanSoon(); }).catch(() => {});
    return { sample: sample(), downloads, camera: takePhotos, user: null, db: null, assets: null };
  },
  sample,
  themeBars,
  getKey: () => ls.get(KEY),
  getModel: () => ls.get(MODEL) || "best",
  setModel: (m) => ls.set(MODEL, m === "fast" ? "fast" : ""),
  async setKey(k) {
    if (!k) { ls.set(KEY, ""); makeClient(); return { ok: true }; }
    const test = new Anthropic({ apiKey: k, dangerouslyAllowBrowser: true, maxRetries: 1 });
    try {
      await test.models.retrieve(FAST);
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError)
        return { ok: false, message: "That key was refused. Copy it again from console.anthropic.com." };
      if (e instanceof Anthropic.APIConnectionError)
        return { ok: false, message: "No internet connection. Connect and save again." };
      // Other errors (e.g. 404 on a model lookup) still prove the key authenticates.
      if (!(e instanceof Anthropic.APIError)) return { ok: false, message: "Couldn't check the key. Try again." };
    }
    ls.set(KEY, k);
    makeClient();
    return { ok: true };
  },
};

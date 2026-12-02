// Runs one JS expression inside the app's WebView over the Chrome DevTools protocol.
const WebSocket = require("ws");
const [url, file] = process.argv.slice(2);
const expr = require("fs").readFileSync(file, "utf8");
const ws = new WebSocket(url);
ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, awaitPromise: true, returnByValue: true } })));
ws.on("message", (m) => { const r = JSON.parse(m); if (r.id === 1) { console.log(JSON.stringify(r.result.result.value ?? r.result, null, 1)); ws.close(); } });
ws.on("error", (e) => { console.error(e.message); process.exit(1); });

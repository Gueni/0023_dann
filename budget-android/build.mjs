// Builds www/ from the shared web app (../budget-app/index.html) + the native bridge.
import { build } from "esbuild";
import fs from "node:fs";
fs.mkdirSync("www", { recursive: true });
await build({ entryPoints: ["src/native.js"], bundle: true, format: "iife", platform: "browser", target: "es2020", minify: true, outfile: "www/native.js", logLevel: "warning" });
fs.copyFileSync("node_modules/xlsx/dist/xlsx.full.min.js", "www/xlsx.full.min.js");
const page = fs.readFileSync("../budget-app/index.html", "utf8");
const i = page.indexOf("<script>");
if (i < 0) throw new Error("main <script> not found");
const head = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;font:14px system-ui,sans-serif}img{max-width:100%}[hidden]{display:none!important}</style></head><body>';
fs.writeFileSync("www/index.html", head + page.slice(0, i) + '<script src="native.js"></script>\n' + page.slice(i) + "</body></html>");
console.log("www built:", fs.readdirSync("www").map(f => f + " " + fs.statSync("www/" + f).size).join(", "));

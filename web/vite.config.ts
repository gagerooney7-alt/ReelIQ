import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";

let out = "";

/** Finishing touches for the self-contained version, which is published as a page of its own. */
const solo: Plugin = {
  name: "solo",
  transformIndexHtml: {
    order: "post",
    handler: (html) => html
      .replace(/ crossorigin/g, "")
      .replace(/\s*<link rel="manifest"[^>]*>/, "")
      .replace(/(<title>.*?<\/title>)/, `$1
    <meta name="claude:search" content="A trading card price scanner. Point a phone camera at Pokémon cards on a table, or pick a photo, and see what each one sells for. Save cards, total a collection, and track listings. Dark, camera-first screen with three tabs: Scan, My cards, Selling. Also: card value checker, TCG price scanner." />`),
  },
  configResolved(c) { out = c.build.outDir; },
  closeBundle() {
    const assets = `${out}/assets`, path = `${out}/data/manifest.json`, manifest = JSON.parse(readFileSync(path, "utf8"));
    for (const f of readdirSync(assets)) {
      if (/^worker-.*\.js$/.test(f)) manifest.worker = { size: statSync(`${assets}/${f}`).size, hash: f.slice(7, -3) };
    }
    writeFileSync(path, JSON.stringify(manifest));
  },
};

/** The background worker runs from memory, where a script has no usable address. The text reader wants one on this site, but loads nothing from it: the app hands over its files. */
const fixedAddress: Plugin = {
  name: "fixed-address",
  enforce: "pre",
  transform: (code, id) => id.includes("onnxruntime-web") ? { code: code.replaceAll("import.meta.url", '(self.location.origin + "/")'), map: null } : null,
};

export default defineConfig(({ mode }) => {
  const own = mode === "solo", root = new URL(".", import.meta.url).pathname;
  return {
    base: own ? "./" : "/",
    publicDir: own ? "solo" : "public",
    plugins: own ? [solo] : [],
    resolve: { alias: { "#backend": `${root}src/${own ? "local" : "app"}/backend.ts` } },
    server: { proxy: { "/v1": "http://localhost:8000" } },
    preview: { proxy: { "/v1": "http://localhost:8000" } },
    worker: { format: "es", plugins: () => [fixedAddress] },
    build: { target: "es2022", chunkSizeWarningLimit: 17000, outDir: own ? "dist-solo" : "dist" },
  };
});

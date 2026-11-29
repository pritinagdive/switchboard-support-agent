// Bundles the Kokoro TTS Web Worker into public/workers/kokoro.worker.js.
// Done outside Next's bundler so dev and production load the exact same file
// (Next's production build otherwise ships worker sources untranspiled).
import { build } from "esbuild";

const t0 = Date.now();
const r = await build({
  entryPoints: ["lib/client/kokoro.worker.ts"],
  outfile: "public/workers/kokoro.worker.js",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  sourcemap: false,
  mainFields: ["browser", "module", "main"],
  conditions: ["browser", "import"],
  // (the packages' "browser" fields map fs/path to empty modules)
  logLevel: "warning",
  metafile: true,
});
const bytes = Object.values(r.metafile!.outputs).reduce((s, o) => s + o.bytes, 0);
console.log(`worker bundled: public/workers/kokoro.worker.js (${(bytes / 1e6).toFixed(2)} MB) in ${Date.now() - t0}ms`);

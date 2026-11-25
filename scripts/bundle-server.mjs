// 配布アプリ用に server/src を 1 ファイルにまとめる。ネイティブ部分を含む依存だけ外に残す
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
const require = createRequire(createRequire(import.meta.url).resolve("vite"));
const esbuild = require("esbuild");
const [out] = process.argv.slice(2);
const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["better-sqlite3", "@huggingface/transformers"],
  // CJS の依存が require を使えるように
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};
await esbuild.build({ ...common, entryPoints: ["server/src/index.ts"], outfile: out });
// MCP サーバー（#166）。同梱の Node で index.mjs の隣の mcp.mjs を動かす
await esbuild.build({ ...common, entryPoints: ["server/src/mcp/main.ts"], outfile: join(dirname(out), "mcp.mjs") });

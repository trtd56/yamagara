// Yamagara の MCP サーバーの起動口。Claude Desktop などが子プロセスとして起動し、標準入出力で話す。
// DB は読み取り専用で開く（書き込まない）。標準出力は JSON-RPC 専用なので、ログは標準エラーに出す
import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Records } from "./records.js";
import { handle } from "./server.js";

const dataDir = resolve(process.env.DATA_DIR || "data");
const file = join(dataDir, "yamagara.db");
if (!existsSync(file)) {
  console.error(`[yamagara-mcp] ${file} がありません。DATA_DIR に Yamagara のデータフォルダを指定してください`);
  process.exit(1);
}
const db = new Database(file, { readonly: true, fileMustExist: true });
const records = new Records(db);
console.error(`[yamagara-mcp] ${file} を読み取り専用で開きました（MCP 連携: ${records.access()}）`);

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let res: object | null;
  try {
    res = handle(records, JSON.parse(line));
  } catch {
    res = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  if (res) process.stdout.write(JSON.stringify(res) + "\n");
});
rl.on("close", () => db.close());

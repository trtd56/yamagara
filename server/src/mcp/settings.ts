// MCP 連携の設定（#166）。既定は off。アプリの画面から切り替え、Claude Desktop などに貼る設定を出す
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { db } from "../db.js";
import { env } from "../env.js";
import { type Access, ACCESS_KEY, ACCESS_VALUES, readAccess } from "./records.js";

/** MCP サーバーを起動するコマンド。配布アプリなら同梱の Node と mcp.mjs、手元ビルドなら tsx で main.ts を動かす */
export function launchCommand() {
  const entry = process.argv[1] ?? "";
  const dataDir = resolve(env.dataDir);
  if (basename(entry) === "index.mjs" && existsSync(join(dirname(entry), "mcp.mjs")))
    return { command: process.execPath, args: [join(dirname(entry), "mcp.mjs")], env: { DATA_DIR: dataDir } };
  const root = resolve(".");
  return { command: process.execPath, args: [join(root, "node_modules/tsx/dist/cli.mjs"), join(root, "server/src/mcp/main.ts")], env: { DATA_DIR: dataDir } };
}

export function mcpSettings() {
  const access = readAccess(db);
  return { access, config: { mcpServers: { yamagara: launchCommand() } } };
}

export function setMcpAccess(v: string) {
  if (!ACCESS_VALUES.includes(v as Access)) throw new Error(`access は ${ACCESS_VALUES.join(" / ")} のどれかです`);
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(ACCESS_KEY, v);
  return mcpSettings();
}

// 相手側（システム音声）の話者分離の設定（#173）。既定はオフ。
// オフのときは会議の終わりにシステム音声を分離せず、相手の発言は「話者B」のまま残す。
// オンにすると従来どおり話者B, 話者C, … に分ける。マイク側は設定に関わらず分けない（#162）
import { db } from "./db.js";

db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
const KEY = "diarize_them";

export const diarizeThemEnabled = () => (db.prepare("SELECT value FROM settings WHERE key = ?").get(KEY) as { value: string } | undefined)?.value === "on";

export const diarizeSettings = () => ({ them: diarizeThemEnabled() });

/** オンにするときだけ値を置き、オフ（既定）に戻すときは消す */
export function setDiarizeThem(on: unknown) {
  if (typeof on !== "boolean") throw new Error("them は true か false で指定してください");
  if (on) db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, 'on')").run(KEY);
  else db.prepare("DELETE FROM settings WHERE key = ?").run(KEY);
  return diarizeSettings();
}

import { listNextActions } from "./nextActions.js";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { db } from "./db.js";
import { env } from "./env.js";
import type { MeetingRecord } from "./meetingRecord.js";
import { getMeeting, getSegments, transcriptText } from "./meetings.js";
import { saveToFolder } from "./recordFolder.js";
import { listMoments } from "./strip.js";
import { savedSummary } from "./summaries.js";

const saveResult = db.prepare(
  "INSERT OR REPLACE INTO integration_results (meeting_id, target, external_id, url, status, error, updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
);

export function meetingRecord(id: string): MeetingRecord | null {
  const meeting = getMeeting(id);
  if (!meeting) return null;
  return { title: meeting.title, startedAt: meeting.started_at, moments: listMoments(id), transcript: transcriptText(getSegments(id)), nextActions: listNextActions(id), summary: savedSummary(id) };
}

// 記録の保存先（#112）。画面で設定したフォルダ → 環境変数 RECORDS_DIR → data/records の順に使う
db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
const KEY = "records_dir";

export const expandHome = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

export function recordsSettings() {
  const saved = (db.prepare("SELECT value FROM settings WHERE key = ?").get(KEY) as { value: string } | undefined)?.value ?? "";
  const dir = resolve(expandHome(saved || env.records.dir || join(env.dataDir, "records")));
  return { saved, dir, isDefault: !saved && !env.records.dir };
}

/** 保存先を変える。空なら既定に戻す。絶対パス（~/ も可）だけ受け付ける */
export function setRecordsDir(input: string) {
  const v = input.trim();
  if (!v) db.prepare("DELETE FROM settings WHERE key = ?").run(KEY);
  else {
    if (!isAbsolute(expandHome(v))) throw new Error("保存先は / か ~/ で始まるフォルダを指定してください");
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(KEY, v);
  }
  return recordsSettings();
}

/**
 * 会議の記録をMarkdownで保存先フォルダに保存して、保存先のパスを返す。
 * テンプレートどおりのファイル名で保存し、フォルダ直下の index.md を更新する（#89）。同じ会議の前のファイルは置き換える
 */
export async function saveMarkdown(id: string): Promise<string> {
  const record = meetingRecord(id);
  if (!record) throw new Error("会議がありません");
  try {
    const prev = db.prepare("SELECT url FROM integration_results WHERE meeting_id = ? AND target = 'markdown' AND status = 'success'").get(id) as
      | { url: string | null }
      | undefined;
    const path = await saveToFolder({ dir: recordsSettings().dir, template: env.records.template, meetingId: id, record, previousPath: prev?.url });
    saveResult.run(id, "markdown", null, path, "success", null);
    return path;
  } catch (e) {
    saveResult.run(id, "markdown", null, null, "failed", String(e));
    throw e;
  }
}

/** 終了した会議の記録を保存し直す。話者名やNext Actionなど、記録の中身が変わったときに呼ぶ。失敗しても止めない */
export async function autoSave(id: string) {
  if (getMeeting(id)?.status !== "done") return;
  await saveMarkdown(id).catch((e) => console.warn(`[records] save failed: ${e}`));
  // エージェントに見せている会議（#157）なら、見せるフォルダの分も書き直す
  await import("./shareFolder.js").then((m) => m.refreshShare(id)).catch(() => {});
}

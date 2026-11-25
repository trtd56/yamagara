// エージェントに見せるフォルダ（#157）。記録の保存先とは別のフォルダに、利用者が選んだ会議だけを、エージェントが読みやすい形で書き出す。
// 外部のエージェント（Dots など）に読ませると中身はクラウドに送られるので、既定はフォルダ未設定＝何も書き出さない
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { db } from "./db.js";
import type { MeetingSummary } from "./llm.js";
import { actionLine, momentLine, type MeetingRecord } from "./meetingRecord.js";
import { getMeeting } from "./meetings.js";
import { expandHome, meetingRecord, recordsSettings } from "./recordExport.js";
import { renderPath } from "./recordFolder.js";
import { ensureSummary } from "./summaries.js";

db.exec(`
CREATE TABLE IF NOT EXISTS agent_shares (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  rel_path   TEXT NOT NULL,
  shared_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

const KEY = "agent_share_dir";

const inside = (parent: string, child: string) => {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

export function shareSettings() {
  const saved = (db.prepare("SELECT value FROM settings WHERE key = ?").get(KEY) as { value: string } | undefined)?.value ?? "";
  return { saved, dir: saved ? resolve(expandHome(saved)) : null };
}

/** 見せるフォルダを決める。空なら無効（書き出さない）。記録の保存先と同じ・内側・外側のフォルダは受け付けない */
export function setShareDir(input: string) {
  const v = input.trim();
  if (!v) {
    db.prepare("DELETE FROM settings WHERE key = ?").run(KEY);
    return shareSettings();
  }
  const dir = expandHome(v);
  if (!isAbsolute(dir)) throw new Error("フォルダは / か ~/ で始まるパスで指定してください");
  const records = recordsSettings().dir;
  if (inside(records, resolve(dir)) || inside(resolve(dir), records)) throw new Error("記録の保存先とは別のフォルダを指定してください（保存先の中や、保存先を含むフォルダは使えません）");
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(KEY, v);
  return shareSettings();
}

export const isShared = (id: string) => !!db.prepare("SELECT 1 FROM agent_shares WHERE meeting_id = ?").get(id);

const localDate = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** エージェント向けの1会議の Markdown。見出しを固定し、上から 要約 → 決定事項 → Next Action → 話題 → 文字起こし の順にする */
export function agentMarkdown(r: MeetingRecord, s: MeetingSummary): string {
  const topics = r.moments.filter((m) => m.kind === "topic");
  const lines = [
    "---",
    `date: ${localDate(r.startedAt)}`,
    `title: ${JSON.stringify(r.title)}`,
    `decisions: ${s.decisions.length}`,
    `next_actions: ${r.nextActions?.length ?? 0}`,
    "source: yamagara",
    "---",
    "",
    `# ${r.title}`,
    "",
    `- 日時: ${r.startedAt}`,
    "",
    "## 要約",
    s.summary || "（要約なし）",
    "",
    "## 決定事項",
    ...(s.decisions.length ? s.decisions.map((d) => `- ${d}`) : ["- なし"]),
    "",
    "## Next Action",
    ...(r.nextActions?.length ? r.nextActions.map(actionLine) : ["- なし"]),
    "",
    "## 話題",
    ...(topics.length ? topics.map((m) => `- ${momentLine(m)}`) : ["- なし"]),
    "",
    "## 文字起こし",
    r.transcript || "（なし）",
    "",
  ];
  return lines.join("\n");
}

const marker = (id: string) => `<!-- meeting:${id} -->`;
const INDEX_HEAD = [
  "# 会議の記録（Yamagara が書き出したもの）",
  "",
  "利用者が「エージェントに見せる」を選んだ会議だけが載っています。1行1会議。リンク先に 要約・決定事項・Next Action・話題・文字起こし があります。",
  "",
];

export function agentIndexLine(id: string, r: MeetingRecord, s: MeetingSummary, rel: string) {
  const title = r.title.replace(/[[\]]/g, "\\$&");
  const summary = s.summary.replace(/\s+/g, " ").slice(0, 120);
  return `- ${localDate(r.startedAt)} [${title}](<${rel}>) — ${summary || "要約なし"} — 決定事項: ${s.decisions.length} / Next Action: ${r.nextActions?.length ?? 0} ${marker(id)}`;
}

/** index.md の行を足す・置き換える・消す（line = null）。行は日付の新しい順に並べる */
export function updateIndex(current: string | null, id: string, line: string | null): string {
  const rows = (current ?? "").split("\n").filter((l) => l.startsWith("- ") && l.includes("<!-- meeting:") && !l.endsWith(marker(id)));
  if (line) rows.push(line);
  rows.sort((a, b) => b.slice(2, 12).localeCompare(a.slice(2, 12)));
  return [...INDEX_HEAD, ...rows].join("\n") + "\n";
}

/** 会議を見せるフォルダに書き出す。要約・決定事項は会議の終わりに作って保存したものを使い、無い・古いときだけ作る（#171） */
export async function shareMeeting(id: string) {
  const { dir } = shareSettings();
  if (!dir) throw new Error("エージェントに見せるフォルダが設定されていません（設定 › 会議の検知と記録）");
  const m = getMeeting(id);
  if (!m) throw new Error("会議がありません");
  if (m.status !== "done") throw new Error("会議が終わってから選べます");
  const r = meetingRecord(id)!;
  const s = (await ensureSummary(id)) ?? { summary: "", decisions: [] };
  const rel = renderPath("{yyyy}/{yyyy}-{mm}-{dd}-{title}", r);
  const prev = db.prepare("SELECT rel_path FROM agent_shares WHERE meeting_id = ?").get(id) as { rel_path: string } | undefined;
  await mkdir(join(dir, rel, ".."), { recursive: true });
  await writeFile(join(dir, rel), agentMarkdown(r, s));
  if (prev && prev.rel_path !== rel) await rm(join(dir, prev.rel_path), { force: true });
  const indexPath = join(dir, "index.md");
  await writeFile(indexPath, updateIndex(await readFile(indexPath, "utf8").catch(() => null), id, agentIndexLine(id, r, s, rel)));
  db.prepare("INSERT OR REPLACE INTO agent_shares (meeting_id, rel_path) VALUES (?, ?)").run(id, rel);
  return { path: join(dir, rel) };
}

/** 見せるのをやめる。ファイルと index.md の行を消す */
export async function unshareMeeting(id: string) {
  const prev = db.prepare("SELECT rel_path FROM agent_shares WHERE meeting_id = ?").get(id) as { rel_path: string } | undefined;
  const { dir } = shareSettings();
  if (prev && dir) {
    await rm(join(dir, prev.rel_path), { force: true });
    const indexPath = join(dir, "index.md");
    const cur = await readFile(indexPath, "utf8").catch(() => null);
    if (cur !== null) await writeFile(indexPath, updateIndex(cur, id, null));
  }
  db.prepare("DELETE FROM agent_shares WHERE meeting_id = ?").run(id);
  return { ok: true };
}

/** 見せている会議の中身が変わったとき（話者名・Next Action など）に書き直す。失敗しても止めない */
export async function refreshShare(id: string) {
  if (!isShared(id) || !shareSettings().dir) return;
  await shareMeeting(id).catch((e) => console.warn(`[share] refresh failed: ${e}`));
}

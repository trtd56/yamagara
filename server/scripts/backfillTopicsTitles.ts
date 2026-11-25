/**
 * 過去の会議の話題の見出しとタイトルを、今の方式で付け直す（会議のつながり #111 の下ごしらえ）。
 * - 見出しが無い・古い方式（45秒ごとの一行要約。「〜について話している。」のような文）の会議は、話題を区切り直して見出しを付ける
 * - タイトルが自動の仮の名前（「Chrome MTG 10/14 20:32」など）のままなら、見出しとNext Actionから付け直す
 * - 雑談かどうかが未判定の話題の塊を判定する
 *
 *   DATA_DIR=data tsx server/scripts/backfillTopicsTitles.ts            # 対象を表示するだけ
 *   DATA_DIR=data tsx server/scripts/backfillTopicsTitles.ts --apply    # 実際に付け直す
 */
import { db } from "../src/db.js";
import { chunkIsSmallTalk, finalizeTopics } from "../src/topics.js";
import { getSegments } from "../src/meetings.js";
import { autoTitle } from "../src/meetings.js";
import { isDefaultTitle } from "../src/meetingGraph.js";
import { autoSave } from "../src/recordExport.js";

const apply = process.argv.includes("--apply");
type Row = { id: string; title: string; title_source: string; started_at: string };
const rows = db.prepare("SELECT id, title, title_source, started_at FROM meetings WHERE status = 'done' ORDER BY started_at").all() as Row[];

/** 今の方式の見出しは名詞で終わる句。文（句点で終わる）が混じっていれば古い方式 */
const needsTopics = (id: string) => {
  const heads = (db.prepare("SELECT text FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic'").all(id) as { text: string }[]).map((r) => r.text);
  return !heads.length || heads.some((h) => /。$/.test(h.trim()));
};
const hasTranscript = (id: string) => !!db.prepare("SELECT 1 FROM transcript_segments WHERE meeting_id = ? LIMIT 1").get(id);

const targets = rows
  .filter((r) => hasTranscript(r.id))
  .map((r) => ({ ...r, topics: needsTopics(r.id), title: r.title_source !== "auto" && isDefaultTitle(r.title) ? r.title : null }))
  .filter((r) => r.topics || r.title);

console.log(`対象 ${targets.length} 件（見出し ${targets.filter((t) => t.topics).length} / タイトル ${targets.filter((t) => t.title).length}）`);
for (const t of targets) console.log(`${t.started_at.slice(0, 16)}  ${t.topics ? "見出し" : "      "} ${t.title ? "タイトル" : ""}  ${rows.find((r) => r.id === t.id)!.title}`);
const unjudged = db
  .prepare("SELECT t.meeting_id, t.start_ms, t.text FROM meeting_moments t JOIN meetings m ON m.id = t.meeting_id WHERE t.kind = 'topic' AND t.chat IS NULL AND m.status = 'done' ORDER BY t.meeting_id, t.start_ms")
  .all() as { meeting_id: string; start_ms: number; text: string }[];
console.log(`雑談の判定が無い話題 ${unjudged.length} 件（見出しを付け直す会議の分は、付け直すときに判定する）`);
if (!apply) process.exit(0);

for (const [i, t] of targets.entries()) {
  const label = `[${i + 1}/${targets.length}] ${rows.find((r) => r.id === t.id)!.title}`;
  try {
    if (t.topics) await finalizeTopics(t.id, { rebuild: true });
    if (t.title) {
      db.prepare("UPDATE meetings SET title_source = 'default' WHERE id = ? AND title_source = 'user'").run(t.id);
      await autoTitle(t.id);
    }
    await autoSave(t.id);
    const m = db.prepare("SELECT title FROM meetings WHERE id = ?").get(t.id) as { title: string };
    const n = (db.prepare("SELECT count(*) n FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic'").get(t.id) as { n: number }).n;
    console.log(`${label} → ${m.title}（見出し ${n}）`);
  } catch (e) {
    console.warn(`${label} failed: ${e}`);
  }
}

// 雑談の判定が無い話題の塊を判定する（見出しを付け直した会議はその場で判定済み）
const left = db
  .prepare("SELECT t.meeting_id, t.start_ms, t.text FROM meeting_moments t JOIN meetings m ON m.id = t.meeting_id WHERE t.kind = 'topic' AND t.chat IS NULL AND m.status = 'done' ORDER BY t.meeting_id, t.start_ms")
  .all() as { meeting_id: string; start_ms: number; text: string }[];
const starts = (id: string) => (db.prepare("SELECT start_ms FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' ORDER BY start_ms").all(id) as { start_ms: number }[]).map((r) => r.start_ms);
let chats = 0;
for (const t of left) {
  const next = starts(t.meeting_id).find((x) => x > t.start_ms) ?? Infinity;
  const chat = await chunkIsSmallTalk(getSegments(t.meeting_id).filter((x) => x.start_ms >= t.start_ms && x.start_ms < next));
  db.prepare("UPDATE meeting_moments SET chat = ? WHERE meeting_id = ? AND kind = 'topic' AND start_ms = ?").run(chat, t.meeting_id, t.start_ms);
  if (chat === 1) chats++;
}
console.log(`雑談の判定 ${left.length} 件（雑談 ${chats} 件）`);

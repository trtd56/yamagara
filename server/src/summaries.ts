// 会議全体の要約と決定事項（#157, #171, #175）。会議の終わりの後処理（話題・Next Action・タイトルの後）で作って溜める。
// 記録の Markdown・記録画面・エージェントに見せるフォルダ・MCP は、ここに保存した結果を読む
import { createHash } from "node:crypto";
import { db } from "./db.js";
import { chunkSummary, meetingSummary, summaryFromPoints, type ChunkSummary, type MeetingSummary } from "./llm.js";
import { roleConfig } from "./llmConfig.js";
import { getSegments, transcriptText } from "./meetings.js";
import { recordingWorkActive } from "./recordingActivity.js";
import { clipMiddle } from "./text.js";

db.exec(`
-- 会議全体の要約と決定事項。中身（書き起こし・話題）が変わったときだけ作り直す
CREATE TABLE IF NOT EXISTS meeting_summaries (
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  json       TEXT NOT NULL
);
-- 話題の塊ごとの要点と決定事項（#175）。塊の範囲・書き起こし・見出しが変わった塊だけ作り直す
CREATE TABLE IF NOT EXISTS meeting_summary_chunks (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  start_ms   INTEGER NOT NULL,
  key        TEXT NOT NULL,
  json       TEXT NOT NULL,
  PRIMARY KEY (meeting_id, start_ms)
);
`);

// 話題の塊が無い会議で、LLM に渡す書き起こしの上限。Next Action と同じく、長い会議は頭と終わりを残して中ほどを省く
const MAX_INPUT = 24_000;
// 塊ごとの書き起こしの上限（#175）。塊1つなら文脈長（LLAMA_CTX=16384）に余裕をもって収まる長さにする
const MAX_CHUNK_INPUT = 12_000;

type Input = { headings: string[]; transcript: string };
type Topic = { start_ms: number; text: string };

/** LLM の呼び出し。whole は塊の無い会議の全文1回、chunk と reduce は塊ごとに作ってからまとめる方式（テストで差し替える） */
export type Summarizer = {
  whole: (headings: string[], transcript: string) => Promise<MeetingSummary>;
  chunk: (heading: string, transcript: string) => Promise<ChunkSummary>;
  reduce: (items: { heading: string; points: string }[]) => Promise<string>;
};
const defaults: Summarizer = { whole: meetingSummary, chunk: chunkSummary, reduce: summaryFromPoints };

const topicsOf = (id: string) => db.prepare("SELECT start_ms, text FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' ORDER BY start_ms").all(id) as Topic[];

const inputOf = (id: string): Input => ({
  headings: topicsOf(id).map((r) => r.text),
  transcript: transcriptText(getSegments(id)),
});

/** 中身（話題の見出しと書き起こし）のハッシュ。これが変わったときだけ作り直す */
export const summaryKey = ({ headings, transcript }: Input) => createHash("sha1").update(headings.join("\n")).update(transcript).digest("hex");

const savedRow = (id: string) => db.prepare("SELECT key, json FROM meeting_summaries WHERE meeting_id = ?").get(id) as { key: string; json: string } | undefined;

/** 保存済みの要約と決定事項。中身が変わって古くなっていてもそのまま返す。無ければ null */
export function savedSummary(id: string): MeetingSummary | null {
  const r = savedRow(id);
  return r ? (JSON.parse(r.json) as MeetingSummary) : null;
}

/** 決定事項の重複を見るための正規化。全角半角・大小文字・空白・句読点の違いを無くす */
const normalizeDecision = (d: string) => d.normalize("NFKC").toLowerCase().replace(/[\s、。，．,.!?！？「」『』（）()・:：]/g, "");

/** 塊ごとの決定事項を時系列につなぎ、正規化して同じになるものは先に出たほうだけ残す */
export function mergeDecisions(lists: string[][]): string[] {
  const seen = new Set<string>();
  return lists.flat().filter((d) => {
    const k = normalizeDecision(d);
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * 話題の塊ごとに要点と決定事項を作り（map）、見出し＋要点から会議全体の要約を1回で作る（reduce）（#175）。
 * 塊の結果は範囲・書き起こし・見出しのキー付きで保存し、変わった塊だけ作り直す。決定事項は LLM でまとめずに時系列につなぐ
 */
async function summarizeByTopics(id: string, topics: Topic[], s: Summarizer): Promise<MeetingSummary> {
  const segs = getSegments(id);
  const saved = new Map(
    (db.prepare("SELECT start_ms, key, json FROM meeting_summary_chunks WHERE meeting_id = ?").all(id) as { start_ms: number; key: string; json: string }[]).map((r) => [r.start_ms, r]),
  );
  const items: { heading: string; result: ChunkSummary }[] = [];
  for (let i = 0; i < topics.length; i++) {
    // 最初の塊は会議の頭から、最後の塊は会議の終わりまでを含める
    const end = topics[i + 1]?.start_ms ?? Infinity;
    const text = transcriptText(segs.filter((x) => (i === 0 || x.start_ms >= topics[i].start_ms) && x.start_ms < end));
    if (!text) continue;
    const key = createHash("sha1").update(`${topics[i].start_ms}-${end}\n${topics[i].text}\n`).update(text).digest("hex");
    const prev = saved.get(topics[i].start_ms);
    let result: ChunkSummary;
    if (prev?.key === key) result = JSON.parse(prev.json) as ChunkSummary;
    else {
      result = await s.chunk(topics[i].text, clipMiddle(text, MAX_CHUNK_INPUT));
      // 作っている間に会議が消されていたら保存しない
      db.prepare("INSERT OR REPLACE INTO meeting_summary_chunks (meeting_id, start_ms, key, json) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM meetings WHERE id = ?)").run(
        id,
        topics[i].start_ms,
        key,
        JSON.stringify(result),
        id,
      );
    }
    items.push({ heading: topics[i].text, result });
  }
  // 区切り直しで無くなった塊の結果は消す
  const starts = new Set(topics.map((t) => t.start_ms));
  for (const t of saved.keys()) if (!starts.has(t)) db.prepare("DELETE FROM meeting_summary_chunks WHERE meeting_id = ? AND start_ms = ?").run(id, t);
  const summary = await s.reduce(items.map((x) => ({ heading: x.heading, points: x.result.points })));
  return { summary, decisions: mergeDecisions(items.map((x) => x.result.decisions)) };
}

const running = new Map<string, Promise<MeetingSummary | null>>();

/**
 * 要約と決定事項を作って保存する。中身が変わっていなければ保存済みを返す（二重に作らない）。書き起こしが無ければ作らない。
 * 話題の塊があれば塊ごとに作ってからまとめ、無ければ全文1回で作る
 */
export function ensureSummary(id: string, summarizer: Partial<Summarizer> = {}): Promise<MeetingSummary | null> {
  const cur = running.get(id);
  if (cur) return cur;
  const p = (async () => {
    const input = inputOf(id);
    if (!input.transcript) return savedSummary(id);
    const key = summaryKey(input);
    const saved = savedRow(id);
    if (saved?.key === key) return JSON.parse(saved.json) as MeetingSummary;
    const s = { ...defaults, ...summarizer };
    const topics = topicsOf(id);
    const result = topics.length ? await summarizeByTopics(id, topics, s) : await s.whole(input.headings, clipMiddle(input.transcript, MAX_INPUT));
    // 作っている間に会議が消されていたら保存しない
    db.prepare("INSERT OR REPLACE INTO meeting_summaries (meeting_id, key, json) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM meetings WHERE id = ?)").run(id, key, JSON.stringify(result), id);
    return result;
  })().finally(() => running.delete(id));
  running.set(id, p);
  return p;
}

/** 会議中か。録音中・終了処理中（取り込みの仕上げを含む）・一時停止中の会議があれば会議中とする */
export function meetingActive(): boolean {
  if (recordingWorkActive()) return true;
  // 再起動で宙に浮いた古い recording の会議で、後追いがずっと止まらないように、始まって半日以内のものだけ見る
  const since = new Date(Date.now() - 12 * 3600_000).toISOString();
  return !!db.prepare("SELECT 1 FROM meetings WHERE status = 'processing' OR (status = 'recording' AND started_at > ?) LIMIT 1").get(since);
}

// 後追いで作るのに失敗した会議（id → 中身のキー）。中身が変わるか再起動するまで試し直さない
const failed = new Map<string, string>();

/** 要約が無い・中身が変わって古くなった、終わった会議（書き起こしのあるもの）。新しい会議から */
export function pendingSummaries(): string[] {
  const rows = db
    .prepare(
      "SELECT m.id, s.key FROM meetings m LEFT JOIN meeting_summaries s ON s.meeting_id = m.id WHERE m.status = 'done' AND EXISTS (SELECT 1 FROM transcript_segments t WHERE t.meeting_id = m.id) ORDER BY m.started_at DESC",
    )
    .all() as { id: string; key: string | null }[];
  return rows.flatMap((r) => {
    const key = summaryKey(inputOf(r.id));
    return r.key === key || failed.get(r.id) === key ? [] : [r.id];
  });
}

// 会議の後の LLM が手元のときだけ後追いする（昔の会議をまとめて外部の API に送らない）
const afterIsLocal = () => ["local", "ollama"].includes(roleConfig("after").provider);

let backfilling = false;

/**
 * 終わった会議の要約を、空いているときに1件ずつ後追いで作る（#171）。作った件数を返す。
 * 会議が始まったら次の会議に進まずに止める。失敗したらその会議を飛ばして、残りは次の回に回す
 */
export async function backfillSummaries(opts: { generate?: Partial<Summarizer>; onSaved?: (id: string) => Promise<unknown> } = {}): Promise<number> {
  if (backfilling) return 0;
  backfilling = true;
  let made = 0;
  try {
    for (const id of pendingSummaries()) {
      if (meetingActive() || !afterIsLocal()) break;
      try {
        await ensureSummary(id, opts.generate);
        made++;
      } catch (e) {
        failed.set(id, summaryKey(inputOf(id)));
        console.warn(`[summary] backfill ${id} failed: ${e}`);
        break;
      }
      await opts.onSaved?.(id);
    }
  } finally {
    backfilling = false;
  }
  return made;
}

/** 後追いを起動後しばらくしてから始め、その後も定期的に見る。作り直した会議は記録を保存し直す */
export function startSummaryBackfill(firstMs = 60_000, everyMs = 10 * 60_000) {
  const tick = () =>
    void backfillSummaries({ onSaved: (id) => import("./recordExport.js").then((m) => m.autoSave(id)) }).catch((e) => console.warn(`[summary] backfill: ${e}`));
  setTimeout(tick, firstMs).unref();
  setInterval(tick, everyMs).unref();
}

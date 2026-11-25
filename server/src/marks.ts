// 話題の塊（#88）ごとに、自分が関わる所に印を付ける。会議中の小ウィンドウ（#83）は廃止し（#153）、印は会議の記録と通知で使う。
// 印：自分の名前が出た（mention）／見張りキーワード（keyword）／過去に自分が話した話題の再登場（past, #72）／自分のToDoになりそう（todo, #91：名前＋依頼の言い回し）
import { db } from "./db.js";
import { myNames } from "./keywords.js";
import { getSegments } from "./meetings.js";
import { quotesFor, type Quote } from "./quotes.js";
import { MIC_SPEAKER } from "./speakers.js";
import { isQuiet, listMoments, type Moment, relevanceByTerm } from "./strip.js";
import { containsTerm, REQUEST_RE } from "./text.js";

export type MarkKind = "mention" | "keyword" | "past" | "todo";
export type Mark = { kind: MarkKind; startMs: number; text: string; term?: string | null; quote?: Quote };
export type TopicLine = { startMs: number; heading: string | null; state: "confirmed" | "provisional" | "now" };
export type TocRow = TopicLine & { endMs: number | null; marks: Mark[] };
type Seg = { start_ms: number; speaker: string | null; text: string };

// 名前が出た発言と、その次の何発言までを「近く」とみなすか（#91 の評価と同じ：名前の発言＋次の2発言）
const TODO_NEAR = 3;

/**
 * 自分のToDoになりそうな発話の印（#91）。
 * 自分の名前（登録した名前・誤認識の表記）が出た発言の近くに、相手側の依頼の言い回しがあるときだけ付ける。
 * 言い回しだけだと誤検知だらけなので、名前が無い所は見逃す（見逃し寄り）。LLMは使わない
 */
export function todoMarks(segs: Seg[], names: string[] = myNames()): Mark[] {
  if (!names.length) return [];
  const sorted = [...segs].sort((a, b) => a.start_ms - b.start_ms);
  const out = new Map<number, Mark>();
  sorted.forEach((s, i) => {
    const term = names.find((n) => containsTerm(s.text, n));
    if (!term) return;
    const hit = sorted.slice(i, i + TODO_NEAR).find((x) => x.speaker !== MIC_SPEAKER && REQUEST_RE.test(x.text));
    if (hit && !out.has(hit.start_ms)) out.set(hit.start_ms, { kind: "todo", startMs: hit.start_ms, text: hit.text, term });
  });
  return [...out.values()];
}

/** 話題の行に、その区間に入る印を振り分ける。関係ないと答え続けたキーワード（#71）は印にしない */
export function buildRows(
  topics: TopicLine[],
  moments: Moment[],
  segs: Seg[],
  feedback: Record<string, { yes: number; no: number }> = {},
  past: Map<number, Quote> = new Map(),
  names: string[] = myNames(),
): TocRow[] {
  const sorted = [...topics].sort((a, b) => a.startMs - b.startMs);
  const marks: Mark[] = [
    ...moments
      .filter((m) => m.kind === "mention" || (m.kind === "keyword" && !isQuiet(feedback[m.term ?? ""])))
      .map((m) => ({ kind: m.kind as MarkKind, startMs: m.startMs, text: m.text, term: m.term ?? null })),
    ...todoMarks(segs, names),
  ];
  return sorted.map((t, i) => {
    const endMs = sorted[i + 1]?.startMs ?? null;
    const inRow = (ms: number) => ms >= t.startMs && (endMs === null || ms < endMs);
    const rowMarks = marks.filter((m) => inRow(m.startMs));
    const q = past.get(t.startMs);
    if (q) rowMarks.push({ kind: "past", startMs: t.startMs, text: q.text, quote: q });
    return { ...t, endMs, marks: rowMarks.sort((a, b) => a.startMs - b.startMs) };
  });
}

// 話題の再登場は過去の会議を全部見るので、確定した塊は1回だけ、今の塊は1分おきに計算し直す
const PAST_REFRESH_MS = 60_000;
const pastCache = new Map<string, { at: number; quote: Quote | null }>();

function pastQuoteFor(meetingId: string, row: { startMs: number; endMs: number | null; state: string }, segs: Seg[]) {
  const key = `${meetingId}:${row.startMs}:${row.endMs}`;
  const hit = pastCache.get(key);
  if (hit && (row.state === "confirmed" || Date.now() - hit.at < PAST_REFRESH_MS)) return hit.quote;
  const context = segs
    .filter((s) => s.speaker !== MIC_SPEAKER && s.start_ms >= row.startMs && (row.endMs === null || s.start_ms < row.endMs))
    .map((s) => s.text);
  const quote = quotesFor(meetingId, context, myNames())[0] ?? null;
  pastCache.set(key, { at: Date.now(), quote });
  return quote;
}

/**
 * 会議の記録（メイン画面）に出す ↺（前に自分が話した話題の再登場）と ✓（自分のToDoかも）。
 * 小ウィンドウで出していたものを、記録の「あなたに関係した瞬間」に移す（#153）
 */
export function recordMarks(meetingId: string): Mark[] {
  const segs = getSegments(meetingId);
  const topics: TopicLine[] = listMoments(meetingId)
    .filter((m) => m.kind === "topic")
    .map((m) => ({ startMs: m.startMs, heading: m.text, state: "confirmed" as const }));
  const past = new Map<number, Quote>();
  for (const r of buildRows(topics, [], segs, {}, new Map(), [])) {
    const q = pastQuoteFor(meetingId, r, segs);
    if (q) past.set(r.startMs, q);
  }
  return buildRows(topics, [], segs, relevanceByTerm(), past)
    .flatMap((r) => r.marks)
    .filter((m) => m.kind === "past" || m.kind === "todo");
}

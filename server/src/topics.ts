// 会議中に話題の塊を積み上げる（#88）。20秒ごとに区切りを選び直し、区切りから5分たったら確定する。
// 確定した塊にだけ見出しを付けて meeting_moments（kind = topic）に残す。会議の目次（#83）の土台
import { db } from "./db.js";
import { embed } from "./embed.js";
import { isSmallTalk, topicHeading } from "./llm.js";
import { getSegments, transcriptText } from "./meetings.js";
import {
  advance,
  cosine,
  finalBoundaries,
  HEADING_SIM,
  headingSimilarity,
  mergeStarts,
  pickBoundaries,
  positions,
  SHORT_WINDOW_MS,
  STEP_MS,
  tailBoundary,
  type Utterance,
  WINDOW_MS,
  windowText,
} from "./topicSegment.js";

const MAX_HEADING_INPUT = 4000;

type State = { frozen: number[]; provisional: number[]; running: boolean; lastTickMs: number };
const states = new Map<string, State>();

// 確定前の塊（進行中・区切り中）の仮の見出し（#107）。確定を待つと序盤が長く見出しなしになるため
const DRAFT_MIN_CHARS = 150; // これだけ話が溜まったら最初の仮見出しを付ける
const DRAFT_GROW = 1.5; // 塊の文字数がこの倍率まで伸びたら付け直す
const DRAFT_INTERVAL_MS = 60_000; // 付け直しの最短間隔
type Draft = { heading: string; chars: number; at: number };
const drafts = new Map<string, Map<number, Draft>>();

const savedStarts = (meetingId: string) =>
  (db.prepare("SELECT start_ms FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' ORDER BY start_ms").all(meetingId) as { start_ms: number }[]).map(
    (r) => r.start_ms,
  );

function state(meetingId: string): State {
  let s = states.get(meetingId);
  if (!s) {
    // サーバーを再起動しても、保存済みの塊の頭を確定済みの区切りとして引き継ぐ
    s = { frozen: savedStarts(meetingId).filter((t) => t > 0), provisional: [], running: false, lastTickMs: 0 };
    states.set(meetingId, s);
  }
  return s;
}

const utterances = (meetingId: string): Utterance[] => getSegments(meetingId).map((s) => ({ startMs: s.start_ms, text: s.text }));

async function similarity(rows: Utterance[], T: number[], windowMs: number) {
  const before = T.map((t) => windowText(rows, t - windowMs, t));
  const after = T.map((t) => windowText(rows, t, t + windowMs));
  const [a, b] = await Promise.all([embed(before), embed(after)]);
  return T.map((_, i) => cosine(a[i], b[i]));
}

const chunkSegs = (meetingId: string, startMs: number, endMs: number) => getSegments(meetingId).filter((s) => s.start_ms >= startMs && s.start_ms < endMs);

/** 塊の書き起こしから見出しを作る。直前の見出しを渡して、似た言い回しが続かないようにする */
async function headingFor(meetingId: string, segs: ReturnType<typeof getSegments>, startMs: number) {
  let text = transcriptText(segs);
  if (text.length > MAX_HEADING_INPUT) text = `${text.slice(0, MAX_HEADING_INPUT / 2)}\n…\n${text.slice(-MAX_HEADING_INPUT / 2)}`;
  try {
    const previous = (db.prepare("SELECT text FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' AND start_ms < ? ORDER BY start_ms DESC LIMIT 3").all(meetingId, startMs) as { text: string }[]).map((r) => r.text).reverse();
    const heading = await topicHeading(text, previous);
    // 直前の見出しと似ていたら、似ていると伝えて1回だけ付け直す（#108）。似かたが減ったほうを使う
    const prev = previous.at(-1);
    if (!prev || headingSimilarity(heading, prev) < HEADING_SIM) return heading;
    const retry = await topicHeading(text, previous, undefined, heading);
    return retry && headingSimilarity(retry, prev) < headingSimilarity(heading, prev) ? retry : heading;
  } catch (e) {
    console.warn(`[topics] heading failed: ${e}`);
    return "";
  }
}

/** 塊が雑談か。1 | 0、判定できなければ NULL（会議のつながりでは本題として扱う） */
export async function chunkIsSmallTalk(segs: ReturnType<typeof getSegments>): Promise<number | null> {
  let text = transcriptText(segs);
  if (text.length > MAX_HEADING_INPUT) text = `${text.slice(0, MAX_HEADING_INPUT / 2)}\n…\n${text.slice(-MAX_HEADING_INPUT / 2)}`;
  try {
    return (await isSmallTalk(text)) ? 1 : 0;
  } catch (e) {
    console.warn(`[topics] small-talk check failed: ${e}`);
    return null;
  }
}

/** 隣り合う塊の、前の塊の終わりと次の塊の始まりの近さ（sims[0] は使わない） */
async function chunkSims(rows: Utterance[], starts: number[], endMs: number) {
  const text = (i: number) => windowText(rows, starts[i], starts[i + 1] ?? endMs + 1);
  const ends = await embed(starts.map((_, i) => rows.filter((r) => r.startMs >= starts[i] && r.startMs < (starts[i + 1] ?? endMs + 1)).map((r) => r.text).join("").slice(-1500) || "。"));
  const heads = await embed(starts.map((_, i) => text(i)));
  return starts.map((_, i) => (i ? cosine(ends[i - 1], heads[i]) : 0));
}

/** start〜end の塊に見出しを付けて残す */
async function saveChunk(meetingId: string, startMs: number, endMs: number) {
  const segs = chunkSegs(meetingId, startMs, endMs);
  if (!segs.length) return;
  let heading = await headingFor(meetingId, segs, startMs);
  // 見出しが作れなくても区切りは残す（塊の最初の発話で代える）
  if (!heading) heading = segs[0].text.slice(0, 40);
  const chat = await chunkIsSmallTalk(segs);
  db.prepare("INSERT OR REPLACE INTO meeting_moments (meeting_id, kind, start_ms, speaker, text, chat) VALUES (?, 'topic', ?, NULL, ?, ?)").run(meetingId, startMs, heading, chat);
  drafts.get(meetingId)?.delete(startMs);
}

/** 確定前の塊のうち、仮見出しが無い・古くなったものを1つ選んで付け直す（1回の判定でLLMは1回まで） */
async function refreshDraft(meetingId: string, s: State, nowMs: number) {
  const starts = [s.frozen.at(-1) ?? 0, ...s.provisional];
  const d = drafts.get(meetingId) ?? new Map<number, Draft>();
  drafts.set(meetingId, d);
  // 今の区切りに無くなった塊の仮見出しは捨てる
  for (const k of d.keys()) if (!starts.includes(k)) d.delete(k);
  for (let i = 0; i < starts.length; i++) {
    const segs = chunkSegs(meetingId, starts[i], starts[i + 1] ?? Infinity);
    const chars = segs.reduce((n, x) => n + x.text.length, 0);
    const prev = d.get(starts[i]);
    const stale = prev ? chars >= prev.chars * DRAFT_GROW && nowMs - prev.at >= DRAFT_INTERVAL_MS : chars >= DRAFT_MIN_CHARS;
    if (!stale) continue;
    const heading = await headingFor(meetingId, segs, starts[i]);
    if (heading) d.set(starts[i], { heading, chars, at: nowMs });
    return;
  }
}

/** 会議中に呼ぶ。前回から STEP_MS たっていなければ何もしない */
export function tickTopics(meetingId: string) {
  const s = state(meetingId);
  if (s.running || Date.now() - s.lastTickMs < STEP_MS) return;
  s.running = true;
  s.lastTickMs = Date.now();
  void (async () => {
    const rows = utterances(meetingId);
    const nowMs = rows.at(-1)?.startMs ?? 0;
    // 後ろの窓がそろった所までしか判定しない
    const T = positions(nowMs - WINDOW_MS);
    if (T.length >= 3) {
      const picked = pickBoundaries(T, await similarity(rows, T, WINDOW_MS), nowMs - WINDOW_MS + 60_000);
      const before = s.frozen;
      const next = advance(before, picked, nowMs);
      s.provisional = next.provisional;
      s.frozen = next.frozen;
      // 新しく確定した区切りで閉じた塊に見出しを付ける。前の塊と同じ話題なら、前の塊につないで見出しを付け直す（#108）
      for (const b of next.frozen.filter((x) => !before.includes(x))) {
        const start = [0, ...s.frozen].filter((x) => x < b).at(-1)!;
        const prevStart = [0, ...s.frozen].filter((x) => x < start).at(-1);
        if (prevStart !== undefined && mergeStarts([prevStart, start], await chunkSims(rows, [prevStart, start], b - 1)).length === 1) {
          s.frozen = s.frozen.filter((x) => x !== start);
          db.prepare("DELETE FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' AND start_ms = ?").run(meetingId, start);
          await saveChunk(meetingId, prevStart, b);
        } else await saveChunk(meetingId, start, b);
      }
    }
    // 確定前の塊にも仮の見出しを付ける（区切りの判定ができない序盤も含む）
    await refreshDraft(meetingId, s, Date.now());
  })()
    .catch((e) => console.warn(`[topics] ${e}`))
    .finally(() => (s.running = false));
}

/**
 * 会議の終わりに呼ぶ。確定していない範囲を、会議の終わりの見直しつきの一括判定で区切り、残りの塊に見出しを付ける。
 * rebuild = true なら、残っている話題を消して最初から区切り直す（過去の会議用）
 */
export async function finalizeTopics(meetingId: string, { rebuild = false } = {}) {
  if (rebuild) {
    db.prepare("DELETE FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic'").run(meetingId);
    states.delete(meetingId);
  }
  const s = state(meetingId);
  while (s.running) await new Promise((r) => setTimeout(r, 200));
  const rows = utterances(meetingId);
  const endMs = rows.at(-1)?.startMs ?? 0;
  const T = positions(endMs - 1);
  let all: number[] = [];
  if (T.length >= 3) {
    all = pickBoundaries(T, await similarity(rows, T, WINDOW_MS), endMs);
    all = tailBoundary(all, T, await similarity(rows, T, SHORT_WINDOW_MS), endMs);
  }
  const split = [0, ...finalBoundaries(s.frozen, all)];
  // 同じ話題とみなせる隣の塊はつなぐ（#108）。つないで終わりが伸びた塊は見出しを付け直す
  const starts = split.length > 1 ? mergeStarts(split, await chunkSims(rows, split, endMs)) : split;
  const grown = new Set(starts.filter((t, i) => (starts[i + 1] ?? Infinity) !== (split[split.indexOf(t) + 1] ?? Infinity)));
  const saved = new Set(savedStarts(meetingId));
  // 古い方法（45秒ごとの一行要約）で残った話題など、今回の塊の頭でないものは消す
  for (const t of saved) if (!starts.includes(t)) db.prepare("DELETE FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' AND start_ms = ?").run(meetingId, t);
  for (let i = 0; i < starts.length; i++) {
    if (!saved.has(starts[i]) || grown.has(starts[i])) await saveChunk(meetingId, starts[i], starts[i + 1] ?? endMs + 1);
  }
  states.delete(meetingId);
  drafts.delete(meetingId);
}

/** 会議中の目次の材料。確定した塊（見出しあり）、仮の区切り、今の塊の頭 */
export function topicStatus(meetingId: string) {
  const s = state(meetingId);
  const confirmed = (db.prepare("SELECT start_ms, text FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' ORDER BY start_ms").all(meetingId) as {
    start_ms: number;
    text: string;
  }[]).map((r) => ({ startMs: r.start_ms, heading: r.text, state: "confirmed" as const }));
  const open = [s.frozen.at(-1) ?? 0, ...s.provisional].filter((t) => !confirmed.some((c) => c.startMs === t));
  const pending = open.map((t, i) => ({ startMs: t, heading: drafts.get(meetingId)?.get(t)?.heading ?? null, state: i === open.length - 1 ? ("now" as const) : ("provisional" as const) }));
  return [...confirmed, ...pending];
}

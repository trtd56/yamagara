import { captureStatus } from "./capture.js";
import { db } from "./db.js";
import { watchedKeywords } from "./keywords.js";
import { findMentions, findTerms, recap } from "./recap.js";
import { getSegments, speakerNames } from "./meetings.js";
import { findMuteCue } from "./mute.js";
import { tickTopics, topicStatus } from "./topics.js";

// 画面端の帯（#63）。帯は数秒ごとに問い合わせるので、LLMは裏で間隔を空けて回し、結果を使い回す
const REFRESH_MS = 45_000;
const RECENT_MS = 30_000;
const POLL_MS = 3000;

export type Moment = { kind: "topic" | "mention" | "keyword"; startMs: number; speaker: string | null; text: string; term?: string | null; relevant?: boolean | null };

const insertMoment = db.prepare("INSERT OR IGNORE INTO meeting_moments (meeting_id, kind, start_ms, speaker, text, term) VALUES (?, ?, ?, ?, ?, ?)");
const saveMoment = (meetingId: string, m: Moment) => insertMoment.run(meetingId, m.kind, m.startMs, m.speaker, m.text, m.term ?? null);

// 「関係なかった」がこの回数たまり、「関係あった」が一度も無いキーワードは、帯の色を変えない（記録には残す）
export const QUIET_AFTER = 3;

/** 帯や会議の記録から「関係あった／なかった」を残す（#71） */
export function setRelevance(meetingId: string, kind: string, startMs: number, relevant: boolean | null) {
  db.prepare("UPDATE meeting_moments SET relevant = ? WHERE meeting_id = ? AND kind = ? AND start_ms = ?").run(
    relevant === null ? null : Number(relevant), meetingId, kind, startMs);
}

/** 語ごとの「関係あった／なかった」の回数 */
export function relevanceByTerm() {
  const rows = db
    .prepare("SELECT term, SUM(relevant = 1) AS yes, SUM(relevant = 0) AS no FROM meeting_moments WHERE term IS NOT NULL GROUP BY term")
    .all() as { term: string; yes: number; no: number }[];
  return Object.fromEntries(rows.map((r) => [r.term, { yes: r.yes ?? 0, no: r.no ?? 0 }]));
}

export const isQuiet = (f: { yes: number; no: number } | undefined) => !!f && f.yes === 0 && f.no >= QUIET_AFTER;

export const listMoments = (meetingId: string): Moment[] =>
  (db.prepare("SELECT kind, start_ms, speaker, text, term, relevant FROM meeting_moments WHERE meeting_id = ? ORDER BY start_ms").all(meetingId) as {
    kind: Moment["kind"];
    start_ms: number;
    speaker: string | null;
    text: string;
    term: string | null;
    relevant: number | null;
  }[]).map((r) => ({ kind: r.kind, startMs: r.start_ms, speaker: r.speaker, text: r.text, term: r.term, relevant: r.relevant === null ? null : r.relevant === 1 }));


type Cache = { meetingId: string; now: string | null; lastSegmentId: number; refreshedAt: number; running: boolean };
let cache: Cache | null = null;

function refresh(meetingId: string, lastSegmentId: number) {
  const c = cache!;
  c.running = true;
  recap(meetingId)
    .then((r) => {
      if (cache !== c) return;
      // 話題の区切りは topics.ts（埋め込み）で作る。ここの一行要約は「今」の仮の見出しにだけ使う（#88）
      c.now = r.recap?.now ?? c.now;
      c.lastSegmentId = lastSegmentId;
    })
    .catch((e) => console.warn(`[strip] recap failed: ${e}`))
    .finally(() => {
      c.running = false;
      c.refreshedAt = Date.now();
    });
}

export function stripStatus() {
  // status が recording のまま残った古い会議があるので、実際に音声を取っている会議だけを見る
  const m = (db.prepare("SELECT id, title FROM meetings WHERE status = 'recording' ORDER BY started_at DESC").all() as { id: string; title: string }[]).find(
    (x) => captureStatus(x.id).recording,
  );
  if (!m) {
    cache = null;
    return { meeting: null };
  }
  if (cache?.meetingId !== m.id) cache = { meetingId: m.id, now: null, lastSegmentId: 0, refreshedAt: 0, running: false };

  const segs = getSegments(m.id);
  const last = segs.at(-1);
  const nowMs = last?.start_ms ?? 0;
  // 新しい発話があり、前回から間が空いていれば裏で更新する（最初の1回はすぐ）
  if (last && last.id !== cache.lastSegmentId && !cache.running && Date.now() - cache.refreshedAt >= (cache.now ? REFRESH_MS : 0)) {
    refresh(m.id, last.id);
  }

  tickTopics(m.id);
  const mentions = findMentions(m.id, nowMs);
  for (const x of mentions) saveMoment(m.id, { kind: "mention", ...x });
  // 名前でも呼ばれた発話は、呼びかけとして出すのでキーワードからは外す
  const keywords = findTerms(m.id, nowMs, watchedKeywords()).filter((k) => !mentions.some((x) => x.startMs === k.startMs));
  for (const x of keywords) saveMoment(m.id, { kind: "keyword", ...x });
  const feedback = relevanceByTerm();

  const names = speakerNames(m.id);
  const cue = findMuteCue(segs, nowMs, mentions.map((x) => x.startMs));
  const mute = cue && { startMs: cue.start_ms, speaker: (cue.speaker && names.get(cue.speaker)) || cue.speaker, text: cue.text };
  const recent = segs
    .filter((s) => s.start_ms >= nowMs - RECENT_MS)
    .map((s) => ({ startMs: s.start_ms, speaker: (s.speaker && names.get(s.speaker)) || s.speaker, text: s.text }));
  return {
    meeting: { id: m.id, title: m.title },
    now: cache.now,
    topics: topicStatus(m.id),
    updating: cache.running,
    mentions,
    mute,
    keywords: keywords.filter((k) => !isQuiet(feedback[k.term])),
    recent,
  };
}

/** 帯を出していなくても記録が残るよう、サーバー側でも同じ間隔で回す */
export function startStripRecorder(onTick?: (s: ReturnType<typeof stripStatus>) => void) {
  setInterval(() => {
    try {
      const s = stripStatus();
      onTick?.(s);
    } catch (e) {
      console.warn(`[strip] ${e}`);
    }
  }, POLL_MS);
}

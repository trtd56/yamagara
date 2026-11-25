import { db } from "./db.js";
import { getSegments } from "./meetings.js";
import { MIC_SPEAKER } from "./speakers.js";
import { isBackchannel } from "./text.js";
import { TOKEN } from "./vocab.js";

// 呼ばれたときの「何て答えればいいんだっけ」（#72）。小さいモデルに推論させず、過去の会議での自分の発言をそのまま引用する。
// 手がかりは呼ばれた発言とその直前の相手の発言に出てくる語。カタカナ語・英字（案件名・製品名になりやすい）を重く、漢字の熟語を軽く見る
const CONTEXT_MS = 30_000;
const MAX_QUOTES = 3;
// 手がかりの重み（語の重み×珍しさ）の合計がこれ以上で、手がかりが2語以上入っている発言だけ出す（1語だけだと的外れが多い）
const MIN_SCORE = 3;
const MIN_CHARS = 12;

// どの会議にも出る漢字の熟語は手がかりにしない
const STOP = new Set(["会議", "確認", "今日", "来週", "先週", "今回", "前回", "自分", "感じ", "大丈夫", "時間", "部分", "関係", "質問", "一旦", "全然", "結構", "本当", "多分", "最近", "必要", "問題", "可能", "状況", "対応", "共有", "説明", "検討", "色々", "重要"]);

export type Cue = { term: string; weight: number };
export type Quote = { meetingId: string; title: string; startedAt: string; startMs: number; text: string; terms: string[]; heading: string | null };

/** 発言から検索の手がかりを取り出す。自分の名前は除く（呼ばれた発言には必ず入っているので） */
export function cuesOf(texts: string[], exclude: string[] = []): Cue[] {
  const cues = new Map<string, number>();
  const skip = (t: string) => exclude.some((x) => t.includes(x) || x.includes(t));
  for (const text of texts) {
    for (const [t] of text.matchAll(TOKEN)) if (!skip(t)) cues.set(t, 2);
    for (const [t] of text.matchAll(/[一-龠々]{2,}/g)) if (!STOP.has(t) && !skip(t) && !cues.has(t)) cues.set(t, 1);
  }
  return [...cues].map(([term, weight]) => ({ term, weight }));
}

/** 発言に含まれる手がかりの重みの合計 */
export function scoreText(text: string, cues: Cue[]) {
  const hit = cues.filter((c) => text.toLowerCase().includes(c.term.toLowerCase()));
  return { score: hit.reduce((n, c) => n + c.weight, 0), terms: hit.map((c) => c.term) };
}

/** 会議 meetingId の startMs で呼ばれたときに、それより前の会議での自分（マイク側）の発言から関係しそうなものを選ぶ */
export function pastQuotes(meetingId: string, startMs: number, myNames: string[]): Quote[] {
  const context = getSegments(meetingId)
    .filter((s) => s.speaker !== MIC_SPEAKER && s.start_ms <= startMs && s.start_ms >= startMs - CONTEXT_MS)
    .map((s) => s.text);
  return quotesFor(meetingId, context, myNames);
}

/** 相手の発言 context に出てくる語を手がかりに、それより前の会議での自分の発言を選ぶ（話題の再登場の印 #83 でも使う） */
export function quotesFor(meetingId: string, context: string[], myNames: string[]): Quote[] {
  const raw = cuesOf(context, myNames);
  if (!raw.length) return [];
  const rows = (
    db
      .prepare(
        `SELECT s.meeting_id, m.title, m.started_at, s.start_ms, s.text FROM transcript_segments s JOIN meetings m ON m.id = s.meeting_id
         WHERE s.meeting_id != ? AND s.speaker IN (?, '自分') AND m.started_at < (SELECT started_at FROM meetings WHERE id = ?)`,
      )
      .all(meetingId, MIC_SPEAKER, meetingId) as { meeting_id: string; title: string; started_at: string; start_ms: number; text: string }[]
  ).filter((r) => r.text.length >= MIN_CHARS && !isBackchannel(r.text));
  // どの会議でも言っている語（ユーザー・ロジックなど）は手がかりとして弱いので、自分が口にした会議の数で重みを下げる
  const byMeeting = new Map<string, string>();
  for (const r of rows) byMeeting.set(r.meeting_id, (byMeeting.get(r.meeting_id) ?? "") + "\n" + r.text.toLowerCase());
  const n = byMeeting.size;
  const cues = raw
    .map((c) => {
      const df = [...byMeeting.values()].filter((t) => t.includes(c.term.toLowerCase())).length;
      return { term: c.term, weight: df ? c.weight * Math.log((n + 1) / df) : 0 };
    })
    .filter((c) => c.weight > 0);
  const picked: (Omit<Quote, "heading"> & { score: number })[] = [];
  for (const r of rows) {
    const { score, terms } = scoreText(r.text, cues);
    if (score >= MIN_SCORE && terms.length >= 2) picked.push({ meetingId: r.meeting_id, title: r.title, startedAt: r.started_at, startMs: r.start_ms, text: r.text, terms, score });
  }
  // 点の高い順、同点なら新しい会議を上に。同じ会議からは1件まで
  picked.sort((a, b) => b.score - a.score || b.startedAt.localeCompare(a.startedAt));
  const seen = new Set<string>();
  return picked
    .filter((q) => !seen.has(q.meetingId) && seen.add(q.meetingId))
    .slice(0, MAX_QUOTES)
    .map(({ score: _, ...q }) => ({ ...q, heading: headingAt(q.meetingId, q.startMs) }));
}

/** 過去の発言が入っている話題の塊の見出し（#129。過去は会話ではなく見出しで示す） */
function headingAt(meetingId: string, startMs: number): string | null {
  const r = db
    .prepare("SELECT text FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' AND start_ms <= ? ORDER BY start_ms DESC LIMIT 1")
    .get(meetingId, startMs) as { text: string } | undefined;
  return r?.text ?? null;
}

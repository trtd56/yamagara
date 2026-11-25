import { db } from "./db.js";
import { env } from "./env.js";
import { getSegments } from "./meetings.js";
import { MIC_SPEAKER } from "./speakers.js";
import { isBackchannel } from "./text.js";
import { TOKEN } from "./vocab.js";

// 見張るキーワード（#64）。名前（MY_NAMES）と同じく文字列で照合し、出たら帯の色を変える。
// 推薦は「自分のマイク側でよく言っている語」を選ぶ（自分が口にする案件名・製品名は自分の担当である可能性が高い）
db.exec(`
CREATE TABLE IF NOT EXISTS watch_keywords (
  term        TEXT PRIMARY KEY,
  status      TEXT NOT NULL, -- watching | dismissed
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// 自分の名前（#65）。以前は .env の MY_NAMES だけだったので、表が初めてできたときに一度だけ取り込む。
// 文字起こしの読み違い（例: 山田→山中）も別の表記として並べて登録する
const hadNames = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'my_names'").get();
db.exec("CREATE TABLE IF NOT EXISTS my_names (term TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
if (!hadNames) for (const n of env.recap.myNames) db.prepare("INSERT OR IGNORE INTO my_names (term) VALUES (?)").run(n);

export const myNames = () => (db.prepare("SELECT term FROM my_names ORDER BY created_at").all() as { term: string }[]).map((r) => r.term);

export function addName(term: string) {
  term = term.trim();
  if (!term || term.length > 40 || /[\n,]/.test(term)) throw new Error("名前が不正です（1〜40文字、改行・カンマは不可）");
  db.prepare("INSERT OR IGNORE INTO my_names (term) VALUES (?)").run(term);
}

export const removeName = (term: string) => db.prepare("DELETE FROM my_names WHERE term = ?").run(term);

// 推薦する最低出現回数（その会議の自分の発言の中で）と、一度に出す件数
const SUGGEST_MIN = 2;
const SUGGEST_MAX = 5;

const validTerm = (t: string) => t.length >= 2 && t.length <= 40 && !/\n/.test(t);

export const watchedKeywords = () =>
  (db.prepare("SELECT term FROM watch_keywords WHERE status = 'watching' ORDER BY created_at").all() as { term: string }[]).map((r) => r.term);

export function setKeyword(term: string, status: "watching" | "dismissed") {
  term = term.trim();
  if (!validTerm(term)) throw new Error("キーワードが不正です（2〜40文字、改行は不可）");
  db.prepare("INSERT INTO watch_keywords (term, status) VALUES (?, ?) ON CONFLICT(term) DO UPDATE SET status = excluded.status").run(term, status);
}

export const removeKeyword = (term: string) => db.prepare("DELETE FROM watch_keywords WHERE term = ?").run(term);

/** 会議の中で、自分のマイク側で2回以上言った語を、まだ見張っても断ってもいないものから選ぶ。過去の会議でも言っている語を上にする */
export function suggestKeywords(meetingId: string) {
  const decided = new Set((db.prepare("SELECT term FROM watch_keywords").all() as { term: string }[]).map((r) => r.term));
  const count = (segs: { text: string }[]) => {
    const c = new Map<string, number>();
    for (const s of segs) {
      if (isBackchannel(s.text)) continue;
      for (const [t] of s.text.matchAll(TOKEN)) c.set(t, (c.get(t) ?? 0) + 1);
    }
    return c;
  };
  const here = count(getSegments(meetingId).filter((s) => s.speaker === MIC_SPEAKER));
  const pastMeetings = db
    .prepare("SELECT s.text FROM transcript_segments s WHERE s.meeting_id != ? AND s.speaker IN (?, '自分')")
    .all(meetingId, MIC_SPEAKER) as { text: string }[];
  const past = count(pastMeetings);
  return [...here]
    .filter(([t, n]) => n >= SUGGEST_MIN && !decided.has(t) && validTerm(t))
    .map(([term, n]) => ({ term, count: n, pastCount: past.get(term) ?? 0 }))
    .sort((a, b) => b.pastCount - a.pastCount || b.count - a.count)
    .slice(0, SUGGEST_MAX);
}

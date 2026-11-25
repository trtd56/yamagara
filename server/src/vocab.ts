import { db } from "./db.js";
import { isBackchannel } from "./text.js";

export type VocabTerm = {
  id: number;
  term: string;
  status: "pending" | "corrected" | "accepted";
  correction: string | null;
  reason: string | null;
  suggestion: string | null;
  context: string | null;
  meeting_id: string | null;
  meeting_title: string | null;
  count: number;
  created_at: string;
};

// JSON文字列の中を SQL の replace() で書き換えるので、エスケープが要る文字は扱わない
const validTerm = (t: string) => t.length > 0 && t.length <= 40 && !/["\\\n]/.test(t);

export function listVocab() {
  const rows = db
    .prepare(
      `SELECT v.*, m.title AS meeting_title FROM vocab_terms v LEFT JOIN meetings m ON m.id = v.meeting_id
       ORDER BY (v.suggestion IS NOT NULL) DESC, v.count DESC, v.id DESC`,
    )
    .all() as VocabTerm[];
  return { pending: rows.filter((r) => r.status === "pending"), decided: rows.filter((r) => r.status !== "pending") };
}

/** 書き起こしのヒント・後処理置換に使う、確認済みの語彙 */
export function activeVocab() {
  const rows = db.prepare("SELECT term, status, correction FROM vocab_terms WHERE status != 'pending'").all() as Pick<VocabTerm, "term" | "status" | "correction">[];
  return {
    words: rows.map((r) => (r.status === "corrected" ? r.correction! : r.term)),
    replacements: rows.filter((r) => r.status === "corrected").map((r) => [r.term, r.correction!] as const),
  };
}

// 誤認識が出やすいカタカナ語と、略語・型番らしい英字語（大文字2つ以上か数字を含む）だけを対象にする。
// 漢字・ひらがなは表記が多様すぎて頻度では拾えず、普通の英単語は英語での会話がそのまま入るだけでノイズになる
export const TOKEN = /[ァ-ヶー]{4,}|[A-Za-z][A-Za-z0-9]{2,}/g;
// 候補にする出現回数の上限。何度も出る語は正しく認識されている可能性が高い
const RARE_MAX = 3;
// 表記ゆれの相手とみなす側の、最低出現回数と、候補側に対する倍率
const VARIANT_MIN = 3;
const VARIANT_RATIO = 2;
// 一度に出す候補の上限
const MAX_PENDING = 60;

function editDistance(a: string, b: string) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * 全会議の文字起こしから、確認が必要そうな語を頻度で選び pending として登録し直す（LLMは使わない）。
 * 1) より多く出る語と表記が近い珍しい語（例: プロリック ← プルリク）: 表記ゆれ＝誤認識の可能性が高い。多い側を修正候補にする
 * 2) 変種が無くても、2〜RARE_MAX 回だけ出てくる珍しい語
 */
export function scanVocab() {
  const known = new Set<string>();
  for (const r of db.prepare("SELECT term, correction FROM vocab_terms WHERE status != 'pending'").all() as { term: string; correction: string | null }[]) {
    known.add(r.term);
    if (r.correction) known.add(r.correction);
  }
  type Stat = { count: number; context: string; meetingId: string };
  const stats = new Map<string, Stat>();
  const segs = db
    .prepare("SELECT s.meeting_id, s.text FROM transcript_segments s JOIN meetings m ON m.id = s.meeting_id ORDER BY m.started_at, s.start_ms")
    .all() as { meeting_id: string; text: string }[];
  for (const s of segs) {
    if (isBackchannel(s.text)) continue;
    for (const [term] of s.text.matchAll(TOKEN)) {
      if (/^[A-Za-z]/.test(term) && !(/[A-Z].*[A-Z]/.test(term) || /\d/.test(term))) continue;
      const st = stats.get(term);
      // 文脈は一番新しい用例にする（走査は古い順なので上書き）
      if (st) (st.count++, (st.context = s.text), (st.meetingId = s.meeting_id));
      else stats.set(term, { count: 1, context: s.text, meetingId: s.meeting_id });
    }
  }

  const frequent = [...stats].filter(([, st]) => st.count >= VARIANT_MIN);
  const candidates: { term: string; st: Stat; suggestion: string | null; reason: string; score: number }[] = [];
  for (const [term, st] of stats) {
    if (known.has(term) || !validTerm(term) || st.count > RARE_MAX) continue;
    let best: { term: string; count: number } | null = null;
    for (const [other, o] of frequent) {
      if (other === term || o.count < st.count * VARIANT_RATIO || Math.abs(other.length - term.length) > 2) continue;
      if (editDistance(term, other) > Math.max(1, Math.floor(Math.min(term.length, other.length) / 4))) continue;
      if (!best || o.count > best.count) best = { term: other, count: o.count };
    }
    if (best) candidates.push({ term, st, suggestion: best.term, reason: `「${best.term}」(${best.count}回) と表記が似ている`, score: 1000 + best.count });
    else if (st.count >= 2) candidates.push({ term, st, suggestion: null, reason: "出現が少ない語", score: st.count });
  }
  candidates.sort((a, b) => b.score - a.score);

  const insert = db.prepare("INSERT OR IGNORE INTO vocab_terms (term, reason, suggestion, context, meeting_id, count) VALUES (?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    db.prepare("DELETE FROM vocab_terms WHERE status = 'pending'").run();
    for (const c of candidates.slice(0, MAX_PENDING)) insert.run(c.term, c.reason, c.suggestion, c.st.context, c.st.meetingId, c.st.count);
  })();
  return candidates.length;
}

/** 既存データ（文字起こし・会議名）の表記を一括置換する */
function replaceEverywhere(from: string, to: string) {
  const targets: [string, string][] = [
    ["transcript_segments", "text"],
    ["meetings", "title"],
  ];
  // JSON内は " と \ をエスケープする必要があるので、validTerm で除外済みの前提でそのまま置換する
  db.transaction(() => {
    for (const [table, col] of targets) db.prepare(`UPDATE ${table} SET ${col} = replace(${col}, ?, ?) WHERE instr(${col}, ?) > 0`).run(from, to, from);
  })();
}

export function decide(id: number, d: { status: "accepted" } | { status: "corrected"; correction: string }) {
  const row = db.prepare("SELECT * FROM vocab_terms WHERE id = ?").get(id) as VocabTerm | undefined;
  if (!row) throw new Error("not found");
  if (d.status === "accepted") {
    db.prepare("UPDATE vocab_terms SET status = 'accepted', correction = NULL WHERE id = ?").run(id);
    return;
  }
  const correction = d.correction.trim();
  if (!validTerm(correction)) throw new Error("修正後の語が不正です（空、40文字超、引用符・改行・バックスラッシュは不可）");
  if (correction === row.term) {
    db.prepare("UPDATE vocab_terms SET status = 'accepted', correction = NULL WHERE id = ?").run(id);
    return;
  }
  db.prepare("UPDATE vocab_terms SET status = 'corrected', correction = ? WHERE id = ?").run(correction, id);
  replaceEverywhere(row.term, correction);
}

/** 手動で語彙を追加する。correction があれば「term → correction」の修正として登録する */
export function addVocab(term: string, correction?: string) {
  term = term.trim();
  if (!validTerm(term)) throw new Error("語が不正です");
  db.prepare("INSERT OR IGNORE INTO vocab_terms (term, count) VALUES (?, 0)").run(term);
  const row = db.prepare("SELECT id FROM vocab_terms WHERE term = ?").get(term) as { id: number };
  decide(row.id, correction?.trim() ? { status: "corrected", correction } : { status: "accepted" });
  return row.id;
}

export const removeVocab = (id: number) => void db.prepare("DELETE FROM vocab_terms WHERE id = ?").run(id);

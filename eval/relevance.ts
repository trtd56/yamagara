// 「関わり度」と「自分のToDoになりそう」の判定方式の比べ（#91）。
// 使い方:
//   pnpm eval:relevance export <正解のディレクトリ> <会議ID...>   … 話題の塊に分けて <会議ID>.chunks.txt を書き出す（手で正解を付ける用）
//   pnpm eval:relevance score  <正解のディレクトリ>               … labels.json の正解と各方式を比べる
// labels.json: {"names":["山田"],"chunks":[{"meeting":"<ID>","idx":0,"involve":0|1|2,"todo":0|1,"why":"..."}]}
//   involve 0=関係ない 1=聞いておけばよい 2=自分が関わる（印を付けたい）／todo 1=自分のToDoになりそう
// 正解と書き出しには会議の中身が入るので、リポジトリの外か eval/gold/ （Git対象外）に置く。
// DBは読み取り専用で開く（DATA_DIR、既定は data）。Gemma 4 E2B は手元の llama-server（LLM_BASE_URL、既定 http://127.0.0.1:8788/v1）で呼ぶ
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { embed } from "../server/src/embed.js";
import { REQUEST_RE as TODO_RE } from "../server/src/text.js";
import { cosine, pickBoundaries, positions, SHORT_WINDOW_MS, tailBoundary, type Utterance, WINDOW_MS, windowText } from "../server/src/topicSegment.js";

const dataDir = process.env.DATA_DIR || "data";
const db = new Database(path.join(dataDir, "yamagara.db"), { readonly: true, fileMustExist: true });
type Seg = { id: number; start_ms: number; speaker: string | null; text: string };
const segsOf = (id: string) => db.prepare("SELECT id, start_ms, speaker, text FROM transcript_segments WHERE meeting_id = ? ORDER BY start_ms").all(id) as Seg[];
const isMe = (s: string | null) => s === "自分" || s === "話者A";

/** 会議を話題の塊に分ける（会議の後の一括判定と同じ手順, #88） */
async function chunksOf(id: string) {
  const segs = segsOf(id);
  const rows: Utterance[] = segs.map((s) => ({ startMs: s.start_ms, text: s.text }));
  const endMs = rows.at(-1)!.startMs;
  const T = positions(endMs - 1);
  const sim = async (w: number) => {
    const a = await embed(T.map((t) => windowText(rows, t - w, t)));
    const b = await embed(T.map((t) => windowText(rows, t, t + w)));
    return T.map((_, i) => cosine(a[i], b[i]));
  };
  const bounds = tailBoundary(pickBoundaries(T, await sim(WINDOW_MS), endMs), T, await sim(SHORT_WINDOW_MS), endMs);
  const edges = [0, ...bounds, Infinity];
  return edges.slice(0, -1).map((a, i) => segs.filter((s) => s.start_ms >= a && s.start_ms < edges[i + 1]));
}

const mmss = (ms: number) => `${String(Math.floor(ms / 60000)).padStart(2, "0")}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
const [mode, dir, ...ids] = process.argv.slice(2);
if (!dir) throw new Error("正解のディレクトリを指定してください");
fs.mkdirSync(dir, { recursive: true });

if (mode === "export") {
  for (const id of ids) {
    const chunks = await chunksOf(id);
    const out = chunks.map((c, i) => [`## ${i} [${mmss(c[0].start_ms)}-${mmss(c.at(-1)!.start_ms)}]`, ...c.map((s) => `${isMe(s.speaker) ? "★" : " "} ${s.text}`)].join("\n"));
    fs.writeFileSync(path.join(dir, `${id}.chunks.txt`), out.join("\n\n") + "\n");
    console.log(id, chunks.length, "塊");
  }
  process.exit(0);
}
if (mode !== "score") throw new Error("export か score を指定してください");

// ---- 比べる ----
type Label = { meeting: string; idx: number; involve: number; todo: number; why?: string };
const gold = JSON.parse(fs.readFileSync(path.join(dir, "labels.json"), "utf8")) as { names: string[]; keywords?: string[]; chunks: Label[] };
const names = gold.names;
const keywords = gold.keywords ?? [];
const meetingIds = [...new Set(gold.chunks.map((c) => c.meeting))];
const startedAt = (id: string) => (db.prepare("SELECT started_at FROM meetings WHERE id = ?").get(id) as { started_at: string }).started_at;

// 自分の過去の発言（その会議より前の会議のマイク側、12文字以上）。5発言ずつまとめて埋め込む
async function pastSelf(id: string) {
  const rows = db
    .prepare(
      `SELECT s.meeting_id, s.text FROM transcript_segments s JOIN meetings m ON m.id = s.meeting_id
       WHERE s.speaker IN ('自分','話者A') AND m.started_at < ? AND length(s.text) >= 12 ORDER BY m.started_at DESC, s.start_ms LIMIT 1500`,
    )
    .all(startedAt(id)) as { meeting_id: string; text: string }[];
  const groups: string[] = [];
  for (let i = 0; i < rows.length; i += 5) groups.push(rows.slice(i, i + 5).map((r) => r.text).join(""));
  return groups.length ? embed(groups) : [];
}

const nameRe = new RegExp(names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));

type Row = Label & { mentions: number; kw: number; selfShare: number; selfN: number; embPast: number; nameTodo: number; todoRe: number; llmInvolve?: number; llmTodo?: number };
const rows: Row[] = [];
const useLlm = process.env.NO_LLM !== "1";
const baseURL = process.env.LLM_BASE_URL || "http://127.0.0.1:8788/v1";
const model = process.env.LLM_MODEL || "gemma-4-e2b";

async function llm(text: string) {
  const prompt = `あなたは会議の聞き手（${names[0]}さん）の代わりに書き起こしを見張る係です。次の話題の書き起こし（★は${names[0]}さん本人の発言。他の人の名前は分からない。音声認識の誤りを含む）を読み、2つに答えてください。
involve: この話題に${names[0]}さんが関わるか（0=関係ない、1=聞いておけばよい、2=本人が関わる・意見や対応を求められている）
todo: この話題の中で${names[0]}さんが何かをやることになった・頼まれた（自分のToDoになりそう）なら1、そうでなければ0
JSONだけで答える: {"involve":数値,"todo":数値}

${text.slice(0, 3000)}`;
  const res = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer no-key" },
    body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0, response_format: { type: "json_object" }, chat_template_kwargs: { enable_thinking: false } }),
  });
  const j = (await res.json()) as { choices: { message: { content: string } }[] };
  const m = j.choices[0].message.content.match(/\{[\s\S]*\}/);
  const o = m ? JSON.parse(m[0]) : {};
  return { involve: Number(o.involve ?? 0), todo: Number(o.todo ?? 0) };
}

for (const id of meetingIds) {
  const chunks = await chunksOf(id);
  const past = await pastSelf(id);
  for (const label of gold.chunks.filter((c) => c.meeting === id)) {
    const c = chunks[label.idx];
    const text = c.map((s) => s.text).join("");
    const mentionSegs = c.filter((s) => nameRe.test(s.text));
    const self = c.filter((s) => isMe(s.speaker) && s.text.length >= 6);
    // 埋め込み：塊を1500文字ずつに分け、過去の自分の発言との近さの上位5件の平均の最大
    let embPast = 0;
    if (past.length) {
      const parts: string[] = [];
      for (let i = 0; i < text.length; i += 1500) parts.push(text.slice(i, i + 1500));
      for (const v of await embed(parts)) {
        const top = past.map((p) => cosine(v, p)).sort((a, b) => b - a).slice(0, 5);
        embPast = Math.max(embPast, top.reduce((s, x) => s + x, 0) / top.length);
      }
    }
    // 名前＋依頼：名前が出た発言かその次の2発言に依頼の言い回しがある
    const idxs = c.map((s, i) => (nameRe.test(s.text) ? i : -1)).filter((i) => i >= 0);
    const nameTodo = idxs.some((i) => c.slice(i, i + 3).some((s) => !isMe(s.speaker) && TODO_RE.test(s.text))) ? 1 : 0;
    const r: Row = {
      ...label,
      mentions: mentionSegs.length,
      kw: keywords.filter((k) => text.includes(k)).length,
      selfShare: c.length ? self.length / c.length : 0,
      selfN: self.length,
      embPast,
      nameTodo,
      todoRe: c.some((s) => !isMe(s.speaker) && TODO_RE.test(s.text)) ? 1 : 0,
    };
    if (useLlm) {
      const o = await llm(c.map((s) => `${isMe(s.speaker) ? "★" : ""}${s.text}`).join("\n"));
      r.llmInvolve = o.involve;
      r.llmTodo = o.todo;
    }
    rows.push(r);
  }
}

// 二値で比べる：関わり度は「2（印を付けたい）」を正、ToDoは1を正
const prf = (pred: boolean[], truth: boolean[]) => {
  const tp = pred.filter((p, i) => p && truth[i]).length;
  const fp = pred.filter((p, i) => p && !truth[i]).length;
  const fn = pred.filter((p, i) => !p && truth[i]).length;
  const P = tp + fp ? tp / (tp + fp) : 0, R = tp + fn ? tp / (tp + fn) : 0;
  return { 当たり: tp, 誤検知: fp, 見逃し: fn, 適合率: P.toFixed(2), 再現率: R.toFixed(2), F1: (P + R ? (2 * P * R) / (P + R) : 0).toFixed(2) };
};
// 順位の良さ（AUC）。しきい値に依らない比べ
const auc = (score: number[], truth: boolean[]) => {
  let n = 0, s = 0;
  score.forEach((a, i) => score.forEach((b, j) => truth[i] && !truth[j] && (n++, (s += a > b ? 1 : a === b ? 0.5 : 0))));
  return n ? (s / n).toFixed(2) : "-";
};
const inv = rows.map((r) => r.involve >= 2);
const med = (x: number[]) => [...x].sort((a, b) => a - b)[Math.floor(x.length / 2)];
const embThr = Number(process.env.EMB_THR ?? med(rows.map((r) => r.embPast)));
const combo = (r: Row) => r.mentions + r.kw + (r.selfShare >= 0.15 ? 1 : 0) + (r.embPast >= embThr ? 1 : 0);
console.log(`塊 ${rows.length} 件（関わる=2: ${inv.filter(Boolean).length}、ToDo: ${rows.filter((r) => r.todo).length}）、埋め込みのしきい値 ${embThr.toFixed(3)}`);
console.log("\n関わり度（正解=2）");
console.table({
  "印の数（名前+キーワード）≥1": { ...prf(rows.map((r) => r.mentions + r.kw >= 1), inv), AUC: auc(rows.map((r) => r.mentions + r.kw), inv) },
  "自分の発言の割合 ≥0.15": { ...prf(rows.map((r) => r.selfShare >= 0.15), inv), AUC: auc(rows.map((r) => r.selfShare), inv) },
  "過去の自分の発言との近さ ≥しきい値": { ...prf(rows.map((r) => r.embPast >= embThr), inv), AUC: auc(rows.map((r) => r.embPast), inv) },
  "組み合わせ（印+発言+近さ）≥2": { ...prf(rows.map((r) => combo(r) >= 2), inv), AUC: auc(rows.map(combo), inv) },
  ...(useLlm ? { "gemma4:e2b =2": { ...prf(rows.map((r) => r.llmInvolve! >= 2), inv), AUC: auc(rows.map((r) => r.llmInvolve!), inv) } } : {}),
});
const todo = rows.map((r) => r.todo === 1);
console.log("\nToDo（正解=1）");
console.table({
  "名前＋依頼の言い回し": prf(rows.map((r) => r.nameTodo === 1), todo),
  "依頼の言い回しだけ": prf(rows.map((r) => r.todoRe === 1), todo),
  ...(useLlm
    ? {
        "gemma4:e2b": prf(rows.map((r) => r.llmTodo === 1), todo),
        "gemma4:e2b かつ 名前が出た": prf(rows.map((r) => r.llmTodo === 1 && r.mentions > 0), todo),
        "gemma4:e2b かつ (名前 or 自分の発言≥0.15)": prf(rows.map((r) => r.llmTodo === 1 && (r.mentions > 0 || r.selfShare >= 0.15)), todo),
      }
    : {}),
});
// 一件ずつの値（会議の中身は出さない）
fs.writeFileSync(path.join(dir, "scores.json"), JSON.stringify(rows.map(({ why: _, ...r }) => r), null, 1));

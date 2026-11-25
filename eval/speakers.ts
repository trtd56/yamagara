// 話者分離の評価（#162）。会議の音声は残らないので、voice_spans に残した区間ごとの声の特徴（256次元）を
// しきい値・話者数の上限・短い区間の扱いを変えてまとめ直し、推定した話者数と実際の人数の差を見る。
// 使い方:
//   pnpm eval:speakers --init            正解表の雛形 eval/gold/speakers.csv を作る（既にあれば作らない）
//   pnpm eval:speakers [正解表のパス]     しきい値などを振って、話者数の差を出す
// 正解表の列: meeting_id,date,title,now_them,now_mic,actual_them,actual_mic
//   actual_them = 相手側（システム音声）で話した人数、actual_mic = マイクで話した人数（1人で使ったなら1）。空欄の会議は飛ばす
// まとめ直しは FluidAudio の AHC を真似た近似（L2 正規化した特徴の重心連結・ユークリッド距離）。VBx の段は無いので、
// 絶対値ではなく、今の推定（now_*）との比較と、値を振ったときの傾きを見る
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const DB_PATH = process.env.YAMAGARA_DB ?? path.resolve("data/yamagara.db");
const GOLD = path.resolve("eval/gold/speakers.csv");

type Span = { speaker: string; dur: number; emb: Float32Array };
const db = new Database(DB_PATH, { readonly: true });

function loadSpans(meetingId: string, channel: string): Span[] {
  const rows = db
    .prepare("SELECT speaker, start_ms, end_ms, embedding FROM voice_spans WHERE meeting_id = ? AND channel = ? ORDER BY start_ms")
    .all(meetingId, channel) as { speaker: string; start_ms: number; end_ms: number; embedding: Buffer }[];
  return rows.map((r) => {
    const f = new Float32Array(r.embedding.buffer.slice(r.embedding.byteOffset, r.embedding.byteOffset + r.embedding.byteLength));
    return { speaker: r.speaker, dur: (r.end_ms - r.start_ms) / 1000, emb: normalize(f) };
  });
}

function normalize(v: Float32Array) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

function dist(a: Float32Array, b: Float32Array) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i]! - b[i]!) ** 2;
  return Math.sqrt(s);
}

type Params = { threshold: number; maxSpeakers: number | null; minDur: number };

/**
 * 重心連結の AHC で、まとめた順の距離を返す。minDur 未満の区間はまとめに使わない（話者数には数えず、実運用では近い話者に寄せる）。
 * 距離の行列を Lance-Williams の式で更新する（重心連結は二乗距離で厳密）
 */
function mergeHeights(spans: Span[], minDur: number): { n: number; heights: number[] } {
  const long = spans.filter((s) => s.dur >= minDur);
  const base = long.length ? long : spans;
  const n = base.length;
  const d2 = Array.from({ length: n }, (_, i) => new Float64Array(n));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) d2[i]![j] = d2[j]![i] = dist(base[i]!.emb, base[j]!.emb) ** 2;
  const size = new Array(n).fill(1);
  const alive = new Array(n).fill(true);
  const heights: number[] = [];
  for (let step = 0; step < n - 1; step++) {
    let bi = -1, bj = -1, bd = Infinity;
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      const row = d2[i]!;
      for (let j = i + 1; j < n; j++) if (alive[j] && row[j]! < bd) (bd = row[j]!), (bi = i), (bj = j);
    }
    heights.push(Math.sqrt(Math.max(0, bd)));
    const ni = size[bi], nj = size[bj], nn = ni + nj;
    for (let k = 0; k < n; k++) {
      if (!alive[k] || k === bi || k === bj) continue;
      const v = (ni * d2[bi]![k]! + nj * d2[bj]![k]!) / nn - (ni * nj * bd) / (nn * nn);
      d2[bi]![k] = d2[k]![bi] = v;
    }
    size[bi] = nn;
    alive[bj] = false;
  }
  return { n, heights };
}

/** まとめた順の距離から、しきい値と上限で止めたときの話者数を出す */
function countAt(t: { n: number; heights: number[] }, p: Params) {
  let k = t.n;
  for (const h of t.heights) {
    if (h > p.threshold && !(p.maxSpeakers !== null && k > p.maxSpeakers)) break;
    k--;
  }
  return k;
}

type Row = { meeting_id: string; date: string; title: string; now_them: number; now_mic: number; actual_them: number | null; actual_mic: number | null };

function nowCount(meetingId: string, channel: string) {
  return (db.prepare("SELECT COUNT(DISTINCT speaker) n FROM voice_spans WHERE meeting_id = ? AND channel = ?").get(meetingId, channel) as { n: number }).n;
}

function csvCell(s: string) {
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") row.push(cell), (cell = "");
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell), out.push(row), (row = []), (cell = "");
    } else cell += ch;
  }
  if (cell || row.length) row.push(cell), out.push(row);
  return out.filter((r) => r.some((c) => c.trim()));
}

function init() {
  if (fs.existsSync(GOLD)) return console.log(`既にあります: ${GOLD}`);
  const ms = db
    .prepare("SELECT DISTINCT m.id, m.started_at, m.title FROM meetings m JOIN voice_spans v ON v.meeting_id = m.id ORDER BY m.started_at")
    .all() as { id: string; started_at: string; title: string }[];
  const lines = ["meeting_id,date,title,now_them,now_mic,actual_them,actual_mic"];
  for (const m of ms) lines.push([m.id, m.started_at.slice(0, 10), csvCell(m.title), nowCount(m.id, "them"), nowCount(m.id, "mic"), "", ""].join(","));
  fs.mkdirSync(path.dirname(GOLD), { recursive: true });
  fs.writeFileSync(GOLD, lines.join("\n") + "\n");
  console.log(`作りました（${ms.length}会議）: ${GOLD}`);
}

function loadGold(file: string): Row[] {
  const [head, ...rows] = parseCsv(fs.readFileSync(file, "utf8"));
  const ix = (k: string) => head!.indexOf(k);
  const num = (s: string | undefined) => (s && s.trim() !== "" ? Number(s) : null);
  return rows.map((r) => ({
    meeting_id: r[ix("meeting_id")]!,
    date: r[ix("date")]!,
    title: r[ix("title")]!,
    now_them: Number(r[ix("now_them")]),
    now_mic: Number(r[ix("now_mic")]),
    actual_them: num(r[ix("actual_them")]),
    actual_mic: num(r[ix("actual_mic")]),
  }));
}

function score(pairs: [number, number][]) {
  if (!pairs.length) return { mae: NaN, bias: NaN, exact: NaN };
  const d = pairs.map(([p, a]) => p - a);
  return {
    mae: d.reduce((s, x) => s + Math.abs(x), 0) / d.length,
    bias: d.reduce((s, x) => s + x, 0) / d.length,
    exact: d.filter((x) => x === 0).length / d.length,
  };
}

const fmt = (s: ReturnType<typeof score>) => `MAE ${s.mae.toFixed(2)}  偏り ${s.bias >= 0 ? "+" : ""}${s.bias.toFixed(2)}  一致 ${(s.exact * 100).toFixed(0)}%`;

function run(file: string) {
  const gold = loadGold(file);
  for (const channel of ["them", "mic"] as const) {
    const key = channel === "them" ? "actual_them" : "actual_mic";
    const rows = gold.filter((g) => g[key] !== null);
    console.log(`\n== ${channel === "them" ? "相手側（システム音声）" : "マイク側"}: 正解のある会議 ${rows.length} ==`);
    if (!rows.length) continue;
    const minDurs = [1.0, 1.5, 2.0, 2.5, 3.0];
    const trees = new Map(rows.map((r) => {
      const sp = loadSpans(r.meeting_id, channel);
      return [r.meeting_id, new Map(minDurs.map((m) => [m, mergeHeights(sp, m)]))];
    }));
    console.log(`今の推定（FluidAudio 既定）: ${fmt(score(rows.map((r) => [channel === "them" ? r.now_them : r.now_mic, r[key]!])))}`);
    const results: { p: Params; s: ReturnType<typeof score> }[] = [];
    for (const threshold of [0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95, 1.0, 1.1])
      for (const maxSpeakers of channel === "them" ? [null, 4, 5, 6] : [null, 1, 2])
        for (const minDur of minDurs) {
          const p = { threshold, maxSpeakers, minDur };
          results.push({ p, s: score(rows.map((r) => [countAt(trees.get(r.meeting_id)!.get(minDur)!, p), r[key]!])) });
        }
    // 1件抜き: 残りで一番よい設定を選び、抜いた1件で測る（件数が少ないので過学習を見る）
    const fit = (rs: Row[]) => results.map(({ p }) => ({ p, s: score(rs.map((r) => [countAt(trees.get(r.meeting_id)!.get(p.minDur)!, p), r[key]!])) }))
      .sort((a, b) => a.s.mae - b.s.mae || Math.abs(a.s.bias) - Math.abs(b.s.bias))[0]!.p;
    const loo = rows.reduce((e, h) => { const p = fit(rows.filter((r) => r !== h)); return e + Math.abs(countAt(trees.get(h.meeting_id)!.get(p.minDur)!, p) - h[key]!); }, 0) / rows.length;
    console.log(`1件抜きの MAE: ${loo.toFixed(2)}`);
    results.sort((a, b) => a.s.mae - b.s.mae || Math.abs(a.s.bias) - Math.abs(b.s.bias));
    for (const { p, s } of results.slice(0, 12))
      console.log(`threshold ${p.threshold.toFixed(2)}  上限 ${p.maxSpeakers ?? "なし"}  短い区間 <${p.minDur}s  → ${fmt(s)}`);
  }
}

const arg = process.argv[2];
if (arg === "--init") init();
else run(arg ? path.resolve(arg) : GOLD);

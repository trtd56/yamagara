// 話題の区切り（#88）。埋め込みの近さが急に下がった所を区切りにする（TextTiling の考え方）。
// 設定は手で区切りを付けた5件の会議で選んだ（F1 0.83、会議中に20秒ごとに判定し直しても 0.82）。

/** 区切りの候補を置く間隔 */
export const STEP_MS = 20_000;
/** 区切りの前後で比べる窓の長さ */
export const WINDOW_MS = 180_000;
/** 会議の終わりで見直すときの短い窓 */
export const SHORT_WINDOW_MS = 60_000;
/** 塊の最短の長さ */
export const MIN_LEN_MS = 120_000;
/** 区切りから確定までの時間。これより前の区切りは、新しい発話が入っても動かさない */
export const FREEZE_MS = 300_000;
const SMOOTH = 5;
const DEPTH_K = 0;
const DEPTH_REACH = 15; // 前後この数の位置までの山を見る（20秒×15 = 5分）
const TAIL_Z = -1.0;
const MAX_WINDOW_CHARS = 1500;

export type Utterance = { startMs: number; text: string };

/** a 以上 b 未満に始まった発話をつないだ文章（埋め込みの入力） */
export function windowText(rows: Utterance[], a: number, b: number) {
  const t = rows.filter((r) => r.startMs >= a && r.startMs < b).map((r) => r.text).join("");
  return (t || "。").slice(0, MAX_WINDOW_CHARS);
}

/** 区切りの候補の位置（STEP_MS 刻みで lastMs まで）。会議中は後ろの窓がそろう nowMs - WINDOW_MS までを渡す */
export function positions(lastMs: number) {
  const out: number[] = [];
  for (let t = STEP_MS; t <= lastMs; t += STEP_MS) out.push(t);
  return out;
}

export const cosine = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) (d += a[i] * b[i], na += a[i] * a[i], nb += b[i] * b[i]);
  return d / Math.sqrt(na * nb);
};

const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
const std = (x: number[]) => {
  const m = mean(x);
  return Math.sqrt(mean(x.map((v) => (v - m) ** 2)));
};

/** 端は端の値で埋めて移動平均を取る（numpy の convolve(pad(edge), valid) と同じ） */
function smooth(s: number[], n: number) {
  if (n <= 1) return s;
  const h = Math.floor(n / 2);
  const p = [...Array(h).fill(s[0]), ...s, ...Array(h).fill(s.at(-1))];
  return s.map((_, i) => mean(p.slice(i, i + n)));
}

/**
 * 近さの曲線から区切りを選ぶ。各位置の「深さ」（前後の山からどれだけ落ち込んでいるか）が
 * 平均＋K×標準偏差を超える極大を、深い順に、互いに MIN_LEN 以上離して取る。endMs の直前1分は区切らない
 */
export function pickBoundaries(T: number[], sims: number[], endMs: number): number[] {
  const n = sims.length;
  if (n < 3) return [];
  const s = smooth(sims, SMOOTH);
  const dep = s.map((v, i) => Math.max(...s.slice(Math.max(0, i - DEPTH_REACH), i + 1)) + Math.max(...s.slice(i, i + DEPTH_REACH + 1)) - 2 * v);
  const thr = mean(dep) + DEPTH_K * std(dep);
  const local = [];
  for (let i = 1; i < n - 1; i++) if (dep[i] >= dep[i - 1] && dep[i] >= dep[i + 1] && dep[i] > thr) local.push(i);
  const out: number[] = [];
  for (const i of local.sort((a, b) => dep[b] - dep[a])) {
    if (T[i] >= MIN_LEN_MS && endMs - T[i] >= 60_000 && out.every((x) => Math.abs(T[i] - x) >= MIN_LEN_MS)) out.push(T[i]);
  }
  return out.sort((a, b) => a - b);
}

/**
 * 会議の終わり：後ろの窓がそろわない最後の WINDOW_MS は、短い窓の曲線で一番落ち込んだ所が
 * 十分に低ければ区切りに足す（締めの挨拶などを拾う）
 */
export function tailBoundary(boundaries: number[], shortT: number[], shortSims: number[], endMs: number): number[] {
  if (shortSims.length < 3) return boundaries;
  const m = mean(shortSims), sd = std(shortSims) || 1;
  let best = -1;
  shortT.forEach((t, i) => {
    if (t > endMs - WINDOW_MS && t <= endMs - 20_000 && (best < 0 || shortSims[i] < shortSims[best])) best = i;
  });
  if (best < 0 || (shortSims[best] - m) / sd >= TAIL_Z) return boundaries;
  const t = shortT[best];
  return boundaries.every((x) => Math.abs(t - x) >= 90_000) ? [...boundaries, t].sort((a, b) => a - b) : boundaries;
}

/**
 * 会議中の判定を1回進める。frozen は確定済みの区切り（動かさない）。
 * 新しく選んだ区切りのうち、nowMs - FREEZE_MS より前のものを確定に足し、残りを仮の区切りとして返す
 */
export function advance(frozen: number[], picked: number[], nowMs: number) {
  const cut = nowMs - FREEZE_MS;
  const nextFrozen = [...frozen];
  for (const x of picked) {
    if (x <= cut && !nextFrozen.includes(x) && nextFrozen.every((f) => Math.abs(x - f) >= MIN_LEN_MS)) nextFrozen.push(x);
  }
  nextFrozen.sort((a, b) => a - b);
  const provisional = picked.filter((x) => x > cut && nextFrozen.every((f) => Math.abs(x - f) >= MIN_LEN_MS));
  return { frozen: nextFrozen, provisional };
}

/** 会議の終わり：確定していない範囲を、終わりの見直しつきの一括判定で埋める */
export function finalBoundaries(frozen: number[], all: number[]) {
  const last = frozen.at(-1) ?? 0;
  return [...frozen, ...all.filter((x) => x > last + 60_000 && frozen.every((f) => Math.abs(x - f) >= MIN_LEN_MS))].sort((a, b) => a - b);
}

/**
 * 隣り合う塊をつなぐ近さ（#108）。前の塊の終わりと次の塊の始まりの埋め込みがこれ以上近ければ、同じ話題とみなす。
 * 正解付きの5件の会議で、これを超える区切りはすべて外れ（3件）、当たりは0件だった
 */
export const MERGE_SIM = 0.905;

/** 塊の頭 starts（先頭は0）のうち、前の塊との近さ sims[i]（starts[i] の前後）が MERGE_SIM を超えるものを除く */
export function mergeStarts(starts: number[], sims: number[]) {
  return starts.filter((_, i) => i === 0 || !(sims[i] > MERGE_SIM));
}

/** 見出しの似かた（文字の2-gramのDice係数）。似た見出しが続いたら付け直すのに使う（#108） */
export const HEADING_SIM = 0.4;
export function headingSimilarity(a: string, b: string) {
  const grams = (s: string) => {
    const t = s.replace(/[\s、。「」・]/g, "");
    const g = new Set<string>();
    for (let i = 0; i < t.length - 1; i++) g.add(t.slice(i, i + 2));
    return g;
  };
  const x = grams(a), y = grams(b);
  if (!x.size || !y.size) return 0;
  let n = 0;
  for (const g of x) if (y.has(g)) n++;
  return (2 * n) / (x.size + y.size);
}

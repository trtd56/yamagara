// 話題の区切り（#88）の評価。手で付けた正解の区切りと比べ、会議の後の一括判定と会議中の判定の F1 を出す。
// 使い方: pnpm eval:topics <正解のディレクトリ>
// 正解は <会議ID>.gold.json（{"segments":[{"start_segment_id":数値, ...}]}、先頭は会議の頭）。書き起こしはDBから読む。
// 正解には会議の中身が入るので、リポジトリの外に置く
import fs from "node:fs";
import path from "node:path";
import { embed } from "../server/src/embed.js";
import { getSegments } from "../server/src/meetings.js";
import {
  advance,
  cosine,
  finalBoundaries,
  pickBoundaries,
  positions,
  SHORT_WINDOW_MS,
  STEP_MS,
  tailBoundary,
  type Utterance,
  WINDOW_MS,
  windowText,
} from "../server/src/topicSegment.js";

const TOL_MS = 60_000; // 正解と前後1分以内なら当たり

async function similarity(rows: Utterance[], T: number[], windowMs: number) {
  const a = await embed(T.map((t) => windowText(rows, t - windowMs, t)));
  const b = await embed(T.map((t) => windowText(rows, t, t + windowMs)));
  return T.map((_, i) => cosine(a[i], b[i]));
}

function score(pred: number[], gold: number[]) {
  const near = (x: number, ys: number[]) => ys.some((y) => Math.abs(x - y) <= TOL_MS);
  const p = pred.length ? pred.filter((x) => near(x, gold)).length / pred.length : 0;
  const r = gold.length ? gold.filter((g) => near(g, pred)).length / gold.length : 0;
  return { p, r, f1: p + r ? (2 * p * r) / (p + r) : 0 };
}

const dir = process.argv[2];
if (!dir) throw new Error("正解のディレクトリを指定してください");
// 秒単位に丸める（Python 版の評価と同じ）。正解と区切りの両方を丸めないと、ちょうど1分の差が当たり外れで揺れる
const sec = (ms: number) => Math.floor(ms / 1000) * 1000;
const results: { id: string; offline: number; live: number; flicker: number; gold: number; pred: number }[] = [];
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".gold.json")).sort()) {
  const id = file.replace(".gold.json", "");
  const segs = getSegments(id);
  // 正解が一部の範囲だけ（録音の後半を除いたなど）のときは、その範囲の書き起こしだけを使う
  const lastStart = fs.existsSync(path.join(dir, `${id}.txt`))
    ? Math.max(...fs.readFileSync(path.join(dir, `${id}.txt`), "utf8").trim().split("\n").map((l) => Number(l.split(" ")[0])))
    : Infinity;
  const rows: Utterance[] = segs.filter((s) => s.id <= lastStart).map((s) => ({ startMs: s.start_ms, text: s.text }));
  const byId = new Map(segs.map((s) => [s.id, s.start_ms]));
  const gold = (JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")).segments as { start_segment_id: number }[])
    .slice(1)
    .map((s) => sec(byId.get(s.start_segment_id)!));
  const rs = rows.map((r) => ({ ...r, startMs: sec(r.startMs) }));
  const endMs = rs.at(-1)!.startMs;

  // 会議の後の一括判定
  const T = positions(endMs - 1);
  const sims = await similarity(rs, T, WINDOW_MS);
  const offline = tailBoundary(pickBoundaries(T, sims, endMs), T, await similarity(rs, T, SHORT_WINDOW_MS), endMs);

  // 会議中：20秒ごとに、その時点までの発話で判定し直す
  let frozen: number[] = [];
  let prev: number[] = [];
  let flicker = 0;
  for (let now = WINDOW_MS + 60_000; now < endMs + STEP_MS; now += STEP_MS) {
    const upto = T.filter((t) => t <= now - WINDOW_MS);
    if (upto.length < 10) continue;
    const next = advance(frozen, pickBoundaries(upto, sims.slice(0, upto.length), now - WINDOW_MS + 60_000), now);
    flicker += prev.filter((x) => [...next.provisional, ...next.frozen].every((y) => Math.abs(x - y) > 40_000)).length;
    frozen = next.frozen;
    prev = next.provisional;
  }
  const live = finalBoundaries(frozen, offline);

  results.push({ id: id.slice(0, 8), offline: score(offline, gold).f1, live: score(live, gold).f1, flicker, gold: gold.length, pred: live.length });
}
console.table(results.map((r) => ({ ...r, offline: r.offline.toFixed(2), live: r.live.toFixed(2) })));
const avg = (k: "offline" | "live") => (results.reduce((s, r) => s + r[k], 0) / results.length).toFixed(2);
console.log(`平均F1 一括 ${avg("offline")} / 会議中 ${avg("live")}`);

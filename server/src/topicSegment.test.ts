import assert from "node:assert/strict";
import { test } from "node:test";
import { advance, finalBoundaries, FREEZE_MS, HEADING_SIM, headingSimilarity, mergeStarts, MIN_LEN_MS, pickBoundaries, positions, STEP_MS, tailBoundary, windowText } from "./topicSegment.js";

// 0〜20分の会議で、8分と14分に話題が変わる曲線（谷が区切り）
const T = positions(20 * 60_000 - 1);
const valley = (t: number, at: number) => Math.max(0, 1 - Math.abs(t - at) / 90_000) * 0.4;
const sims = T.map((t) => 0.9 - valley(t, 8 * 60_000) - valley(t, 14 * 60_000) + ((t / STEP_MS) % 3) * 0.002);

test("近さの谷を区切りにする", () => {
  assert.deepEqual(pickBoundaries(T, sims, 20 * 60_000), [8 * 60_000, 14 * 60_000]);
});

test("平らな曲線では区切らない", () => {
  assert.deepEqual(pickBoundaries(T, T.map(() => 0.9), 20 * 60_000), []);
});

test("区切りどうしは MIN_LEN 以上離す", () => {
  const two = T.map((t) => 0.9 - valley(t, 8 * 60_000) - valley(t, 9 * 60_000));
  const p = pickBoundaries(T, two, 20 * 60_000);
  for (let i = 1; i < p.length; i++) assert.ok(p[i] - p[i - 1] >= MIN_LEN_MS);
});

test("確定は FREEZE_MS より前の区切りだけ、確定した区切りは動かさない", () => {
  const now = 8 * 60_000 + FREEZE_MS + 30_000;
  const a = advance([], [8 * 60_000, 14 * 60_000], now);
  assert.deepEqual(a.frozen, [8 * 60_000]);
  assert.deepEqual(a.provisional, [14 * 60_000]);
  // 次の判定で8分の区切りが選ばれなくても、確定済みなので残る
  const b = advance(a.frozen, [14 * 60_000], now + STEP_MS);
  assert.deepEqual(b.frozen, [8 * 60_000]);
});

test("会議の終わりは確定済みの後ろだけを一括判定で埋める", () => {
  assert.deepEqual(finalBoundaries([8 * 60_000], [7 * 60_000, 14 * 60_000]), [8 * 60_000, 14 * 60_000]);
});

test("締めの落ち込みを最後の窓から拾う", () => {
  const end = 20 * 60_000;
  const short = T.map((t) => (t === end - 60_000 ? 0.2 : 0.8 + ((t / STEP_MS) % 2) * 0.01));
  assert.deepEqual(tailBoundary([8 * 60_000], T, short, end), [8 * 60_000, end - 60_000]);
});

test("窓の文章は区間の発話をつなぐ", () => {
  const rows = [{ startMs: 0, text: "あ" }, { startMs: 10_000, text: "い" }, { startMs: 30_000, text: "う" }];
  assert.equal(windowText(rows, 0, 20_000), "あい");
  assert.equal(windowText(rows, 40_000, 60_000), "。");
});

test("mergeStarts: 前の塊と近すぎる頭だけ除く（先頭は残す）", () => {
  assert.deepEqual(mergeStarts([0, 100, 200, 300], [0.99, 0.95, 0.8, 0.906]), [0, 200]);
});

test("headingSimilarity: 言い回しが重なる見出しほど高い", () => {
  assert.ok(headingSimilarity("リサーチリポジトリの運用方法", "サンドボックスリポジトリの運用方法") >= HEADING_SIM);
  assert.ok(headingSimilarity("採用計画と面接官の割り当て", "セキュリティパッチの適用") < HEADING_SIM);
  assert.equal(headingSimilarity("", "見出し"), 0);
});

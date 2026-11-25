import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGraph, center, isDefaultTitle, MAX_EDGES, stripTitlePrefix, type Unit } from "./meetingGraph.js";

const meetings = (ids: string[]) => ids.map((id) => ({ id, title: id, started_at: "2026-11-01" }));
const unit = (meetingId: string, heading: string, start = 0): Unit => ({ meetingId, start, heading });
/** 話題の種類（kind）が同じ単位同士を 0.9、違えば 0 にする */
const byKind = (kinds: string[]) => (i: number, j: number) => (kinds[i] === kinds[j] ? 0.9 : 0);

test("buildGraph: 3件以上の会議にまたがる話題をまとまりにし、1つの会議が複数のまとまりに入れる", () => {
  const rows = meetings(["a", "b", "c", "d", "e"]);
  // a は採用と予算の両方を話した。採用は a,b,c、予算は a,d,e
  const us = [unit("a", "採用", 0), unit("a", "予算", 1), unit("b", "採用"), unit("c", "採用"), unit("d", "予算"), unit("e", "予算")];
  const g = buildGraph(rows, us, byKind(us.map((u) => u.heading)));
  assert.equal(g.groups.length, 2);
  const a = g.nodes.find((v) => v.id === "a")!;
  assert.deepEqual(a.groups.map((x) => x.topics).sort(), [["予算"], ["採用"]]);
  assert.equal(g.nodes.find((v) => v.id === "b")!.groups.length, 1);
});

test("buildGraph: 2件の会議だけのつながりは線だけで、まとまりにしない", () => {
  const us = [unit("a", "x"), unit("b", "x"), unit("c", "y")];
  const g = buildGraph(meetings(["a", "b", "c"]), us, byKind(["x", "x", "y"]));
  assert.equal(g.groups.length, 0);
  assert.deepEqual(g.edges.map((e) => [e.source, e.target, e.topics]), [["a", "b", [["x", "x"]]]]);
  assert.deepEqual(g.nodes.map((v) => v.group), [-1, -1, -1]);
});

test("buildGraph: 同じ会議の中の話題同士は結ばない", () => {
  const us = [unit("a", "x", 0), unit("a", "x", 1)];
  const g = buildGraph(meetings(["a"]), us, () => 0.9);
  assert.equal(g.edges.length, 0);
});

test("buildGraph: 片方の近い候補にしか入っていない組は結ばない", () => {
  // m0 は全員と近いが、ほかの会議同士のほうがもっと近い。m0 は誰の候補にも入らない
  const k = MAX_EDGES + 2;
  const ids = [...Array(k).keys()].map((i) => `m${i}`);
  const us = ids.map((id) => unit(id, id));
  const sim = (i: number, j: number) => (i === 0 || j === 0 ? 0.5 + (i + j) / 100 : 0.9);
  const g = buildGraph(meetings(ids), us, sim);
  assert.ok(g.edges.every((e) => e.source !== "m0" && e.target !== "m0"));
});

test("isDefaultTitle: 自動で付いたタイトルだけ", () => {
  assert.ok(isDefaultTitle("Chrome MTG 10/19 09:00"));
  assert.ok(isDefaultTitle("MTG 2026-10-29T03:51"));
  assert.ok(!isDefaultTitle("Chrome MTG 9/29：学会発表の振り返り"));
  assert.ok(!isDefaultTitle("古典データベース仕様の検討"));
});

test("stripTitlePrefix: 録音アプリの頭の部分を除く", () => {
  assert.equal(stripTitlePrefix("Chrome MTG 9/29：学会発表の振り返り"), "学会発表の振り返り");
  assert.equal(stripTitlePrefix("Chrome MTG 10/1 09:25 ― 設計資料の方針決定"), "設計資料の方針決定");
  assert.equal(stripTitlePrefix("古典データベース仕様の検討"), "古典データベース仕様の検討");
});

test("center: 平均を引く", () => {
  const out = center([new Float32Array([1, 2]), new Float32Array([3, 2])]);
  assert.deepEqual([...out[0]], [-1, 0]);
  assert.deepEqual([...out[1]], [1, 0]);
});

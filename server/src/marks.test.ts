import assert from "node:assert/strict";
import test from "node:test";
import type { Quote } from "./quotes.js";
import type { Moment } from "./strip.js";
import { MIC_SPEAKER } from "./speakers.js";
import { buildRows, todoMarks, type TopicLine } from "./marks.js";

const topics: TopicLine[] = [
  { startMs: 120_000, heading: "見積もり", state: "confirmed" },
  { startMs: 0, heading: "近況", state: "confirmed" },
  { startMs: 300_000, heading: null, state: "now" },
];
const moment = (kind: Moment["kind"], startMs: number, term: string | null = null): Moment => ({ kind, startMs, speaker: "話者B", text: `発話${startMs}`, term });

test("印は始まりの時刻で話題の行に振り分け、最後の行は終わりを持たない", () => {
  const rows = buildRows(topics, [moment("mention", 10_000, "山田"), moment("keyword", 200_000, "AWS"), moment("keyword", 400_000, "AWS")], []);
  assert.deepEqual(rows.map((r) => [r.startMs, r.endMs]), [[0, 120_000], [120_000, 300_000], [300_000, null]]);
  assert.deepEqual(rows.map((r) => r.marks.map((m) => m.kind)), [["mention"], ["keyword"], ["keyword"]]);
});

test("話題そのものの記録は印にせず、関係ないと答え続けたキーワードも印にしない", () => {
  const rows = buildRows(topics, [moment("topic", 0), moment("keyword", 10_000, "定例")], [], { 定例: { yes: 0, no: 3 } });
  assert.equal(rows[0].marks.length, 0);
});

test("過去に自分が話した話題の再登場は、その行の頭に印を付ける", () => {
  const quote: Quote = { meetingId: "m0", title: "前回", startedAt: "2026-10-01", startMs: 5000, text: "AWSの見積もりは来週出します", terms: ["AWS", "見積"], heading: null };
  const rows = buildRows(topics, [], [], {}, new Map([[120_000, quote]]));
  assert.deepEqual(rows[1].marks, [{ kind: "past", startMs: 120_000, text: quote.text, quote }]);
});

const seg = (start_ms: number, speaker: string | null, text: string) => ({ start_ms, speaker, text });

test("ToDoの印は、名前が出た発言の近く（その発言と次の2発言）に相手の依頼の言い回しがあるときだけ付ける", () => {
  const segs = [
    seg(1_000, "話者B", "ヤマダさん、この資料を来週までに見てもらえますか"),
    seg(5_000, "話者B", "全体の確認をお願いします"),
    seg(130_000, "話者C", "山田さんの件ですが"),
    seg(132_000, "話者C", "うん"),
    seg(134_000, "話者C", "APIの方、やっておいてください"),
    seg(200_000, "話者B", "山田さんはどう思います？"),
    seg(202_000, "話者B", "なるほど"),
    seg(204_000, "話者B", "ふむ"),
    seg(206_000, "話者B", "じゃあ対応してもらえますか"), // 名前から遠いので印にしない
  ];
  const rows = buildRows(topics, [], segs, {}, new Map(), ["山田", "ヤマダ"]);
  assert.deepEqual(
    rows.map((r) => r.marks.map((m) => [m.kind, m.startMs, m.term])),
    [[["todo", 1_000, "ヤマダ"]], [["todo", 134_000, "山田"]], []],
  );
});

test("ToDoの印は自分（マイク側）の発言の依頼や、名前が登録されていないときは付けない", () => {
  assert.deepEqual(todoMarks([seg(1_000, "話者B", "山田さん"), seg(2_000, MIC_SPEAKER, "じゃあお願いします")], ["山田"]), []);
  assert.deepEqual(todoMarks([seg(1_000, "話者B", "山田さん、お願いします")], []), []);
});

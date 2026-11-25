import assert from "node:assert/strict";
import { test } from "node:test";
import { actionLine } from "./meetingRecord.js";
import { isMe, parseTime } from "./nextActions.js";

test("parseTime: mm:ss と h:mm:ss をミリ秒にする", () => {
  assert.equal(parseTime("12:34"), (12 * 60 + 34) * 1000);
  assert.equal(parseTime("[1:02:03]"), (3600 + 2 * 60 + 3) * 1000);
  assert.equal(parseTime("不明"), null);
  assert.equal(parseTime(null), null);
});

test("isMe: 担当者の名前が本人の名前と重なれば本人", () => {
  assert.ok(isMe("山田さん", ["山田"]));
  assert.ok(!isMe("田口", ["山田"]));
  assert.ok(!isMe(null, ["山田"]));
});

test("actionLine: 本人の担当に【自分】を付ける", () => {
  assert.equal(actionLine({ text: "資料を送る", assignee: "山田", due: "金曜", mine: true, startMs: 65_000 }), "- [ ] 【自分】資料を送る（山田） 期限: 金曜 [01:05]");
  assert.equal(actionLine({ text: "日程を決める", assignee: null, due: null, mine: false, startMs: null }), "- [ ] 日程を決める");
});

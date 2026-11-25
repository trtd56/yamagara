import assert from "node:assert/strict";
import test from "node:test";
import { agentIndexLine, agentMarkdown, updateIndex } from "./shareFolder.js";
import type { MeetingRecord } from "./meetingRecord.js";

const rec: MeetingRecord = {
  title: "週次定例",
  startedAt: "2026-11-12T01:00:00.000Z",
  moments: [{ kind: "topic", startMs: 0, speaker: null, text: "リリース日程" }],
  transcript: "[00:00] 田中: 金曜に出します",
  nextActions: [{ idx: 0, text: "告知文を書く", assignee: "佐藤", due: null, mine: false, startMs: null } as never],
};
const sum = { summary: "リリース日程を確認した。", decisions: ["リリースは金曜にする"] };

test("エージェント向けの記録は、要約・決定事項・Next Action・話題・文字起こしの見出しを固定の順で持つ", () => {
  const md = agentMarkdown(rec, sum);
  const heads = md.split("\n").filter((l) => l.startsWith("## "));
  assert.deepEqual(heads, ["## 要約", "## 決定事項", "## Next Action", "## 話題", "## 文字起こし"]);
  assert.match(md, /^---\ndate: 2026-11-12\n/);
  assert.match(md, /decisions: 1\nnext_actions: 1/);
  assert.match(md, /- リリースは金曜にする/);
});

test("index は1会議1行で、足す・置き換える・消すができ、新しい日付が上に来る", () => {
  const a = agentIndexLine("m1", rec, sum, "2026/2026-11-12-週次定例.md");
  assert.match(a, /^- 2026-11-12 \[週次定例\]\(<2026\/2026-11-12-週次定例.md>\) — リリース日程を確認した。 — 決定事項: 1 \/ Next Action: 1 <!-- meeting:m1 -->$/);
  const older = agentIndexLine("m0", { ...rec, startedAt: "2026-11-01T01:00:00Z" }, sum, "x.md");
  let idx = updateIndex(null, "m0", older);
  idx = updateIndex(idx, "m1", a);
  assert.deepEqual(idx.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2, 12)), ["2026-11-12", "2026-11-01"]);
  idx = updateIndex(idx, "m1", a.replace("決定事項: 1", "決定事項: 2"));
  assert.equal(idx.split("\n").filter((l) => l.includes("meeting:m1")).length, 1);
  idx = updateIndex(idx, "m0", null);
  assert.ok(!idx.includes("meeting:m0"));
  assert.match(idx, /^# 会議の記録/);
});

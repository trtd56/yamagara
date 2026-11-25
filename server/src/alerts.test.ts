import assert from "node:assert/strict";
import test from "node:test";
import { MUTE_EVERY_MS, newAlertState, planAlerts, RATE_WINDOW_MS } from "./alerts.js";

const hit = (startMs: number, text = `発話${startMs}`, speaker: string | null = "田中") => ({ startMs, speaker, text });
const base = { meetingId: "m1", nowMs: 100_000, mentions: [], todos: [], mute: null };

test("新しく名前が出たら1回だけ通知する", () => {
  const s = newAlertState();
  const a = planAlerts(s, { ...base, mentions: [hit(90_000, "山田さんどう思います？")] }, 0);
  assert.deepEqual(a, [{ kind: "mention", title: "📣 名前が出ました", body: "田中: 山田さんどう思います？" }]);
  assert.deepEqual(planAlerts(s, { ...base, mentions: [hit(90_000)] }, 5000), []);
});

test("依頼の言い回しが近ければ「依頼かも」だけを出し、名前の通知は重ねない", () => {
  const s = newAlertState();
  const a = planAlerts(s, { ...base, mentions: [hit(90_000)], todos: [hit(95_000, "資料お願いします", null)] }, 0);
  assert.deepEqual(a.map((x) => x.kind), ["todo"]);
});

test("古い印（2分より前）は通知しない", () => {
  const s = newAlertState();
  assert.deepEqual(planAlerts(s, { ...base, nowMs: 400_000, mentions: [hit(10_000)] }, 0), []);
});

test("1分に2件まで。あふれた分は最後の通知に「ほか N件」とまとめる", () => {
  const s = newAlertState();
  const a = planAlerts(s, { ...base, mentions: [hit(80_000), hit(85_000), hit(90_000), hit(95_000)] }, 0);
  assert.equal(a.length, 2);
  assert.match(a[1].body, /（ほか 2件）$/);
  // 同じ1分の間は、新しい印が来ても出さずに待つ
  assert.deepEqual(planAlerts(s, { ...base, mentions: [hit(99_000)] }, 10_000), []);
  // 1分たてば、待っていた分を出す
  const later = planAlerts(s, { ...base, mentions: [] }, RATE_WINDOW_MS + 1);
  assert.equal(later.length, 1);
});

test("ミュートは優先して出し、同じ会議では5分に1回まで", () => {
  const s = newAlertState();
  const a = planAlerts(s, { ...base, mute: hit(99_000, "聞こえてますか", null) }, 0);
  assert.deepEqual(a, [{ kind: "mute", title: "🎤 ミュートのまま話しているかも", body: "「聞こえてますか」" }]);
  assert.deepEqual(planAlerts(s, { ...base, nowMs: 200_000, mute: hit(190_000) }, RATE_WINDOW_MS + 1), []);
  assert.equal(planAlerts(s, { ...base, nowMs: 500_000, mute: hit(490_000) }, MUTE_EVERY_MS).length, 1);
});

test("会議が替わったら、見た印と上限を数え直す", () => {
  const s = newAlertState();
  planAlerts(s, { ...base, mentions: [hit(80_000), hit(90_000)] }, 0);
  assert.equal(planAlerts(s, { ...base, meetingId: "m2", mentions: [hit(90_000)] }, 1000).length, 1);
});

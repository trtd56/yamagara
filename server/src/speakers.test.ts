import assert from "node:assert/strict";
import test from "node:test";
import { legacyLabels, MIC_SPEAKER, normalizeSpeaker, speakerIndex, speakerLabel, SYSTEM_SPEAKER, systemSpeakerLabel } from "./speakers.js";
import { normalizeSpeaker as webNormalize, speakerClass } from "../../web/src/format.js";

test("中立的な話者ラベル（マイク=話者A、システム音声=話者B…）", () => {
  assert.equal(MIC_SPEAKER, "話者A");
  assert.equal(SYSTEM_SPEAKER, "話者B");
  assert.deepEqual([0, 1, 2].map(systemSpeakerLabel), ["話者B", "話者C", "話者D"]);
  assert.equal(speakerLabel(25), "話者Z");
  assert.equal(speakerLabel(26), "話者27");
  assert.equal(speakerIndex("話者C"), 2);
  assert.equal(speakerIndex("話者27"), 26);
  assert.equal(speakerIndex("田中"), null);
});

test("旧ラベルは読み出し時に新ラベルへ読み替え、それ以外はそのまま", () => {
  assert.equal(normalizeSpeaker("自分"), "話者A");
  assert.equal(normalizeSpeaker("相手"), "話者B");
  assert.equal(normalizeSpeaker("相手1"), "話者B");
  assert.equal(normalizeSpeaker("相手3"), "話者D");
  assert.equal(normalizeSpeaker("話者C"), "話者C");
  assert.equal(normalizeSpeaker("田中"), "田中");
  assert.equal(normalizeSpeaker(null), null);
  assert.deepEqual(legacyLabels("話者A"), ["自分"]);
  assert.deepEqual(legacyLabels("話者B"), ["相手", "相手1"]);
  assert.deepEqual(legacyLabels("話者D"), ["相手3"]);
});

test("Web側の読み替え・バッジはサーバーと一致する", () => {
  for (const l of ["自分", "相手", "相手1", "相手2", "相手25", "相手30", "話者C"]) assert.equal(webNormalize(l), normalizeSpeaker(l), l);
  assert.equal(speakerClass("話者A"), "me");
  assert.equal(speakerClass("自分"), "me");
  assert.equal(speakerClass("話者B"), "them them-1");
  assert.equal(speakerClass("相手2"), "them them-2");
  assert.equal(speakerClass("話者H"), "them them-1");
  assert.equal(speakerClass("不明"), "them");
});

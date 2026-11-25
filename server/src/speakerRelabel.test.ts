import assert from "node:assert/strict";
import test from "node:test";
import {
  bestOverlapSpan,
  diarizationSpeakerOrder,
  relabelSegmentsByDiarization,
  systemLabelsForDiarization,
} from "./speakerRelabel.js";
import type { DiarizedSpan } from "./diarize.js";

test("分離話者の初出順", () => {
  const spans: DiarizedSpan[] = [
    { speaker: "S2", start: 10, end: 20 },
    { speaker: "S1", start: 0, end: 5 },
    { speaker: "S2", start: 22, end: 30 },
  ];
  assert.deepEqual(diarizationSpeakerOrder(spans), ["S1", "S2"]);
});

test("発話区間と分離スパンの重なりでラベルを付け替える", () => {
  const spans: DiarizedSpan[] = [
    { speaker: "S1", start: 0, end: 5 },
    { speaker: "S2", start: 5, end: 12 },
  ];
  const order = diarizationSpeakerOrder(spans);
  const labelBy = systemLabelsForDiarization(order);
  const applied: [string, number][] = [];
  relabelSegmentsByDiarization(
    [
      { id: 1, start_ms: 0, end_ms: 4800 },
      { id: 2, start_ms: 5000, end_ms: 11000 },
    ],
    spans,
    labelBy,
    (label, id) => applied.push([label, id]),
  );
  assert.deepEqual(applied, [
    ["話者B", 1],
    ["話者C", 2],
  ]);
  assert.equal(bestOverlapSpan(1, 2, spans)?.speaker, "S1");
});

import assert from "node:assert/strict";
import test from "node:test";
import { findMuteCue } from "./mute.js";
import { MIC_SPEAKER } from "./speakers.js";

const me = (ms: number, text: string) => ({ start_ms: ms, speaker: MIC_SPEAKER, text });
const them = (ms: number, text: string) => ({ start_ms: ms, speaker: "話者B", text });

test("自分が話した後に相手が「聞こえない」と言ったら知らせる", () => {
  const segs = [me(10_000, "では進捗を共有します"), them(20_000, "あれ、山田さんミュートになってますよ")];
  assert.equal(findMuteCue(segs, 20_000, [])?.start_ms, 20_000);
});

test("呼ばれた後に相手が「聞こえますか」と言ったら知らせる", () => {
  const segs = [them(5_000, "山田さんどうですか"), them(15_000, "山田さん、聞こえますか？")];
  assert.ok(findMuteCue(segs, 15_000, [5_000]));
});

test("自分が話しても呼ばれてもいなければ知らせない（他の人へのミュートの指摘）", () => {
  const segs = [them(5_000, "資料を見ます"), them(15_000, "田中さん、ミュートになってますよ")];
  assert.equal(findMuteCue(segs, 15_000, []), null);
});

test("接続確認の「聞こえてますか」は、呼ばれていなければ知らせない", () => {
  const segs = [me(1_000, "では始めます"), them(5_000, "今これ聞こえてますかね")];
  assert.equal(findMuteCue(segs, 5_000, []), null);
});

test("自分の発言の中の「聞こえますか」は相手の反応として扱わない", () => {
  assert.equal(findMuteCue([me(1_000, "聞こえますか？")], 1_000, []), null);
});

test("1分より前の反応は知らせない", () => {
  const segs = [me(1_000, "話します"), them(5_000, "聞こえないです"), them(70_000, "次の議題です")];
  assert.equal(findMuteCue(segs, 70_000, []), null);
});

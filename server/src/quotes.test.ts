import assert from "node:assert/strict";
import test from "node:test";
import { cuesOf, scoreText } from "./quotes.js";

test("手がかりはカタカナ語・英字を重く、漢字の熟語を軽く取り、名前とありふれた語は除く", () => {
  const cues = cuesOf(["山田さん、インフラ移行のAWS見積もりは確認できました？"], ["山田"]);
  assert.deepEqual(
    cues.sort((a, b) => a.term.localeCompare(b.term)),
    [
      { term: "AWS", weight: 2 },
      { term: "インフラ", weight: 2 },
      { term: "移行", weight: 1 },
      { term: "見積", weight: 1 },
    ],
  );
});

test("発言の点は含まれる手がかりの重みの合計（英字は大文字小文字を問わない）", () => {
  const r = scoreText("aws の見積もりは来週出します", [{ term: "AWS", weight: 2 }, { term: "見積", weight: 1 }, { term: "移行", weight: 1 }]);
  assert.deepEqual(r, { score: 3, terms: ["AWS", "見積"] });
});

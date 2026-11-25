import assert from "node:assert/strict";
import test from "node:test";
import { containsTerm } from "./text.js";

test("日本語の名前は部分一致で拾う", () => {
  assert.ok(containsTerm("山田さんはどうですか?", "山田"));
  assert.ok(!containsTerm("山中さんはどうですか?", "山田"));
});

test("英字の名前は大文字小文字を問わず、単語の途中では拾わない", () => {
  assert.ok(containsTerm("Taka, how are you?", "taka"));
  assert.ok(containsTerm("Nice to meet you, Takasan.", "Takasan"));
  assert.ok(!containsTerm("How are you today?", "Toda"));
  assert.ok(containsTerm("Toda-san, any questions?", "Toda"));
  assert.ok(containsTerm("Mr. O'Neil said", "O'Neil"));
});

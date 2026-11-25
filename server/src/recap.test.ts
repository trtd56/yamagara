// Recap（帯の「今の話題」）の回帰テスト。モデル・ネットワークには触れない
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, mock } from "node:test";
import { Completions } from "openai/resources/chat/completions";
import { fileURLToPath } from "node:url";

const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

test("Recap回帰: ルート・400token・記録処理からの呼び出し・プロンプトが維持され", () => {
  const llm = src("./llm.ts");
  assert.match(llm, /export async function recapRecent\(transcript: string, model\?: string\): Promise<Recap>/);
  assert.match(llm, /\{ role: "live", model, maxTokens: 400, noThink: true \}/);
  assert.match(llm, /\{"now": string, "flow": string\[\], "outcome": string\}/);
  assert.match(src("./index.ts"), /app\.post\("\/meetings\/:id\/recap", async \(c\) => c\.json\(await recap\(c\.req\.param\("id"\)\)\)\);/);
  // 会議中のRecapはボタンではなく画面端の帯（#63/#61）が裏で呼ぶ
  assert.match(src("./strip.ts"), /recap\(meetingId\)/);
});

test("実際のRecap関数: ネットワーク無しで400token・短い出力・JSON補正を維持", async () => {
  const requests: { max_tokens?: number; messages: { content?: unknown }[] }[] = [];
  const stub = mock.method(Completions.prototype, "create", ((body: typeof requests[number]) => {
    requests.push(body);
    return Promise.resolve({ choices: [{ message: { content: JSON.stringify({ now: "日程を検討中", flow: "22日案が出た", outcome: "" }) } }] });
  }) as unknown as Completions["create"]);
  try {
    const { recapRecent } = await import("./llm.js");
    const result = await recapRecent("[00:01] 架空の相手: 22日案は検討中です。", "fixture-model");
    assert.deepEqual(result, { now: "日程を検討中", flow: ["22日案が出た"], outcome: "" });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].max_tokens, 400);
    assert.match(String(requests[0].messages[0].content), /無ければ必ず空文字/);
    assert.match(String(requests[0].messages[1].content), /22日案は検討中/);
  } finally { stub.mock.restore(); }
});

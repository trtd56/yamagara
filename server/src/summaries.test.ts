import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// 手元の LLM の代わりに OpenAI 互換のサーバーを立てる。塊ごとの抽出には、書き起こしの「決定:〜」をそのまま決定事項として返す
const prompts: string[] = [];
/** 呼び出しの種類。chunk = 塊ごとの抽出、reduce = 見出し＋要点からの要約、whole = 全文1回の要約 */
const kind = (p: string) => (p.includes('"points"') ? "chunk" : p.includes("話題ごとの要点") ? "reduce" : p.includes('"summary"') ? "whole" : "other");
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const { messages } = JSON.parse(body) as { messages: { role: string; content: string }[] };
    const prompt = messages.map((m) => m.content).join("\n");
    prompts.push(prompt);
    const user = messages.at(-1)!.content;
    const decisions = [...user.matchAll(/決定:(\S+)/g)].map((m) => m[1]);
    if (user.includes("680円")) decisions.push("月額は680円にする");
    const content = JSON.stringify(
      kind(prompt) === "chunk"
        ? { points: `${user.match(/見出し: (.*)/)?.[1]}を話した。`, decisions }
        : { actions: [], title: "料金の定例", summary: "料金プランを決めた。", decisions: ["月額は680円にする"] },
    );
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] }));
  });
});
await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));

const dir = mkdtempSync(join(tmpdir(), "summaries-"));
Object.assign(process.env, {
  DATA_DIR: dir,
  YAMAGARA_SKIP_ENV_FILE: "1",
  LLAMA_SERVER_BIN: "",
  LLM_BASE_URL: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`,
  LLM_MODEL: "m",
});
const { db } = await import("./db.js");
const { backfillSummaries, ensureSummary, meetingActive, mergeDecisions, pendingSummaries, savedSummary } = await import("./summaries.js");
const { clipMiddle } = await import("./text.js");
const { meetingRecord } = await import("./recordExport.js");
const { toMarkdown } = await import("./meetingRecord.js");
const { importTranscript } = await import("./meetingTransfer.js");
const { Records } = await import("./mcp/records.js");
after(() => {
  fake.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

let n = 0;
/** 終わった会議を1つ作る。segments は発話の本文（1秒おき）、topics は話題の塊の [頭の ms, 見出し] */
function meeting(texts: string[], status = "done", startedAt = new Date(2026, 10, 1 + n).toISOString(), topics: [number, string][] = [[0, "料金プラン"]]) {
  const id = `m${++n}`;
  db.prepare("INSERT INTO meetings (id, title, status, started_at, title_source) VALUES (?, ?, ?, ?, 'user')").run(id, `会議${n}`, status, startedAt);
  const ins = db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, speaker, text) VALUES (?, ?, ?, '話者A', ?)");
  texts.forEach((t, i) => ins.run(id, i * 1000, i * 1000 + 900, t));
  for (const [t, h] of topics) db.prepare("INSERT INTO meeting_moments (meeting_id, kind, start_ms, speaker, text) VALUES (?, 'topic', ?, NULL, ?)").run(id, t, h);
  return id;
}
/** LLM の代わり。calls に渡された書き起こしを溜める */
const stub = (calls: string[]) => ({
  whole: async (headings: string[], transcript: string) => {
    calls.push(transcript);
    return { summary: `${headings[0] ?? "会議"}を話した。`, decisions: ["月額は680円にする"] };
  },
  chunk: async (_heading: string, transcript: string) => {
    calls.push(transcript);
    return { points: "料金を話した。", decisions: ["月額は680円にする"] };
  },
  reduce: async (items: { heading: string }[]) => `${items[0].heading}を話した。`,
});
const filler = (i: number) => `発言${i} ${"あ".repeat(20)}`;

test("要約は中身が変わったときだけ作り直し、保存済みを使う", async () => {
  const id = meeting(["月額は680円にしましょう", "そうしましょう"]);
  const calls: string[] = [];
  assert.equal(savedSummary(id), null);
  assert.deepEqual(await ensureSummary(id, stub(calls)), { summary: "料金プランを話した。", decisions: ["月額は680円にする"] });
  await ensureSummary(id, stub(calls));
  assert.equal(calls.length, 1);
  assert.deepEqual(savedSummary(id)?.decisions, ["月額は680円にする"]);
  db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, speaker, text) VALUES (?, 5000, 5900, '話者A', '追加の発言')").run(id);
  await ensureSummary(id, stub(calls));
  assert.equal(calls.length, 2);
  db.prepare("DELETE FROM meetings WHERE id = ?").run(id);
});

test("話題の塊が無い会議は、全文1回で作る（長ければ頭と終わりを残して渡す）", async () => {
  const long = Array.from({ length: 2000 }, (_, i) => filler(i));
  long.push("最後に、リリースは金曜に決めました");
  const id = meeting(long, "done", undefined, []);
  const calls: string[] = [];
  await ensureSummary(id, stub(calls));
  assert.equal(calls.length, 1);
  assert.ok(calls[0].length < 25_000);
  assert.match(calls[0], /発言0 /);
  assert.match(calls[0], /リリースは金曜に決めました/);

  // 偽の LLM サーバーでも、従来の全文1回のプロンプトで1回だけ呼ぶ
  const id2 = meeting(["月額は680円にしましょう"], "done", undefined, []);
  const before = prompts.length;
  assert.deepEqual(await ensureSummary(id2), { summary: "料金プランを決めた。", decisions: ["月額は680円にする"] });
  assert.deepEqual(prompts.slice(before).map(kind), ["whole"]);
  for (const x of [id, id2]) db.prepare("DELETE FROM meetings WHERE id = ?").run(x);
});

test("2.4万字を超える会議でも、塊ごとに抜くので中ほどと後半の決定事項が落ちない", async () => {
  // 4つの塊（各160発話）。中ほど（2つ目の塊）と終わりに決定事項を置く
  const texts = Array.from({ length: 640 }, (_, i) => `${filler(i)}${"い".repeat(20)}`);
  texts[220] = "決定:価格表は来月に公開する";
  texts[630] = "決定:リリースは金曜にする";
  texts[635] = "決定:価格表は、来月に公開する。"; // 句読点だけ違う重複は落とす
  const topics: [number, string][] = [[0, "現状の共有"], [160_000, "価格表の公開"], [320_000, "不具合の確認"], [480_000, "リリース日"]];
  const id = meeting(texts, "done", undefined, topics);
  const { transcriptText, getSegments } = await import("./meetings.js");
  const whole = transcriptText(getSegments(id));
  assert.ok(whole.length > 24_000);
  // 従来の全文1回の方式なら、中ほどの決定事項は省かれていた
  assert.ok(!clipMiddle(whole, 24_000).includes("価格表は来月に公開する"));

  const before = prompts.length;
  const s = await ensureSummary(id);
  assert.deepEqual(s?.decisions, ["価格表は来月に公開する", "リリースは金曜にする"]);
  assert.equal(s?.summary, "料金プランを決めた。");
  const made = prompts.slice(before);
  assert.deepEqual(made.map(kind), ["chunk", "chunk", "chunk", "chunk", "reduce"]);
  // 要約は見出し＋要点から作り、書き起こしは渡さない
  assert.match(made[4], /- 価格表の公開: 価格表の公開を話した。/);
  assert.ok(!made[4].includes("発言0 "));
  db.prepare("DELETE FROM meetings WHERE id = ?").run(id);
});

test("中身が変わらない塊は LLM を呼び直さず、変わった塊だけ作り直す", async () => {
  const texts = Array.from({ length: 30 }, (_, i) => filler(i));
  texts[5] = "決定:定例は隔週にする";
  texts[25] = "決定:議事録は田中さんが書く";
  const id = meeting(texts, "done", undefined, [[0, "定例の頻度"], [10_000, "予算"], [20_000, "議事録の担当"]]);
  let before = prompts.length;
  await ensureSummary(id);
  assert.equal(prompts.slice(before).filter((p) => kind(p) === "chunk").length, 3);

  // 何も変わらなければ呼ばない
  before = prompts.length;
  await ensureSummary(id);
  assert.equal(prompts.length, before);

  // 最後の塊に発言が足されたら、その塊と全体の要約だけ作り直す
  db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, speaker, text) VALUES (?, 31000, 31900, '話者A', '決定:締め切りは月末にする')").run(id);
  before = prompts.length;
  const s = await ensureSummary(id);
  let made = prompts.slice(before);
  assert.deepEqual(made.map(kind), ["chunk", "reduce"]);
  assert.match(made[0], /見出し: 議事録の担当/);
  assert.deepEqual(s?.decisions, ["定例は隔週にする", "議事録は田中さんが書く", "締め切りは月末にする"]);

  // 見出しが変わった塊も作り直す
  db.prepare("UPDATE meeting_moments SET text = '予算の配分' WHERE meeting_id = ? AND start_ms = 10000").run(id);
  before = prompts.length;
  await ensureSummary(id);
  made = prompts.slice(before);
  assert.deepEqual(made.map(kind), ["chunk", "reduce"]);
  assert.match(made[0], /見出し: 予算の配分/);

  // 区切り直しで無くなった塊の結果は消える
  db.prepare("DELETE FROM meeting_moments WHERE meeting_id = ? AND start_ms = 20000").run(id);
  await ensureSummary(id);
  assert.deepEqual((db.prepare("SELECT start_ms FROM meeting_summary_chunks WHERE meeting_id = ? ORDER BY start_ms").all(id) as { start_ms: number }[]).map((r) => r.start_ms), [0, 10_000]);
  db.prepare("DELETE FROM meetings WHERE id = ?").run(id);
});

test("決定事項は時系列のまま、正規化して同じものだけ落とす", () => {
  assert.deepEqual(mergeDecisions([["月額は680円にする", "Ａ案を採る"], ["月額は 680円にする。", "a案を採る", "リリースは金曜"]]), ["月額は680円にする", "Ａ案を採る", "リリースは金曜"]);
});

test("記録の Markdown に要約と決定事項が載る", async () => {
  const id = meeting(["月額は680円にしましょう"]);
  assert.ok(!toMarkdown(meetingRecord(id)!).includes("## 要約"));
  await ensureSummary(id, stub([]));
  const heads = toMarkdown(meetingRecord(id)!).split("\n").filter((l) => l.startsWith("## "));
  assert.deepEqual(heads, ["## 要約", "## 決定事項", "## 話題の移り変わり", "## 文字起こし"]);
  assert.match(toMarkdown(meetingRecord(id)!), /## 決定事項\n- 月額は680円にする\n/);
  db.prepare("DELETE FROM meetings WHERE id = ?").run(id);
});

test("後追い：会議中は動かさず、空いたら要約の無い終わった会議を埋め、MCP（all）に決定事項が出る", async () => {
  const a = meeting(["月額は680円にしましょう"]);
  const b = meeting(["無料トライアルは14日にします"]);
  meeting([], "done"); // 書き起こしの無い会議は作らない
  assert.deepEqual(pendingSummaries().sort(), [a, b].sort());

  const rec = meeting(["録音中"], "recording", new Date().toISOString());
  assert.ok(meetingActive());
  const calls: string[] = [];
  assert.equal(await backfillSummaries({ generate: stub(calls) }), 0);
  assert.equal(calls.length, 0);

  db.prepare("UPDATE meetings SET status = 'done' WHERE id = ?").run(rec);
  assert.ok(!meetingActive());
  const saved: string[] = [];
  assert.equal(await backfillSummaries({ generate: stub(calls), onSaved: async (id) => saved.push(id) }), 3);
  assert.deepEqual(saved.sort(), [a, b, rec].sort());
  assert.deepEqual(pendingSummaries(), []);

  // 見せていない会議でも、all の範囲なら決定事項が出る
  const all = new Records(db, "all");
  const res = all.listDecisions();
  assert.ok(res.some((d) => d.meetingId === a && d.decision === "月額は680円にする"));
  for (const id of [a, b, rec]) db.prepare("DELETE FROM meetings WHERE id = ?").run(id);
});

test("後追い：失敗した会議は飛ばして、中身が変わるまで試し直さない", async () => {
  const id = meeting(["失敗する会議"]);
  const boom = {
    chunk: async () => {
      throw new Error("boom");
    },
  };
  assert.equal(await backfillSummaries({ generate: boom }), 0);
  assert.ok(!pendingSummaries().includes(id));
  db.prepare("DELETE FROM meetings WHERE id = ?").run(id);
});

test("取り込んだ会議は、終わりの後処理で操作しなくても要約と決定事項が溜まり、保存した記録にも載る", async () => {
  const bundle = {
    format: "yamagara-meeting",
    version: 1,
    exportedAt: new Date().toISOString(),
    meeting: { title: "料金の相談", startedAt: "2026-11-10T01:00:00.000Z", endedAt: null },
    segments: [
      { startMs: 0, endMs: 1000, speaker: "田中", text: "月額は680円にしましょう" },
      { startMs: 1000, endMs: 2000, speaker: "佐藤", text: "賛成です" },
    ],
    topics: [{ startMs: 0, text: "月額の決定" }],
  };
  const { id } = importTranscript("料金.json", JSON.stringify(bundle));
  for (let i = 0; i < 200 && !(db.prepare("SELECT 1 FROM integration_results WHERE meeting_id = ? AND target = 'markdown'").get(id)); i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(savedSummary(id), { summary: "料金プランを決めた。", decisions: ["月額は680円にする"] });
  // 塊ごとに見出しと書き起こしから要点と決定事項を抜き、見出し＋要点から要約を作る
  assert.ok(prompts.some((p) => kind(p) === "chunk" && p.includes("見出し: 月額の決定") && p.includes("月額は680円にしましょう")));
  assert.ok(prompts.some((p) => kind(p) === "reduce" && p.includes("- 月額の決定: 月額の決定を話した。")));
  const year = readdirSync(join(dir, "records")).find((f) => /^\d{4}$/.test(f))!;
  const files = readdirSync(join(dir, "records", year), { recursive: true }).map(String).filter((f) => f.endsWith(".md"));
  assert.equal(files.length, 1);
  const md = readFileSync(join(dir, "records", year, files[0]), "utf8");
  assert.match(md, /## 要約\n料金プランを決めた。/);
  assert.match(md, /## 決定事項\n- 月額は680円にする/);
  assert.match(readFileSync(join(dir, "records", "index.md"), "utf8"), /— 料金プランを決めた。 —.*決定事項: 1/);
});

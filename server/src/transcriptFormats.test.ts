import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTime, parseTranscript } from "./transcriptFormats.js";

test("時刻の書き方を読む", () => {
  assert.equal(parseTime("00:01:02.345"), 62345);
  assert.equal(parseTime("01:02,5"), 62500);
  assert.equal(parseTime("1:02"), 62000);
  assert.equal(parseTime("1:02:03"), 3723000);
  assert.equal(parseTime("abc"), null);
});

test("WebVTT: 話者タグと、同じ人の細切れのキューをまとめる", () => {
  const vtt = `WEBVTT

1
00:00:01.000 --> 00:00:03.000
<v 田中>来週のリリースですが

2
00:00:03.200 --> 00:00:05.000
<v 田中>金曜に延ばします

3
00:00:06.000 --> 00:00:08.000
佐藤: 了解です`;
  const r = parseTranscript("weekly.vtt", vtt);
  assert.equal(r.format, "vtt");
  assert.equal(r.title, "weekly");
  assert.deepEqual(r.segments.map((s) => [s.speaker, s.text, s.startMs, s.endMs]), [
    ["田中", "来週のリリースですが金曜に延ばします", 1000, 5000],
    ["佐藤", "了解です", 6000, 8000],
  ]);
});

test("SRT", () => {
  const srt = `1
00:00:01,000 --> 00:00:02,500
山田: はじめます

2
00:00:10,000 --> 00:00:12,000
よろしくお願いします`;
  const r = parseTranscript("a.srt", srt);
  assert.equal(r.format, "srt");
  assert.deepEqual(r.segments.map((s) => [s.speaker, s.text, s.startMs]), [
    ["山田", "はじめます", 1000],
    [null, "よろしくお願いします", 10000],
  ]);
});

test("Gemini の書き起こしのような、時刻の行の後に「名前: 発話」が並ぶテキスト", () => {
  const txt = `定例ミーティング - 2026/11/12 - Transcript

00:00:00

田中 太郎: では始めます。
佐藤 花子: お願いします。

00:01:05

田中 太郎: 次は予算の件です。`;
  const r = parseTranscript("定例.txt", txt);
  assert.equal(r.format, "text");
  assert.equal(r.estimatedTimes, false);
  assert.equal(r.title, "定例ミーティング - 2026/11/12");
  assert.deepEqual(r.segments.map((s) => [s.speaker, s.text, s.startMs]), [
    ["田中 太郎", "では始めます。", 0],
    ["佐藤 花子", "お願いします。", r.segments[1].startMs],
    ["田中 太郎", "次は予算の件です。", 65000],
  ]);
  assert.ok(r.segments[1].startMs > 0 && r.segments[1].startMs < 65000);
});

test("「名前 00:01」の行の次に発話が来る書き出し（Zoom・Teams など）", () => {
  const r = parseTranscript("t.txt", "鈴木 0:05\nおはようございます\n高橋 0:12\n今日は資料の確認です");
  assert.deepEqual(r.segments.map((s) => [s.speaker, s.text, s.startMs]), [
    ["鈴木", "おはようございます", 5000],
    ["高橋", "今日は資料の確認です", 12000],
  ]);
});

test("時刻の無いテキストは仮の時刻を順に振る", () => {
  const r = parseTranscript("memo.txt", "A: こんにちは\nB: どうも\n");
  assert.equal(r.estimatedTimes, true);
  assert.equal(r.segments[0].startMs, 0);
  assert.ok(r.segments[1].startMs > 0);
});

test("Yamagara の Markdown 記録は、文字起こしの節だけを読む", () => {
  const md = `# 週次定例

## Next Action
- 資料を直す

## あなたに関係した瞬間
- [00:10] 田中: 山田さんお願いします

## 文字起こし
[00:10] 田中: 山田さんお願いします
[01:02] 話者C: はい
`;
  const r = parseTranscript("2026-11-12-週次定例.md", md);
  assert.equal(r.title, "週次定例");
  assert.deepEqual(r.segments.map((s) => [s.speaker, s.text, s.startMs]), [
    ["田中", "山田さんお願いします", 10000],
    ["話者C", "はい", 62000],
  ]);
});

test("Yamagara の会議の束（JSON）", () => {
  const b = {
    format: "yamagara-meeting",
    version: 1,
    exportedAt: "2026-11-13T00:00:00Z",
    meeting: { title: "定例", startedAt: "2026-11-12T01:00:00Z", endedAt: null },
    segments: [{ startMs: 0, endMs: 1000, speaker: "田中", text: "はじめます" }],
    topics: [{ startMs: 0, text: "開始" }],
  };
  const r = parseTranscript("x.yamagara.json", JSON.stringify(b));
  assert.equal(r.format, "yamagara");
  assert.equal(r.title, "定例");
  assert.equal(r.startedAt, "2026-11-12T01:00:00Z");
  assert.equal(r.topics.length, 1);
  assert.throws(() => parseTranscript("x.json", JSON.stringify({ ...b, version: 99 })), /新しい形式/);
  assert.throws(() => parseTranscript("x.json", "{}"), /Yamagara の会議ファイルではありません/);
});

test("発話が無ければエラー", () => {
  assert.throws(() => parseTranscript("e.vtt", "WEBVTT\n\n"), /見つかりません/);
});

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

// 話者分離の代わりに、呼ばれた WAV のパスを記録して決まった結果を返すだけのコマンドを使う
const dir = mkdtempSync(join(tmpdir(), "diarize-setting-"));
const log = join(dir, "calls.log");
const bin = join(dir, "fake-diarize.sh");
const spans = [
  { speaker: "S1", start: 0, end: 5, embedding: [0.1, 0.2] },
  { speaker: "S2", start: 5, end: 12, embedding: [0.3, 0.4] },
];
writeFileSync(join(dir, "spans.json"), JSON.stringify(spans));
writeFileSync(bin, `#!/bin/sh\necho "$1" >> "${log}"\ncat "${join(dir, "spans.json")}"\n`);
chmodSync(bin, 0o755);
Object.assign(process.env, { DATA_DIR: dir, YAMAGARA_SKIP_ENV_FILE: "1", DIARIZE_BIN: bin });

const { db } = await import("./db.js");
const { createMeeting, diarizeSystemChannel } = await import("./meetings.js");
const { diarizeSettings, diarizeThemEnabled, setDiarizeThem } = await import("./diarizeSetting.js");
after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
const tmpFile = (id: string, ext: string) => join(dir, "tmp", `${id}-them.${ext}`);

/** 録音中に溜まるシステム音声の PCM と、相手側（話者B）の発言2つを用意する */
function recordedMeeting() {
  const m = createMeeting("相手側の分離");
  mkdirSync(join(dir, "tmp"), { recursive: true });
  writeFileSync(tmpFile(m.id, "pcm"), Buffer.alloc(16000 * 2 * 12));
  const ins = db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, speaker, text) VALUES (?, ?, ?, ?, ?)");
  ins.run(m.id, 0, 4800, "話者B", "前半です");
  ins.run(m.id, 5000, 11000, "話者B", "後半です");
  ins.run(m.id, 1000, 2000, "話者A", "自分です");
  return m.id;
}
const speakers = (id: string) =>
  (db.prepare("SELECT speaker FROM transcript_segments WHERE meeting_id = ? ORDER BY start_ms, speaker").all(id) as { speaker: string }[]).map((r) => r.speaker);
const voiceSpans = (id: string) => (db.prepare("SELECT COUNT(*) AS n FROM voice_spans WHERE meeting_id = ? AND channel = 'them'").get(id) as { n: number }).n;

test("既定はオフ。オン・オフを切り替えられ、真偽値以外は受け付けない", () => {
  assert.equal(diarizeThemEnabled(), false);
  assert.deepEqual(setDiarizeThem(true), { them: true });
  assert.deepEqual(diarizeSettings(), { them: true });
  assert.deepEqual(setDiarizeThem(false), { them: false });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'diarize_them'").pluck().get(), 0);
  assert.throws(() => setDiarizeThem("on"));
  assert.equal(diarizeThemEnabled(), false);
});

test("オフ（既定）では分離を呼ばず、相手は話者Bのまま。一時ファイルは消す", async () => {
  setDiarizeThem(false);
  const id = recordedMeeting();
  const before = calls().length;
  await diarizeSystemChannel(id);
  assert.equal(calls().length, before);
  assert.deepEqual(speakers(id), ["話者B", "話者A", "話者B"]);
  assert.equal(voiceSpans(id), 0);
  assert.equal(existsSync(tmpFile(id, "pcm")), false);
  assert.equal(existsSync(tmpFile(id, "wav")), false);
});

test("オンでは従来どおり話者B, 話者C… に分け、声の特徴を残す。一時ファイルは消す", async () => {
  setDiarizeThem(true);
  const id = recordedMeeting();
  await diarizeSystemChannel(id);
  assert.deepEqual(calls().at(-1), tmpFile(id, "wav"));
  assert.deepEqual(speakers(id), ["話者B", "話者A", "話者C"]);
  assert.equal(voiceSpans(id), 2);
  assert.equal(existsSync(tmpFile(id, "pcm")), false);
  assert.equal(existsSync(tmpFile(id, "wav")), false);
  setDiarizeThem(false);
});

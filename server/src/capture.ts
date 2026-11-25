import { setRecordingWork } from "./recordingActivity.js";
import { type ChildProcess, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, statSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { db } from "./db.js";
import { env } from "./env.js";
import { isBleed } from "./text.js";
import { transcribeChunk } from "./transcribe.js";
import { MIC_SPEAKER, SYSTEM_SPEAKER } from "./speakers.js";

const RATE = 16000;
const MIN_SEC = 12; // これ以上溜まったら無音区間で区切る
const MAX_SEC = 25; // 無音が無くてもここで区切る
const SPEAKERS = [MIC_SPEAKER, SYSTEM_SPEAKER] as const; // 0=mic(話者A), 1=system(話者B)

function wav(pcm: Buffer) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

// 話者分離(FluidAudio)用にマイク/システム各チャンネルの生音声を会議単位で貯めておく。
// 一時停止/再開で複数回のCaptureSessionに分かれても、実時間の空白は無音で埋めて
// transcript_segments の start_ms と時間軸を一致させる。
type PcmSink = { stream: ReturnType<typeof createWriteStream>; bytesWritten: number };
const pcmSinks = new Map<string, PcmSink>();
const pcmPath = (meetingId: string, channel: "mic" | "them") => join(env.dataDir, "tmp", `${meetingId}-${channel}.pcm`);

function writeDiarizeFrame(meetingId: string, meetingStartedAt: number, pcm: Buffer, channel: "mic" | "them") {
  const key = `${meetingId}-${channel}`;
  let entry = pcmSinks.get(key);
  if (!entry) {
    mkdirSync(join(env.dataDir, "tmp"), { recursive: true });
    const path = pcmPath(meetingId, channel);
    const existing = (() => {
      try {
        return statSync(path).size;
      } catch {
        return 0;
      }
    })();
    entry = { stream: createWriteStream(path, { flags: "a" }), bytesWritten: existing };
    pcmSinks.set(key, entry);
  }
  const expectedMs = Date.now() - meetingStartedAt;
  const writtenMs = (entry.bytesWritten / 2 / RATE) * 1000;
  const gapMs = expectedMs - writtenMs;
  if (gapMs > 0) {
    const gapBytes = Math.round((gapMs / 1000) * RATE) * 2;
    entry.stream.write(Buffer.alloc(gapBytes));
    entry.bytesWritten += gapBytes;
  }
  entry.stream.write(pcm);
  entry.bytesWritten += pcm.length;
}

/** 録音終了時にチャンネル音声をWAVにまとめて返す（無ければnull）。呼び出し元が使用後に削除すること */
async function finalizeChannelAudio(meetingId: string, channel: "mic" | "them"): Promise<string | null> {
  const key = `${meetingId}-${channel}`;
  const entry = pcmSinks.get(key);
  pcmSinks.delete(key);
  if (entry) await new Promise<void>((resolve) => entry.stream.end(resolve));
  const path = pcmPath(meetingId, channel);
  let pcm: Buffer;
  try {
    pcm = await readFile(path);
  } catch {
    return null;
  }
  await rm(path, { force: true });
  if (pcm.length === 0) return null;
  const wavPath = join(env.dataDir, "tmp", `${meetingId}-${channel}.wav`);
  await writeFile(wavPath, wav(pcm));
  return wavPath;
}

export const finalizeThemAudio = (meetingId: string) => finalizeChannelAudio(meetingId, "them");
export const finalizeMicAudio = (meetingId: string) => finalizeChannelAudio(meetingId, "mic");

const rms = (pcm: Buffer, from = 0) => {
  let sum = 0;
  const n = (pcm.length - from) / 2;
  for (let i = from; i + 1 < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  return n > 0 ? Math.sqrt(sum / n) / 32768 : 0;
};

/** 30msフレームのうち発話レベルを超える割合（環境ノイズだけのチャンクを弾く） */
const voicedRatio = (pcm: Buffer) => {
  const frame = RATE * 0.03 * 2;
  let voiced = 0;
  let total = 0;
  for (let o = 0; o + frame <= pcm.length; o += frame, total++) if (rms(pcm.subarray(o, o + frame)) > 0.02) voiced++;
  return total ? voiced / total : 0;
};

/** 1チャンネル分のバッファ。区切れたらキューに積む */
class Channel {
  parts: Buffer[] = [];
  bytes = 0;
  startedAt = 0; // このチャンク先頭の到着時刻(epoch ms)
  constructor(readonly speaker: string, readonly onChunk: (pcm: Buffer, startedAt: number, speaker: string) => void) {}

  push(pcm: Buffer) {
    if (this.bytes === 0) this.startedAt = Date.now() - (pcm.length / 2 / RATE) * 1000;
    this.parts.push(pcm);
    this.bytes += pcm.length;
    const sec = this.bytes / 2 / RATE;
    if (sec >= MAX_SEC || (sec >= MIN_SEC && rms(pcm) < 0.005)) this.flush();
  }

  flush() {
    if (!this.bytes) return;
    const pcm = Buffer.concat(this.parts);
    this.parts = [];
    this.bytes = 0;
    // ほぼ無音のチャンクは書き起こしても誤認識しか出ないので捨てる
    if (voicedRatio(pcm) > 0.05) this.onChunk(pcm, this.startedAt, this.speaker);
  }
}

// 回り込み判定で突き合わせる時間帯（相手側の音声がマイクに届くまでの遅れと、チャンク境界のずれを含む）
const WINDOW_BEFORE_MS = 6_000;
const WINDOW_AFTER_MS = 12_000;

class CaptureSession {
  proc: ChildProcess;
  queue: Promise<void> = Promise.resolve();
  pending = 0;
  error: string | null = null;
  channels: Channel[];

  constructor(readonly meetingId: string, meetingStartedAt: number) {
    const insert = db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, speaker, text) VALUES (?, ?, ?, ?, ?)");
    const nearby = db.prepare(
      "SELECT id, start_ms, text FROM transcript_segments WHERE meeting_id = ? AND speaker = ? AND start_ms BETWEEN ? AND ? ORDER BY start_ms",
    );
    const remove = db.prepare("DELETE FROM transcript_segments WHERE id = ?");
    type Row = { id: number; start_ms: number; text: string };
    // マイク発話 at に対して、相手側で突き合わせる発話
    const themAround = (at: number) => nearby.all(meetingId, SPEAKERS[1], at - WINDOW_BEFORE_MS, at + WINDOW_AFTER_MS) as Row[];
    // スピーカー再生の相手音声がマイクに回り込んだ分を除去（相手側を正とする）。
    // 相手側が後から届く場合もあるので、相手側の保存時にも既存のマイク発話を見直す
    const save = (from: number, to: number, speaker: string, text: string) => {
      if (speaker === SPEAKERS[0]) {
        if (isBleed(text, themAround(from).map((r) => r.text))) return;
      } else {
        insert.run(meetingId, Math.round(from), Math.round(to), speaker, text);
        const mics = nearby.all(meetingId, SPEAKERS[0], from - WINDOW_AFTER_MS, from + WINDOW_BEFORE_MS) as Row[];
        for (const r of mics) if (isBleed(r.text, themAround(r.start_ms).map((x) => x.text))) remove.run(r.id);
        return;
      }
      insert.run(meetingId, Math.round(from), Math.round(to), speaker, text);
    };
    const onChunk = (pcm: Buffer, startedAt: number, speaker: string) => {
      this.pending++;
      // 書き起こしは1本ずつ直列に処理
      this.queue = this.queue
        .then(async () => {
          const offset = startedAt - meetingStartedAt;
          for (const r of await transcribeChunk(wav(pcm))) save(offset + r.from, offset + r.to, speaker, r.text);
        })
        .catch((e) => void (this.error = String(e)))
        .finally(() => void this.pending--);
    };
    this.channels = SPEAKERS.map((s) => new Channel(s, onChunk));

    this.proc = spawn(env.audiocap.bin, env.audiocap.args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stderr!.on("data", (d) => {
      const s = String(d);
      process.stderr.write(s);
      if (s.includes("error")) this.error = s.trim();
    });
    this.proc.on("error", (e) => void (this.error = String(e)));

    let buf = Buffer.alloc(0);
    this.proc.stdout!.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5) {
        const len = buf.readUInt32LE(1);
        if (buf.length < 5 + len) break;
        const pcm = buf.subarray(5, 5 + len);
        this.channels[buf[0]]?.push(pcm);
        if (buf[0] === 0) writeDiarizeFrame(this.meetingId, meetingStartedAt, pcm, "mic");
        if (buf[0] === 1) writeDiarizeFrame(this.meetingId, meetingStartedAt, pcm, "them");
        buf = buf.subarray(5 + len);
      }
    });
  }

  /** 録音停止し、残りの文字起こしが終わるまで待つ */
  async stop() {
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.once("exit", () => resolve());
      this.proc.kill("SIGTERM");
    });
    for (const c of this.channels) c.flush();
    await this.queue;
  }
}

const sessions = new Map<string, CaptureSession>();

export function startCapture(meetingId: string, meetingStartedAt: string) {
  if (sessions.has(meetingId)) return;
  if ([...sessions.keys()].length) throw new Error("別のMTGを録音中です");
  setRecordingWork(meetingId, true);
  try { sessions.set(meetingId, new CaptureSession(meetingId, Date.parse(meetingStartedAt))); }
  catch (error) { setRecordingWork(meetingId, false); throw error; }
}

export async function stopCapture(meetingId: string) {
  const s = sessions.get(meetingId);
  if (!s) return;
  sessions.delete(meetingId);
  try { await s.stop(); } finally { setRecordingWork(meetingId, false); }
}

export const activeCapture = () => [...sessions.keys()][0] ?? null;
/** 録音ヘルパー自身のPID（会議検知から除外する） */
export const capturePids = () => new Set([...sessions.values()].map((s) => s.proc.pid));

export function captureStatus(meetingId: string) {
  const s = sessions.get(meetingId);
  return { recording: !!s, pending: s?.pending ?? 0, error: s?.error ?? null };
}

process.on("exit", () => {
  for (const s of sessions.values()) s.proc.kill("SIGTERM");
});

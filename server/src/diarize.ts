import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env } from "./env.js";

const run = promisify(execFile);

export type DiarizedSpan = { speaker: string; start: number; end: number; embedding?: number[] };

/** WAVファイル(16kHz mono推奨)を話者分離し、話者ごとの発話区間(秒)を返す */
export async function diarizeAudio(wavPath: string): Promise<DiarizedSpan[]> {
  const { stdout } = await run(env.diarize.bin, [wavPath], { maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(stdout) as DiarizedSpan[];
}

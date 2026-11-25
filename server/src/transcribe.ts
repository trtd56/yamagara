import { localWork } from "./localWork.js";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { env } from "./env.js";
import { stripFillers } from "./text.js";
import { activeVocab } from "./vocab.js";

const run = promisify(execFile);

type SpeechSegment = { from: number; to: number; text: string };

// contextualStrings は多すぎると効きが薄れるので、語彙は先頭から絞る
const VOCAB_MAX = 100;

/** 固有名詞のヒント: 承認済みの語彙 + 環境変数の語彙 */
function vocabHints() {
  return [...new Set([...activeVocab().words, ...env.stt.vocab])].filter((w) => !w.includes(",")).slice(0, VOCAB_MAX);
}

/** 音声チャンク(wav/m4a等、AVAudioFileで読める形式)を SpeechAnalyzer で文字起こしし、チャンク内オフセット(ms)付きで返す */
export function transcribeChunk(audio: Buffer) {
  return localWork.run("stt",()=>transcribeLocal(audio));
}
async function transcribeLocal(audio:Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "yamagara-"));
  try {
    const input = join(dir, "in.wav");
    await writeFile(input, audio);
    const vocab = vocabHints();
    const { stdout } = await run(env.stt.bin, [input, "--locale", env.stt.locale, ...(vocab.length ? ["--vocab", vocab.join(",")] : [])], { maxBuffer: 16 << 20 });
    const { replacements } = activeVocab();
    // 修正済みの誤認識はその場で直す
    const fix = (text: string) => replacements.reduce((acc, [from, to]) => acc.replaceAll(from, to), text);
    return (JSON.parse(stdout) as SpeechSegment[])
      .map((t) => ({ from: t.from, to: t.to, text: fix(stripFillers(t.text)) }))
      .filter((t) => t.text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

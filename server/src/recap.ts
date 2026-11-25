import { ensureLlama } from "./llamaServer.js";
import { withLocalModel } from "./localModelQueue.js";
import { env } from "./env.js";
import { resolveTarget } from "./llmConfig.js";
import { myNames } from "./keywords.js";
import { recapRecent } from "./llm.js";
import { getSegments, speakerNames, transcriptText } from "./meetings.js";
import { MIC_SPEAKER } from "./speakers.js";
import { containsTerm, isBackchannel } from "./text.js";

// 呼びかけは「少し前に呼ばれたのに気づかなかった」を拾いたいので、要約の窓より短く見る
const MENTION_WINDOW_MS = 2 * 60_000;

export type Mention = { startMs: number; speaker: string | null; text: string; term: string };

/** マイク（話者A）以外の発話で、terms のどれかが出てきたもの（LLMを使わない文字列一致）。マイク側は自分の発話を含みうるので除く */
export function findTerms(meetingId: string, nowMs: number, terms: string[]): Mention[] {
  if (!terms.length) return [];
  const names = speakerNames(meetingId);
  return getSegments(meetingId)
    .filter((s) => s.speaker !== MIC_SPEAKER && s.start_ms >= nowMs - MENTION_WINDOW_MS)
    .flatMap((s) => {
      const term = terms.find((n) => containsTerm(s.text, n));
      return term ? [{ startMs: s.start_ms, speaker: (s.speaker && names.get(s.speaker)) || s.speaker, text: s.text, term }] : [];
    });
}

/** 自分の名前（見張りタブで登録したもの）が出てきた発話 */
export const findMentions = (meetingId: string, nowMs: number) => findTerms(meetingId, nowMs, myNames());

/**
 * Recapのモデルを先にメモリへ載せ、keep_alive の間は置いたままにする（Ollamaのネイティブ API）。
 * 初回の要約でロード待ちになるのを避ける。Ollama以外のサーバーでは失敗するだけなので無視する
 */
export async function warmRecapModel() {
  // 会議中の処理を外部の API に向けているとき（#159）は載せるものが無い
  const t = resolveTarget("live");
  if (!t.local) return;
  // 同梱の llama.cpp はモデルを載せたまま動くので、起動しておくだけでよい
  if (t.engine === "llamacpp") return ensureLlama();
  return withLocalModel(async () => {
  const base = t.baseURL.replace(/\/v1\/?$/, "");
  try {
    const response = await fetch(`${base}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: t.model, prompt: "", keep_alive: env.recap.keepAlive }),
      signal: AbortSignal.timeout(60_000),
    });
    await response.arrayBuffer(); // Keep the slot until warm-up has actually completed.
  } catch (e) {
    console.warn(`[recap] warm-up skipped: ${e}`);
  }
  });
}

/** 直近 env.recap.minutes 分の発話から復帰用の要約を作る。model を渡すと別モデルで試せる（評価用） */
export async function recap(meetingId: string, model?: string) {
  const segs = getSegments(meetingId);
  const nowMs = segs.at(-1)?.start_ms ?? 0;
  const windowMs = env.recap.minutes * 60_000;
  const recent = segs.filter((s) => s.start_ms >= nowMs - windowMs && !isBackchannel(s.text));
  const mentions = findMentions(meetingId, nowMs);
  if (!recent.length) return { recap: null, mentions, model: model ?? resolveTarget("live").model, tookMs: 0, nowMs, windowMs };

  const t0 = performance.now();
  const result = await withLocalModel(() => recapRecent(transcriptText(recent), model));
  return { recap: result, mentions, model: model ?? resolveTarget("live").model, tookMs: Math.round(performance.now() - t0), nowMs, windowMs };
}

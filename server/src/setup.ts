// 初回セットアップ。最初に要るものをアプリの中で揃える。
// - llama-server（llama.cpp）：配布アプリは同梱。ソースから動かすときは `pnpm llama` で取る（あるかを確かめて画面で案内する）
// - LLM（既定 Gemma 4 E2B の GGUF）：Hugging Face から取る。進み具合を返す
// - 埋め込み ruri-v3：transformers.js で先に取っておく（従来は初回の会議の途中で取っていた）
// どれも失敗したらエラーを残し、画面の「やり直す」で同じ処理をもう一度呼ぶ。途中まで取れた分は続きから取る
import { existsSync } from "node:fs";
import { resolveTarget, type LlmRole } from "./llmConfig.js";
import { downloadGguf, lastError as llamaError, llamaInstalled, llamaManaged, modelReady } from "./llamaServer.js";
import { env } from "./env.js";
import { embedCacheDir, prepareEmbed } from "./embed.js";

type Step = { state: "idle" | "running" | "done" | "error"; progress: number | null; detail: string | null; error: string | null };
const blank = (): Step => ({ state: "idle", progress: null, detail: null, error: null });
const steps = { model: blank(), embed: blank() };

const roles: LlmRole[] = ["live", "after"];
/** 手元の llama-server を自分で起動して使う役割があるか（外部の API や LLM_BASE_URL だけなら不要） */
const usesLlama = () => llamaManaged() && roles.some((r) => resolveTarget(r).local);

export async function setupStatus() {
  const llama = usesLlama() ? { file: env.llama.file, installed: llamaInstalled(), ready: modelReady(), error: llamaError } : null;
  const embedReady = existsSync(embedCacheDir()) && steps.embed.state !== "running" && (steps.embed.state === "done" || embedCachedOnDisk());
  return {
    llama,
    embedReady,
    steps,
    ready: (!llama || (llama.installed && llama.ready)) && embedReady,
  };
}

function embedCachedOnDisk() {
  // transformers.js は <cacheDir>/<repo>/... に置く。本体（onnx）があれば取得済みとみなす
  return existsSync(`${embedCacheDir()}/onnx-community/ruri-v3-310m-ONNX/onnx/model.onnx`);
}

/** GGUF を取る。続きから取れるので、やり直しは同じ呼び出しでよい */
export function pullModels() {
  if (steps.model.state === "running") return;
  Object.assign(steps.model, { state: "running", progress: null, detail: null, error: null });
  void (async () => {
    try {
      if (usesLlama() && !modelReady()) {
        steps.model.detail = env.llama.file;
        await downloadGguf((loaded, total) => (steps.model.progress = total ? loaded / total : null));
      }
      Object.assign(steps.model, { state: "done", progress: 1 });
    } catch (e) {
      Object.assign(steps.model, { state: "error", error: e instanceof Error ? e.message : String(e) });
    }
  })();
}

export function downloadEmbed() {
  if (steps.embed.state === "running") return;
  Object.assign(steps.embed, { state: "running", progress: null, detail: null, error: null });
  prepareEmbed((file, loaded, total) => {
    // 一番大きいファイル（model.onnx）の進み具合を出す
    if (total > 50_000_000) steps.embed.progress = loaded / total;
    steps.embed.detail = file;
  })
    .then(() => Object.assign(steps.embed, { state: "done", progress: 1 }))
    .catch((e) => Object.assign(steps.embed, { state: "error", error: e instanceof Error ? e.message : String(e) }));
}

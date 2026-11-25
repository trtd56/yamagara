// 初回セットアップ（配布アプリ）。開発ツールなしで入れた人が、最初に要るものをアプリの中で揃える。
// - Ollama 本体：入っていて起動しているかを確かめるだけ（入れ方は画面で案内する）
// - LLM（既定 gemma4:e2b）：Ollama の /api/pull で取る。進み具合を返す
// - 埋め込み ruri-v3：transformers.js で先に取っておく（従来は初回の会議の途中で取っていた）
// どれも失敗したらエラーを残し、画面の「やり直す」で同じ処理をもう一度呼ぶ。途中まで取れた分は各ツールが続きから取る
import { existsSync } from "node:fs";
import { resolveTarget, type LlmRole } from "./llmConfig.js";
import { downloadGguf, lastError as llamaError, modelReady } from "./llamaServer.js";
import { env } from "./env.js";
import { embedCacheDir, prepareEmbed } from "./embed.js";

type Step = { state: "idle" | "running" | "done" | "error"; progress: number | null; detail: string | null; error: string | null };
const blank = (): Step => ({ state: "idle", progress: null, detail: null, error: null });
const steps = { model: blank(), embed: blank() };

const roles: LlmRole[] = ["live", "after"];
/** Ollama を使う役割のモデルと、Ollama の URL（/v1 を外したもの） */
function localModels() {
  const out = new Map<string, string>(); // model -> ollama base
  for (const role of roles) {
    const t = resolveTarget(role);
    if (t.engine === "ollama") out.set(t.model, t.baseURL.replace(/\/v1\/?$/, ""));
  }
  return out;
}
/** 同梱の llama.cpp を使う役割があるか */
const usesLlama = () => roles.some((r) => resolveTarget(r).engine === "llamacpp");

async function ollamaTags(base: string): Promise<string[] | null> {
  try {
    const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    const j = (await r.json()) as { models?: { name: string }[] };
    return (j.models ?? []).map((m) => m.name);
  } catch {
    return null;
  }
}

const hasModel = (tags: string[], model: string) => tags.some((t) => t === model || t === `${model}:latest`);

export async function setupStatus() {
  const models = localModels();
  let ollama: "unused" | "running" | "missing" | "stopped" = "unused";
  const missingModels: string[] = [];
  for (const [model, base] of models) {
    const tags = await ollamaTags(base);
    if (!tags) {
      ollama = existsSync("/Applications/Ollama.app") || existsSync("/opt/homebrew/bin/ollama") || existsSync("/usr/local/bin/ollama") ? "stopped" : "missing";
      missingModels.push(model);
      continue;
    }
    if (ollama === "unused") ollama = "running";
    if (!hasModel(tags, model)) missingModels.push(model);
  }
  const llama = usesLlama() ? { file: env.llama.file, ready: modelReady(), error: llamaError } : null;
  if (llama && !llama.ready) missingModels.push(env.llama.file);
  const embedReady = existsSync(embedCacheDir()) && steps.embed.state !== "running" && (steps.embed.state === "done" || embedCachedOnDisk());
  return {
    ollama,
    models: [...models.keys(), ...(llama ? [env.llama.file] : [])],
    llama,
    missingModels,
    embedReady,
    steps,
    ready: (ollama === "unused" || ollama === "running") && missingModels.length === 0 && embedReady,
  };
}

function embedCachedOnDisk() {
  // transformers.js は <cacheDir>/<repo>/... に置く。本体（onnx）があれば取得済みとみなす
  return existsSync(`${embedCacheDir()}/onnx-community/ruri-v3-310m-ONNX/onnx/model.onnx`);
}

/** Ollama にモデルを取らせる。続きから取れるので、やり直しは同じ呼び出しでよい */
export function pullModels() {
  if (steps.model.state === "running") return;
  Object.assign(steps.model, { state: "running", progress: null, detail: null, error: null });
  void (async () => {
    try {
      if (usesLlama() && !modelReady()) {
        steps.model.detail = env.llama.file;
        await downloadGguf((loaded, total) => (steps.model.progress = total ? loaded / total : null));
      }
      for (const [model, base] of localModels()) {
        const tags = await ollamaTags(base);
        if (!tags) throw new Error("Ollama に接続できません。Ollama を起動してからやり直してください");
        if (hasModel(tags, model)) continue;
        steps.model.detail = model;
        const r = await fetch(`${base}/api/pull`, { method: "POST", body: JSON.stringify({ model, stream: true }) });
        if (!r.ok || !r.body) throw new Error(`取得を始められませんでした（${r.status}）`);
        let buf = "";
        const dec = new TextDecoder();
        for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line) continue;
            const ev = JSON.parse(line) as { status?: string; total?: number; completed?: number; error?: string };
            if (ev.error) throw new Error(ev.error);
            if (ev.total && ev.completed !== undefined) steps.model.progress = ev.completed / ev.total;
            if (ev.status) steps.model.detail = `${model}: ${ev.status}`;
          }
        }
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

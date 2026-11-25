// 手元の LLM（llama.cpp の llama-server）の起動・停止と、GGUF の取得。
// llama-server は配布アプリでは同梱、ソースから動かすときは `pnpm llama` で native/llama/ に取る。
// LLM_BASE_URL で別のサーバーを指定したときは何もしない
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { env } from "./env.js";

const L = env.llama;
/** llama-server を自分で起動する設定か（LLM_BASE_URL を指定していない） */
export const llamaManaged = () => !!L.bin;
/** llama-server の実行ファイルがあるか */
export const llamaInstalled = () => !!L.bin && existsSync(resolve(L.bin));
const llamaEnabled = () => llamaManaged() && llamaInstalled();
export const modelPath = () => resolve(L.modelsDir, L.file);
export const modelReady = () => existsSync(modelPath());
const pidFile = () => resolve(L.modelsDir, "llama-server.pid");
const base = () => `http://127.0.0.1:${L.port}`;

let child: ChildProcess | null = null;
let starting: Promise<void> | null = null;
export let lastError: string | null = null;

async function healthy() {
  try {
    const r = await fetch(`${base()}/health`, { signal: AbortSignal.timeout(1000) });
    return r.ok;
  } catch {
    return false;
  }
}

/** 前回 Node が強制終了されて残った llama-server を止める */
function killStale() {
  try {
    const pid = Number(readFileSync(pidFile(), "utf8"));
    if (pid) process.kill(pid, "SIGTERM");
  } catch {}
  try {
    unlinkSync(pidFile());
  } catch {}
}

/** モデルが取得済みなら llama-server を起動し、応答できるまで待つ。起動済みなら何もしない */
export function ensureLlama(): Promise<void> {
  if (!llamaEnabled() || !modelReady()) return Promise.resolve();
  if (child && child.exitCode === null) return starting ?? Promise.resolve();
  starting = (async () => {
    killStale();
    lastError = null;
    const args = ["-m", modelPath(), "--host", "127.0.0.1", "--port", String(L.port), "-c", String(L.ctx), "-ngl", "99", "--no-webui", "-a", env.llm.model, "--jinja"];
    const p = spawn(resolve(L.bin), args, { stdio: ["ignore", "ignore", "pipe"] });
    child = p;
    // llama-server がいるだけで Node が終わらなくならないようにする（終了時は exit で止める）
    p.unref();
    (p.stderr as unknown as { unref?: () => void }).unref?.();
    let tail = "";
    p.stderr!.on("data", (d) => (tail = (tail + d).slice(-2000)));
    p.on("exit", (code) => {
      if (child === p) child = null;
      if (code) lastError = `llama-server が終了しました（${code}）: ${tail.split("\n").slice(-3).join(" ")}`;
    });
    if (p.pid) writeFileSync(pidFile(), String(p.pid));
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline && child === p) {
      if (await healthy()) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (child === p) lastError = "llama-server の起動が間に合いませんでした";
  })().finally(() => (starting = null));
  return starting;
}

export function stopLlama() {
  child?.kill("SIGTERM");
  child = null;
  try {
    unlinkSync(pidFile());
  } catch {}
}
process.on("exit", stopLlama);
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => process.exit(0));

/** Hugging Face から GGUF を取る。.part に書き、途中で切れたら続きから取る */
export async function downloadGguf(progress: (loaded: number, total: number) => void) {
  mkdirSync(L.modelsDir, { recursive: true });
  const part = `${modelPath()}.part`;
  const have = existsSync(part) ? statSync(part).size : 0;
  const url = `https://huggingface.co/${L.repo}/resolve/main/${L.file}`;
  const r = await fetch(url, { headers: have ? { Range: `bytes=${have}-` } : {} });
  if (!r.ok || !r.body) throw new Error(`ダウンロードを始められませんでした（${r.status}）`);
  const resumed = r.status === 206;
  const total = Number(r.headers.get("content-length") ?? 0) + (resumed ? have : 0);
  let loaded = resumed ? have : 0;
  const out = createWriteStream(part, { flags: resumed ? "a" : "w" });
  try {
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      if (!out.write(chunk)) await new Promise<void>((res) => out.once("drain", () => res()));
      loaded += chunk.length;
      progress(loaded, total);
    }
  } finally {
    await new Promise<void>((res) => out.end(() => res()));
  }
  if (total && statSync(part).size !== total) throw new Error("ダウンロードが途中で切れました。やり直すと続きから取ります");
  renameSync(part, modelPath());
  await ensureLlama();
  if (lastError) throw new Error(lastError);
}


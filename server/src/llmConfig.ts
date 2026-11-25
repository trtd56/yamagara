// LLM の呼び先の設定（#159）。既定は手元（Ollama など .env の LLM_* / RECAP_*）のまま。
// 設定画面で、会議中（live: 今の話題・見出し・雑談判定など）と会議の後（after: Next Action・要約・決定事項など）ごとに
// プロバイダ・モデルを選べる。API キーは DB ではなく macOS のキーチェーンに置く
import { execFile, execFileSync } from "node:child_process";
import OpenAI from "openai";
import { db } from "./db.js";
import { env } from "./env.js";

export type LlmRole = "live" | "after";
export type Provider = "local" | "ollama" | "openai" | "anthropic" | "compatible";
export type RoleConfig = { provider: Provider; model: string; baseURL: string };

export const PROVIDERS: Record<Provider, { label: string; baseURL: string | null; needsKey: boolean }> = {
  local: { label: env.llama.bin ? "手元（同梱の llama.cpp。外部に送らない）" : "手元（Ollama など。外部に送らない）", baseURL: null, needsKey: false },
  // 配布アプリでも、すでに入れている Ollama を使えるようにする（キー不要）
  ollama: { label: "Ollama（手元。外部に送らない）", baseURL: "http://localhost:11434/v1", needsKey: false },
  openai: { label: "OpenAI", baseURL: "https://api.openai.com/v1", needsKey: true },
  // Anthropic の OpenAI SDK 互換の口
  anthropic: { label: "Anthropic", baseURL: "https://api.anthropic.com/v1/", needsKey: true },
  compatible: { label: "OpenAI 互換（URL を指定）", baseURL: null, needsKey: true },
};

const settingKey = (role: LlmRole) => `llm_${role}`;

db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

/** .env のまま（手元）の設定 */
function localDefault(role: LlmRole): RoleConfig {
  return role === "live"
    ? { provider: "local", model: env.recap.model, baseURL: env.recap.baseURL }
    : { provider: "local", model: env.llm.model, baseURL: env.llm.baseURL };
}

export function roleConfig(role: LlmRole): RoleConfig {
  const raw = (db.prepare("SELECT value FROM settings WHERE key = ?").get(settingKey(role)) as { value: string } | undefined)?.value;
  if (!raw) return localDefault(role);
  try {
    const c = JSON.parse(raw) as Partial<RoleConfig>;
    if (!c.provider || c.provider === "local" || !(c.provider in PROVIDERS)) return localDefault(role);
    return { provider: c.provider, model: c.model ?? "", baseURL: PROVIDERS[c.provider].baseURL ?? c.baseURL ?? "" };
  } catch {
    return localDefault(role);
  }
}

// --- キーチェーン。読み書きはアプリ（Rust の Security framework）に任せ、キーは標準入出力だけで受け渡す。
// コマンドの引数やログにキーを載せない（ps で他のプロセスから見えないように）。キーはメモリにだけ置き、画面にも出さない
const keyCache = new Map<Provider, string | null>();

/** アプリが起動時に渡す実行ファイルのパス。pnpm dev など、アプリ外で動かしたときは無い */
const helper = () => process.env.YAMAGARA_KEYCHAIN_HELPER || "";

function runHelper(args: string[], input?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = execFile(helper(), ["keychain", ...args], { encoding: "utf8", timeout: 10_000 }, (e, out) =>
      resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out: String(out ?? "") }),
    );
    p.stdin?.end(input ?? "");
  });
}

export function readKey(provider: Provider): string | null {
  if (keyCache.has(provider)) return keyCache.get(provider)!;
  let key: string | null = null;
  if (helper()) {
    try {
      key = execFileSync(helper(), ["keychain", "get", provider], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim() || null;
    } catch {
      key = null;
    }
  }
  keyCache.set(provider, key);
  return key;
}

export async function saveKey(provider: Provider, key: string): Promise<void> {
  if (!helper()) throw new Error("API キーの保存は Yamagara アプリから起動したときだけできます");
  const r = await runHelper(["set", provider], key);
  keyCache.delete(provider);
  if (r.code !== 0) throw new Error("キーチェーンに保存できませんでした");
}

export async function deleteKey(provider: Provider): Promise<void> {
  if (helper()) await runHelper(["delete", provider]);
  keyCache.delete(provider);
}

/** 画面に返す設定。キーは「保存済みか」だけ */
export function llmSettings() {
  const roles = (["live", "after"] as const).map((role) => {
    const c = roleConfig(role);
    return { role, ...c, hasKey: PROVIDERS[c.provider].needsKey && !!readKey(c.provider) };
  });
  return {
    roles,
    providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, baseURL: p.baseURL, needsKey: p.needsKey, hasKey: p.needsKey && !!readKey(id as Provider) })),
    local: { live: localDefault("live"), after: localDefault("after") },
  };
}

export async function setRoleConfig(role: LlmRole, input: { provider: Provider; model?: string; baseURL?: string; apiKey?: string }) {
  if (role !== "live" && role !== "after") throw new Error("用途が不正です");
  const p = PROVIDERS[input.provider];
  if (!p) throw new Error("プロバイダが不正です");
  if (input.provider === "local") {
    db.prepare("DELETE FROM settings WHERE key = ?").run(settingKey(role));
    return llmSettings();
  }
  const model = (input.model ?? "").trim();
  if (!model) throw new Error("モデル名を入れてください");
  const baseURL = p.baseURL ?? (input.baseURL ?? "").trim();
  if (!/^https?:\/\//.test(baseURL)) throw new Error("URL は http:// か https:// で始めてください");
  if (input.apiKey?.trim()) await saveKey(input.provider, input.apiKey.trim());
  if (p.needsKey && !readKey(input.provider)) throw new Error("API キーを入れてください（キーチェーンに保存します）");
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(settingKey(role), JSON.stringify({ provider: input.provider, model, baseURL }));
  return llmSettings();
}

// --- 呼び出し先
const clients = new Map<string, OpenAI>();

/** engine: 手元の LLM の種類。思考の切り方と先読みが違う */
export type Target = { client: OpenAI; model: string; local: boolean; provider: Provider; engine: "ollama" | "llamacpp" | "remote"; baseURL: string };

export function resolveTarget(role: LlmRole): Target {
  const c = roleConfig(role);
  const apiKey = c.provider === "local" ? (role === "live" ? env.recap.apiKey : env.llm.apiKey) : c.provider === "ollama" ? "ollama" : readKey(c.provider) ?? "no-key";
  // 会議中の処理は速さ優先で早めに切る。会議の後の処理は長い書き起こしを読むので長めに待つ
  const timeout = role === "live" ? 60 * 1000 : 20 * 60 * 1000;
  const id = `${c.baseURL}|${apiKey}|${timeout}`;
  if (!clients.has(id)) clients.set(id, new OpenAI({ baseURL: c.baseURL, apiKey, timeout }));
  const local = c.provider === "local" || c.provider === "ollama";
  const engine = !local ? "remote" : c.provider === "local" && env.llama.bin && c.baseURL.includes(`:${env.llama.port}/`) ? "llamacpp" : "ollama";
  return { client: clients.get(id)!, model: c.model, local, provider: c.provider, engine, baseURL: c.baseURL };
}

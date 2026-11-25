import { readFileSync } from "node:fs";

// 依存を増やさないための最小 .env ローダー
// 配布アプリでは YAMAGARA_ENV_FILE でアプリのデータフォルダの .env を読む
// テストでは YAMAGARA_SKIP_ENV_FILE=1 で .env を読まない（既定は従来どおり）
if (process.env.YAMAGARA_SKIP_ENV_FILE !== "1") {
  try {
    for (const line of readFileSync(process.env.YAMAGARA_ENV_FILE || ".env", "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  } catch {}
}

const e = (k: string, d = "") => process.env[k] || d;

// 既定ではすべての機能（議事録・Recap・見出し付けなど）を1つの小さいローカルモデルで動かす
const OLLAMA_MODEL = "gemma4:e2b";
// 配布アプリは llama.cpp（llama-server）を同梱し、GGUF を初回に Hugging Face から取る。
// LLAMA_SERVER_BIN があればそれを「手元」の LLM にする。無ければ従来どおり Ollama
const llamaBin = e("LLAMA_SERVER_BIN");
const llamaPort = Number(e("LLAMA_PORT", "8788"));
export const llama = {
  bin: llamaBin,
  port: llamaPort,
  // Ollama の gemma4:e2b と同じ量子化（Q4_K_M）
  repo: e("LLAMA_GGUF_REPO", "unsloth/gemma-4-E2B-it-GGUF"),
  file: e("LLAMA_GGUF_FILE", "gemma-4-E2B-it-Q4_K_M.gguf"),
  modelsDir: e("LLAMA_MODELS_DIR", `${e("DATA_DIR", "data")}/models`),
  ctx: Number(e("LLAMA_CTX", "16384")),
};
const DEFAULT_BASE = llamaBin ? `http://127.0.0.1:${llamaPort}/v1` : "http://localhost:11434/v1";
const DEFAULT_MODEL = llamaBin ? "gemma-4-e2b" : OLLAMA_MODEL;

export const env = {
  port: Number(e("PORT", "8787")),
  dataDir: e("DATA_DIR", "data"),
  llama,
  llm: {
    baseURL: e("LLM_BASE_URL", DEFAULT_BASE),
    apiKey: e("LLM_API_KEY", "ollama"),
    model: e("LLM_MODEL", DEFAULT_MODEL),
  },
  // テスト専用: YAMAGARA_TEST_MODE=1 のときだけ会議検知を止められる
  noDetector: process.env.YAMAGARA_TEST_MODE === "1" && process.env.YAMAGARA_TEST_NO_DETECTOR === "1",
  // 会議中の「今なんの話？」要約。速さが最優先なので、議事録用とは別の軽量モデルを指定できる（未指定なら議事録用と同じ）
  recap: {
    baseURL: e("RECAP_BASE_URL", e("LLM_BASE_URL", DEFAULT_BASE)),
    apiKey: e("RECAP_API_KEY", e("LLM_API_KEY", "ollama")),
    model: e("RECAP_MODEL", e("LLM_MODEL", DEFAULT_MODEL)),
    // Ollamaでモデルをメモリに置いておく時間。既定の5分だと、少し間が空くと次の要約でロード待ちになる
    keepAlive: e("RECAP_KEEP_ALIVE", "60m"),
    // 直近何分の発話を見るか
    minutes: Number(e("RECAP_MINUTES", "4")),
    // 自分の名前の初期値。初回起動時に「見張り」タブの名前へ取り込み、以降は画面で編集する（#65）
    myNames: e("MY_NAMES").split(",").map((x) => x.trim()).filter(Boolean),
  },
  // 文字起こし: macOS の SpeechAnalyzer（native/apple の speechtx）。モデルはOSが管理する（#50）
  stt: {
    bin: e("STT_BIN", "native/bin/speechtx"),
    locale: e("STT_LOCALE", "ja-JP"),
    // 固有名詞・専門用語の誤認識対策。SpeechAnalyzer の contextualStrings に渡す語彙（カンマ区切り）
    vocab: e("STT_VOCAB", e("WHISPER_VOCAB")).split(",").map((x) => x.trim()).filter(Boolean),
  },
  audiocap: {
    bin: e("AUDIOCAP_BIN", "native/bin/audiocap"),
    // 例: "--no-mic" / "--no-system"
    args: e("AUDIOCAP_ARGS").split(" ").filter(Boolean),
  },
  diarize: {
    bin: e("DIARIZE_BIN", "native/bin/diarize"),
  },
  // 会議の記録の保存先（#89）。未設定なら「Markdown保存」は従来どおり data/exports に置き、自動保存もしない
  records: {
    dir: e("RECORDS_DIR"),
    // 使える変数: {yyyy} {mm} {dd} {HH} {MM}（会議の開始日時）と {title}
    template: e("RECORDS_TEMPLATE", "{yyyy}/{mm}/{yyyy}-{mm}-{dd}-{title}.md"),
  },
  detectAppsExtra: e("DETECT_APPS_EXTRA")
    .split(",")
    .filter((x) => x.includes("="))
    .map((x) => x.split("=") as [string, string]),
};

// 文章の埋め込み（ruri-v3-310m, #88）。transformers.js（ONNX Runtime）で動かすので Python は要らない。
// 初回はモデル（約1.2GB）を Hugging Face から取ってキャッシュする。int8 版は元のモデルとずれるので fp32 を使う
import os from "node:os";
import path from "node:path";
import type { PreTrainedModel, PreTrainedTokenizer } from "@huggingface/transformers";

const MODEL = "onnx-community/ruri-v3-310m-ONNX";
const TOKENIZER = "cl-nagoya/ruri-v3-310m"; // ONNX 版にはトークナイザが入っていないので公式から取る
const CACHE_MAX = 4000;

type Lib = typeof import("@huggingface/transformers");
let loading: Promise<{ tok: PreTrainedTokenizer; model: PreTrainedModel; lib: Lib }> | null = null;
type Progress = (file: string, loaded: number, total: number) => void;
let onProgress: Progress | null = null;
// 既定の置き場所は node_modules の中で、入れ直すと消えるので、ホームのキャッシュに置く
export const embedCacheDir = () => path.join(os.homedir(), ".cache", "yamagara", "transformers");
/** 初回セットアップ用：モデルを先に取って読み込んでおく。取得の進み具合を返す */
export async function prepareEmbed(progress: Progress) {
  onProgress = progress;
  try {
    await load();
  } finally {
    onProgress = null;
  }
}
function load() {
  loading ??= (async () => {
    const t = await import("@huggingface/transformers");
    t.env.cacheDir = embedCacheDir();
    const progress_callback = (p: { status: string; file?: string; loaded?: number; total?: number }) => {
      if (p.status === "progress" && p.file && p.total) onProgress?.(p.file, p.loaded ?? 0, p.total);
    };
    const [tok, model] = await Promise.all([
      t.AutoTokenizer.from_pretrained(TOKENIZER, { progress_callback }),
      t.AutoModel.from_pretrained(MODEL, { dtype: "fp32", progress_callback }),
    ]);
    return { tok, model, lib: t };
  })();
  loading.catch(() => (loading = null)); // 失敗したら次の呼び出しでやり直す
  return loading;
}

// transformers.js は tokenizer.json の Metaspace（prepend_scheme: never）を無視して文頭に「▁」を足すので、
// Python（sentence-transformers）と同じトークン列になるよう取り除いてから、そろえて渡す
const SPACE = 271;
function encode(tok: PreTrainedTokenizer, lib: Lib, texts: string[]) {
  const ids = texts.map((t) => {
    const x = tok.encode(t).slice(0, 8192);
    if (x[1] === SPACE) x.splice(1, 1);
    return x;
  });
  const len = Math.max(...ids.map((x) => x.length));
  const pad = tok.pad_token_id ?? 0;
  const input = new BigInt64Array(ids.length * len);
  const mask = new BigInt64Array(ids.length * len);
  ids.forEach((x, r) => {
    for (let c = 0; c < len; c++) {
      input[r * len + c] = BigInt(c < x.length ? x[c] : pad);
      mask[r * len + c] = c < x.length ? 1n : 0n;
    }
  });
  return { input_ids: new lib.Tensor("int64", input, [ids.length, len]), attention_mask: new lib.Tensor("int64", mask, [ids.length, len]) };
}

// 窓は20秒ずつずれるだけなので、同じ文章を何度も埋め込まないよう覚えておく
const cache = new Map<string, Float32Array>();
let tail: Promise<unknown> = Promise.resolve();

/** 文章ごとの正規化済みベクトル。呼び出しは1本ずつ順に処理する */
export function embed(texts: string[]): Promise<Float32Array[]> {
  const run = async () => {
    const miss = [...new Set(texts.filter((t) => !cache.has(t)))];
    if (miss.length) {
      const { tok, model, lib } = await load();
      for (let i = 0; i < miss.length; i += 8) {
        const batch = miss.slice(i, i + 8);
        const inputs = encode(tok, lib, batch);
        const { last_hidden_state } = await model(inputs);
        const v = lib.mean_pooling(last_hidden_state, inputs.attention_mask).normalize(2, -1);
        const dim = v.dims[1];
        const data = v.data as Float32Array;
        batch.forEach((t, j) => cache.set(t, data.slice(j * dim, (j + 1) * dim)));
      }
    }
    const out = texts.map((t) => cache.get(t)!);
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
    return out;
  };
  const result = tail.then(run, run);
  tail = result.catch(() => {});
  return result;
}

// 初回セットアップ（配布アプリ）。足りないもの（Ollama・LLM・埋め込みモデル）を順に揃える。揃えば何も出さない
import { useEffect, useState } from "react";
import { api, type SetupStatus, type SetupStep } from "./api";

function Bar({ step }: { step: SetupStep }) {
  if (step.state !== "running") return null;
  return (
    <div className="setup-progress">
      <progress value={step.progress ?? undefined} max={1} />
      <small>{step.progress != null ? `${Math.round(step.progress * 100)}%` : "準備中…"} {step.detail ?? ""}</small>
    </div>
  );
}

export function SetupPanel() {
  const [s, setS] = useState<SetupStatus | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = () => api.setup().then((x) => alive && setS(x)).catch(() => {});
    tick();
    const t = setInterval(tick, 1500);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  if (!s || s.ready) return null;
  const ollamaOk = s.ollama === "running" || s.ollama === "unused";
  const { model, embed } = s.steps;
  return (
    <div className="banner setup">
      <strong>はじめに必要なものを揃えます</strong>
      <ol>
        {(s.ollama !== "unused" || !s.llama) && <li>
          Ollama（手元で LLM を動かすアプリ）：
          {s.ollama === "unused" && " 外部の LLM を使う設定なので不要です"}
          {s.ollama === "running" && " ✓ 起動しています"}
          {s.ollama === "stopped" && " 入っていますが起動していません。Ollama を開いてください"}
          {s.ollama === "missing" && (
            <>
              {" "}見つかりません。<a href="https://ollama.com/download" target="_blank" rel="noreferrer">ollama.com/download</a> から入れて、起動してください
            </>
          )}
        </li>}
        {(s.ollama !== "unused" || s.llama) && (
          <li>
            LLM（{s.models.join(", ")}、約3GB）：
            {s.missingModels.length === 0 ? (
              " ✓ 取得済み"
            ) : (
              <>
                {" "}
                <button disabled={!ollamaOk || model.state === "running"} onClick={() => api.setupModel()}>
                  {model.state === "error" ? "やり直す" : "ダウンロード"}
                </button>
                <Bar step={model} />
                {model.state === "error" && <div className="error">{model.error}</div>}
              </>
            )}
            {s.llama?.error && <div className="error">{s.llama.error}</div>}
          </li>
        )}
        <li>
          話題を区切る埋め込みモデル（ruri-v3、約1.2GB）：
          {s.embedReady ? (
            " ✓ 取得済み"
          ) : (
            <>
              {" "}
              <button disabled={embed.state === "running"} onClick={() => api.setupEmbed()}>
                {embed.state === "error" ? "やり直す" : "ダウンロード"}
              </button>
              <Bar step={embed} />
              {embed.state === "error" && <div className="error">{embed.error}</div>}
            </>
          )}
        </li>
        <li>
          初めて録音するとき、macOS が「マイク」と「画面収録とシステムオーディオ録音」の許可を求めます。どちらも許可してください。
          あとから変えるときは システム設定 › プライバシーとセキュリティ から。
        </li>
      </ol>
    </div>
  );
}

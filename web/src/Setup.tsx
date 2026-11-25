// 初回セットアップ。足りないもの（llama-server・LLM・埋め込みモデル）を順に揃える。揃えば何も出さない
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
  const { model, embed } = s.steps;
  const llama = s.llama;
  return (
    <div className="banner setup">
      <strong>はじめに必要なものを揃えます</strong>
      <ol>
        {llama && !llama.installed && (
          <li>
            llama.cpp（手元で LLM を動かす llama-server）：見つかりません。ソースから動かしているときは、リポジトリで <code>pnpm llama</code> を実行してから起動し直してください
          </li>
        )}
        {llama && (
          <li>
            LLM（{llama.file}、約3GB）：
            {llama.ready ? (
              " ✓ 取得済み"
            ) : (
              <>
                {" "}
                <button disabled={model.state === "running"} onClick={() => api.setupModel()}>
                  {model.state === "error" ? "やり直す" : "ダウンロード"}
                </button>
                <Bar step={model} />
                {model.state === "error" && <div className="error">{model.error}</div>}
              </>
            )}
            {llama.error && <div className="error">{llama.error}</div>}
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

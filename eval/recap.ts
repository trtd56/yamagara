// 「今なんの話？」要約のモデル比較: pnpm eval:recap --meeting <id> [--models a,b,c] [--at <mm:ss>]
// 既存会議の文字起こしの指定時点（既定は最後）から直近 RECAP_MINUTES 分を、モデルごとに要約させて速度と出力を並べる。DBには書き込まない。
import { env } from "../server/src/env.js";
import { recapRecent } from "../server/src/llm.js";
import { getSegments, transcriptText } from "../server/src/meetings.js";
import { isBackchannel } from "../server/src/text.js";

const args = process.argv.slice(2);
const opt = (n: string) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);
const id = opt("meeting");
if (!id) throw new Error("--meeting <id> が必要です");
const models = (opt("models") ?? env.recap.model).split(",");
const at = opt("at");

const segs = getSegments(id);
const atMs = at ? (Number(at.split(":")[0]) * 60 + Number(at.split(":")[1])) * 1000 : (segs.at(-1)?.start_ms ?? 0);
const recent = segs.filter((s) => s.start_ms <= atMs && s.start_ms >= atMs - env.recap.minutes * 60_000 && !isBackchannel(s.text));
const text = transcriptText(recent);
console.log(`入力: ${recent.length}発話 / ${text.length}文字\n`);

for (const model of models) {
  try {
    await recapRecent(text, model).catch(() => {}); // 初回はモデルのロードが入るので捨てる
    const times: number[] = [];
    let out;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      out = await recapRecent(text, model);
      times.push((performance.now() - t0) / 1000);
    }
    console.log(`## ${model}  (${times.map((t) => t.toFixed(1)).join("s, ")}s)`);
    console.log(JSON.stringify(out, null, 2), "\n");
  } catch (e) {
    console.log(`## ${model}  失敗: ${e}\n`);
  }
}

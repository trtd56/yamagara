// 正解データの下書きを、別系統のモデル(Codex)に文字起こしから作らせる: pnpm eval:codex <meetingId...> [--model M]
// 文字起こし全文を外部(Codex)に送るので、送ってよい会議だけを指定すること。
// 出力は eval/gold/<id>.json（reviewed:false）。確認・修正して reviewed を true にする。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { getMeeting, getSegments, transcriptText } from "../server/src/meetings.js";

const args = process.argv.slice(2);
const mi = args.indexOf("--model");
const model = mi >= 0 ? args.splice(mi, 2)[1] : null;
if (!args.length) (console.error("usage: pnpm eval:codex <meetingId...> [--model M]"), process.exit(1));

const SCHEMA = {
  type: "object",
  properties: { decisions: { type: "array", items: { type: "string" } }, todos: { type: "array", items: { type: "string" } } },
  required: ["decisions", "todos"],
  additionalProperties: false,
};
mkdirSync("eval/.cache", { recursive: true });
writeFileSync("eval/.cache/gold-schema.json", JSON.stringify(SCHEMA));

const PROMPT = `以下は会議の音声認識による文字起こしです（誤字・不自然な区切りを含みます）。この会議の議事録の正解データを作ってください。
- decisions: 会議で決まった方針・仕様・スケジュールなど、後から参照する価値のある決定。最大10件。雑談、細かい進め方の合意、当たり前の確認は除く。過去に決まった話や、これから議論する話は含めない。
- todos: 会議の結果として誰かが実行する具体的な行動。担当者や期限は書かず、やることだけを1文で書く。
- 話者が実際に述べたことだけを根拠にし、推測で足さない。意味を反転させない。該当が無ければ空配列。
- 日本語で書く。`;

for (const id of args) {
  const meeting = getMeeting(id);
  const path = `eval/gold/${id}.json`;
  if (!meeting) { console.warn(`会議が見つかりません: ${id}`); continue; }
  if (existsSync(path)) { console.warn(`${path} は既にあります。スキップ`); continue; }
  const out = `eval/.cache/codex-${id}.json`;
  const input = `${PROMPT}\n\n会議名: ${meeting.title}\n\n# 文字起こし\n${transcriptText(getSegments(id))}`;
  console.log(`Codexに送信: ${meeting.title}`);
  const r = spawnSync(
    "codex",
    ["exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "--output-schema", "eval/.cache/gold-schema.json", "-o", out, ...(model ? ["-m", model] : []), "-"],
    { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.status !== 0 || !existsSync(out)) { console.warn(`失敗: ${id}\n${r.stderr?.slice(-500)}`); continue; }
  const res = JSON.parse(readFileSync(out, "utf8")) as { decisions: string[]; todos: string[] };
  mkdirSync("eval/gold", { recursive: true });
  writeFileSync(path, JSON.stringify({ meetingId: id, title: meeting.title, reviewed: false, source: "codex", note: "Codexが文字起こしから作成。確認・修正してから reviewed を true にする", ...res }, null, 2) + "\n");
  console.log(`  → ${path} (決定${res.decisions.length}件 / ToDo${res.todos.length}件)`);
}

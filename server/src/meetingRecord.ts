import type { MeetingSummary } from "./llm.js";
import { fmt } from "./meetings.js";
import type { NextAction } from "./nextActions.js";
import type { Moment } from "./strip.js";

// 会議の記録（#61）の書き出し。議事録（#60で削除）の代わりに、呼ばれた瞬間・話題の移り変わり・文字起こしを出す。
// summary は会議の終わりに作った要約と決定事項（#171）。まだ無ければ null
export type MeetingRecord = { title: string; startedAt: string; moments: Moment[]; transcript: string; nextActions?: NextAction[]; summary?: MeetingSummary | null };

/** Next Actionの1行（#110）。本人の担当は【自分】を付ける */
export const actionLine = (a: NextAction) =>
  `- [ ] ${a.mine ? "【自分】" : ""}${a.text}${a.assignee ? `（${a.assignee}）` : ""}${a.due ? ` 期限: ${a.due}` : ""}${a.startMs !== null ? ` [${fmt(a.startMs)}]` : ""}`;

export const momentLine = (m: Moment) => `${fmt(m.startMs)} ${m.speaker ? `${m.speaker}: ` : ""}${m.text}`;

export function toMarkdown(r: MeetingRecord): string {
  const mentions = r.moments.filter((m) => m.kind === "mention");
  const topics = r.moments.filter((m) => m.kind === "topic");
  const lines = [`# ${r.title}`, "", `- 日時: ${r.startedAt}`, ""];
  if (r.summary) {
    if (r.summary.summary) lines.push("## 要約", r.summary.summary, "");
    lines.push("## 決定事項", ...(r.summary.decisions.length ? r.summary.decisions.map((d) => `- ${d}`) : ["- なし"]), "");
  }
  if (r.nextActions?.length) lines.push("## Next Action", ...r.nextActions.map(actionLine), "");
  if (mentions.length) lines.push("## あなたに関係した瞬間", ...mentions.map((m) => `- ${momentLine(m)}`), "");
  if (topics.length) lines.push("## 話題の移り変わり", ...topics.map((m) => `- ${momentLine(m)}`), "");
  if (r.transcript) lines.push("## 文字起こし", r.transcript, "");
  return lines.join("\n");
}

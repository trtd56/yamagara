// 会議のNext Actionと、それがユーザー本人の担当か（#110）。会議の終わりに1回抜き出して残す
import { db } from "./db.js";
import { myNames } from "./keywords.js";
import { extractNextActions } from "./llm.js";
import { getSegments, speakerNames, transcriptText } from "./meetings.js";
import { MIC_SPEAKER } from "./speakers.js";
import { clipMiddle } from "./text.js";

export type NextAction = { text: string; assignee: string | null; due: string | null; mine: boolean; startMs: number | null };

// 長い会議は頭と終わりを残して中ほどを省く（決まったことは終盤にまとまりやすい）
const MAX_INPUT = 24_000;

/** "mm:ss" / "h:mm:ss" をミリ秒に */
export function parseTime(t: string | null): number | null {
  if (!t) return null;
  const parts = t.replace(/[[\]]/g, "").trim().split(":").map(Number);
  if (parts.length < 2 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((s, n) => s * 60 + n, 0) * 1000;
}

/** 担当者の名前が本人の名前と一致するか。LLMが unknown と答えたときの補い */
export const isMe = (assignee: string | null, me: string[]) => !!assignee && me.some((n) => assignee.includes(n) || n.includes(assignee));

export function listNextActions(meetingId: string): NextAction[] {
  return (db.prepare("SELECT text, assignee, due, mine, start_ms FROM next_actions WHERE meeting_id = ? ORDER BY mine DESC, idx").all(meetingId) as {
    text: string;
    assignee: string | null;
    due: string | null;
    mine: number;
    start_ms: number | null;
  }[]).map((r) => ({ text: r.text, assignee: r.assignee, due: r.due, mine: !!r.mine, startMs: r.start_ms }));
}

export async function buildNextActions(meetingId: string): Promise<NextAction[]> {
  const text = clipMiddle(transcriptText(getSegments(meetingId)), MAX_INPUT);
  const micName = speakerNames(meetingId).get(MIC_SPEAKER);
  const me = [...new Set([...myNames(), MIC_SPEAKER, ...(micName ? [micName] : [])])];
  const drafts = text ? await extractNextActions(text, me) : [];
  const save = db.transaction(() => {
    db.prepare("DELETE FROM next_actions WHERE meeting_id = ?").run(meetingId);
    const ins = db.prepare("INSERT INTO next_actions (meeting_id, idx, text, assignee, due, mine, start_ms) VALUES (?, ?, ?, ?, ?, ?, ?)");
    drafts.forEach((a, i) => {
      const mine = a.owner === "me" || (a.owner === "unknown" && isMe(a.assignee, me));
      ins.run(meetingId, i, a.text, a.assignee, a.due, mine ? 1 : 0, parseTime(a.time));
    });
  });
  save();
  return listNextActions(meetingId);
}

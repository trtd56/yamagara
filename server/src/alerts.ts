// 会議中の通知（#153）。廃止した小ウィンドウ（目次）の「気づかせる」役を Mac の通知で担う。
// 第1弾は、名前が出た／呼ばれた（依頼の言い回しが近ければ「依頼かも」）と、ミュートのまま話しているかも。
// 会議の邪魔にならないよう、全体で1分に2件まで、ミュートは同じ会議で5分に1回までにし、あふれた分は「ほか N件」にまとめる
import { getSegments } from "./meetings.js";
import { todoMarks } from "./marks.js";
import { notify } from "./notifications.js";

export const RATE_WINDOW_MS = 60_000;
export const RATE_MAX = 2;
export const MUTE_EVERY_MS = 5 * 60_000;
// 古い印は通知しない（サーバーの再起動で、会議の頭の分がまとめて出ないように）
export const FRESH_MS = 2 * 60_000;
// 依頼かもの通知は、この時間内に先に出た名前の通知を兼ねる
const TODO_COVERS_MS = 60_000;
const EXCERPT = 80;

type Hit = { startMs: number; speaker?: string | null; text: string };
export type AlertInput = { meetingId: string; nowMs: number; mentions: Hit[]; todos: Hit[]; mute: Hit | null };
export type Alert = { kind: "mute" | "todo" | "mention"; title: string; body: string };
export type AlertState = { meetingId: string | null; seen: Set<string>; sentAt: number[]; lastMuteAt: number; pending: (Alert & { startMs: number })[] };

export const newAlertState = (): AlertState => ({ meetingId: null, seen: new Set(), sentAt: [], lastMuteAt: -Infinity, pending: [] });

const cut = (s: string) => (s.length > EXCERPT ? `${s.slice(0, EXCERPT)}…` : s);
const line = (h: Hit) => cut(h.speaker ? `${h.speaker}: ${h.text}` : h.text);
const PRIORITY: Record<Alert["kind"], number> = { mute: 0, todo: 1, mention: 2 };

/** 今回出す通知を決める（純粋な判断。state は書き換える） */
export function planAlerts(state: AlertState, input: AlertInput, now: number): Alert[] {
  if (state.meetingId !== input.meetingId) Object.assign(state, newAlertState(), { meetingId: input.meetingId });
  const fresh = (h: { startMs: number }) => h.startMs >= input.nowMs - FRESH_MS;
  const firstTime = (key: string) => (state.seen.has(key) ? false : (state.seen.add(key), true));

  const todos = input.todos.filter((t) => firstTime(`todo-${t.startMs}`) && fresh(t));
  for (const t of todos) state.pending.push({ kind: "todo", title: "📣 あなたへの依頼かも", body: line(t), startMs: t.startMs });
  for (const m of input.mentions) {
    if (!firstTime(`mention-${m.startMs}`) || !fresh(m)) continue;
    // 依頼かもの通知が出る（出た）名前は、重ねて出さない
    if (input.todos.some((t) => t.startMs >= m.startMs && t.startMs - m.startMs <= TODO_COVERS_MS)) continue;
    state.pending.push({ kind: "mention", title: "📣 名前が出ました", body: line(m), startMs: m.startMs });
  }
  const mute = input.mute;
  if (mute && firstTime(`mute-${mute.startMs}`) && fresh(mute) && now - state.lastMuteAt >= MUTE_EVERY_MS) {
    state.pending.push({ kind: "mute", title: "🎤 ミュートのまま話しているかも", body: `「${cut(mute.text)}」`, startMs: mute.startMs });
    state.lastMuteAt = now;
  }

  state.pending = state.pending.filter((p) => p.startMs >= input.nowMs - FRESH_MS);
  state.sentAt = state.sentAt.filter((t) => now - t < RATE_WINDOW_MS);
  const room = RATE_MAX - state.sentAt.length;
  if (room <= 0 || !state.pending.length) return [];
  const queue = [...state.pending].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || b.startMs - a.startMs);
  state.pending = [];
  const out: Alert[] = queue.slice(0, room).map(({ kind, title, body }) => ({ kind, title, body }));
  const rest = queue.length - out.length;
  if (rest > 0) out[out.length - 1] = { ...out[out.length - 1], body: `${out[out.length - 1].body}（ほか ${rest}件）` };
  for (const _ of out) state.sentAt.push(now);
  return out;
}

const state = newAlertState();

/** 録音中の会議の様子（strip の記録ループが3秒ごとに作る）を見て、新しい印を通知する */
export function checkAlerts(s: { meeting: { id: string } | null; mentions?: Hit[]; mute?: Hit | null }) {
  if (!s.meeting) return;
  const segs = getSegments(s.meeting.id);
  const nowMs = segs.at(-1)?.start_ms ?? 0;
  const todos = todoMarks(segs.filter((x) => x.start_ms >= nowMs - FRESH_MS));
  for (const a of planAlerts(state, { meetingId: s.meeting.id, nowMs, mentions: s.mentions ?? [], todos, mute: s.mute ?? null }, Date.now())) notify(a.title, a.body);
}

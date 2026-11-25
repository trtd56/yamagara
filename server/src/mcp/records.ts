// MCP で外に出す会議の記録。yamagara.db を読むだけで、書き込み・LLM の呼び出しはしない。
// 構造（話題の区間・話者の名前・Next Action・決定事項・印）をそのまま返し、外部の LLM が書き起こし全体を読まずに答えられるようにする。
// どの会議を出すかは設定 mcp_access（off | shared | all）で決める。既定は off（何も出さない）
import type Database from "better-sqlite3";
import { graphFromVectors, groupHeads, labelHash, textHash, units } from "../meetingGraphCore.js";
import { normalizeSpeaker } from "../speakers.js";

export type Access = "off" | "shared" | "all";
export const ACCESS_KEY = "mcp_access";
export const ACCESS_VALUES: Access[] = ["off", "shared", "all"];

type DB = Database.Database;
type MeetingRow = { id: string; title: string; status: string; started_at: string; ended_at: string | null };
type SegRow = { start_ms: number; end_ms: number; speaker: string | null; text: string };

const hasTable = (db: DB, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const hasColumn = (db: DB, table: string, col: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);

export function readAccess(db: DB): Access {
  if (!hasTable(db, "settings")) return "off";
  const v = (db.prepare("SELECT value FROM settings WHERE key = ?").get(ACCESS_KEY) as { value: string } | undefined)?.value;
  return ACCESS_VALUES.includes(v as Access) ? (v as Access) : "off";
}

export const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
};

const localDate = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 検索語の照合。全角・半角や大文字小文字の違いは無視する */
const norm = (s: string) => s.normalize("NFKC").toLowerCase();
const termsOf = (q: string) => norm(q).split(/[\s　]+/).filter(Boolean);
const matchesAll = (text: string, terms: string[]) => {
  const t = norm(text);
  return terms.every((x) => t.includes(x));
};

export class RecordsError extends Error {}

/** 会議の記録を読む窓口。access は呼ぶたびに DB から読む（アプリで切り替えたらすぐ効く） */
export class Records {
  constructor(private db: DB, private accessOverride?: Access) {}

  access(): Access {
    return this.accessOverride ?? readAccess(this.db);
  }

  private visibleMeetings(): MeetingRow[] {
    const a = this.access();
    if (a === "off") throw new RecordsError("Yamagara の MCP 連携はオフです。Yamagara の 設定 › 会議の検知と記録 › 「MCP で会議の記録を出す」で有効にしてください。");
    const shared = a === "shared";
    if (shared && !hasTable(this.db, "agent_shares")) return [];
    return this.db
      .prepare(
        `SELECT id, title, status, started_at, ended_at FROM meetings m WHERE status = 'done' ${shared ? "AND EXISTS (SELECT 1 FROM agent_shares s WHERE s.meeting_id = m.id)" : ""} ORDER BY started_at DESC`,
      )
      .all() as MeetingRow[];
  }

  private meeting(id: string): MeetingRow {
    const m = this.visibleMeetings().find((x) => x.id === id);
    if (!m) throw new RecordsError(`会議 ${id} は見つからないか、MCP に出す対象ではありません。list_meetings で id を確かめてください。`);
    return m;
  }

  private inRange(rows: MeetingRow[], since?: string, until?: string) {
    return rows.filter((m) => (!since || localDate(m.started_at) >= since) && (!until || localDate(m.started_at) <= until));
  }

  private names(id: string) {
    const out = new Map<string, string>();
    if (!hasTable(this.db, "speaker_names")) return out;
    const rows = this.db.prepare("SELECT label, name FROM speaker_names WHERE meeting_id = ?").all(id) as { label: string; name: string }[];
    // 新ラベルでの登録を優先する（meetings.ts の speakerNames と同じ）
    for (const r of rows) if (normalizeSpeaker(r.label) !== r.label && !out.has(normalizeSpeaker(r.label))) out.set(normalizeSpeaker(r.label), r.name);
    for (const r of rows) if (normalizeSpeaker(r.label) === r.label) out.set(r.label, r.name);
    return out;
  }

  private segments(id: string) {
    const names = this.names(id);
    return (this.db.prepare("SELECT start_ms, end_ms, speaker, text FROM transcript_segments WHERE meeting_id = ? ORDER BY start_ms").all(id) as SegRow[]).map((s) => {
      const label = normalizeSpeaker(s.speaker);
      return { startMs: s.start_ms, endMs: s.end_ms, speaker: label ? (names.get(label) ?? label) : null, text: s.text };
    });
  }

  /** 話題の区間。次の話題の始まりまでを1つの塊とする */
  private topics(id: string, segs: ReturnType<Records["segments"]>) {
    const chat = hasColumn(this.db, "meeting_moments", "chat");
    const rows = this.db
      .prepare(`SELECT start_ms, text${chat ? ", chat" : ""} FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' ORDER BY start_ms`)
      .all(id) as { start_ms: number; text: string; chat?: number | null }[];
    return rows.map((t, i) => {
      const endMs = rows[i + 1]?.start_ms ?? null;
      const inside = segs.filter((s) => s.startMs >= t.start_ms && (endMs === null || s.startMs < endMs));
      const speakers = [...new Set(inside.map((s) => s.speaker).filter((x): x is string => !!x))];
      return { index: i, heading: t.text, start: clock(t.start_ms), startMs: t.start_ms, endMs, speakers, smallTalk: t.chat === 1, utterances: inside.length };
    });
  }

  private summary(id: string): { summary: string; decisions: string[] } | null {
    if (!hasTable(this.db, "meeting_summaries")) return null;
    const r = this.db.prepare("SELECT json FROM meeting_summaries WHERE meeting_id = ?").get(id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as { summary: string; decisions: string[] }) : null;
  }

  private actions(id: string) {
    return (this.db.prepare("SELECT text, assignee, due, mine, start_ms FROM next_actions WHERE meeting_id = ? ORDER BY mine DESC, idx").all(id) as {
      text: string;
      assignee: string | null;
      due: string | null;
      mine: number;
      start_ms: number | null;
    }[]).map((a) => ({ text: a.text, assignee: a.assignee, due: a.due, mine: !!a.mine, at: a.start_ms === null ? null : clock(a.start_ms), startMs: a.start_ms }));
  }

  private marks(id: string) {
    return (this.db.prepare("SELECT kind, start_ms, text, term FROM meeting_moments WHERE meeting_id = ? AND kind IN ('mention', 'keyword') ORDER BY start_ms").all(id) as {
      kind: string;
      start_ms: number;
      text: string;
      term: string | null;
    }[]).map((m) => ({ kind: m.kind === "mention" ? "自分の名前が出た" : "見張りキーワード", at: clock(m.start_ms), term: m.term, text: m.text }));
  }

  private headingAt(topics: ReturnType<Records["topics"]>, ms: number | null) {
    if (ms === null) return null;
    return [...topics].reverse().find((t) => t.startMs <= ms)?.heading ?? null;
  }

  // ---- ツール ----

  listMeetings(o: { since?: string; until?: string; query?: string; limit?: number } = {}) {
    const terms = termsOf(o.query ?? "");
    const rows = this.inRange(this.visibleMeetings(), o.since, o.until)
      .map((m) => {
        const s = this.summary(m.id);
        const segs = this.segments(m.id);
        const topics = this.topics(m.id, segs);
        return {
          id: m.id,
          date: localDate(m.started_at),
          startedAt: m.started_at,
          title: m.title,
          minutes: Math.round((segs.at(-1)?.endMs ?? 0) / 60000),
          speakers: [...new Set(segs.map((x) => x.speaker).filter(Boolean))],
          topics: topics.filter((t) => !t.smallTalk).map((t) => t.heading),
          summary: s?.summary ?? null,
          decisions: s?.decisions.length ?? null,
          nextActions: this.actions(m.id).length,
        };
      })
      .filter((m) => !terms.length || matchesAll([m.title, m.summary ?? "", ...m.topics].join("\n"), terms));
    return rows.slice(0, o.limit ?? 20);
  }

  getMeeting(id: string) {
    const m = this.meeting(id);
    const segs = this.segments(id);
    const topics = this.topics(id, segs);
    const s = this.summary(id);
    return {
      id,
      title: m.title,
      date: localDate(m.started_at),
      startedAt: m.started_at,
      summary: s?.summary ?? null,
      decisions: s?.decisions ?? null,
      note: s ? undefined : "要約と決定事項はまだ作られていません（Yamagara が会議の終わりか、空いているときに作ります）。",
      nextActions: this.actions(id).map(({ startMs, ...a }) => ({ ...a, topic: this.headingAt(topics, startMs) })),
      topics: topics.map(({ startMs: _s, endMs: _e, ...t }) => ({ ...t, end: _e === null ? null : clock(_e) })),
      marks: this.marks(id),
      speakers: [...new Set(segs.map((x) => x.speaker).filter(Boolean))].map((name) => ({ name, utterances: segs.filter((x) => x.speaker === name).length })),
    };
  }

  /** 会議の発言。topic（話題の番号）か from/to（mm:ss）で区間を絞り、speaker で話者を絞る */
  getTranscript(id: string, o: { topic?: number; from?: string; to?: string; speaker?: string; maxChars?: number } = {}) {
    const m = this.meeting(id);
    const segs = this.segments(id);
    const topics = this.topics(id, segs);
    let lo = 0;
    let hi = Infinity;
    if (o.topic !== undefined) {
      const t = topics[o.topic];
      if (!t) throw new RecordsError(`話題 ${o.topic} はありません（0〜${topics.length - 1}）`);
      lo = t.startMs;
      hi = t.endMs ?? Infinity;
    }
    const ms = (x?: string) => (x ? x.split(":").map(Number).reduce((a, n) => a * 60 + n, 0) * 1000 : undefined);
    lo = Math.max(lo, ms(o.from) ?? 0);
    hi = Math.min(hi, ms(o.to) ?? Infinity);
    const speaker = o.speaker ? norm(o.speaker) : null;
    const lines = segs
      .filter((s) => s.startMs >= lo && s.startMs < hi && (!speaker || norm(s.speaker ?? "").includes(speaker)))
      .map((s) => `[${clock(s.startMs)}] ${s.speaker ? `${s.speaker}: ` : ""}${s.text}`);
    const max = o.maxChars ?? 8000;
    let text = "";
    let truncated = false;
    for (const l of lines) {
      if (text.length + l.length + 1 > max) {
        truncated = true;
        break;
      }
      text += l + "\n";
    }
    return { id, title: m.title, date: localDate(m.started_at), topic: o.topic !== undefined ? topics[o.topic].heading : null, text, truncated };
  }

  /** 構造ごとに探す。決定事項・Next Action・話題の見出し・要約・発言のどこに出たかを付けて返す */
  search(query: string, o: { since?: string; until?: string; speaker?: string; limit?: number } = {}) {
    const terms = termsOf(query);
    if (!terms.length) throw new RecordsError("query が空です");
    const speaker = o.speaker ? norm(o.speaker) : null;
    type Hit = { kind: "決定事項" | "Next Action" | "話題" | "要約" | "発言"; meetingId: string; date: string; title: string; topic: string | null; at: string | null; speaker: string | null; text: string };
    const hits: Hit[] = [];
    for (const m of this.inRange(this.visibleMeetings(), o.since, o.until)) {
      const base = { meetingId: m.id, date: localDate(m.started_at), title: m.title };
      const segs = this.segments(m.id);
      const topics = this.topics(m.id, segs);
      const s = this.summary(m.id);
      if (!speaker) {
        for (const d of s?.decisions ?? []) if (matchesAll(d, terms)) hits.push({ ...base, kind: "決定事項", topic: null, at: null, speaker: null, text: d });
        for (const a of this.actions(m.id))
          if (matchesAll(`${a.text} ${a.assignee ?? ""}`, terms))
            hits.push({ ...base, kind: "Next Action", topic: null, at: a.at, speaker: null, text: `${a.text}${a.assignee ? `（担当: ${a.assignee}）` : ""}${a.due ? ` 期限: ${a.due}` : ""}` });
        for (const t of topics) if (matchesAll(t.heading, terms)) hits.push({ ...base, kind: "話題", topic: t.heading, at: t.start, speaker: t.speakers.join("、") || null, text: t.heading });
        if (s?.summary && matchesAll(s.summary, terms)) hits.push({ ...base, kind: "要約", topic: null, at: null, speaker: null, text: s.summary });
      }
      for (const x of segs)
        if (matchesAll(x.text, terms) && (!speaker || norm(x.speaker ?? "").includes(speaker)))
          hits.push({ ...base, kind: "発言", topic: this.headingAt(topics, x.startMs), at: clock(x.startMs), speaker: x.speaker, text: x.text });
    }
    // 構造化された当たり（決定事項など）を先に、発言は後に。同じ種類は新しい会議から
    const order = ["決定事項", "Next Action", "話題", "要約", "発言"];
    hits.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.date.localeCompare(a.date));
    const limit = o.limit ?? 30;
    return { total: hits.length, hits: hits.slice(0, limit) };
  }

  listDecisions(o: { since?: string; until?: string; query?: string } = {}) {
    const terms = termsOf(o.query ?? "");
    return this.inRange(this.visibleMeetings(), o.since, o.until).flatMap((m) =>
      (this.summary(m.id)?.decisions ?? []).filter((d) => !terms.length || matchesAll(d, terms)).map((d) => ({ date: localDate(m.started_at), meetingId: m.id, title: m.title, decision: d })),
    );
  }

  listNextActions(o: { since?: string; until?: string; assignee?: string; mine?: boolean } = {}) {
    const who = o.assignee ? norm(o.assignee) : null;
    return this.inRange(this.visibleMeetings(), o.since, o.until).flatMap((m) => {
      const topics = this.topics(m.id, this.segments(m.id));
      return this.actions(m.id)
        .map(({ startMs, ...a }) => ({ date: localDate(m.started_at), meetingId: m.id, title: m.title, ...a, topic: this.headingAt(topics, startMs) }))
        .filter((a) => (o.mine === undefined || a.mine === o.mine) && (!who || norm(a.assignee ?? "").includes(who)));
    });
  }

  /** 比較用（#166）：書き起こしを全文検索するだけの方式。構造は使わず、当たった発言とその前後（話者の名前付き）を返す */
  fullTextSearch(query: string, o: { context?: number; limit?: number } = {}) {
    const terms = termsOf(query);
    const ctx = o.context ?? 1;
    const out: string[] = [];
    for (const m of this.visibleMeetings()) {
      const segs = this.segments(m.id);
      segs.forEach((s, i) => {
        if (!terms.length || !matchesAll(s.text, terms)) return;
        const around = segs.slice(Math.max(0, i - ctx), i + ctx + 1).map((x) => `[${clock(x.startMs)}] ${x.speaker ?? ""}: ${x.text}`);
        out.push(`${localDate(m.started_at)} ${m.title}\n${around.join("\n")}`);
      });
    }
    return out.slice(0, o.limit ?? 30);
  }

  /**
   * 会議同士のつながり（アプリの「つながり」タブ、#111）。アプリが保存した話題の埋め込み（topic_vectors）だけを読み、
   * 埋め込みもまとまりの名前付けもしない（埋め込みが無い・古い話題は比べない）。出す対象の会議の中だけで計算するので、
   * 範囲外の会議は線の相手にも、まとまりの名前・件数にも入らない。id を渡すとその会議のつながりだけを返す
   */
  getConnections(o: { id?: string } = {}) {
    const visible = this.visibleMeetings();
    if (o.id) this.meeting(o.id);
    const hasSegs = this.db.prepare("SELECT 1 FROM transcript_segments WHERE meeting_id = ? LIMIT 1");
    const rows = [...visible].filter((m) => hasSegs.get(m.id)).sort((a, b) => a.started_at.localeCompare(b.started_at));
    const all = hasTable(this.db, "meeting_moments") ? units(this.db, rows) : [];
    const getVec = hasTable(this.db, "topic_vectors") ? this.db.prepare("SELECT hash, vec FROM topic_vectors WHERE meeting_id = ? AND start_ms = ?") : null;
    const us: typeof all = [];
    const vs: Float32Array[] = [];
    for (const u of all) {
      const c = getVec?.get(u.unit.meetingId, u.unit.start) as { hash: string; vec: Buffer } | undefined;
      if (!c || c.hash !== textHash(u.text)) continue;
      us.push(u);
      vs.push(new Float32Array(c.vec.buffer.slice(c.vec.byteOffset, c.vec.byteOffset + c.vec.byteLength)));
    }
    const g = graphFromVectors(rows, us.map((u) => u.unit), vs);
    const getLabel = hasTable(this.db, "meeting_group_labels") ? this.db.prepare("SELECT label FROM meeting_group_labels WHERE hash = ?") : null;
    for (const grp of g.groups) grp.label = (getLabel?.get(labelHash(groupHeads(g, grp.id))) as { label: string } | undefined)?.label ?? grp.label;

    const byId = new Map(rows.map((m) => [m.id, m]));
    const ref = (id: string) => ({ id, date: localDate(byId.get(id)!.started_at), title: byId.get(id)!.title });
    const note = us.length < all.length ? `${all.length - us.length} 件の話題は埋め込みがまだ無いため比べていません（Yamagara で「つながり」タブを開くと計算されます）` : undefined;
    if (o.id) {
      const node = g.nodes.find((n) => n.id === o.id);
      return {
        meeting: ref(o.id),
        groups: (node?.groups ?? []).map((x) => ({ label: g.groups[x.group].label, topics: x.topics, meetings: g.nodes.filter((n) => n.id !== o.id && n.groups.some((y) => y.group === x.group)).map((n) => ref(n.id)) })),
        connected: g.edges
          .filter((e) => e.source === o.id || e.target === o.id)
          .sort((a, b) => b.sim - a.sim)
          .map((e) => {
            const mineFirst = e.source === o.id;
            return { ...ref(mineFirst ? e.target : e.source), similarity: e.sim, topics: e.topics.map(([a, b]) => (mineFirst ? { here: a, there: b } : { here: b, there: a })) };
          }),
        note,
      };
    }
    return {
      groups: g.groups.map((grp) => ({
        label: grp.label,
        meetings: g.nodes.filter((n) => n.groups.some((x) => x.group === grp.id)).map((n) => ({ ...ref(n.id), topics: n.groups.find((x) => x.group === grp.id)!.topics })),
      })),
      edges: g.edges.sort((a, b) => b.sim - a.sim).map((e) => ({ a: ref(e.source), b: ref(e.target), similarity: e.sim, topics: e.topics })),
      note,
    };
  }

  /** 比較用：会議の書き起こし全体（構造なしで答えるときに読ませる量） */
  fullTranscripts(o: { since?: string; until?: string } = {}) {
    return this.inRange(this.visibleMeetings(), o.since, o.until)
      .map((m) => `# ${localDate(m.started_at)} ${m.title}\n` + this.segments(m.id).map((x) => `[${clock(x.startMs)}] ${x.speaker ?? ""}: ${x.text}`).join("\n"))
      .join("\n\n");
  }
}

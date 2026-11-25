// 会議同士のつながり（#111）の、DB を引数に取る部分と純粋な計算。アプリ（meetingGraph.ts）と MCP（読み取り専用）で共有する
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { cosine } from "./topicSegment.js";

type DB = Database.Database;

/** 線を引く近さ。これ以上近い話題同士を結ぶ */
export const EDGE_SIM = 0.4;
/** 近い話題の候補数。お互いがこの数までの近さに入っているときだけ線を引く（片思いの線で、まとまりが数珠つなぎに膨らむのを防ぐ） */
export const MAX_EDGES = 3;
/** まとまり（列）にするのに要る会議の数。2件だけのつながりは線だけにする */
export const MIN_GROUP_MEETINGS = 3;
/** これより短い話題の塊は、相づちが多く中身が無いので比べない */
export const MIN_TOPIC_CHARS = 200;
export const MAX_TOPIC_TEXT = 1500;

/** group = 主な列（その会議の話題が一番多く入ったまとまり）。groups = 入っているまとまりすべてと、そこに入った見出し */
export type GraphNode = { id: string; title: string; startedAt: string; group: number; groups: { group: number; topics: string[] }[]; topics: string[] };
/** 会議同士の線。topics = 近かった話題の組（[source側, target側]） */
export type GraphEdge = { source: string; target: string; sim: number; topics: [string, string][] };
export type MeetingGraph = { nodes: GraphNode[]; edges: GraphEdge[]; groups: { id: number; label: string; size: number }[] };

export type Row = { id: string; title: string; started_at: string };
/** 比べる単位。start = 話題の頭（見出しの無い会議は -1 で、会議全体を1つの単位にする） */
export type Unit = { meetingId: string; start: number; heading: string };

/** 自動で付いたタイトル（「Chrome MTG 10/19 09:00」「MTG 2026-10-29T03:51」など）。中身を表さない */
export const isDefaultTitle = (title: string) => /^(\S+ )?MTG[\s-]*[\d/: T-]+$/.test(title.trim());

/** 録音アプリが付けた頭の「Chrome MTG 9/29：」など。どの会議にも付くので、近さの計算では除く */
export const stripTitlePrefix = (title: string) => title.replace(/^(\S+ )?MTG[\s-]*[\d/: T-]*[：:―\-\s]*/, "").trim();


const segText = (db: DB, id: string, from: number, to: number) =>
  (db.prepare("SELECT text FROM transcript_segments WHERE meeting_id = ? AND start_ms >= ? AND start_ms < ? ORDER BY start_ms").all(id, from, to) as { text: string }[]).map((r) => r.text).join("");

/** 会議を比べる単位に分ける。話題の塊ごとに「見出し＋書き起こし」。見出しの無い会議は「タイトル＋書き起こし」を1つ */
export function units(db: DB, rows: Row[]): { unit: Unit; text: string }[] {
  const out: { unit: Unit; text: string }[] = [];
  for (const r of rows) {
    const tps = db.prepare("SELECT start_ms, text, chat FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' ORDER BY start_ms").all(r.id) as { start_ms: number; text: string; chat: number | null }[];
    if (!tps.length) {
      const t = isDefaultTitle(r.title) ? "" : `${stripTitlePrefix(r.title) || r.title}\n`;
      const body = segText(db, r.id, 0, Number.MAX_SAFE_INTEGER);
      if (body.length >= MIN_TOPIC_CHARS) out.push({ unit: { meetingId: r.id, start: -1, heading: stripTitlePrefix(r.title) || r.title }, text: (t + body).slice(0, MAX_TOPIC_TEXT) });
      continue;
    }
    tps.forEach((t, i) => {
      const body = segText(db, r.id, t.start_ms, tps[i + 1]?.start_ms ?? Number.MAX_SAFE_INTEGER);
      // 雑談の塊（挨拶・食事・旅行の話など）は、仕事の会議同士を関係なく結んでしまうので比べない
      if (body.length < MIN_TOPIC_CHARS || t.chat === 1) return;
      out.push({ unit: { meetingId: r.id, start: t.start_ms, heading: t.text }, text: `${t.text}\n${body}`.slice(0, MAX_TOPIC_TEXT) });
    });
  }
  return out;
}

/** 比べる単位の本文の印。topic_vectors.hash と同じ作り方 */
export const textHash = (text: string) => createHash("sha1").update(text).digest("hex");

/** まとまりの話題名のキャッシュ（meeting_group_labels）の鍵。中に入った見出しから作る */
export function groupHeads(g: MeetingGraph, id: number) {
  return g.nodes.flatMap((v) => v.groups.filter((x) => x.group === id).flatMap((x) => x.topics));
}
export const labelHash = (heads: string[]) => createHash("sha1").update([...heads].sort().join("\n")).digest("hex");

/**
 * 話題同士の近さから、会議の線とまとまりを作る（純粋関数）。
 * 別の会議の話題同士で、お互いに近い候補に入っているものを結ぶ。線でつながった話題（連結成分）のうち、
 * MIN_GROUP_MEETINGS 件以上の会議にまたがるものをまとまり（列）にする
 */
export function buildGraph(rows: Row[], us: Unit[], sim: (i: number, j: number) => number): MeetingGraph {
  const n = us.length;
  const near = us.map((u, i) =>
    [...Array(n).keys()]
      .filter((j) => us[j].meetingId !== u.meetingId)
      .map((j) => ({ j, s: sim(i, j) }))
      .filter((x) => x.s >= EDGE_SIM)
      .sort((a, b) => b.s - a.s)
      .slice(0, MAX_EDGES),
  );
  const links: { a: number; b: number; s: number }[] = [];
  for (let i = 0; i < n; i++) for (const { j, s } of near[i]) if (i < j && near[j].some((x) => x.j === i)) links.push({ a: i, b: j, s });

  // 話題のまとまり
  const parent = us.map((_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  for (const { a, b } of links) parent[find(a)] = find(b);
  const members = new Map<number, number[]>();
  us.forEach((_, i) => members.set(find(i), [...(members.get(find(i)) ?? []), i]));
  const meetingsOf = (ms: number[]) => new Set(ms.map((i) => us[i].meetingId)).size;
  const comps = [...members.values()].filter((ms) => meetingsOf(ms) >= MIN_GROUP_MEETINGS).sort((a, b) => meetingsOf(b) - meetingsOf(a) || b.length - a.length);
  const groupOfUnit = new Map<number, number>();
  comps.forEach((ms, g) => ms.forEach((i) => groupOfUnit.set(i, g)));
  const groups = comps.map((ms, g) => ({ id: g, label: us[ms[0]].heading, size: meetingsOf(ms) }));

  // 会議ごとの所属。主な列は、その会議の話題が一番多く入ったまとまり（同数なら大きいまとまり）
  const nodes: GraphNode[] = rows.map((r) => {
    const mine = us.map((u, i) => ({ u, i })).filter((x) => x.u.meetingId === r.id);
    const byGroup = new Map<number, string[]>();
    for (const { u, i } of mine) {
      const g = groupOfUnit.get(i);
      if (g !== undefined) byGroup.set(g, [...(byGroup.get(g) ?? []), u.heading]);
    }
    const gs = [...byGroup].map(([group, topics]) => ({ group, topics })).sort((a, b) => b.topics.length - a.topics.length || a.group - b.group);
    return { id: r.id, title: r.title, startedAt: r.started_at, group: gs[0]?.group ?? -1, groups: gs, topics: mine.map((x) => x.u.heading).slice(0, 5) };
  });

  // 会議同士の線。話題の組の一番近いものを線の近さにする
  const pairs = new Map<string, GraphEdge>();
  for (const { a, b, s } of links) {
    const [x, y] = us[a].meetingId < us[b].meetingId ? [a, b] : [b, a];
    const key = `${us[x].meetingId}|${us[y].meetingId}`;
    const e = pairs.get(key) ?? { source: us[x].meetingId, target: us[y].meetingId, sim: 0, topics: [] };
    e.sim = Math.max(e.sim, Math.round(s * 1000) / 1000);
    e.topics.push([us[x].heading, us[y].heading]);
    pairs.set(key, e);
  }
  return { nodes, edges: [...pairs.values()], groups };
}

/**
 * 全体の平均を引く。埋め込みはどれ同士もかなり近く差が出にくいので、
 * 共通の成分を除いて違いで比べる
 */
export function center(vs: Float32Array[]) {
  if (vs.length < 2) return vs;
  const mean = new Float32Array(vs[0].length);
  for (const v of vs) v.forEach((x, k) => (mean[k] += x / vs.length));
  return vs.map((v) => v.map((x, k) => x - mean[k]));
}

/** 埋め込みから線とまとまりを作る（中心化して cosine で比べる） */
export function graphFromVectors(rows: Row[], us: Unit[], vs: Float32Array[]) {
  const c = center(vs);
  return buildGraph(rows, us, (i, j) => cosine(c[i], c[j]));
}

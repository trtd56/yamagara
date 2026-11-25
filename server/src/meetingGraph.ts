// 会議同士のつながり（#111）。会議を話題の塊（見出し＋その間の書き起こし）に分けて埋め込み、
// 別の会議の近い話題同士を結んでまとまりを作る。1つの会議が複数の話題を扱っていれば、複数のまとまりに入る
import { createHash } from "node:crypto";
import { db } from "./db.js";
import { embed } from "./embed.js";
import { graphFromVectors, groupHeads, labelHash, type MeetingGraph, type Row, textHash, type Unit, units } from "./meetingGraphCore.js";

export * from "./meetingGraphCore.js";

db.exec(`CREATE TABLE IF NOT EXISTS topic_vectors (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  start_ms   INTEGER NOT NULL,
  hash       TEXT NOT NULL,
  vec        BLOB NOT NULL,
  PRIMARY KEY (meeting_id, start_ms)
)`);
// 会議単位で埋め込んでいた頃の表（話題単位に変えたので使わない）
db.exec("DROP TABLE IF EXISTS meeting_vectors");
// まとまりの話題名（LLMで付ける）。中の見出しが同じなら使い回す
db.exec(`CREATE TABLE IF NOT EXISTS meeting_group_labels (
  hash  TEXT PRIMARY KEY,
  label TEXT NOT NULL
)`);

async function vectors(us: { unit: Unit; text: string }[]) {
  const hashes = us.map((u) => textHash(u.text));
  const get = db.prepare("SELECT hash, vec FROM topic_vectors WHERE meeting_id = ? AND start_ms = ?");
  const out: (Float32Array | null)[] = us.map(({ unit }, i) => {
    const c = get.get(unit.meetingId, unit.start) as { hash: string; vec: Buffer } | undefined;
    return c && c.hash === hashes[i] ? new Float32Array(c.vec.buffer.slice(c.vec.byteOffset, c.vec.byteOffset + c.vec.byteLength)) : null;
  });
  const miss = out.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0);
  const put = db.prepare("INSERT OR REPLACE INTO topic_vectors (meeting_id, start_ms, hash, vec) VALUES (?, ?, ?, ?)");
  // 一度に渡しすぎないよう小分けにする
  for (let k = 0; k < miss.length; k += 32) {
    const part = miss.slice(k, k + 32);
    const vs = await embed(part.map((i) => us[i].text));
    part.forEach((i, j) => {
      out[i] = vs[j];
      put.run(us[i].unit.meetingId, us[i].unit.start, hashes[i], Buffer.from(vs[j].buffer, vs[j].byteOffset, vs[j].byteLength));
    });
  }
  return out as Float32Array[];
}

/** まとまりに話題名を付ける。失敗したら buildGraph が付けた仮の名前（最初の見出し）のまま */
async function nameGroups(g: MeetingGraph) {
  const { groupLabel } = await import("./llm.js");
  const get = db.prepare("SELECT label FROM meeting_group_labels WHERE hash = ?");
  const put = db.prepare("INSERT OR REPLACE INTO meeting_group_labels (hash, label) VALUES (?, ?)");
  for (const grp of g.groups) {
    const heads = groupHeads(g, grp.id);
    const hash = labelHash(heads);
    const cached = get.get(hash) as { label: string } | undefined;
    if (cached) {
      grp.label = cached.label;
      continue;
    }
    try {
      const label = await groupLabel(heads.slice(0, 20));
      if (!label) continue;
      put.run(hash, label);
      grp.label = label;
    } catch (e) {
      console.warn(`[graph] group label failed: ${e}`);
    }
  }
  return g;
}

function loadRows(): Row[] {
  // 書き起こしの無い会議は中身が無いので載せない
  return db
    .prepare("SELECT id, title, started_at FROM meetings m WHERE status = 'done' AND EXISTS (SELECT 1 FROM transcript_segments s WHERE s.meeting_id = m.id) ORDER BY started_at")
    .all() as Row[];
}

/** 入力（会議のタイトルと、比べる単位の本文）が変わったかを見分ける印。重い計算はしない */
function inputSignature(rows: Row[], us: { unit: Unit; text: string }[]): string {
  const h = createHash("sha1");
  for (const r of rows) h.update(`${r.id}\t${r.title}\n`);
  for (const u of us) h.update(`${u.unit.meetingId}\t${u.unit.start}\t${u.unit.heading}\t${createHash("sha1").update(u.text).digest("hex")}\n`);
  return h.digest("hex");
}

async function computeGraph(rows: Row[], us: { unit: Unit; text: string }[]): Promise<MeetingGraph> {
  return nameGroups(graphFromVectors(rows, us.map((u) => u.unit), await vectors(us)));
}

// 計算済みのグラフ（#140）。開いたときに待たないよう、起動時と会議の終了時にバックグラウンドで作っておく
let cached: { sig: string; graph: MeetingGraph } | null = null;
let inflight: Promise<MeetingGraph> | null = null;

/** 入力が変わっていれば作り直す。同時に走らせない。変わっていなければ計算済みをそのまま返す */
export function refreshMeetingGraph(): Promise<MeetingGraph> {
  if (inflight) return inflight;
  inflight = (async () => {
    const t0 = Date.now();
    const rows = loadRows();
    const us = units(db, rows);
    const sig = inputSignature(rows, us);
    if (cached?.sig === sig) return cached.graph;
    const graph = await computeGraph(rows, us);
    cached = { sig, graph };
    console.log(`[graph] refreshed in ${((Date.now() - t0) / 1000).toFixed(1)}s (${graph.nodes.length} meetings)`);
    return graph;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** 計算済みがあればすぐ返し、古そうなら裏で作り直す。まだ無いときだけ計算を待つ */
export async function meetingGraph(): Promise<MeetingGraph> {
  const fresh = refreshMeetingGraph();
  if (cached) {
    fresh.catch((e) => console.warn(`[graph] refresh failed: ${e}`));
    return cached.graph;
  }
  return fresh;
}

/** 裏で先に計算しておく（失敗しても握りつぶす。開いたときに改めて計算される） */
export function warmMeetingGraph() {
  refreshMeetingGraph().catch((e) => console.warn(`[graph] warm failed: ${e}`));
}

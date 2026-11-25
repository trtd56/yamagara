// 会議の記録で、話題ごとに「あなたに関係したこと」を要約する（#155）。作った要約は DB に残し、印が変わったときだけ作り直す
import { createHash } from "node:crypto";
import { db } from "./db.js";
import { myNames } from "./keywords.js";
import { relevanceDigest } from "./llm.js";
import { recordMarks } from "./marks.js";
import { getSegments, transcriptText } from "./meetings.js";
import { listMoments } from "./strip.js";

db.exec(`CREATE TABLE IF NOT EXISTS topic_digests (
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  start_ms   INTEGER NOT NULL,
  key        TEXT NOT NULL,
  text       TEXT NOT NULL,
  PRIMARY KEY (meeting_id, start_ms)
)`);

// 長い塊は LLM に渡す前に切る（小さいモデルで速く返すため）
const MAX_CHARS = 4000;

const running = new Map<string, Promise<string | null>>();

/** 話題（startMs から次の話題まで）の要約。印が無ければ null。作れなかったときも null（画面は件数のまとめを出す） */
export async function topicDigest(meetingId: string, startMs: number): Promise<string | null> {
  const topics = listMoments(meetingId).filter((m) => m.kind === "topic").map((m) => m.startMs).sort((a, b) => a - b);
  const i = topics.indexOf(startMs);
  if (i < 0) return null;
  const from = i === 0 ? 0 : startMs;
  const end = topics[i + 1] ?? Infinity;
  const inBlock = (ms: number) => ms >= from && ms < end;
  const hits = [
    ...listMoments(meetingId).filter((m) => (m.kind === "mention" || m.kind === "keyword") && inBlock(m.startMs)),
    ...recordMarks(meetingId).filter((m) => m.kind === "todo" && inBlock(m.startMs)),
  ].sort((a, b) => a.startMs - b.startMs);
  if (!hits.length) return null;
  const key = createHash("sha1").update(hits.map((h) => `${h.kind}:${h.startMs}`).join(",")).digest("hex");
  const saved = db.prepare("SELECT key, text FROM topic_digests WHERE meeting_id = ? AND start_ms = ?").get(meetingId, startMs) as { key: string; text: string } | undefined;
  if (saved?.key === key) return saved.text;
  const job = `${meetingId}:${startMs}:${key}`;
  if (!running.has(job)) {
    const p = (async () => {
      try {
        const segs = getSegments(meetingId).filter((s) => inBlock(s.start_ms));
        const text = await relevanceDigest(transcriptText(segs).slice(0, MAX_CHARS), hits.map((h) => ("speaker" in h && h.speaker ? `${h.speaker}: ${h.text}` : h.text)), myNames());
        if (!text) return null;
        db.prepare("INSERT OR REPLACE INTO topic_digests (meeting_id, start_ms, key, text) VALUES (?, ?, ?, ?)").run(meetingId, startMs, key, text);
        return text;
      } catch (e) {
        console.warn(`[digest] ${meetingId} ${startMs}: ${e}`);
        return null;
      } finally {
        running.delete(job);
      }
    })();
    running.set(job, p);
  }
  return running.get(job)!;
}

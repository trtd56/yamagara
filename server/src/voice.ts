import { db } from "./db.js";
import type { DiarizedSpan } from "./diarize.js";

// 自分の声の判別（#74）の下ごしらえ。会議の音声は終了後に消すので、話者分離で出る区間ごとの声の特徴（256次元）だけを残す。
// 声の登録と照合は、ここに溜まった会議で試してから決める
db.exec(`
CREATE TABLE IF NOT EXISTS voice_spans (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  channel     TEXT NOT NULL, -- mic | them
  speaker     TEXT NOT NULL, -- 話者分離の番号（S1 など。会議ごと・チャンネルごとに振り直される）
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL,
  embedding   BLOB NOT NULL  -- Float32Array
);
CREATE INDEX IF NOT EXISTS voice_spans_meeting ON voice_spans(meeting_id);
`);

export function saveVoiceSpans(meetingId: string, channel: "mic" | "them", spans: DiarizedSpan[]) {
  const ins = db.prepare("INSERT INTO voice_spans (meeting_id, channel, speaker, start_ms, end_ms, embedding) VALUES (?, ?, ?, ?, ?, ?)");
  db.transaction(() => {
    db.prepare("DELETE FROM voice_spans WHERE meeting_id = ? AND channel = ?").run(meetingId, channel);
    for (const s of spans) {
      if (!s.embedding?.length) continue;
      ins.run(meetingId, channel, s.speaker, Math.round(s.start * 1000), Math.round(s.end * 1000), Buffer.from(new Float32Array(s.embedding).buffer));
    }
  })();
}

import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { env } from "./env.js";

const useMemory = Boolean(process.env.NODE_TEST_CONTEXT && !process.env.DATA_DIR);
if (!useMemory) mkdirSync(env.dataDir, { recursive: true });
export const db = new Database(useMemory ? ":memory:" : join(env.dataDir, "yamagara.db"));
db.pragma("busy_timeout = 5000");
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS meetings (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'recording', -- recording | processing | done
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 文字起こし（チャンク単位で追記）
CREATE TABLE IF NOT EXISTS transcript_segments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL,
  speaker     TEXT,
  text        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_segments_meeting ON transcript_segments(meeting_id, start_ms);

-- 議事録（構造化JSONが正、markdownは派生）
CREATE TABLE IF NOT EXISTS minutes (
  meeting_id  TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  json        TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- MTG中のLLMチャット
CREATE TABLE IF NOT EXISTS chat_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  role        TEXT NOT NULL, -- user | assistant
  content     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 会議から抜き出したNext Action（#110）。mine = 1 ならユーザー本人の担当
CREATE TABLE IF NOT EXISTS next_actions (
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  idx         INTEGER NOT NULL,
  text        TEXT NOT NULL,
  assignee    TEXT,
  due         TEXT,
  mine        INTEGER NOT NULL DEFAULT 0,
  start_ms    INTEGER,
  PRIMARY KEY (meeting_id, idx)
);

-- 書き出しの結果
CREATE TABLE IF NOT EXISTS integration_results (
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  target      TEXT NOT NULL, -- markdown
  external_id TEXT,
  url         TEXT,
  status      TEXT NOT NULL, -- success | failed
  error       TEXT,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (meeting_id, target)
);

-- 会議中に逐次実行したチャンク抽出の結果。until_ms までの発話(start_ms)を処理済み
CREATE TABLE IF NOT EXISTS chunk_extractions (
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  idx         INTEGER NOT NULL,
  until_ms    INTEGER NOT NULL,
  json        TEXT NOT NULL,
  PRIMARY KEY (meeting_id, idx)
);

-- 会議中の途中経過（チャンク抽出結果の暫定マージ）。確定版は minutes
CREATE TABLE IF NOT EXISTS live_minutes (
  meeting_id  TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  json        TEXT NOT NULL,
  chunks      INTEGER NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

export type Meeting = {
  id: string;
  title: string;
  status: "recording" | "processing" | "done";
  started_at: string;
  ended_at: string | null;
  source?: string | null;
};
export type Segment = { id: number; meeting_id: string; start_ms: number; end_ms: number; speaker: string | null; text: string };

// 語彙: 文字起こしで誤認識されていそうな語の確認結果
db.exec(`
CREATE TABLE IF NOT EXISTS vocab_terms (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  term        TEXT NOT NULL UNIQUE,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | corrected | accepted
  correction  TEXT,
  reason      TEXT,
  suggestion  TEXT,
  context     TEXT,
  meeting_id  TEXT REFERENCES meetings(id) ON DELETE SET NULL,
  count       INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
try {
  db.exec("ALTER TABLE vocab_terms ADD COLUMN suggestion TEXT");
} catch {} // 既にある

// 話者の名前: 文字起こしには「話者A」「話者C」など（旧データは「自分」「相手2」）の元のラベルを残し、会議ごとに名前を対応づける
db.exec(`
CREATE TABLE IF NOT EXISTS speaker_names (
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  name        TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (meeting_id, label)
);
`);

// 会議の記録（#61）: 帯で出した「今の話題」と「呼ばれた瞬間」を残し、会議の後に見返す
db.exec(`
CREATE TABLE IF NOT EXISTS meeting_moments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id  TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL, -- topic | mention | keyword
  start_ms    INTEGER NOT NULL,
  speaker     TEXT,
  text        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (meeting_id, kind, start_ms)
);
`);
const addColumn = (sql: string) => {
  try {
    db.exec(sql);
  } catch (e) {
    if (!/duplicate column name/i.test(String(e))) throw e;
  }
};

// タイトルの出どころ（#114）。default = 自動で付けた仮の名前（会議の終わりに中身から付け直す）／user = 手で付けた／auto = 中身から付けた
const meetingCols = (db.prepare("PRAGMA table_info(meetings)").all() as { name: string }[]).map((c) => c.name);
// 取り込んだ会議の出どころ。NULL = 自分で録音した会議／import:yamagara・import:vtt など
if (!meetingCols.includes("source")) addColumn("ALTER TABLE meetings ADD COLUMN source TEXT");
if (!meetingCols.includes("title_source")) addColumn("ALTER TABLE meetings ADD COLUMN title_source TEXT NOT NULL DEFAULT 'user'");

// 反応した語と、「関係あった／なかった」（#71）。後から足した列なので、無ければ足す
const momentCols = (db.prepare("PRAGMA table_info(meeting_moments)").all() as { name: string }[]).map((c) => c.name);
if (!momentCols.includes("term")) addColumn("ALTER TABLE meeting_moments ADD COLUMN term TEXT");
if (!momentCols.includes("relevant")) addColumn("ALTER TABLE meeting_moments ADD COLUMN relevant INTEGER"); // 1 | 0 | NULL（未回答）
// 話題の塊が雑談か（#111）。1 | 0 | NULL（未判定）。会議のつながりで雑談の塊を比べないために使う
if (!momentCols.includes("chat")) addColumn("ALTER TABLE meeting_moments ADD COLUMN chat INTEGER");

// 目次ウィンドウでの反応（#91）。小ウィンドウの廃止（#153）で記録は止めた。テーブルと過去のデータは残す。印を押して広げた・光ったのを止めた、を残し、しきい値の見直しや学習の正解に使う。外には送らない
db.exec(`
CREATE TABLE IF NOT EXISTS toc_reactions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  meeting_id    TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  row_start_ms  INTEGER NOT NULL,           -- 塊（話題の行）の始まり
  row_end_ms    INTEGER,                    -- 塊の終わり（進行中は NULL）
  mark_kind     TEXT,                       -- mention | keyword | past | todo | mute。行そのものへの反応は NULL
  mark_start_ms INTEGER,                    -- 印の発話の時刻
  action        TEXT NOT NULL,              -- open（押して広げた）| close（畳んだ）| ack（光ったのを見て止めた）
  fresh         INTEGER NOT NULL DEFAULT 0, -- 反応したとき印が光っていたか
  meeting_ms    INTEGER,                    -- 反応したときの会議内の時刻
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS toc_reactions_meeting ON toc_reactions (meeting_id, row_start_ms);
`);

// Notion連携は削除した（#87）。残っている送信結果は消す
db.exec("DELETE FROM integration_results WHERE target = 'notion'");

// 話題ツリー（手動更新の試作）。新しいテーブルだけで、既存のテーブルには触れない

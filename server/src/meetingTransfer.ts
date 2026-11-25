// 会議の受け渡し。出席者の Yamagara から会議の束を書き出し、欠席者の Yamagara に取り込んで手元の会議として開く。
// 他ツールの書き起こし（Gemini・VTT・SRT・テキスト）も同じ取り込み口で受ける
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { db } from "./db.js";
import { myNames, watchedKeywords } from "./keywords.js";
import { getMeeting, getSegments, speakerNames } from "./meetings.js";
import { findTerms } from "./recap.js";
import { recordsSettings } from "./recordExport.js";
import { renderPath } from "./recordFolder.js";
import { speakerLabel } from "./speakers.js";
import { BUNDLE_FORMAT, BUNDLE_VERSION, parseTranscript, type MeetingBundle, type ParsedTranscript } from "./transcriptFormats.js";

export const isImported = (id: string) => !!(db.prepare("SELECT source FROM meetings WHERE id = ?").get(id) as { source: string | null } | undefined)?.source;

/**
 * 会議の束を作る。中身は書き起こし（話者は登録した名前で）と話題の見出しだけ。
 * 名前が出た印・Next Action の自分の担当などは送り手から見たものなので入れず、受け手が自分の設定で作り直す
 */
export function exportBundle(id: string): MeetingBundle | null {
  const m = getMeeting(id);
  if (!m) return null;
  const names = speakerNames(id);
  const topics = db.prepare("SELECT start_ms, text FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' ORDER BY start_ms").all(id) as { start_ms: number; text: string }[];
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    meeting: { title: m.title, startedAt: m.started_at, endedAt: m.ended_at },
    segments: getSegments(id).map((s) => ({ startMs: s.start_ms, endMs: s.end_ms, speaker: (s.speaker && names.get(s.speaker)) || s.speaker, text: s.text })),
    topics: topics.map((t) => ({ startMs: t.start_ms, text: t.text })),
  };
}

/** 束を記録の保存先の shared/ に書き出して、そのパスを返す（アプリの画面からはダウンロードできないため、ファイルに置いて渡してもらう） */
export async function saveBundleFile(id: string) {
  const b = exportBundle(id);
  if (!b) throw new Error("会議がありません");
  const rel = renderPath("shared/{yyyy}-{mm}-{dd}-{title}", { title: b.meeting.title, startedAt: b.meeting.startedAt }).replace(/\.md$/, ".yamagara.json");
  const path = join(recordsSettings().dir, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(b, null, 1));
  return { path };
}

/**
 * 読み取った書き起こしを会議として登録する。話者名は「話者B」以降のラベル＋登録名にする
 * （話者A はこの Mac のマイク＝自分の席の意味なので、出ていない会議では使わない）
 */
export function saveImported(p: ParsedTranscript, fileName: string): string {
  const id = randomUUID();
  const startedAt = p.startedAt && !Number.isNaN(Date.parse(p.startedAt)) ? p.startedAt : new Date().toISOString();
  const endMs = p.segments.at(-1)?.endMs ?? 0;
  const endedAt = new Date(Date.parse(startedAt) + endMs).toISOString();
  const labels = new Map<string, string>();
  const labelOf = (name: string | null) => {
    if (!name) return null;
    if (!labels.has(name)) labels.set(name, speakerLabel(1 + labels.size));
    return labels.get(name)!;
  };
  db.transaction(() => {
    db.prepare("INSERT INTO meetings (id, title, status, started_at, ended_at, title_source, source) VALUES (?, ?, 'processing', ?, ?, ?, ?)").run(
      id,
      (p.title?.trim() || fileName).slice(0, 100),
      startedAt,
      endedAt,
      p.title?.trim() ? "user" : "default",
      `import:${p.format}`,
    );
    const ins = db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, speaker, text) VALUES (?, ?, ?, ?, ?)");
    for (const s of p.segments) ins.run(id, s.startMs, s.endMs, labelOf(s.speaker), s.text);
    const nm = db.prepare("INSERT OR REPLACE INTO speaker_names (meeting_id, label, name) VALUES (?, ?, ?)");
    // 「話者B」のような名前はラベルのままにする（送り手が名前を付けていなかった）
    for (const [name, label] of labels) if (!/^話者(?:[A-Z]|\d+)$/.test(name)) nm.run(id, label, name.slice(0, 30));
    const topic = db.prepare("INSERT OR IGNORE INTO meeting_moments (meeting_id, kind, start_ms, speaker, text) VALUES (?, 'topic', ?, NULL, ?)");
    for (const t of p.topics) topic.run(id, t.startMs, t.text);
  })();
  return id;
}

/** 受け手の名前・見張りキーワードで、名前が出た箇所・キーワードが出た箇所を印にする */
export function markForMe(id: string) {
  const ins = db.prepare("INSERT OR IGNORE INTO meeting_moments (meeting_id, kind, start_ms, speaker, text, term) VALUES (?, ?, ?, ?, ?, ?)");
  // 会議の全体を対象にする（会議中は直近の窓だけを見るが、取り込んだ会議は最初から最後まで見る）
  const all = Number.NEGATIVE_INFINITY;
  const mentions = findTerms(id, all, myNames());
  for (const m of mentions) ins.run(id, "mention", m.startMs, m.speaker, m.text, m.term);
  for (const k of findTerms(id, all, watchedKeywords())) if (!mentions.some((x) => x.startMs === k.startMs)) ins.run(id, "keyword", k.startMs, k.speaker, k.text, k.term);
}

/** 取り込んだ会議の仕上げ。話題の区切り（束に無ければ）・Next Action・タイトル・要約と決定事項・記録の保存。録音と話者分離はしない */
export async function finishImported(id: string, hasTopics: boolean) {
  try {
    markForMe(id);
    if (!hasTopics) await import("./topics.js").then((m) => m.finalizeTopics(id)).catch((e) => console.warn(`[import] topics failed: ${e}`));
    await import("./nextActions.js").then((m) => m.buildNextActions(id)).catch((e) => console.warn(`[import] next-actions failed: ${e}`));
    await import("./meetings.js").then((m) => m.autoTitle(id)).catch(() => {});
    await import("./summaries.js").then((m) => m.ensureSummary(id)).catch((e) => console.warn(`[import] summary failed: ${e}`));
  } finally {
    db.prepare("UPDATE meetings SET status = 'done' WHERE id = ?").run(id);
  }
  await import("./recordExport.js").then((m) => m.autoSave(id)).catch((e) => console.warn(`[import] save failed: ${e}`));
  import("./meetingGraph.js").then((m) => m.warmMeetingGraph()).catch(() => {});
}

/** 取り込む。登録まで済ませて返し、話題の区切りなどの仕上げは裏で続ける（画面は status で追う） */
export function importTranscript(fileName: string, content: string) {
  const parsed = parseTranscript(fileName, content);
  const id = saveImported(parsed, fileName);
  finishImported(id, parsed.topics.length > 0).catch((e) => console.warn(`[import] ${id}: ${e}`));
  return { id, format: parsed.format, segments: parsed.segments.length, estimatedTimes: parsed.estimatedTimes };
}

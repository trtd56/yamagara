// 他の人から受け取った書き起こしを読み取る。DB に触らない純粋な変換だけを置く。
// 対応: Yamagara の会議の束（JSON）／WebVTT／SRT／テキスト（Google Meet の Gemini の書き起こし・Docs のテキスト書き出し・
// Yamagara の Markdown 記録・「名前: 発話」の行）

export type ParsedSegment = { startMs: number; endMs: number; speaker: string | null; text: string };
export type ParsedTopic = { startMs: number; text: string };
export type ParsedTranscript = {
  format: "yamagara" | "vtt" | "srt" | "text";
  title: string | null;
  startedAt: string | null;
  segments: ParsedSegment[];
  /** Yamagara の束だけ。送り手が区切った話題の見出し（受け手で区切り直さずに使う） */
  topics: ParsedTopic[];
  /** 時刻が書かれていなかった（並び順から仮の時刻を振った） */
  estimatedTimes: boolean;
};

export const BUNDLE_FORMAT = "yamagara-meeting";
export const BUNDLE_VERSION = 1;
export type MeetingBundle = {
  format: typeof BUNDLE_FORMAT;
  version: number;
  exportedAt: string;
  meeting: { title: string; startedAt: string; endedAt: string | null };
  segments: ParsedSegment[];
  topics: ParsedTopic[];
};

// 時刻が無い書き起こしは、日本語の話す速さ（1秒におよそ6文字）から仮の長さを振る
const MS_PER_CHAR = 160;
const MIN_SEG_MS = 1500;

/** 00:01:02.345 / 01:02,345 / 1:02 / 00:01:02 → ミリ秒 */
export function parseTime(s: string): number | null {
  const m = s.trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/);
  if (!m) return null;
  const [, h, mi, se, frac] = m;
  return ((Number(h ?? 0) * 60 + Number(mi)) * 60 + Number(se)) * 1000 + (frac ? Number(frac.padEnd(3, "0")) : 0);
}

const CUE_TIME = /^\s*(\S+)\s+-->\s+(\S+)/;

/** 「名前: 発話」「名前：発話」を分ける。名前らしくない（長い・文の途中の）ものは話者にしない */
function splitSpeaker(line: string): { speaker: string | null; text: string } {
  const m = line.match(/^([^:：\s][^:：]{0,29}?)\s*[:：]\s*(.+)$/);
  if (m && !/[。、,.!?！？]/.test(m[1]) && !/^https?$/i.test(m[1])) return { speaker: m[1].trim(), text: m[2].trim() };
  return { speaker: null, text: line.trim() };
}

function parseCues(text: string, format: "vtt" | "srt"): ParsedSegment[] {
  const out: ParsedSegment[] = [];
  for (const block of text.replace(/\r/g, "").split(/\n\s*\n/)) {
    const lines = block.split("\n").filter((l) => l.trim());
    const ti = lines.findIndex((l) => CUE_TIME.test(l));
    if (ti < 0) continue;
    const [, a, b] = lines[ti].match(CUE_TIME)!;
    const startMs = parseTime(a);
    const endMs = parseTime(b);
    if (startMs === null || endMs === null) continue;
    let body = lines.slice(ti + 1).join(" ").trim();
    let speaker: string | null = null;
    // WebVTT の話者タグ <v 名前>
    const v = body.match(/<v(?:\.[^\s>]+)?\s+([^>]+)>/);
    if (v) speaker = v[1].trim();
    body = body.replace(/<[^>]+>/g, "").trim();
    if (!speaker) ({ speaker, text: body } = splitSpeaker(body));
    if (!body) continue;
    // 同じ人が続けて話した細切れのキューは1つにまとめる（VTT は数秒ごとに切れていることが多い）
    const prev = out.at(-1);
    if (prev && prev.speaker === speaker && startMs - prev.endMs < 1500 && prev.text.length < 200) {
      prev.text += (/[\p{L}\p{N}]$/u.test(prev.text) && /^[A-Za-z0-9]/.test(body) ? " " : "") + body;
      prev.endMs = endMs;
    } else out.push({ startMs, endMs, speaker, text: body });
  }
  void format;
  return out;
}

// テキストの書き起こしで、行頭や単独の行にある時刻: 「00:01:23」「[01:23]」「(1:23)」
const LINE_TIME = /^[[(]?(\d{1,2}:\d{2}(?::\d{2})?)[\])]?\s*(.*)$/;
// 「名前 00:01:23」「名前 (1:23)」のように、話者名の後ろに時刻が付く書き方（Zoom・Teams のテキスト書き出しなど）
const NAME_TIME = /^(.{1,30}?)\s+[[(]?(\d{1,2}:\d{2}(?::\d{2})?)[\])]?\s*$/;

const TRANSCRIPT_HEAD = /^(?:#{1,6}\s+)?(書き起こし|文字起こし|transcript|📖\s*transcript)\s*$/i;

/** 要約や Next Action の節が付いた文書（Yamagara の Markdown 記録・Gemini のメモなど）は、書き起こしの節だけを使う */
function transcriptSection(text: string): { title: string | null; body: string } {
  const lines = text.replace(/\r/g, "").split("\n");
  const i = lines.findIndex((l) => TRANSCRIPT_HEAD.test(l.trim()));
  if (i < 0) return { title: null, body: text };
  const title = lines.slice(0, i).map((l) => l.match(/^#\s+(.+)$/)?.[1]).find(Boolean) ?? null;
  const rest = lines.slice(i + 1);
  // Markdown の見出しで書き起こしの節が終わる（Yamagara の記録は書き起こしが最後の節）
  const end = rest.findIndex((l) => /^#{1,2}\s+/.test(l));
  return { title: title?.trim() ?? null, body: (end < 0 ? rest : rest.slice(0, end)).join("\n") };
}

function parseText(whole: string): { segments: ParsedSegment[]; title: string | null; estimated: boolean } {
  const sec = transcriptSection(whole);
  const text = sec.body;
  let title: string | null = sec.title;
  const raw: { startMs: number | null; speaker: string | null; text: string }[] = [];
  let pendingTime: number | null = null;
  let pendingSpeaker: string | null = null;
  for (let line of text.replace(/\r/g, "").split("\n")) {
    line = line.replace(/^﻿/, "").trim();
    if (!line) continue;
    // Markdown の見出し。最初の見出しはタイトルにする。「書き起こし」「Transcript」などの見出しは捨てる
    const h = line.match(/^#{1,6}\s+(.+)$/);
    if (h) {
      if (!title && !/^(書き起こし|文字起こし|transcript|発言|話題|next action)/i.test(h[1])) title = h[1].trim();
      continue;
    }
    if (/^(transcript|文字起こし|書き起こし)$/i.test(line)) continue;
    // 時刻だけの行（Gemini の書き起こしは時刻の行の後に「名前: 発話」が並ぶ）
    const onlyTime = parseTime(line.replace(/^[[(]|[\])]$/g, ""));
    if (onlyTime !== null) {
      pendingTime = onlyTime;
      continue;
    }
    // 「名前 00:01:23」の行（次の行が発話）
    const nt = line.match(NAME_TIME);
    if (nt && parseTime(nt[2]) !== null && !/[:：]/.test(nt[1])) {
      pendingSpeaker = nt[1].trim();
      pendingTime = parseTime(nt[2]);
      continue;
    }
    let t: number | null = null;
    const lt = line.match(LINE_TIME);
    if (lt && parseTime(lt[1]) !== null && lt[2]) {
      t = parseTime(lt[1]);
      line = lt[2];
    }
    line = line.replace(/^[-*]\s+/, "");
    let { speaker, text: body } = splitSpeaker(line);
    if (!speaker && pendingSpeaker) speaker = pendingSpeaker;
    pendingSpeaker = null;
    raw.push({ startMs: t ?? pendingTime, speaker, text: body });
    pendingTime = null;
  }
  // 話者付きの書き起こしなら、最初の発話より前の話者なし・時刻なしの行は見出し（「会議名 - 日付 - Transcript」など）として捨てる
  if (raw.some((r) => r.speaker)) {
    const first = raw.findIndex((r) => r.speaker || r.startMs !== null);
    const head = raw.splice(0, first);
    if (!title && head[0]) title = head[0].text.replace(/\s*[-–—]\s*(transcript|文字起こし|書き起こし)\s*$/i, "").trim() || null;
  }
  const estimated = raw.length > 0 && raw.every((r) => r.startMs === null);
  // 時刻が無い行は、前の行からの長さで仮の時刻を振る。時刻が逆戻りしないようにする
  const segments: ParsedSegment[] = [];
  let clock = 0;
  for (const r of raw) {
    const len = Math.max(MIN_SEG_MS, r.text.length * MS_PER_CHAR);
    const startMs = r.startMs !== null && r.startMs >= clock ? r.startMs : clock;
    segments.push({ startMs, endMs: startMs + len, speaker: r.speaker, text: r.text });
    clock = startMs + len;
  }
  // 次の発話の頭で前の発話を終わらせる
  for (let i = 0; i + 1 < segments.length; i++) segments[i].endMs = Math.max(segments[i].startMs + 1, Math.min(segments[i].endMs, segments[i + 1].startMs));
  return { segments, title, estimated };
}

function parseBundle(b: MeetingBundle): ParsedTranscript {
  if (b.version > BUNDLE_VERSION) throw new Error(`新しい形式の会議ファイルです（version ${b.version}）。Yamagara を更新してください`);
  if (!Array.isArray(b.segments)) throw new Error("会議ファイルに書き起こしがありません");
  return {
    format: "yamagara",
    title: b.meeting?.title ?? null,
    startedAt: b.meeting?.startedAt ?? null,
    segments: b.segments.filter((s) => typeof s.text === "string" && s.text.trim()).map((s) => ({ startMs: s.startMs, endMs: s.endMs, speaker: s.speaker ?? null, text: s.text })),
    topics: Array.isArray(b.topics) ? b.topics.filter((t) => typeof t.text === "string") : [],
    estimatedTimes: false,
  };
}

/** ファイル名と中身から形式を見分けて読む */
export function parseTranscript(fileName: string, content: string): ParsedTranscript {
  const body = content.replace(/^﻿/, "");
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  const base = fileName.replace(/\.[^.]+$/, "").trim() || null;
  if (ext === "json" || body.trimStart().startsWith("{")) {
    let j: unknown;
    try {
      j = JSON.parse(body);
    } catch {
      throw new Error("JSON として読めませんでした");
    }
    if ((j as MeetingBundle)?.format !== BUNDLE_FORMAT) throw new Error("Yamagara の会議ファイルではありません");
    return parseBundle(j as MeetingBundle);
  }
  let r: ParsedTranscript;
  if (ext === "vtt" || /^WEBVTT/.test(body.trimStart())) r = { format: "vtt", title: base, startedAt: null, segments: parseCues(body, "vtt"), topics: [], estimatedTimes: false };
  else if (ext === "srt" || /^\d+\s*\n\s*\d{1,2}:\d{2}:\d{2},\d{3}\s+-->/.test(body.trimStart())) r = { format: "srt", title: base, startedAt: null, segments: parseCues(body, "srt"), topics: [], estimatedTimes: false };
  else {
    const t = parseText(body);
    r = { format: "text", title: t.title ?? base, startedAt: null, segments: t.segments, topics: [], estimatedTimes: t.estimated };
  }
  if (!r.segments.length) throw new Error("書き起こしの発話が見つかりませんでした");
  return r;
}

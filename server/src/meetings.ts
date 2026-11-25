import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { finalizeMicAudio, finalizeThemAudio, stopCapture } from "./capture.js";
import { db, type Meeting, type Segment } from "./db.js";
import { diarizeAudio, type DiarizedSpan } from "./diarize.js";
import { diarizeThemEnabled } from "./diarizeSetting.js";
import { isBleed } from "./text.js";
import { scanVocab } from "./vocab.js";
import { saveVoiceSpans } from "./voice.js";
import { legacyLabels, MIC_SPEAKER, normalizeSpeaker, speakerIndex, SYSTEM_SPEAKER } from "./speakers.js";
import {
  diarizationSpeakerOrder,
  relabelSegmentsByDiarization,
  systemLabelsForDiarization,
} from "./speakerRelabel.js";

export const getMeeting = (id: string) => db.prepare("SELECT * FROM meetings WHERE id = ?").get(id) as Meeting | undefined;
/** 発話一覧。旧ラベル（自分/相手N）は新ラベル（話者A/話者B…）に読み替えて返す（DBは書き換えない） */
export const getSegments = (id: string) =>
  (db.prepare("SELECT * FROM transcript_segments WHERE meeting_id = ? ORDER BY start_ms").all(id) as Segment[]).map((s) => ({ ...s, speaker: normalizeSpeaker(s.speaker) }));
export const fmt = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
/** 会議の話者ラベル（「話者A」「話者C」など）→ 登録した名前。旧ラベルで登録した名前も新ラベルに読み替える（新ラベルでの登録を優先） */
export const speakerNames = (meetingId: string) => {
  const rows = db.prepare("SELECT label, name FROM speaker_names WHERE meeting_id = ?").all(meetingId) as { label: string; name: string }[];
  const names = new Map<string, string>();
  for (const r of rows) if (normalizeSpeaker(r.label) !== r.label && !names.has(normalizeSpeaker(r.label))) names.set(normalizeSpeaker(r.label), r.name);
  for (const r of rows) if (normalizeSpeaker(r.label) === r.label) names.set(r.label, r.name);
  return names;
};

/** 文字起こしを「[mm:ss] 名前: 発話」の行にする。名前を登録済みの話者は、ラベルの代わりに名前を使う */
export const transcriptText = (segs: Segment[]) => {
  const names = new Map<string, Map<string, string>>();
  const display = (s: Segment) => {
    if (!s.speaker) return null;
    if (!names.has(s.meeting_id)) names.set(s.meeting_id, speakerNames(s.meeting_id));
    return names.get(s.meeting_id)!.get(s.speaker) ?? s.speaker;
  };
  return segs.map((s) => `[${fmt(s.start_ms)}]${display(s) ? ` ${display(s)}:` : ""} ${s.text}`).join("\n");
};

const labelOrder = (l: string) => speakerIndex(normalizeSpeaker(l)) ?? 999;

/** 会議に登場する話者ラベルごとの発話数・名前・発話の例（誰かを判断する手がかり） */
export function getSpeakers(meetingId: string) {
  const names = speakerNames(meetingId);
  const by = new Map<string, string[]>();
  for (const s of getSegments(meetingId)) if (s.speaker) by.set(s.speaker, [...(by.get(s.speaker) ?? []), s.text]);
  return [...by]
    .sort(([a], [b]) => labelOrder(a) - labelOrder(b))
    .map(([label, texts]) => ({
      label,
      name: names.get(label) ?? null,
      count: texts.length,
      samples: [...texts].filter((t) => t.length >= 10).sort((a, b) => b.length - a.length).slice(0, 3),
    }));
}

/** これまでに登録した名前（新しいものから）。入力の候補に使う */
export const knownNames = () =>
  (db.prepare("SELECT name FROM speaker_names GROUP BY name ORDER BY MAX(updated_at) DESC, name").all() as { name: string }[]).map((r) => r.name);

/**
 * 話者の名前を登録する（空なら解除）。
 */
export function setSpeakerName(meetingId: string, label: string, name: string) {
  name = name.trim();
  if (name.length > 30 || /[\n"\\]/.test(name)) throw new Error("名前が不正です（30文字以内、引用符・改行・バックスラッシュは不可）");
  label = normalizeSpeaker(label);
  // 旧ラベルで登録した名前は新ラベルの登録に置き換える
  for (const old of legacyLabels(label)) db.prepare("DELETE FROM speaker_names WHERE meeting_id = ? AND label = ?").run(meetingId, old);
  if (name) db.prepare("INSERT OR REPLACE INTO speaker_names (meeting_id, label, name) VALUES (?, ?, ?)").run(meetingId, label, name);
  else db.prepare("DELETE FROM speaker_names WHERE meeting_id = ? AND label = ?").run(meetingId, label);
}

/** 仮のタイトル「MTG-2026-11-05 10:00」（その場の時刻） */
export function defaultTitle(d = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `MTG-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 会議を作る。タイトルを渡さなければ仮のタイトルにし、会議の終わりに中身から付け直す（#114） */
export function createMeeting(title?: string) {
  const id = randomUUID();
  const now = new Date();
  const t = title?.trim();
  db.prepare("INSERT INTO meetings (id, title, started_at, title_source) VALUES (?, ?, ?, ?)").run(id, t || defaultTitle(now), now.toISOString(), t ? "user" : "default");
  return getMeeting(id)!;
}

/** タイトルを手で変える。以後は自動で付け直さない */
export function renameMeeting(id: string, title: string) {
  const t = title.trim();
  if (!t || t.length > 100 || /\n/.test(t)) throw new Error("タイトルは1〜100文字で、改行は使えません");
  db.prepare("UPDATE meetings SET title = ?, title_source = 'user' WHERE id = ?").run(t, id);
  return getMeeting(id)!;
}

/** 仮のタイトルのままなら、話題の見出しとNext Actionからタイトルを付ける。失敗したら仮のまま */
export async function autoTitle(id: string) {
  const m = db.prepare("SELECT title_source FROM meetings WHERE id = ?").get(id) as { title_source: string } | undefined;
  if (m?.title_source !== "default") return;
  const heads = (db.prepare("SELECT text FROM meeting_moments WHERE meeting_id = ? AND kind = 'topic' ORDER BY start_ms").all(id) as { text: string }[]).map((r) => r.text);
  const acts = (db.prepare("SELECT text FROM next_actions WHERE meeting_id = ? ORDER BY idx").all(id) as { text: string }[]).map((r) => r.text);
  if (!heads.length) return;
  let title = "";
  try {
    title = await (await import("./llm.js")).meetingTitle(heads, acts);
  } catch (e) {
    console.warn(`[title] failed: ${e}`);
  }
  if (!title) title = heads[0];
  // 生成中に手で変えられていたら上書きしない
  db.prepare("UPDATE meetings SET title = ?, title_source = 'auto' WHERE id = ? AND title_source = 'default'").run(title, id);
}

/** システム音声チャンネル（話者B）の発話を、分離結果に合わせて「話者B」「話者C」…に割り直す */
function relabelOtherSpeakers(meetingId: string, spans: DiarizedSpan[]) {
  const segs = db
    .prepare("SELECT id, start_ms, end_ms FROM transcript_segments WHERE meeting_id = ? AND speaker = ?")
    .all(meetingId, SYSTEM_SPEAKER) as { id: number; start_ms: number; end_ms: number }[];
  const update = db.prepare("UPDATE transcript_segments SET speaker = ? WHERE id = ?");
  relabelSegmentsByDiarization(segs, spans, systemLabelsForDiarization(diarizationSpeakerOrder(spans)), (label, id) => update.run(label, id));
}

async function diarizeChannelWav(wavPath: string | null) {
  if (!wavPath) return;
  try {
    return await diarizeAudio(wavPath);
  } finally {
    await rm(wavPath, { force: true });
  }
}

/**
 * システム音声チャンネルの終了時の処理。相手側の話者分離がオン（#173。既定はオフ）のときだけ分離して
 * 話者B, 話者C, … に割り直し、声の特徴を残す。オフなら「話者B」のまま。どちらでも一時的な WAV は消す
 */
export async function diarizeSystemChannel(id: string) {
  const wavPath = await finalizeThemAudio(id);
  if (!diarizeThemEnabled()) {
    if (wavPath) await rm(wavPath, { force: true });
    return;
  }
  const spans = await diarizeChannelWav(wavPath);
  if (spans?.length) {
    relabelOtherSpeakers(id, spans);
    saveVoiceSpans(id, "them", spans);
  }
}

/** 回り込みでマイク側（話者A）に紛れたシステム音声側の発話を、会議全体を見て取り除く。削除した件数を返す */
export function removeBleed(meetingId: string) {
  const segs = getSegments(meetingId);
  const them = segs.filter((s) => s.speaker && s.speaker !== MIC_SPEAKER);
  const remove = db.prepare("DELETE FROM transcript_segments WHERE id = ?");
  let removed = 0;
  for (const s of segs) {
    if (s.speaker !== MIC_SPEAKER) continue;
    const near = them.filter((t) => t.start_ms >= s.start_ms - 6000 && t.start_ms <= s.start_ms + 12000);
    if (isBleed(s.text, near.map((t) => t.text))) (remove.run(s.id), removed++);
  }
  return removed;
}

// 終了処理のいまの段階（#132。画面に何をしているかを出す）
const finishStages = new Map<string, string>();
export const finishStage = (id: string) => finishStages.get(id) ?? null;

/** 録音を止めて processing にし、残りの終了処理はバックグラウンドで進める（#132。画面はポーリングで追う） */
export async function startFinishMeeting(id: string) {
  if (!getMeeting(id)) throw new Error("meeting not found");
  if (finishStages.has(id)) return null;
  finishStages.set(id, "録音を止めています");
  finishMeeting(id).catch((e) => console.warn(`[finish] ${id}: ${e}`));
  return null;
}

/** 録音停止 → 回り込み除去 → 話者分離（相手側は設定でオンのときだけ） */
export async function finishMeeting(id: string) {
  const meeting = getMeeting(id);
  if (!meeting) throw new Error("meeting not found");
  const t0 = Date.now();
  let last = t0;
  const stage = (label: string) => {
    const now = Date.now();
    const prev = finishStages.get(id);
    if (prev) console.log(`[finish] ${id} ${prev}: ${((now - last) / 1000).toFixed(1)}s`);
    last = now;
    finishStages.set(id, label);
  };
  finishStages.set(id, "録音を止めています");
  try {
  await stopCapture(id);
  db.prepare("UPDATE meetings SET status = 'processing', ended_at = COALESCE(ended_at, ?) WHERE id = ?").run(new Date().toISOString(), id);
  try {
    stage("話者を分けています");
    removeBleed(id);
    try {
      await diarizeSystemChannel(id);
    } catch (e) {
      console.warn(`[diarize] system channel failed, keeping generic "${SYSTEM_SPEAKER}" label: ${e}`);
    }
    try {
      const micSpans = await diarizeChannelWav(await finalizeMicAudio(id));
      if (micSpans?.length) {
        // マイク側は分けない（#162）。マイク＝話者A＝自分に固定し、声の特徴だけ残す（#74）
        saveVoiceSpans(id, "mic", micSpans);
      }
    } catch (e) {
      console.warn(`[diarize] mic channel failed, keeping generic "${MIC_SPEAKER}" label: ${e}`);
    }
    stage("見出しを整えています");
    // 話題の塊の残りを区切って見出しを付ける（#88）。記録の保存より先に済ませる
    await import("./topics.js").then((m) => m.finalizeTopics(id)).catch((e) => console.warn(`[topics] finalize failed: ${e}`));
    stage("Next Actionを抜き出しています");
    // Next Actionと本人の担当かを抜き出す（#110）。記録の保存より先に済ませる
    await import("./nextActions.js").then((m) => m.buildNextActions(id)).catch((e) => console.warn(`[next-actions] failed: ${e}`));
    stage("タイトルを付けています");
    // 仮のタイトルのままなら中身から付ける（#114）。保存の前に済ませてファイル名に反映する
    await autoTitle(id);
    stage("要約と決定事項をまとめています");
    // 会議全体の要約と決定事項（#171）。話題・Next Action・タイトルの後に作り、記録の保存に載せる
    await import("./summaries.js").then((m) => m.ensureSummary(id)).catch((e) => console.warn(`[summary] failed: ${e}`));
    stage("記録を保存しています");
    db.prepare("UPDATE meetings SET status = 'done' WHERE id = ?").run(id);
    // 会議が終わったら保存先フォルダへ自動で保存する（#89, #112）
    await import("./recordExport.js").then((m) => m.autoSave(id));
    try {
      scanVocab();
    } catch (e) {
      console.warn(`[vocab] scan failed: ${e}`);
    }
    // つながりの計算を裏で済ませておく（#140）。待たない
    import("./meetingGraph.js").then((m) => m.warmMeetingGraph()).catch(() => {});
    stage("");
    console.log(`[finish] ${id} total: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return null;
  } catch (e) {
    db.prepare("UPDATE meetings SET status = 'done' WHERE id = ?").run(id);
    throw e;
  }
  } finally {
    finishStages.delete(id);
  }
}

/**
 * サーバー起動時に、前回の終了で宙に浮いた会議を回収する。
 * - processing: 終了処理（話者分離など）をやり直す
 * - recording: 発話が無く1時間以上前に始まった会議は削除（録音は再起動で必ず途切れているため）。発話がある会議は触らない
 */
export function recoverMeetings() {
  const stale = db.prepare("SELECT id, status, started_at, source FROM meetings WHERE status IN ('recording', 'processing')").all() as Pick<
    Meeting,
    "id" | "status" | "started_at" | "source"
  >[];
  for (const m of stale) {
    if (m.status === "processing" && m.source) {
      // 取り込んだ会議（#149）は録音も話者分離も無いので、取り込みの仕上げだけやり直す
      import("./meetingTransfer.js").then((t) => t.finishImported(m.id, false)).catch((e) => console.warn(`[recover] ${m.id}: ${e}`));
    } else if (m.status === "processing") {
      finishMeeting(m.id).catch((e) => console.warn(`[recover] ${m.id}: ${e}`));
    } else if (!getSegments(m.id).length && Date.now() - Date.parse(m.started_at) > 3600_000) {
      db.prepare("DELETE FROM meetings WHERE id = ?").run(m.id);
      console.log(`[recover] deleted empty meeting ${m.id}`);
    }
  }
}

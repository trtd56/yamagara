import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { bodyLimit } from "hono/body-limit";
import { Hono } from "hono";
import { db } from "./db.js";
import { env } from "./env.js";
import { toMarkdown } from "./meetingRecord.js";
import { buildNextActions, listNextActions } from "./nextActions.js";
import { autoSave, meetingRecord, recordsSettings, setRecordsDir } from "./recordExport.js";
import { transcribeChunk } from "./transcribe.js";
import { captureStatus, startCapture, stopCapture } from "./capture.js";
import { acceptDetected, type DetectMode, detectStatus, dismissDetected, setMode, startDetector } from "./detector.js";
import { recap, warmRecapModel } from "./recap.js";
import { downloadEmbed, pullModels, setupStatus } from "./setup.js";
import { deleteKey, llmSettings, PROVIDERS, setRoleConfig, type LlmRole, type Provider } from "./llmConfig.js";
import { pastQuotes } from "./quotes.js";
import { checkAlerts } from "./alerts.js";
import { recordMarks } from "./marks.js";
import { mcpSettings, setMcpAccess } from "./mcp/settings.js";
import { diarizeSettings, setDiarizeThem } from "./diarizeSetting.js";
import { isShared, setShareDir, shareMeeting, shareSettings, unshareMeeting } from "./shareFolder.js";
import { topicDigest } from "./digest.js";
import { takeNotifications } from "./notifications.js";
import { listMoments, QUIET_AFTER, relevanceByTerm, setRelevance, startStripRecorder } from "./strip.js";
import { addName, myNames, removeKeyword, removeName, setKeyword, suggestKeywords, watchedKeywords } from "./keywords.js";
import { addVocab, decide, listVocab, removeVocab, scanVocab } from "./vocab.js";
import { exportBundle, importTranscript, isImported, saveBundleFile } from "./meetingTransfer.js";
import { savedSummary, startSummaryBackfill } from "./summaries.js";
import { createMeeting, startFinishMeeting, finishStage, renameMeeting, recoverMeetings, getMeeting, getSegments, getSpeakers, knownNames, setSpeakerName, speakerNames, transcriptText } from "./meetings.js";

const app = new Hono().basePath("/api");
app.onError((e, c) => c.json({ error: e.message }, 500));

app.get("/meetings", (c) => c.json(db.prepare("SELECT * FROM meetings ORDER BY started_at DESC").all()));

// タイトルを手で変える（#114）。保存済みの記録もファイル名ごと付け直す
app.put("/meetings/:id/title", async (c) => {
  const id = c.req.param("id");
  if (!getMeeting(id)) return c.notFound();
  try {
    const m = renameMeeting(id, (await c.req.json<{ title?: string }>()).title ?? "");
    await autoSave(id);
    return c.json(m);
  } catch (e) {
    return c.json({ error: String((e as Error).message ?? e) }, 400);
  }
});

app.post("/meetings", async (c) => {
  const { title } = await c.req.json<{ title?: string }>().catch(() => ({ title: undefined }));
  return c.json(createMeeting(title));
});

app.get("/meetings/:id", (c) => {
  const id = c.req.param("id");
  const meeting = getMeeting(id);
  if (!meeting) return c.notFound();
  const names = speakerNames(id);
  return c.json({
    meeting,
    segments: getSegments(id).map((s) => ({ ...s, label: s.speaker, speaker: (s.speaker && names.get(s.speaker)) || s.speaker })),
    speakers: getSpeakers(id),
    knownNames: knownNames(),
    nextActions: listNextActions(id),
    integrations: db.prepare("SELECT * FROM integration_results WHERE meeting_id = ?").all(id),
    capture: captureStatus(id),
    finishStage: finishStage(id),
    moments: listMoments(id),
    shared: isShared(id),
    summary: savedSummary(id),
  });
});

app.delete("/meetings/:id", (c) => {
  db.prepare("DELETE FROM meetings WHERE id = ?").run(c.req.param("id"));
  return c.json({ ok: true });
});

// 音声チャンク受信 → 文字起こし。offsetはMTG開始からのms
app.post("/meetings/:id/audio", async (c) => {
  const id = c.req.param("id");
  const offset = Number(c.req.query("offset") ?? 0);
  const buf = Buffer.from(await c.req.arrayBuffer());
  const results = await transcribeChunk(buf);
  const insert = db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, text) VALUES (?, ?, ?, ?)");
  for (const r of results) insert.run(id, offset + r.from, offset + r.to, r.text);
  return c.json({ added: results.length });
});

// ネイティブ録音（マイク＋システム音声）
app.post("/meetings/:id/record/start", (c) => {
  const meeting = getMeeting(c.req.param("id"));
  if (!meeting) return c.notFound();
  if (isImported(meeting.id)) return c.json({ error: "取り込んだ会議には録音できません" }, 400);
  startCapture(meeting.id, meeting.started_at);
  void warmRecapModel();
  db.prepare("UPDATE meetings SET status = 'recording' WHERE id = ?").run(meeting.id);
  return c.json(captureStatus(meeting.id));
});

app.post("/meetings/:id/record/stop", async (c) => {
  await stopCapture(c.req.param("id")); // 文字起こし完了後に最終整理を積む（待たない）
  return c.json(captureStatus(c.req.param("id")));
});

// 録音終了 → 議事録生成
app.post("/meetings/:id/finish", async (c) => c.json(await startFinishMeeting(c.req.param("id"))));
// 過去の会議の話題を、埋め込みの区切り方（#88）で作り直す
app.post("/meetings/:id/topics/rebuild", async (c) => {
  await import("./topics.js").then((m) => m.finalizeTopics(c.req.param("id"), { rebuild: true }));
  await autoSave(c.req.param("id"));
  return c.json(listMoments(c.req.param("id")).filter((m) => m.kind === "topic"));
});

// 話者の名前の登録（空で解除）
app.put("/meetings/:id/speakers", async (c) => {
  const { label, name } = await c.req.json<{ label: string; name: string }>();
  setSpeakerName(c.req.param("id"), label, name);
  await autoSave(c.req.param("id"));
  return c.json({ speakers: getSpeakers(c.req.param("id")), knownNames: knownNames() });
});

// 語彙（誤認識の確認）
app.get("/vocab", (c) => c.json(listVocab()));
app.post("/vocab", async (c) => {
  const { term, correction } = await c.req.json<{ term: string; correction?: string }>();
  return c.json({ id: addVocab(term, correction) });
});
app.post("/vocab/scan", (c) => (scanVocab(), c.json(listVocab())));
app.post("/vocab/:id/decide", async (c) => {
  decide(Number(c.req.param("id")), await c.req.json());
  return c.json(listVocab());
});
app.delete("/vocab/:id", (c) => (removeVocab(Number(c.req.param("id"))), c.json(listVocab())));

// 会議の自動検知
app.get("/detect", (c) => c.json(detectStatus()));
app.post("/detect/accept", (c) => c.json(acceptDetected()));
app.post("/detect/dismiss", (c) => c.json((dismissDetected(), detectStatus())));
app.put("/detect/mode", async (c) => {
  const { mode } = await c.req.json<{ mode: DetectMode }>();
  setMode(mode);
  return c.json(detectStatus());
});


// MTG中の「今なんの話？」（直近の流れの要約と、自分への呼びかけ）
// 画面端の帯（#63）。進行中の会議の「今の話題」と呼びかけを返す

// アプリ（Tauri）が定期的に取りに来て、OSの通知として出す（#139）
app.get("/notifications/take", (c) => c.json({ items: takeNotifications() }));
// 会議の記録に出す ↺（前に自分が話した話題）と ✓（自分のToDoかも）（#153。小ウィンドウから移した）
// 話題ごとの「あなたに関係したこと」の要約（#155）。作るのに数秒かかるので、マークを押したときに取りに来る
app.get("/meetings/:id/topics/:startMs/digest", async (c) => c.json({ text: await topicDigest(c.req.param("id"), Number(c.req.param("startMs"))) }));
app.get("/meetings/:id/marks", (c) => c.json(recordMarks(c.req.param("id"))));

// 見張る名前（#65）とキーワード（#64）
const keywordState = () => ({ names: myNames(), keywords: watchedKeywords(), feedback: relevanceByTerm(), quietAfter: QUIET_AFTER });
// 呼ばれたときに、過去の会議での自分の発言を引用する（#72）
app.get("/meetings/:id/moments/:startMs/quotes", (c) => c.json(pastQuotes(c.req.param("id"), Number(c.req.param("startMs")), myNames())));
// 反応への「関係あった／なかった」（#71）。relevant: null で取り消し
app.put("/meetings/:id/moments/:kind/:startMs/relevant", async (c) => {
  const { relevant } = await c.req.json<{ relevant: boolean | null }>();
  setRelevance(c.req.param("id"), c.req.param("kind"), Number(c.req.param("startMs")), relevant);
  return c.json({ ok: true });
});
app.post("/names", async (c) => {
  const { term } = await c.req.json<{ term: string }>();
  addName(term);
  return c.json(keywordState());
});
app.delete("/names/:term", (c) => (removeName(c.req.param("term")), c.json(keywordState())));
app.get("/keywords", (c) => c.json(keywordState()));
app.post("/keywords", async (c) => {
  const { term, status } = await c.req.json<{ term: string; status?: "watching" | "dismissed" }>();
  setKeyword(term, status ?? "watching");
  return c.json(keywordState());
});
app.delete("/keywords/:term", (c) => (removeKeyword(c.req.param("term")), c.json(keywordState())));
app.get("/meetings/:id/keyword-suggestions", (c) => c.json(suggestKeywords(c.req.param("id"))));

app.post("/meetings/:id/recap", async (c) => c.json(await recap(c.req.param("id"))));

// 会議同士のつながり（#111）
app.get("/meetings-graph", async (c) => c.json(await import("./meetingGraph.js").then((m) => m.meetingGraph())));

// Next Actionを抜き出し直す（#110。会議の終わりに自動で抜き出したものを作り直す）
app.post("/meetings/:id/next-actions", async (c) => {
  const id = c.req.param("id");
  if (!getMeeting(id)) return c.notFound();
  const actions = await buildNextActions(id);
  await autoSave(id);
  return c.json(actions);
});

// クリップボードへのコピー用に、会議の記録をMarkdownで返す
app.get("/meetings/:id/markdown", (c) => {
  const record = meetingRecord(c.req.param("id"));
  if (!record) return c.json({ error: "会議がありません" }, 404);
  return c.text(toMarkdown(record));
});

// 会議の受け渡し。書き出した束を相手に渡し、相手の Yamagara で取り込む
app.get("/meetings/:id/bundle", (c) => {
  const b = exportBundle(c.req.param("id"));
  if (!b) return c.json({ error: "会議がありません" }, 404);
  return c.json(b);
});
app.post("/meetings/:id/bundle/save", async (c) => c.json(await saveBundleFile(c.req.param("id"))));
// 書き起こしファイル（Yamagara の束・VTT・SRT・テキスト）を取り込んで、手元の会議にする
app.post("/meetings/import", bodyLimit({ maxSize: 20 * 1024 * 1024 }), async (c) => {
  const { fileName, content } = await c.req.json<{ fileName: string; content: string }>();
  if (typeof content !== "string" || !content.trim()) return c.json({ error: "ファイルが空です" }, 400);
  try {
    return c.json(importTranscript(String(fileName || "取り込んだ会議"), content));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

// エージェントに見せるフォルダ（#157）。既定は未設定で、選んだ会議だけを書き出す
app.get("/settings/agent-share", (c) => c.json(shareSettings()));
app.put("/settings/agent-share", async (c) => {
  const { dir } = await c.req.json<{ dir: string }>();
  try {
    return c.json(setShareDir(String(dir ?? "")));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});
app.post("/meetings/:id/share", async (c) => {
  try {
    return c.json(await shareMeeting(c.req.param("id")));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});
app.delete("/meetings/:id/share", async (c) => c.json(await unshareMeeting(c.req.param("id"))));

// MCP 連携（#166）。既定は off。on にすると、つないだ外部の LLM（Claude・ChatGPT など）に会議の中身が渡る
app.get("/settings/mcp", (c) => c.json(mcpSettings()));
app.put("/settings/mcp", async (c) => {
  try {
    return c.json(setMcpAccess(String((await c.req.json<{ access: string }>()).access ?? "")));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

// 相手側（システム音声）の話者分離（#173）。既定はオフで、相手の発言は話者Bのまま残す
app.get("/settings/diarize", (c) => c.json(diarizeSettings()));
app.put("/settings/diarize", async (c) => {
  try {
    return c.json(setDiarizeThem((await c.req.json<{ them: unknown }>()).them));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

// 記録の保存先（#112）
app.get("/settings/records", (c) => c.json(recordsSettings()));
app.put("/settings/records", async (c) => {
  try {
    return c.json(setRecordsDir((await c.req.json<{ dir: string }>()).dir ?? ""));
  } catch (e) {
    return c.json({ error: String((e as Error).message ?? e) }, 400);
  }
});

// LLM の呼び先（#159）。既定は手元。API キーはキーチェーンに置き、画面には「保存済みか」だけ返す
app.get("/settings/llm", (c) => c.json(llmSettings()));

// 初回セットアップ：llama-server・LLM（GGUF）・埋め込みモデルの確認と取得
app.get("/setup", async (c) => c.json(await setupStatus()));
app.post("/setup/model", (c) => (pullModels(), c.json({ ok: true })));
app.post("/setup/embed", (c) => (downloadEmbed(), c.json({ ok: true })));
app.put("/settings/llm/:role", async (c) => {
  try {
    return c.json(await setRoleConfig(c.req.param("role") as LlmRole, await c.req.json()));
  } catch (e) {
    return c.json({ error: String((e as Error).message ?? e) }, 400);
  }
});
app.delete("/settings/llm/keys/:provider", async (c) => {
  const p = c.req.param("provider") as Provider;
  if (!(p in PROVIDERS) || p === "local") return c.json({ error: "プロバイダが不正です" }, 400);
  await deleteKey(p);
  return c.json(llmSettings());
});

// ビルド済みUI (web/dist) も配信（Tauriのリリースビルドはここを開く）。配布アプリは WEB_DIST で場所を渡す
const webDist = process.env.WEB_DIST || "web/dist";
const root = new Hono()
  .route("/", app)
  .use("/*", serveStatic({ root: webDist }))
  .get("*", serveStatic({ path: `${webDist}/index.html` }));

// Maintenance restart: preserve existing meeting and learned-vocabulary rows.
// Normal launches retain the existing recovery/scan behavior.
if (process.env.YAMAGARA_PRESERVE_STARTUP_STATE !== "1") {
  recoverMeetings();
  try {
    scanVocab();
  } catch (e) {
    console.warn(`[vocab] scan failed: ${e}`);
  }
}
if (!env.noDetector) startDetector();
// 手元の llama-server を先に起動しておく（実行ファイルかモデルが無ければ何もしない）
void import("./llamaServer.js").then((m) => m.ensureLlama());
startStripRecorder(checkAlerts);
serve({ fetch: root.fetch, hostname: "127.0.0.1", port: env.port }, () => {
  console.log(`server: http://localhost:${env.port}`);
  // 会議のつながりは起動後に裏で先に計算しておく（#140）。初回に開いたときの待ちをなくす
  setTimeout(() => import("./meetingGraph.js").then((m) => m.warmMeetingGraph()).catch(() => {}), 5000);
  // 要約と決定事項が無い・古い終わった会議を、会議中でないときに後追いで作る（#171）
  startSummaryBackfill();
});

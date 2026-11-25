import { hasMeetingBackgroundWork } from "./backgroundWork";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Detail, type MeetingSummary, type NextAction, type RecordsSettings, type McpAccess, type McpSettings, type DiarizeSettings, type ShareSettings, type LlmRole, type LlmSettings, type DetectMode, type DetectStatus, type Meeting, type Speaker, type Vocab, type VocabTerm } from "./api";

import { fmt, speakerClass } from "./format";
import { SetupPanel } from "./Setup";
import { KeywordSettings, KeywordSuggestions } from "./Keywords";
import { MeetingGraphView } from "./MeetingGraph";
import { MeetingRecord } from "./MeetingRecord";

export function App() {
  const query = new URLSearchParams(window.location.search);
  const [meetings, setMeetings] = useState<Meeting[]>([]);
  const [selected, setSelected] = useState<string | null>(query.get("meeting"));
  const refreshList = useCallback(() => api.list().then(setMeetings).catch(() => {}), []);
  useEffect(() => { void refreshList(); }, [refreshList]);

  const [tab, setTab] = useState<"meetings" | "graph" | "settings">("meetings");
  // 設定（#113）。パーソナライズ（見張り・語彙）と一般（自動検知・保存先）
  const [section, setSection] = useState<"keywords" | "vocab" | "general">("keywords");
  const [vocab, setVocab] = useState<Vocab | null>(null);
  useEffect(() => void api.vocab().then(setVocab), [tab]);

  // 会議の自動検知状態をポーリング。自動開始されたMTGは選択状態にする
  const [detect, setDetect] = useState<DetectStatus | null>(null);
  const lastAuto = useRef<string | null>(null);
  useEffect(() => {
    const tick = () =>
      api.detect().then((d) => {
        setDetect(d);
        if (d.autoMeetingId && d.autoMeetingId !== lastAuto.current) {
          lastAuto.current = d.autoMeetingId;
          refreshList();
          setTab("meetings");
          setSelected(d.autoMeetingId);
        }
      });
    tick();
    const t = setInterval(tick, 2000);
    return () => clearInterval(t);
  }, [refreshList]);

  return (
    <div className="layout">
      <aside>
        <div className="tabs">
          <button className={tab === "meetings" ? "active" : ""} onClick={() => setTab("meetings")}>
            会議
          </button>
          <button className={tab === "graph" ? "active" : ""} onClick={() => setTab("graph")}>
            つながり
          </button>
          <button className={tab === "settings" ? "active" : ""} onClick={() => setTab("settings")}>
            設定{vocab?.pending.length ? ` (${vocab.pending.length})` : ""}
          </button>
        </div>
        {tab === "graph" ? (
          <small>話題ごとの流れを時間順に並べ、関わりのある会議を線で結んで見られます</small>
        ) : tab === "settings" ? (
          <nav className="settings-nav">
            <h4>パーソナライズ</h4>
            <button className={section === "keywords" ? "active" : ""} onClick={() => setSection("keywords")}>
              名前・見張りキーワード
              <small>会議中に出たら知らせる言葉</small>
            </button>
            <button className={section === "vocab" ? "active" : ""} onClick={() => setSection("vocab")}>
              語彙{vocab?.pending.length ? ` (${vocab.pending.length})` : ""}
              <small>文字起こしで誤認識されやすい語の正しい表記</small>
            </button>
            <h4>一般</h4>
            <button className={section === "general" ? "active" : ""} onClick={() => setSection("general")}>
              会議の検知と記録
              <small>自動検知、相手の声の区別、記録の保存先</small>
            </button>
          </nav>
        ) : (
          <>
        {detect?.active && <small className="detect-active">🎙 {detect.active} がマイク使用中</small>}
        <NewMeeting
          onCreated={(m) => {
            refreshList();
            setSelected(m.id);
          }}
        />
        <ImportMeeting
          onImported={(id) => {
            refreshList();
            setSelected(id);
          }}
        />
        <ul>
          {meetings.map((m) => (
            <li key={m.id} className={m.id === selected ? "active" : ""} onClick={() => setSelected(m.id)}>
              <div>{m.title}</div>
              <small>
                {m.source && "📥 "}
                {new Date(m.started_at).toLocaleString()} · {m.status}
              </small>
            </li>
          ))}
        </ul>
          </>
        )}
      </aside>
      <main>
        <SetupPanel />
        {detect?.pending && (
          <div className="banner">
            <span>{detect.pending.app} で会議が始まったようです。録音しますか？</span>
            <button
              onClick={async () => {
                const m = await api.acceptDetected();
                lastAuto.current = m.id;
                refreshList();
                setSelected(m.id);
              }}
            >
              ● 録音開始
            </button>
            <button onClick={() => api.dismissDetected().then(setDetect)}>無視</button>
          </div>
        )}
        {tab === "graph" ? (
          <MeetingGraphView onOpen={(id) => (setTab("meetings"), setSelected(id))} />
        ) : tab === "settings" ? (
          section === "keywords" ? (
            <KeywordSettings />
          ) : section === "vocab" ? (
            vocab && (
              <div className="settings-page">
                <h2>語彙</h2>
                <p className="hint">文字起こしで誤認識されていそうな語を確認して、正しい表記を登録します。登録した語は次回以降の文字起こしにも反映されます。</p>
                <VocabView vocab={vocab} onChange={setVocab} onOpenMeeting={(id) => (setTab("meetings"), setSelected(id))} />
              </div>
            )
          ) : (
            <div className="settings-page">
              <h2>会議の検知と記録</h2>
              <label className="detect-mode">
                会議の自動検知
                <select value={detect?.mode ?? "notify"} onChange={(e) => api.setDetectMode(e.target.value as DetectMode).then(setDetect)}>
                  <option value="notify">通知して確認</option>
                  <option value="auto">自動で録音開始</option>
                  <option value="off">オフ</option>
                </select>
              </label>
              <DiarizeSetting />
              <RecordsDirSetting />
              <ShareDirSetting />
              <McpSetting />
              <LlmSettingsView />
            </div>
          )
        ) : selected ? (
          <MeetingView key={selected} id={selected} onChange={refreshList} />
        ) : (
          <p>MTGを選択 or 新規作成</p>
        )}
      </main>
    </div>
  );
}

// 新規MTGは仮のタイトル（MTG-日時）で作る。タイトルは会議の画面で後から変えられ、変えなければ会議の終わりに中身から付く（#114）
function NewMeeting({ onCreated }: { onCreated: (m: Meeting) => void }) {
  return (
    <button className="new-meeting" onClick={async () => onCreated(await api.create())}>
      ＋ 新規MTG
    </button>
  );
}

// 他の人から受け取った書き起こしを取り込む。Yamagara の会議ファイル・Gemini などのテキスト・VTT・SRT
function ImportMeeting({ onImported }: { onImported: (id: string) => void }) {
  const [msg, setMsg] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const pick = async (f: File | undefined) => {
    if (!f) return;
    setMsg("取り込み中…");
    try {
      const r = await api.importTranscript(f.name, await f.text());
      setMsg(r.estimatedTimes ? `${r.segments}件の発話を取り込みました（時刻が無いので仮の時刻です）` : `${r.segments}件の発話を取り込みました`);
      onImported(r.id);
    } catch (e) {
      setMsg(`取り込めませんでした: ${(e as Error).message}`);
    } finally {
      if (input.current) input.current.value = "";
    }
  };
  return (
    <div className="import-meeting">
      <button className="new-meeting" onClick={() => input.current?.click()} title="Yamagara の会議ファイル（.json）、Gemini などの書き起こし（.txt / .md）、字幕（.vtt / .srt）">
        📥 書き起こしを取り込む
      </button>
      <input ref={input} type="file" accept=".json,.txt,.md,.vtt,.srt,text/plain" hidden onChange={(e) => pick(e.target.files?.[0])} />
      {msg && <small>{msg}</small>}
    </div>
  );
}

/** 押すと入力欄になるタイトル。Enter か外を押すと保存、Esc で取り消す */
function EditableTitle({ id, title, onSaved }: { id: string; title: string; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);
  const [error, setError] = useState("");
  const save = async () => {
    const v = value.trim();
    if (!v || v === title) return (setEditing(false), setValue(title));
    try {
      await api.rename(id, v);
      setError("");
      setEditing(false);
      onSaved();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  };
  if (!editing)
    return (
      <h2 className="editable-title" title="押してタイトルを変更" onClick={() => (setValue(title), setEditing(true))}>
        {title} <span className="pen">✎</span>
      </h2>
    );
  return (
    <div className="title-edit">
      <input
        autoFocus
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) save();
          if (e.key === "Escape") (setEditing(false), setValue(title), setError(""));
        }}
      />
      {error && <small className="error">{error}</small>}
    </div>
  );
}

function MeetingView({ id, onChange }: { id: string; onChange: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [shared, setShared] = useState("");
  useEffect(() => setShared(""), [id]);

  // 失敗しても直前の d は残す（一時的な通信エラーで画面を消さない）
  const reload = useCallback(() => api.get(id).then(setD).catch((e) => setError(String(e.message ?? e))), [id]);
  useEffect(() => void reload(), [reload]);
  const recording = d?.capture.recording ?? false;
  const pending = d?.capture.pending ?? 0;
  // 録音後も途中経過の生成・話題の整理はバックグラウンドで続くので、終わるまでポーリングする
  const background = hasMeetingBackgroundWork(d);
  useEffect(() => {
    if (!recording && !background) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [recording, background, reload]);

  const wrap = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
      reload();
      onChange();
    }
  };

  const start = () => wrap("", () => api.startRecording(id));
  const stop = () => wrap("文字起こしの残りを処理中…", () => api.stopRecording(id));
  const finish = () => wrap("終了処理中…", () => api.finish(id));

  if (!d) return null;
  const { meeting, segments, integrations } = d;
  const rename = (label: string, name: string) => wrap("", () => api.setSpeakerName(id, label, name));
  const finishing = meeting.status === "processing" || !!d.finishStage;
  const imported = !!meeting.source;
  const finishDisabled = !!busy || finishing || (!recording && segments.length === 0);
  // 押せない理由を近くに出す（busy 中は status 行に処理内容が出る）
  const controlHint = [
    !recording && segments.length === 0 && "録音を開始すると「終了」が使えます。",
    recording && "録音中は削除できません。",
  ].filter(Boolean).join(" ");

  return (
    <div className="meeting">
      <header>
        <EditableTitle id={id} title={meeting.title} onSaved={() => (reload(), onChange())} />
        <div className="controls">
          {imported ? (
            <span className="imported-badge" title="他の人から受け取った書き起こし。録音はできません">📥 取り込んだ会議</span>
          ) : !recording ? (
            <button onClick={start} disabled={!!busy} title={busy || undefined}>
              ● 録音開始
            </button>
          ) : (
            <button onClick={stop}>■ 一時停止</button>
          )}
          {!imported && <button onClick={finish} disabled={finishDisabled} title={busy || (!recording && segments.length === 0 ? "録音を開始するか、発話があるときに使えます" : undefined)}>
            終了
          </button>}
          <button
            disabled={!!busy || segments.length === 0}
            title="この会議の書き起こしを、出ていない人に渡すファイルとして書き出します"
            onClick={() =>
              confirm("この会議の書き起こし（発言者名を含む）を、他の人に渡すファイルとして書き出します。よろしいですか？") &&
              wrap("", async () => setShared((await api.saveBundle(id)).path))
            }
          >
            渡す用に書き出す
          </button>
          {meeting.status === "done" && (
            <button
              disabled={!!busy}
              title="エージェントに見せるフォルダ（設定）に、この会議の記録を書き出します"
              onClick={() =>
                d.shared
                  ? wrap("", () => api.unshare(id))
                  : confirm("この会議の記録（要約・決定事項・Next Action・文字起こし）を、エージェントに見せるフォルダに書き出します。外部のエージェントに読ませると、中身はそのサービスに送られます。よろしいですか？") &&
                    wrap("書き出しています…", () => api.share(id))
              }
            >
              {d.shared ? "🤖 見せるのをやめる" : "🤖 エージェントに見せる"}
            </button>
          )}
          <button
            className="danger"
            onClick={() => confirm("削除しますか？") && wrap("", () => api.remove(id))}
            disabled={recording}
            title={recording ? "録音中は削除できません" : undefined}
          >
            削除
          </button>
          {controlHint && <small className="control-hint">{controlHint}</small>}
        </div>
        {(busy || pending > 0 || finishing) && (
          <div className="status">{busy || (pending > 0 ? `文字起こし中… (${pending})` : `終了処理中…（${d.finishStage || "仕上げています"}）`)}</div>
        )}
        {recording && <div className="rec">● 録音中（マイク＋システム音声）</div>}
        {shared && <small className="shared-path">書き出しました: <code>{shared}</code>（このファイルを相手に渡し、相手の Yamagara で「書き起こしを取り込む」から開いてもらいます）</small>}
        {(error || d.capture.error) && <div className="error">{error || d.capture.error}</div>}
      </header>

      <MeetingRecord
        segments={segments}
        moments={d.moments}
        meetingId={id}
        top={
          meeting.status === "done" && (
            <>
              <SummaryView summary={d.summary ?? null} />
              <NextActions id={id} items={d.nextActions} onRebuilt={reload} />
            </>
          )
        }
        extras={
          <>
            <Speakers speakers={d.speakers} known={d.knownNames} onRename={rename} />
            {meeting.status === "done" && <KeywordSuggestions meetingId={id} />}
            {meeting.status === "done" && <ExportControls
                onCopy={() => wrap("", async () => navigator.clipboard.writeText(await api.markdown(id)))}
                integrations={integrations}
              />}
          </>
        }
      />
    </div>
  );
}

// 会議全体の要約と決定事項（#171）。会議の終わりに作る。無い会議は空いているときに後追いで作る
function SummaryView({ summary }: { summary: MeetingSummary | null }) {
  return (
    <section className="meeting-summary">
      <h3>要約と決定事項</h3>
      {summary ? (
        <>
          {summary.summary && <p className="summary">{summary.summary}</p>}
          {summary.decisions.length ? (
            <ul>
              {summary.decisions.map((d, i) => (
                <li key={i}>{d}</li>
              ))}
            </ul>
          ) : (
            <p className="empty">この会議で決まったことはありません</p>
          )}
        </>
      ) : (
        <p className="empty">まだ作られていません（会議中でないときに作ります）</p>
      )}
    </section>
  );
}

// 会議のNext Action（#110）。本人の担当を上に並べ、「自分」のラベルを付ける
function NextActions({ id, items, onRebuilt }: { id: string; items: NextAction[]; onRebuilt: () => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const rebuild = async () => {
    setLoading(true);
    setError("");
    try {
      await api.rebuildNextActions(id);
      onRebuilt();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setLoading(false);
    }
  };
  return (
    <section className="next-actions">
      <h3>
        Next Action
        <button className="link" onClick={rebuild} disabled={loading}>
          {loading ? "抜き出し中…" : "抜き出し直す"}
        </button>
      </h3>
      {items.length ? (
        <ul>
          {items.map((a, i) => (
            <li key={i} className={a.mine ? "mine" : ""}>
              <span className={`owner ${a.mine ? "me" : ""}`}>{a.mine ? "自分" : a.assignee ?? "担当未定"}</span>
              <span className="text">{a.text}</span>
              {a.due && <small className="due">期限: {a.due}</small>}
              {a.startMs !== null && <small className="ts">{fmt(a.startMs)}</small>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="empty">この会議で決まったNext Actionはありません</p>
      )}
      {error && <div className="error">{error}</div>}
    </section>
  );
}

// 記録は会議の終了時と、中身が変わったときに保存先フォルダへ自動で保存される（#112）。ここは保存先の表示とコピーだけ
function ExportControls({ onCopy, integrations }: { onCopy: () => void; integrations: Detail["integrations"] }) {
  const saved = integrations.find((i) => i.target === "markdown");
  return (
    <section className="export">
      <div className="controls">
        <button onClick={onCopy}>Markdownでコピー</button>
      </div>
      {saved &&
        (saved.status === "success" ? (
          <small className="status">保存先: {saved.url}</small>
        ) : (
          <div className="error">自動保存に失敗しました: {saved.error}</div>
        ))}
    </section>
  );
}

/** 記録の保存先フォルダ（#112）。空にすると既定のフォルダに戻る */
const ROLE_LABEL: Record<LlmRole, string> = { live: "会議中（今の話題・見出しなど）", after: "会議の後（要約・Next Action など）" };

function LlmSettingsView() {
  const [s, setS] = useState<LlmSettings | null>(null);
  useEffect(() => {
    api.llmSettings().then(setS).catch(() => {});
  }, []);
  if (!s) return null;
  return (
    <div className="llm-settings">
      <h2>文章を作る AI（LLM）</h2>
      <p className="hint">既定は手元の AI（外部に送りません）。外部のプロバイダを選ぶと、会議の書き起こしがそのプロバイダに送られます。社内の会議では社の規程を確認してください。API キーは Mac のキーチェーンに保存します。</p>
      {s.roles.map((r) => (
        <LlmRoleRow key={r.role + r.provider + r.model} r={r} s={s} onChange={setS} />
      ))}
    </div>
  );
}

function LlmRoleRow({ r, s, onChange }: { r: LlmSettings["roles"][number]; s: LlmSettings; onChange: (s: LlmSettings) => void }) {
  const [provider, setProvider] = useState(r.provider);
  const [model, setModel] = useState(r.provider === "local" ? "" : r.model);
  const [baseURL, setBaseURL] = useState(r.provider === "compatible" ? r.baseURL : "");
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const p = s.providers.find((x) => x.id === provider);
  const save = () =>
    api
      .setLlmRole(r.role, { provider, model, baseURL, apiKey })
      .then((n) => (onChange(n), setApiKey(""), setError(""), setSaved(true)))
      .catch((e) => (setError(String(e.message ?? e)), setSaved(false)));
  return (
    <form className="llm-role" onSubmit={(e) => (e.preventDefault(), save())}>
      <strong>{ROLE_LABEL[r.role]}</strong>
      <div className="row">
        <select value={provider} onChange={(e) => (setProvider(e.target.value), setSaved(false))}>
          {s.providers.map((x) => (
            <option key={x.id} value={x.id}>
              {x.label}
            </option>
          ))}
        </select>
        {provider === "local" ? (
          <small>{s.local[r.role].model}（既定）</small>
        ) : (
          <input value={model} placeholder={provider === "ollama" ? "モデル名（例: gemma4:e2b）" : "モデル名（例: gpt-5-mini）"} onChange={(e) => setModel(e.target.value)} />
        )}
      </div>
      {provider === "compatible" && <input value={baseURL} placeholder="https://.../v1" onChange={(e) => setBaseURL(e.target.value)} />}
      {p?.needsKey && (
        <div className="row">
          <input type="password" autoComplete="off" value={apiKey} placeholder={p.hasKey ? "保存済み（変えるときだけ入力）" : "API キー"} onChange={(e) => setApiKey(e.target.value)} />
          {p.hasKey && (
            <button type="button" onClick={() => api.deleteLlmKey(p.id).then(onChange)}>
              キーを消す
            </button>
          )}
        </div>
      )}
      {provider !== "local" && provider !== "ollama" && <small className="warn">⚠ この用途では書き起こしが外部（{p?.label}）に送られます</small>}
      <div className="row">
        <button>保存</button>
        {saved && <small>保存しました</small>}
      </div>
      {error && <small className="error">{error}</small>}
    </form>
  );
}

/** 相手側（システム音声）の話者分離（#173）。既定はオフで、相手の発言は話者Bのまま残す */
function DiarizeSetting() {
  const [s, setS] = useState<DiarizeSettings | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    api.diarizeSettings().then(setS).catch(() => {});
  }, []);
  const toggle = (them: boolean) =>
    api
      .setDiarizeThem(them)
      .then((r) => (setS(r), setError("")))
      .catch((e) => setError(String(e.message ?? e)));
  return (
    <div className="records-dir">
      相手の声の区別
      <div className="row">
        <label>
          <input type="checkbox" checked={s?.them ?? false} disabled={!s} onChange={(e) => toggle(e.target.checked)} /> 会議が終わったら、相手側の声を話者ごとに分ける
        </label>
      </div>
      <small>
        オフ（既定）のときは、相手側の発言はまとめて「話者B」になります。オンにすると、会議の終わりに声で話者B・話者C…に分けます（終わりの処理が長くなり、話者が実際より多く分かれることがあります）。自分の発言（マイク）はどちらでも話者Aです。切り替えはこの後に終わる会議から効きます。
      </small>
      {error && <small className="error">{error}</small>}
    </div>
  );
}

function RecordsDirSetting() {
  const [s, setS] = useState<RecordsSettings | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    api.recordsSettings().then((r) => (setS(r), setValue(r.saved))).catch(() => {});
  }, []);
  const save = () =>
    api
      .setRecordsDir(value)
      .then((r) => (setS(r), setValue(r.saved), setError("")))
      .catch((e) => setError(String(e.message ?? e)));
  return (
    <form className="records-dir" onSubmit={(e) => (e.preventDefault(), save())}>
      記録の保存先
      <div className="row">
        <input value={value} placeholder={s?.dir ?? "~/Documents/会議記録"} onChange={(e) => setValue(e.target.value)} />
        <button disabled={!s || value === s.saved}>保存</button>
      </div>
      {s && <small>会議が終わると {s.dir} にMarkdownで保存します{s.isDefault ? "（既定）" : ""}</small>}
      {error && <small className="error">{error}</small>}
    </form>
  );
}

/** エージェントに見せるフォルダ（#157）。記録の保存先とは別のフォルダ。空なら何も書き出さない */
function ShareDirSetting() {
  const [s, setS] = useState<ShareSettings | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    api.shareSettings().then((r) => (setS(r), setValue(r.saved))).catch(() => {});
  }, []);
  const save = () =>
    api
      .setShareDir(value)
      .then((r) => (setS(r), setValue(r.saved), setError("")))
      .catch((e) => setError(String(e.message ?? e)));
  return (
    <form className="records-dir" onSubmit={(e) => (e.preventDefault(), save())}>
      エージェントに見せるフォルダ
      <div className="row">
        <input value={value} placeholder="未設定（何も書き出さない）例: ~/Documents/yamagara-agent" onChange={(e) => setValue(e.target.value)} />
        <button disabled={!s || value === s.saved}>保存</button>
      </div>
      <small>
        {s?.dir ? `会議の画面で「エージェントに見せる」を選んだ会議だけを ${s.dir} に書き出します。` : "未設定のあいだは何も書き出しません。"}
        Dots など手元のフォルダを読めるエージェントには、このフォルダだけを許可してください。外部のエージェントに読ませると、会議の中身はそのサービスに送られます。
      </small>
      {error && <small className="error">{error}</small>}
    </form>
  );
}

/** MCP 連携（#166）。既定はオフ。つないだ外部の LLM に会議の中身が渡ることを、選ぶ前に書いておく */
function McpSetting() {
  const [s, setS] = useState<McpSettings | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    api.mcpSettings().then(setS).catch(() => {});
  }, []);
  const choose = (access: McpAccess) => {
    if (access !== "off" && !confirm("MCP で会議の記録を出すと、つないだアプリ（Claude Desktop など）が質問に答えるために、会議の記録（要約・決定事項・Next Action・話題・話者名・発言）をそのアプリの LLM の提供元（Anthropic・OpenAI など）に送ります。よろしいですか？")) return;
    api.setMcpAccess(access).then((r) => (setS(r), setError(""))).catch((e) => setError(String(e.message ?? e)));
  };
  const config = s ? JSON.stringify(s.config, null, 2) : "";
  const options: [McpAccess, string][] = [
    ["off", "オフ（既定。何も出さない）"],
    ["shared", "「エージェントに見せる」を選んだ会議だけ"],
    ["all", "終わった会議すべて"],
  ];
  return (
    <div className="records-dir">
      MCP で会議の記録を出す
      <div className="row">
        {options.map(([v, label]) => (
          <label key={v}>
            <input type="radio" name="mcp-access" checked={s?.access === v} disabled={!s} onChange={() => choose(v)} /> {label}
          </label>
        ))}
      </div>
      <small>
        Claude Desktop などから、会議の記録に質問できるようにします（Yamagara は記録を読むだけで、書き換えません）。
        <b>オンにすると、質問に答えるために読まれた会議の中身は、そのアプリの LLM の提供元に送られます。</b>
        業務の会議を送ってよいかは所属先のルールに従ってください。オフに戻すと、つないだままでも次の質問から何も返しません。
      </small>
      {s && s.access !== "off" && (
        <>
          <small>Claude Desktop の 設定 › 開発者 › 構成を編集（claude_desktop_config.json）に次を足して、Claude Desktop を再起動してください。</small>
          <pre className="mcp-config">{config}</pre>
          <div className="row">
            <button onClick={() => navigator.clipboard.writeText(config).then(() => setCopied(true))}>{copied ? "コピーしました" : "設定をコピー"}</button>
          </div>
        </>
      )}
      {error && <small className="error">{error}</small>}
    </div>
  );
}

function VocabView({ vocab, onChange, onOpenMeeting }: { vocab: Vocab; onChange: (v: Vocab) => void; onOpenMeeting: (id: string) => void }) {
  const [error, setError] = useState("");
  const [newTerm, setNewTerm] = useState("");
  const [newFix, setNewFix] = useState("");
  const run = (p: Promise<Vocab | unknown>) =>
    p.then((v) => (setError(""), v && typeof v === "object" && "pending" in v ? onChange(v as Vocab) : api.vocab().then(onChange))).catch((e) => setError(String(e.message ?? e)));

  return (
    <div className="vocab">
      <div className="vocab-head">
        <h3>確認が必要な語 ({vocab.pending.length})</h3>
        <button onClick={() => run(api.scanVocab())}>候補を更新</button>
      </div>
      {error && <p className="error">{error}</p>}
      {!vocab.pending.length && <p>確認待ちの語はありません。会議が増えたら「候補を更新」を押してください</p>}
      {vocab.pending.map((t) => (
        <PendingTerm key={t.id} t={t} run={run} onOpenMeeting={onOpenMeeting} />
      ))}

      <h3>手動で登録</h3>
      <form
        className="vocab-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (!newTerm.trim()) return;
          run(api.addVocab(newTerm, newFix)).then(() => (setNewTerm(""), setNewFix("")));
        }}
      >
        <input value={newTerm} onChange={(e) => setNewTerm(e.target.value)} placeholder="語（誤認識された表記 or そのまま使う語）" />
        <input value={newFix} onChange={(e) => setNewFix(e.target.value)} placeholder="正しい表記（空ならこのままでOK）" />
        <button disabled={!newTerm.trim()} title={!newTerm.trim() ? "語を入力してください" : undefined}>追加</button>
      </form>

      <h3>登録済み ({vocab.decided.length})</h3>
      {!vocab.decided.length && <small>まだありません</small>}
      <ul className="vocab-decided">
        {vocab.decided.map((t) => (
          <li key={t.id}>
            {t.status === "corrected" ? (
              <>
                <s>{t.term}</s> → <b>{t.correction}</b>
              </>
            ) : (
              <b>{t.term}</b>
            )}
            <small>{t.status === "corrected" ? "修正" : "このままOK"}</small>
            <button className="link" onClick={() => run(api.removeVocab(t.id))}>
              削除
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PendingTerm({ t, run, onOpenMeeting }: { t: VocabTerm; run: (p: Promise<unknown>) => void; onOpenMeeting: (id: string) => void }) {
  const [fix, setFix] = useState(t.suggestion ?? "");
  const parts = (t.context ?? "").split(t.term);
  return (
    <div className="vocab-card">
      <div>
        <b className="vocab-term">{t.term}</b> <small>{t.count}回{t.reason ? ` · ${t.reason}` : ""}</small>
      </div>
      {t.context && (
        <blockquote>
          {parts.map((p, i) => (
            <span key={i}>
              {i > 0 && <mark>{t.term}</mark>}
              {p}
            </span>
          ))}
        </blockquote>
      )}
      {t.meeting_id && (
        <button className="link" style={{ paddingLeft: 0 }} onClick={() => onOpenMeeting(t.meeting_id!)}>
          {t.meeting_title}
        </button>
      )}
      <form
        className="vocab-actions"
        onSubmit={(e) => {
          e.preventDefault();
          if (fix.trim()) run(api.decideVocab(t.id, { status: "corrected", correction: fix }));
        }}
      >
        <input value={fix} onChange={(e) => setFix(e.target.value)} placeholder="正しい表記" />
        <button disabled={!fix.trim()} title={!fix.trim() ? "正しい表記を入力してください" : undefined}>修正する</button>
        <button type="button" onClick={() => run(api.decideVocab(t.id, { status: "accepted" }))}>
          このままでOK
        </button>
      </form>
    </div>
  );
}

/** 話者のラベル（話者A・話者B…）に名前を付ける。発話の例を見て誰かを判断できる */
function Speakers({ speakers, known, onRename }: { speakers: Speaker[]; known: string[]; onRename: (label: string, name: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!speakers.length) return null;
  const unnamed = speakers.filter((s) => !s.name).length;
  return (
    <div className="speakers">
      <button className="link" style={{ paddingLeft: 0 }} onClick={() => setOpen(!open)}>
        {open ? "▾" : "▸"} 話者の名前 {unnamed ? `（未設定 ${unnamed}）` : "（設定済み）"}
      </button>
      {open && (
        <>
          <datalist id="known-names">
            {known.map((n) => (
              <option key={n} value={n} />
            ))}
          </datalist>
          {speakers.map((sp) => (
            <SpeakerRow key={sp.label + (sp.name ?? "")} sp={sp} onRename={onRename} />
          ))}
        </>
      )}
    </div>
  );
}

function SpeakerRow({ sp, onRename }: { sp: Speaker; onRename: (label: string, name: string) => void }) {
  const [name, setName] = useState(sp.name ?? "");
  const commit = () => name.trim() !== (sp.name ?? "") && onRename(sp.label, name);
  return (
    <div className="speaker-row">
      <span className={`speaker ${speakerClass(sp.label)}`}>{sp.label}</span>
      <input
        list="known-names"
        value={name}
        placeholder="名前（空で解除）"
        onChange={(e) => setName(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
      />
      <small>{sp.count}発話</small>
      {sp.samples.length > 0 && <small className="samples">例: {sp.samples.map((t) => `「${t.slice(0, 30)}」`).join(" ")}</small>}
    </div>
  );
}

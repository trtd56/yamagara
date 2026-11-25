async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body as T;
}
const json = (method: string, data?: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: data === undefined ? undefined : JSON.stringify(data),
});

export type Meeting = { id: string; title: string; status: string; started_at: string; ended_at: string | null; source?: string | null };
export type Segment = { id: number; start_ms: number; speaker: string | null; label: string | null; text: string };
export type Speaker = { label: string; name: string | null; count: number; samples: string[] };
export type Detail = {
  meeting: Meeting;
  segments: Segment[];
  speakers: Speaker[];
  knownNames: string[];
  nextActions: NextAction[];
  integrations: { target: string; url: string | null; status: string; error: string | null }[];
  capture: { recording: boolean; pending: number; error: string | null };
  moments: Moment[];
  finishStage?: string | null;
  shared?: boolean;
  summary?: MeetingSummary | null;
};

// 会議全体の要約と決定事項（#171）。会議の終わりに作って保存したもの
export type MeetingSummary = { summary: string; decisions: string[] };

// 会議の記録（#61）: 帯で出した「今の話題」と「呼ばれた瞬間」「キーワードが出た瞬間」（#64）
export type Moment = { kind: "topic" | "mention" | "keyword"; startMs: number; speaker: string | null; text: string; term?: string | null; relevant?: boolean | null };

export type RecapResult = {
  recap: { now: string; flow: string[]; outcome: string } | null;
  mentions: { startMs: number; speaker: string | null; text: string }[];
  model: string;
  tookMs: number;
  nowMs: number;
  windowMs: number;
};


export type VocabTerm = {
  id: number;
  term: string;
  status: "pending" | "corrected" | "accepted";
  correction: string | null;
  reason: string | null;
  suggestion: string | null;
  context: string | null;
  meeting_id: string | null;
  meeting_title: string | null;
  count: number;
};
export type Vocab = { pending: VocabTerm[]; decided: VocabTerm[] };

export type DetectMode = "off" | "notify" | "auto";
export type DetectStatus = { mode: DetectMode; active: string | null; pending: { app: string } | null; autoMeetingId: string | null };

export type SetupStep = { state: "idle" | "running" | "done" | "error"; progress: number | null; detail: string | null; error: string | null };
export type SetupStatus = {
  ollama: "unused" | "running" | "missing" | "stopped";
  models: string[];
  missingModels: string[];
  embedReady: boolean;
  llama: { file: string; ready: boolean; error: string | null } | null;
  steps: { model: SetupStep; embed: SetupStep };
  ready: boolean;
};

export const api = {
  setSpeakerName: (id: string, label: string, name: string) =>
    req<{ speakers: Speaker[]; knownNames: string[] }>(`/meetings/${id}/speakers`, json("PUT", { label, name })),
  vocab: () => req<Vocab>("/vocab"),
  scanVocab: () => req<Vocab>("/vocab/scan", { method: "POST" }),
  decideVocab: (id: number, d: { status: "accepted" } | { status: "corrected"; correction: string }) => req<Vocab>(`/vocab/${id}/decide`, json("POST", d)),
  addVocab: (term: string, correction?: string) => req("/vocab", json("POST", { term, correction })),
  removeVocab: (id: number) => req<Vocab>(`/vocab/${id}`, { method: "DELETE" }),
  detect: () => req<DetectStatus>("/detect"),
  acceptDetected: () => req<Meeting>("/detect/accept", { method: "POST" }),
  dismissDetected: () => req<DetectStatus>("/detect/dismiss", { method: "POST" }),
  setDetectMode: (mode: DetectMode) => req<DetectStatus>("/detect/mode", json("PUT", { mode })),
  list: () => req<Meeting[]>("/meetings"),
  create: (title?: string) => req<Meeting>("/meetings", json("POST", { title })),
  // 会議の受け渡し（#149）
  importTranscript: (fileName: string, content: string) =>
    req<{ id: string; format: string; segments: number; estimatedTimes: boolean }>("/meetings/import", json("POST", { fileName, content })),
  saveBundle: (id: string) => req<{ path: string }>(`/meetings/${id}/bundle/save`, json("POST")),
  rename: (id: string, title: string) => req<Meeting>(`/meetings/${id}/title`, json("PUT", { title })),
  get: (id: string) => req<Detail>(`/meetings/${id}`),
  remove: (id: string) => req(`/meetings/${id}`, { method: "DELETE" }),
  startRecording: (id: string) => req(`/meetings/${id}/record/start`, { method: "POST" }),
  stopRecording: (id: string) => req(`/meetings/${id}/record/stop`, { method: "POST" }),
  finish: (id: string) => req<null>(`/meetings/${id}/finish`, { method: "POST" }),
  recap: (id: string) => req<RecapResult>(`/meetings/${id}/recap`, { method: "POST" }),
  graph: () => req<MeetingGraph>("/meetings-graph"),
  rebuildNextActions: (id: string) => req<NextAction[]>(`/meetings/${id}/next-actions`, { method: "POST" }),
  keywords: () => req<KeywordState>("/keywords"),
  setKeyword: (term: string, status: "watching" | "dismissed" = "watching") => req<KeywordState>("/keywords", json("POST", { term, status })),
  removeKeyword: (term: string) => req<KeywordState>(`/keywords/${encodeURIComponent(term)}`, { method: "DELETE" }),
  addName: (term: string) => req<KeywordState>("/names", json("POST", { term })),
  removeName: (term: string) => req<KeywordState>(`/names/${encodeURIComponent(term)}`, { method: "DELETE" }),
  setRelevance: (id: string, kind: string, startMs: number, relevant: boolean | null) =>
    req<{ ok: true }>(`/meetings/${id}/moments/${kind}/${startMs}/relevant`, json("PUT", { relevant })),
  topicDigest: (id: string, startMs: number) => req<{ text: string | null }>(`/meetings/${id}/topics/${startMs}/digest`),
  marks: (id: string) => req<RecordMark[]>(`/meetings/${id}/marks`),
  pastQuotes: (id: string, startMs: number) => req<Quote[]>(`/meetings/${id}/moments/${startMs}/quotes`),
  keywordSuggestions: (id: string) => req<KeywordSuggestion[]>(`/meetings/${id}/keyword-suggestions`),
  markdown: async (id: string) => {
    const r = await fetch(`/api/meetings/${id}/markdown`);
    if (!r.ok) throw new Error(await r.text());
    return r.text();
  },
  // エージェントに見せるフォルダ（#157）
  shareSettings: () => req<ShareSettings>("/settings/agent-share"),
  setShareDir: (dir: string) => req<ShareSettings>("/settings/agent-share", json("PUT", { dir })),
  share: (id: string) => req<{ path: string }>(`/meetings/${id}/share`, json("POST")),
  unshare: (id: string) => req<{ ok: true }>(`/meetings/${id}/share`, { method: "DELETE" }),
  // MCP 連携（#166）
  mcpSettings: () => req<McpSettings>("/settings/mcp"),
  setMcpAccess: (access: McpAccess) => req<McpSettings>("/settings/mcp", json("PUT", { access })),
  // 相手側の話者分離（#173）
  diarizeSettings: () => req<DiarizeSettings>("/settings/diarize"),
  setDiarizeThem: (them: boolean) => req<DiarizeSettings>("/settings/diarize", json("PUT", { them })),
  recordsSettings: () => req<RecordsSettings>("/settings/records"),
  setRecordsDir: (dir: string) => req<RecordsSettings>("/settings/records", json("PUT", { dir })),
  llmSettings: () => req<LlmSettings>("/settings/llm"),
  setup: () => req<SetupStatus>("/setup"),
  setupModel: () => req<{ ok: true }>("/setup/model", json("POST")),
  setupEmbed: () => req<{ ok: true }>("/setup/embed", json("POST")),
  setLlmRole: (role: LlmRole, v: { provider: string; model?: string; baseURL?: string; apiKey?: string }) => req<LlmSettings>(`/settings/llm/${role}`, json("PUT", v)),
  deleteLlmKey: (provider: string) => req<LlmSettings>(`/settings/llm/keys/${provider}`, json("DELETE")),
};

// 見張る名前（#65）とキーワード（#64）
// 呼ばれたときに出す、過去の会議での自分の発言（#72）
export type Quote = { meetingId: string; title: string; startedAt: string; startMs: number; text: string; terms: string[]; heading: string | null };

export type KeywordState = { names: string[]; keywords: string[]; feedback: Record<string, { yes: number; no: number }>; quietAfter: number };
// 会議の記録に出す ↺（前に自分が話した話題の再登場）と ✓（自分のToDoかも）（#153。廃止した小ウィンドウから移した）
export type RecordMark = { kind: "past" | "todo"; startMs: number; text: string; term?: string | null; quote?: Quote };

export type KeywordSuggestion ={ term: string; count: number; pastCount: number };

// 会議から抜き出したNext Action（#110）。mine はユーザー本人の担当
export type NextAction = { text: string; assignee: string | null; due: string | null; mine: boolean; startMs: number | null };

// 会議同士のつながり（#111）。group = 主な列（-1 はどのまとまりにも入らない会議）、groups = 入っているまとまりすべてとその見出し
export type MeetingGraph = {
  nodes: { id: string; title: string; startedAt: string; group: number; groups: { group: number; topics: string[] }[]; topics: string[] }[];
  edges: { source: string; target: string; sim: number; topics: [string, string][] }[];
  groups: { id: number; label: string; size: number }[];
};

// 記録の保存先（#112）。saved は画面で設定した値（空なら既定）、dir は実際に使うフォルダ
export type LlmRole = "live" | "after";
export type LlmSettings = {
  roles: { role: LlmRole; provider: string; model: string; baseURL: string; hasKey: boolean }[];
  providers: { id: string; label: string; baseURL: string | null; needsKey: boolean; hasKey: boolean }[];
  local: Record<LlmRole, { model: string; baseURL: string }>;
};
export type RecordsSettings = { saved: string; dir: string; isDefault: boolean };

// エージェントに見せるフォルダ（#157）。dir が null なら未設定（何も書き出さない）
export type ShareSettings = { saved: string; dir: string | null };

// MCP 連携（#166）。off なら何も出さない（既定）。config は Claude Desktop に貼る設定
export type McpAccess = "off" | "shared" | "all";
export type DiarizeSettings = { them: boolean };
export type McpSettings = { access: McpAccess; config: { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> } };

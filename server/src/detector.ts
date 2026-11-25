import { type ChildProcess, execFile, spawn } from "node:child_process";
import { activeCapture, capturePids, startCapture } from "./capture.js";
import { db } from "./db.js";
import { env } from "./env.js";
import { createMeeting, finishMeeting } from "./meetings.js";
import { notify } from "./notifications.js";

/** マイクを使い始めたら「会議開始」とみなすアプリ（bundle ID 前方一致） */
const MEETING_APPS: [prefix: string, name: string][] = [
  ["us.zoom.xos", "Zoom"],
  ["com.microsoft.teams", "Teams"],
  ["com.google.Chrome", "Chrome"],
  ["com.microsoft.edgemac", "Edge"],
  ["com.brave.Browser", "Brave"],
  ["company.thebrowser", "Arc"],
  ["org.mozilla.firefox", "Firefox"],
  ["com.apple.WebKit.GPU", "Safari"],
  ["com.apple.FaceTime", "FaceTime"],
  ["com.tinyspeck.slackmacgap", "Slack"],
  ["com.hnc.Discord", "Discord"],
  ["com.cisco.webexmeetingsapp", "Webex"],
  // 追加: DETECT_APPS_EXTRA="com.example.app=Example,..."
  ...env.detectAppsExtra,
];
const END_GRACE_MS = 20_000; // ミュート切替などの一瞬の途切れで終了しないよう待つ

export type DetectMode = "off" | "notify" | "auto";

db.exec("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
const getSetting = (k: string) => (db.prepare("SELECT value FROM settings WHERE key = ?").get(k) as { value: string } | undefined)?.value;
const setSetting = (k: string, v: string) => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(k, v);

const state = {
  active: null as string | null, // 現在マイクを使っている会議アプリ名
  pending: null as { app: string; since: string } | null, // notifyモードでユーザーの応答待ち
  autoMeetingId: null as string | null, // 検知から始めた録音（アプリ終了で自動停止する）
  endTimer: null as NodeJS.Timeout | null,
};

export const getMode = () => (getSetting("detect_mode") as DetectMode | undefined) ?? "notify";
export const setMode = (m: DetectMode) => setSetting("detect_mode", m);
export const detectStatus = () => ({ mode: getMode(), active: state.active, pending: state.pending, autoMeetingId: state.autoMeetingId });

/** 検知した会議の録音を開始（autoモード or 通知からの「録音開始」） */
export function acceptDetected() {
  state.pending = null;
  const meeting = createMeeting(); // 仮のタイトルで作り、会議の終わりに中身から付ける（#114）
  startCapture(meeting.id, meeting.started_at);
  state.autoMeetingId = meeting.id;
  return meeting;
}

export const dismissDetected = () => void (state.pending = null);

function onChange(app: string | null) {
  if (app === state.active) return;
  const prev = state.active;
  state.active = app;

  if (app) {
    if (state.endTimer) {
      clearTimeout(state.endTimer); // 途切れからの復帰
      state.endTimer = null;
      return;
    }
    const mode = getMode();
    if (mode === "off" || activeCapture()) return;
    if (mode === "auto") {
      acceptDetected();
      notify("Yamagara", `${app} の会議を検知したので録音を開始しました`);
    } else {
      state.pending = { app, since: new Date().toISOString() };
      notify("Yamagara", `${app} の会議を検知しました。録音を開始しますか？`);
    }
    return;
  }

  // 会議アプリがマイクを離した（手動で始めた録音でも対象にする）
  state.pending = null;
  const id = activeCapture();
  if (!id || !prev || getMode() === "off") return;
  state.endTimer = setTimeout(() => {
    state.endTimer = null;
    state.autoMeetingId = null;
    if (activeCapture() !== id) return; // 手動で止められていた
    notify("Yamagara", "会議の終了を検知しました。議事録を作成します");
    finishMeeting(id)
      .then(() => notify("Yamagara", "議事録ができました"))
      .catch((e) => console.error("[detector] finish failed", e));
  }, END_GRACE_MS);
}

let watcher: ChildProcess | null = null;

export function startDetector() {
  watcher = spawn(env.audiocap.bin, ["--watch"], { stdio: ["pipe", "pipe", "inherit"] });
  let buf = "";
  watcher.stdout!.on("data", (d) => {
    buf += String(d);
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const { inputs } = JSON.parse(line) as { inputs: { pid: number; bundle: string }[] };
        const own = capturePids();
        const hit = inputs
          .filter((p) => !own.has(p.pid))
          .map((p) => MEETING_APPS.find(([prefix]) => p.bundle.startsWith(prefix))).find(Boolean);
        onChange(hit?.[1] ?? null);
      } catch {}
    }
  });
  watcher.on("exit", (code) => console.error(`[detector] watcher exited (${code})`));
  process.on("exit", () => watcher?.kill());
}

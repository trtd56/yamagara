// Mac の通知。アプリ（Tauri）側から出すと、通知のアイコンが Yamagara になる。
// osascript だと通知元がスクリプトエディタ扱いになるので、アプリが取りに来る（/notifications/take）間はキューに積み、
// アプリが動いていないとき（サーバー単体の起動など）は osascript で出す
import { execFile } from "node:child_process";

const APP_ALIVE_MS = 8000;
let appLastTook = 0;
const outbox: { title: string; body: string }[] = [];

/** アプリが通知を取りに来る。キューを空にして返す */
export function takeNotifications() {
  appLastTook = Date.now();
  return outbox.splice(0);
}

export function notify(title: string, message: string) {
  if (Date.now() - appLastTook < APP_ALIVE_MS) {
    outbox.push({ title, body: message });
    return;
  }
  const esc = (s: string) => s.replace(/["\\]/g, "\\$&");
  execFile("osascript", ["-e", `display notification "${esc(message)}" with title "${esc(title)}"`], () => {});
}

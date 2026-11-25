import { MIC_SPEAKER } from "./speakers.js";

// ミュートのまま話している、または呼ばれたのにミュート中（#73）。
// 会議ツールのミュート状態は外から取れないので、相手の「聞こえない」「ミュートになってます」といった反応で気づく。
// 会議室では部屋の機材で話していてもマイクに声が入るので、自分の声だけでは判定しない
const WINDOW_MS = 60_000;
// 相手の反応の前に、自分が話したか呼ばれたかを見る範囲
const BEFORE_MS = 45_000;
// はっきり聞こえていないと言っている反応。自分が話した後なら知らせる
const STRONG = /ミュート|聞こえ(ない|ません|てない|てません|づらい|にくい)|声が(届いて|来て|入って)(ない|いない|ません)/;
// 「聞こえますか」は会議の始まりの接続確認でもよく出るので、呼ばれた後のときだけ知らせる
const QUESTION = /聞こえ(ますか|てますか|る\?|る？)/;

type Seg = { start_ms: number; speaker: string | null; text: string };

/** 直近の相手の発話に「聞こえない」などがあり、その前に自分が話したか呼ばれていれば、その相手の発話を返す */
export function findMuteCue(segs: Seg[], nowMs: number, mentionMs: number[]): Seg | null {
  for (let i = segs.length - 1; i >= 0; i--) {
    const cue = segs[i];
    if (cue.start_ms < nowMs - WINDOW_MS) break;
    if (cue.speaker === MIC_SPEAKER) continue;
    const before = (ms: number) => ms < cue.start_ms && ms >= cue.start_ms - BEFORE_MS;
    const called = mentionMs.some(before);
    const spoke = segs.some((s) => s.speaker === MIC_SPEAKER && before(s.start_ms));
    if (STRONG.test(cue.text) && (spoke || called)) return cue;
    if (QUESTION.test(cue.text) && called) return cue;
  }
  return null;
}

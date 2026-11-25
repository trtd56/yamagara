// 話者ラベル。立場（自分/相手）ではなく中立的な「話者A」「話者B」…にする。
// 録音中はマイク=話者A・システム=話者B。マイクは分けず、話者A＝自分に固定する（#162）。
// システム側は既定では分けず話者Bのまま。設定で相手側の話者分離をオンにしたときだけ、
// 終了時に話者B, 話者C, … に割り直す（#173）。

/** 0始まりの番号 → 「話者A」「話者B」…（Zを超えたら「話者27」のように数字） */
export const speakerLabel = (index: number) => (index < 26 ? `話者${String.fromCharCode(65 + index)}` : `話者${index + 1}`);

/** 「話者A」→0。ラベルでなければ null */
export const speakerIndex = (label: string): number | null => {
  const m = label.match(/^話者(?:([A-Z])|(\d+))$/);
  if (!m) return null;
  return m[1] ? m[1].charCodeAt(0) - 65 : Number(m[2]) - 1;
};

export const MIC_SPEAKER = speakerLabel(0); // マイク
export const SYSTEM_SPEAKER = speakerLabel(1); // システム音声（話者分離前）
/** 話者分離で見つかった i 番目（0始まり）のシステム音声側の話者 */
export const systemSpeakerLabel = (i: number) => speakerLabel(1 + i);

/** 旧ラベル（「自分」「相手」「相手N」）を新ラベルに読み替える。DBは書き換えず、読み出し・表示時に使う */
export function normalizeSpeaker(label: string): string;
export function normalizeSpeaker(label: string | null): string | null;
export function normalizeSpeaker(label: string | null): string | null {
  if (label === "自分") return MIC_SPEAKER;
  if (label === "相手") return SYSTEM_SPEAKER;
  const n = label?.match(/^相手(\d+)$/)?.[1];
  return n ? systemSpeakerLabel(Number(n) - 1) : label;
}

/** 新ラベルに対応しうる旧ラベル。名前の登録の掃除などに使う */
export const legacyLabels = (label: string): string[] => {
  const i = speakerIndex(label);
  if (i === null) return [];
  if (i === 0) return ["自分"];
  return i === 1 ? ["相手", "相手1"] : [`相手${i}`];
};

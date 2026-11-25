export const fmt = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};

/** 旧ラベル（自分/相手/相手N）を新ラベル（話者A/話者B/…）に読み替える。サーバーの speakers.ts と同じ対応 */
export const normalizeSpeaker = (speaker: string) => {
  if (speaker === "自分") return "話者A";
  if (speaker === "相手") return "話者B";
  const n = Number(speaker.match(/^相手(\d+)$/)?.[1]);
  return n ? (n < 26 ? `話者${String.fromCharCode(65 + n)}` : `話者${n + 1}`) : speaker;
};

/** 「話者A」「話者B」…（旧ラベルも可）をバッジ用のCSSクラスに変換する（話者B以降は6色で循環） */
export const speakerClass = (speaker: string) => {
  const m = normalizeSpeaker(speaker).match(/^話者(?:([A-Z])|(\d+))$/);
  if (!m) return "them";
  const i = m[1] ? m[1].charCodeAt(0) - 65 : Number(m[2]) - 1;
  return i === 0 ? "me" : `them them-${((i - 1) % 6) + 1}`;
};

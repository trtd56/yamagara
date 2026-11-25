// 文字の2-gram
export const bigrams = (t: string) => {
  const s = t.replace(/[\s、。,.!?！？「」・:：]/g, "");
  return new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)));
};

export function jaccard(a: string, b: string) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

// 相づち・フィラーだけの発話（LLMの抽出に渡してもノイズにしかならない）
const BACKCHANNEL = /^(?:(?:ん+|う[ーん]+|うん|はい|ええ|ああ?|あー+|えー+|えっと|えーっと|ふーん|へー+|おー+|なるほど|確かに|そうですね|そうだね|そうそう|ですね|オーケー|OK|ありがとうございます)[、。,.!！ー〜~\s]*)+$/i;

export const isBackchannel = (text: string) => text.trim().length <= 12 && BACKCHANNEL.test(text.trim());

// SpeechAnalyzer はフィラーも書き起こすので、文頭・句読点の直後にある言いよどみだけを消す（「あの人」「まあまあ」などは残す）
const FILLER = /(^|[、。！？!?\s])(?:えー+っ?と?|えっと|えと|あのー+|うーん|んー+|まあ(?!ま))[、\s]*/g;

export const stripFillers = (text: string) => {
  let prev;
  let out = text.trim();
  do { prev = out; out = out.replace(FILLER, "$1"); } while (out !== prev); // 「えと、えー」のような連続も消す
  return out.replace(/^[、\s]+/, "").trim();
};

// 回り込み判定: これ未満の2-gram数の短い発話は、偶然の一致が多いので対象にしない
const BLEED_MIN_BIGRAMS = 8;
// マイク側の発話の2-gramのうち、近くの相手側の発話に含まれる割合がこれ以上なら回り込みとみなす
const BLEED_CONTAINMENT = 0.75;

/**
 * マイク側の発話 micText が、相手側の発話（neighbors: 近い時間帯の相手側の発話）の回り込みか。
 * 相手側は発話の区切り方が違い長くなりがちなので、Jaccardではなく「micTextがneighborsにどれだけ含まれるか」で見る
 */
export function isBleed(micText: string, neighbors: string[]) {
  const A = bigrams(micText);
  if (A.size < BLEED_MIN_BIGRAMS || !neighbors.length) return false;
  const B = bigrams(neighbors.join(""));
  let hit = 0;
  for (const x of A) if (B.has(x)) hit++;
  return hit / A.size >= BLEED_CONTAINMENT;
}

/** 発話に語が含まれるか。英字の語は大文字小文字を区別せず、単語の途中では一致させない（Toda が today に当たらないように） */
export function containsTerm(text: string, term: string) {
  if (!/^[A-Za-z][A-Za-z .'-]*$/.test(term)) return text.includes(term);
  const escaped = term.replace(/[.'-]/g, (c) => `\\${c}`);
  return new RegExp(`(?<![A-Za-z])${escaped}(?![A-Za-z])`, "i").test(text);
}

// 依頼の言い回し（#91 の評価で使ったもの）。これだけだと会議中どこにでも出るので、名前が出た発言の近くに限って使う
export const REQUEST_RE =
  /(お願い|おねがい|やっといて|やっておいて|してもらえ|してもらって|してほしい|して欲しい|頼(む|み|める)|任せ|担当して|見てもらえ|確認してもらえ|作ってもらえ|調べて(もらえ|おいて|ください)|までに|宿題|対応して|やってもらえ|いただけ|ください)/;

/** 長い書き起こしは頭（1/3）と終わり（2/3）を残して中ほどを省く。決まったことは終盤にまとまりやすい */
export const clipMiddle = (text: string, max: number) => (text.length > max ? `${text.slice(0, max / 3)}\n…\n${text.slice(-(max * 2) / 3)}` : text);

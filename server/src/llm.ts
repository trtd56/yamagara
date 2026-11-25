import type OpenAI from "openai";
import { localWork } from "./localWork.js";
import { resolveTarget, type LlmRole } from "./llmConfig.js";
import { jaccard } from "./text.js";
import { ensureLlama } from "./llamaServer.js";


// 多言語モデルで中国語・韓国語などが混ざるのを防ぐ
const JA_ONLY = "出力はすべて自然な日本語で書いてください。中国語・韓国語・英語の単語を混ぜないでください（固有名詞・製品名は除く）。";

const stripThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, "").trim();


// 呼び出しの指定。role = live（会議中、速さ優先）／after（会議の後）。呼び先は設定（#159）で決まる。model を渡すとそのモデルで試せる（評価用）
type Call = { role: LlmRole; model?: string; maxTokens?: number; noThink?: boolean };

async function complete(messages: OpenAI.ChatCompletionMessageParam[], json = false, call: Call = { role: "after" }) {
  const t = resolveTarget(call.role);
  const request = () =>
    t.client.chat.completions.create({
      model: call.model ?? t.model,
      messages,
      ...(call.maxTokens ? { max_tokens: call.maxTokens } : {}),
      // 思考モデルは短い要約でも思考に数十秒かけるので、速さ優先の呼び出しでは思考を切る（Ollamaの reasoning_effort）。外部の API には送らない
      // 同梱の llama.cpp ではチャットテンプレートの enable_thinking で切る
      ...(call.noThink && t.engine === "ollama" ? { reasoning_effort: "none" as unknown as "low" } : {}),
      ...(call.noThink && t.engine === "llamacpp" ? ({ chat_template_kwargs: { enable_thinking: false } } as object) : {}),
      // JSON の形式指定は Ollama と OpenAI だけに送る（ほかは受け付けないことがあるので、本文から JSON を取り出す）
      ...(json && (t.local || t.provider === "openai") ? { response_format: { type: "json_object" as const } } : {}),
    });
  // 手元のモデルは書き起こし（STT）と取り合うので順番待ちに入れる。外部の API は待たずに呼ぶ
  if (t.engine === "llamacpp") await ensureLlama();
  const res = t.local ? await localWork.run(call.role === "live" ? "recap" : "model", request) : await request();
  return stripThink(res.choices[0]?.message.content ?? "");
}

// 小〜中規模モデルはたまに壊れたJSON（前後にコメントが付く等）を返すので、数回まで再生成する
async function completeJson<T>(messages: OpenAI.ChatCompletionMessageParam[], call?: Call): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const out = await complete(messages, true, call);
    try {
      return JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1)) as T;
    } catch (e) {
      console.warn(`[llm] JSON parse failed (attempt ${attempt + 1})`);
    }
  }
  throw new Error("JSON生成に失敗しました（3回の形式確認）");
}

export type NextActionDraft = { text: string; assignee: string | null; due: string | null; owner: "me" | "other" | "unknown"; time: string | null };

/**
 * 会議の書き起こしからNext Action（誰かがこの後やること）を抜き出す（#110）。
 * owner はユーザー本人の担当かどうか。本人は me（登録した名前・マイク側の話者）
 */
export async function extractNextActions(transcript: string, me: string[]): Promise<NextActionDraft[]> {
  const r = await completeJson<{ actions?: Partial<NextActionDraft>[] }>([
    {
      role: "system",
      content: `会議の書き起こしを読み、会議の後に誰かがやることになった作業（Next Action）を抜き出してください。次のJSON形式のみで出力してください。
{"actions": [{"text": string, "assignee": string | null, "due": string | null, "owner": "me" | "other" | "unknown", "time": string | null}]}
- text: やることを「〜する」で終わる1文（40字以内）で書く。
- assignee: 担当者の名前。書き起こしから分からなければ null。
- due: 期限。書き起こしに出てきた言い方のまま（例:「来週の月曜」）。無ければ null。
- owner: 担当がユーザー本人なら "me"、ほかの人なら "other"、分からなければ "unknown"。
- time: その作業が決まった・振られた発話の時刻（[mm:ss] の mm:ss）。
ユーザー本人: ${me.length ? me.map((n) => `「${n}」`).join("、") : "（不明）"}。本人が「やります」「やっておきます」と引き受けたもの、本人の名前で依頼されたものは "me"。
- 書き起こしで、やることがはっきり決まった・振られたものだけを書く。案や感想、すでに終わった作業は入れない。
- 同じ作業は1つにまとめる。無ければ {"actions": []}。
- 音声認識の誤字は、文脈から明らかなものだけ直す。
${JA_ONLY}`,
    },
    { role: "user", content: `書き起こし:\n${transcript}` },
  ]);
  return (Array.isArray(r.actions) ? r.actions : [])
    .filter((a) => typeof a.text === "string" && a.text.trim())
    .map((a) => ({
      text: a.text!.trim(),
      assignee: a.assignee?.trim() || null,
      due: a.due?.trim() || null,
      owner: a.owner === "me" || a.owner === "other" ? a.owner : "unknown",
      time: typeof a.time === "string" ? a.time : null,
    }));
}

/** 会議のタイトル（#114）。話題の見出しとNext Actionから、何の会議だったかを短く付ける */
export async function meetingTitle(headings: string[], actions: string[], model?: string): Promise<string> {
  const r = await completeJson<{ title?: string }>(
    [
      {
        role: "system",
        content: `会議の話題の見出しとNext Actionを読み、会議一覧に載せるタイトルを付けてください。次のJSON形式のみで出力してください。
{"title": string}
- 何の会議だったかが分かる、名詞で終わる25字以内の句で書く（例:「Q4採用計画と面接官の割り当て」）。
- 話題が複数あるときは、中心の話題を選ぶか、2つまでを「と」でつなぐ。
- 「〜に関する会議」「〜の打ち合わせ」「MTG」のような中身のない言葉を付けない。
- 与えられた内容だけを使い、推測で補わない。
${JA_ONLY}`,
      },
      { role: "user", content: `話題の見出し:\n${headings.map((h) => `- ${h}`).join("\n")}` + (actions.length ? `\n\nNext Action:\n${actions.map((a) => `- ${a}`).join("\n")}` : "") },
    ],
    { role: "after", model, maxTokens: 100, noThink: true },
  );
  return (r.title ?? "").trim().slice(0, 50);
}

/** 会議のまとまり（#111）に付ける話題名。まとまりに入った話題の見出しから、共通する話題を短く付ける */
export async function groupLabel(headings: string[], model?: string): Promise<string> {
  const r = await completeJson<{ label?: string }>(
    [
      {
        role: "system",
        content: `いくつかの会議から、内容の近い話題を集めたまとまりがあります。話題の見出しを読み、このまとまりの話題名を付けてください。次のJSON形式のみで出力してください。
{"label": string}
- 見出しに共通する話題を、名詞で終わる15字以内の句で書く（例:「新卒採用の職種設計」「LLMの評価とデータ基盤」）。
- 一部の見出しにしか出てこない話題は入れない。
- 「〜に関する会議」「〜の確認」「打ち合わせ」「MTG」のような中身のない言葉を付けない。
- 与えられた見出しだけを使い、推測で補わない。
${JA_ONLY}`,
      },
      { role: "user", content: `話題の見出し:\n${headings.map((t) => `- ${t}`).join("\n")}` },
    ],
    { role: "after", model, maxTokens: 60, noThink: true },
  );
  return (r.label ?? "").trim().slice(0, 30);
}

export type Recap = { now: string; flow: string[]; outcome: string };

/** 会議中にぼーっとしていた人向けの復帰用要約。直近の発話だけを渡し、短く・原文にある内容だけで答えさせる */
export async function recapRecent(transcript: string, model?: string): Promise<Recap> {
  const r = await completeJson<Partial<Recap>>(
    [
      {
        role: "system",
        content: `あなたは会議に途中から意識を戻した参加者に、直近の流れを一瞬で伝えるアシスタントです。文字起こしを読み、次のJSON形式のみで出力してください。
{"now": string, "flow": string[], "outcome": string}
各項目の書き方:
- now: 直近で話されている内容そのものを、1文（40字以内）で書く。「今話していること」のような見出しの言葉は書かない。
- flow: 話題の流れを古い順に2〜4項目。各項目は「誰が何を言ったか・何について話したか」を1文（40字以内）で書く。
- outcome: 明確に決まったこと、または誰かに振られたことが文字起こしにある場合だけ、その内容を1文で書く。無ければ必ず空文字 "" にする。感想・予想・今後の見通しは書かない。
厳守事項:
- 文字起こしに書かれていることだけを使い、推測で補わない。
- 発話の意味を反転させない。過去の話と、これから決める話を混同しない。
- 音声認識の誤字は、文脈から明らかなものだけ自然に直す。
${JA_ONLY}`,
      },
      { role: "user", content: `直近の会議の文字起こしです。\n\n${transcript}` },
    ],
    { role: "live", model, maxTokens: 400, noThink: true }, // 小型モデルは出力が止まらなくなることがあるので上限を付ける
  );
  // 小型モデルは配列を文字列で返すことがある
  const flow = Array.isArray(r.flow) ? r.flow : r.flow ? [String(r.flow)] : [];
  return { now: r.now ?? "", flow, outcome: r.outcome ?? "" };
}

/**
 * 話題の塊が雑談か（#111）。会議のつながりで雑談の塊を比べないために使う。
 * 見出しと同じ呼び出しで返させると、本題を雑談とする誤りが出て不安定だったので、別に判定する
 */
export async function isSmallTalk(transcript: string, model?: string): Promise<boolean> {
  const r = await completeJson<{ chat?: boolean }>(
    [
      {
        role: "system",
        content: `会議の書き起こしの一部（1つの話題のまとまり）を読み、雑談かどうかを判定してください。次のJSON形式のみで出力してください。
{"chat": boolean}
- このまとまりの大半が雑談なら true、本題なら false。
- 雑談とは、会議の本題（仕事・研究・プロジェクト・業務の相談や報告）ではない話。挨拶、自己紹介、天気・食事・旅行・家族・趣味などの私的な話、会議の開始・終了のやり取り、英会話レッスンの世間話を含む。仕事の技術や業務の話は、くだけた口調でも本題とする。`,
      },
      { role: "user", content: `書き起こし:\n${transcript}` },
    ],
    { role: "live", model, maxTokens: 30, noThink: true },
  );
  return r.chat === true;
}

/** 話題の塊（#88）に付ける見出し。塊が確定したときに1回だけ呼ぶ */
export async function topicHeading(transcript: string, previous: string[] = [], model?: string, avoid = ""): Promise<string> {
  const r = await completeJson<{ heading?: string }>(
    [
      {
        role: "system",
        content: `会議の書き起こしの一部（1つの話題のまとまり）を読み、会議の目次に載せる見出しを付けてください。次のJSON形式のみで出力してください。
{"heading": string}
- 何について話したかを、名詞で終わる20字以内の句で書く（例:「採用計画と面接官の割り当て」）。
- 「〜に関する議論」「〜について」「〜の確認」「〜の話」のような、中身のない締めを付けない。決まったことや具体的な対象を書く。
- 前の見出しが与えられたら、それと言葉が重ならないよう、この塊ならではの点を書く。
- 書き起こしに書かれていることだけを使い、推測で補わない。
- 音声認識の誤字は、文脈から明らかなものだけ直す。
${JA_ONLY}`,
      },
      { role: "user", content: (previous.length ? `前の見出し:\n${previous.map((h) => `- ${h}`).join("\n")}\n\n` : "") + `書き起こし:\n${transcript}` + (avoid ? `\n\n「${avoid}」という見出しは前の見出しと似ているので使えません。この塊で新しく出てきた点を見出しにしてください。` : "") },
    ],
    { role: "live", model, maxTokens: 100, noThink: true },
  );
  return (r.heading ?? "").trim().slice(0, 40);
}

export type MeetingSummary = { summary: string; decisions: string[] };

/**
 * 会議全体の要約と決定事項（#157, #171）。会議の終わりに作り、会議の記録・エージェントに見せるフォルダ・MCP に載せる。
 * 話題の見出しと書き起こし（長ければ頭と終わりを残して中ほどを省く）から作る。書き起こしにないことは書かない。
 * 話題の塊がある会議は塊ごとに作ってからまとめる（#175）ので、これは塊の無い会議だけに使う
 */
export async function meetingSummary(headings: string[], transcript: string, model?: string): Promise<MeetingSummary> {
  const r = await completeJson<{ summary?: string; decisions?: string[] }>([
    {
      role: "system",
      content: `会議の話題の見出しと書き起こしを読み、会議に出ていない人が読んで分かる要約と、決定事項を書いてください。次のJSON形式のみで出力してください。
{"summary": string, "decisions": string[]}
- summary: 何のための会議で、何を話し、どうなったかを3文以内（150字以内）で書く。
- decisions: 会議で決まったこと（方針・日程・担当・採否など）を、1件1文（40字以内）で。決まっていない案や検討中のことは入れない。無ければ []。
- 書き起こしに書かれていることだけを使い、推測で補わない。
- 音声認識の誤字は、文脈から明らかなものだけ直す。
${JA_ONLY}`,
    },
    { role: "user", content: `話題の見出し:\n${headings.map((h) => `- ${h}`).join("\n") || "（なし）"}\n\n書き起こし:\n${transcript}` },
  ], { role: "after", model });
  return { summary: (r.summary ?? "").trim().slice(0, 300), decisions: (Array.isArray(r.decisions) ? r.decisions : []).map((d) => String(d).trim()).filter(Boolean).slice(0, 20) };
}

export type ChunkSummary = { points: string; decisions: string[] };

/**
 * 話題の塊ごとの要点と決定事項（#175）。会議全体の要約と決定事項を、塊ごとに抜いてからまとめるための map の段。
 * 書き起こし（長ければ頭と終わりを残して中ほどを省く）から作る。決まっていない案は入れない
 */
export async function chunkSummary(heading: string, transcript: string, model?: string): Promise<ChunkSummary> {
  const r = await completeJson<{ points?: string; decisions?: string[] }>([
    {
      role: "system",
      content: `会議の書き起こしの一部（1つの話題のまとまり）と、その見出しを読み、このまとまりの要点と決定事項を書いてください。次のJSON形式のみで出力してください。
{"points": string, "decisions": string[]}
- points: このまとまりで何を話し、どうなったかを1〜2文（80字以内）で書く。
- decisions: このまとまりで決まったこと（方針・日程・担当・採否など）を、1件1文（40字以内）で。決まっていない案や検討中のことは入れない。無ければ []。
- 書き起こしに書かれていることだけを使い、推測で補わない。
- 音声認識の誤字は、文脈から明らかなものだけ直す。
${JA_ONLY}`,
    },
    { role: "user", content: `見出し: ${heading || "（なし）"}\n\n書き起こし:\n${transcript}` },
  ], { role: "after", model });
  return { points: (r.points ?? "").trim().slice(0, 200), decisions: (Array.isArray(r.decisions) ? r.decisions : []).map((d) => String(d).trim()).filter(Boolean).slice(0, 5) };
}

/** 会議全体の要約（#175）。塊ごとの「見出し＋要点」を時系列に並べたものから、1回で作る（reduce の段） */
export async function summaryFromPoints(items: { heading: string; points: string }[], model?: string): Promise<string> {
  const r = await completeJson<{ summary?: string }>([
    {
      role: "system",
      content: `会議の話題の見出しと、話題ごとの要点を時系列に並べたものを読み、会議に出ていない人が読んで分かる会議全体の要約を書いてください。次のJSON形式のみで出力してください。
{"summary": string}
- summary: 何のための会議で、何を話し、どうなったかを3文以内（150字以内）で書く。
- 与えられた見出しと要点に書かれていることだけを使い、推測で補わない。
${JA_ONLY}`,
    },
    { role: "user", content: `話題ごとの要点:\n${items.map((x) => `- ${x.heading || "（見出しなし）"}: ${x.points}`).join("\n")}` },
  ], { role: "after", model });
  return (r.summary ?? "").trim().slice(0, 300);
}

/**
 * 話題の塊のうち、ユーザー本人に関係することの要約（#155）。会議の記録で、話題の行のマークを押したときに出す。
 * hits は名前・キーワード・依頼かもの出た発話。書き起こしにないことは書かない
 */
export async function relevanceDigest(transcript: string, hits: string[], me: string[], model?: string): Promise<string> {
  const r = await completeJson<{ digest?: string }>(
    [
      {
        role: "system",
        content: `会議の書き起こしの一部（1つの話題のまとまり）と、その中でユーザー本人に関係した発言を読み、本人が後で見返すための要約を書いてください。次のJSON形式のみで出力してください。
{"digest": string}
- 誰が本人に何を言った・頼んだ・聞いたか、何が決まったかを、2文以内（80字以内）で書く。
- 本人を「あなた」と書く。ユーザー本人: ${me.length ? me.map((n) => `「${n}」`).join("、") : "（不明）"}
- 書き起こしに書かれていることだけを使い、推測で補わない。
- 音声認識の誤字は、文脈から明らかなものだけ直す。
${JA_ONLY}`,
      },
      { role: "user", content: `本人に関係した発言:\n${hits.map((h) => `- ${h}`).join("\n")}\n\n書き起こし:\n${transcript}` },
    ],
    { role: "after", model, maxTokens: 200, noThink: true },
  );
  return (r.digest ?? "").trim().slice(0, 160);
}

// 「構造化した記録を MCP で出す」と「書き起こしを全文検索するだけ」の比較（#166）。
// ダミーの会議（server/src/mcp/fixture.ts、架空の内容）に同じ質問をし、それぞれの方式で LLM に渡る材料を並べる。
// 判定は機械的：答えに要る事実（facts）が材料に入っているか、材料の文字数、質問と関係ない会議の混入。
// 使い方: pnpm eval:mcp > docs/mcp-comparison.md
import { dummyDb } from "../server/src/mcp/fixture.js";
import { Records } from "../server/src/mcp/records.js";
import { callTool } from "../server/src/mcp/server.js";

const r = new Records(dummyDb("all"));
const OFF_TOPIC = "オフィス移転の相談";

type Case = {
  q: string;
  facts: RegExp[];
  // 全文検索：利用者や LLM が思いつく語で探し、当たらなければ書き起こしを全部読む
  fts: { query?: string; range?: { since: string; until: string } };
  mcp: { tool: string; args: object }[];
  note: string;
};

const CASES: Case[] = [
  {
    q: "ポケット帳の月額はいくらに決まった？",
    facts: [/780円/],
    fts: { query: "月額" },
    mcp: [{ tool: "list_decisions", args: { query: "月額" } }],
    note: "発言では「780円に上げましょう」としか言っておらず「月額」「決定」という語は出ない。全文検索は別の会議の「月額に含まれます」に当たる。決定事項は会議の後に要約として残してあるので、語の言い換えに強く、日付順に並ぶので 680円→780円 の変遷も分かる。",
  },
  {
    q: "自分（山田）の宿題は？",
    facts: [/法務/, /案内文/],
    fts: { query: "山田" },
    mcp: [{ tool: "list_next_actions", args: { mine: true } }],
    note: "「案内文を用意する」は山田さん本人の発言から出た宿題で、名前を呼ばれていない。全文検索では名前で探すしかなく、取りこぼす。Next Action は担当・期限・本人の担当かを持っている。",
  },
  {
    q: "無料トライアルの期間はどう決まって、その後どうなった？",
    facts: [/14日/, /自動更新/],
    fts: { query: "トライアル" },
    mcp: [
      { tool: "search", args: { query: "トライアル" } },
      { tool: "get_transcript", args: { id: "m1", topic: 2 } },
    ],
    note: "会議では「お試し期間」と言っていて「トライアル」は出ない。全文検索は別の会議の「トライアル契約は無い」だけに当たる。構造では話題の見出し・決定事項・要約に当たり、根拠は話題の番号でその区間だけ読める。MCP の search も、発言の当たりとして別の会議の「トライアル契約」を返す（ただし構造の当たりの後ろに、話題の見出し付きで並ぶので見分けられる）。",
  },
  {
    q: "11/9〜11/15 の会議で決まったことを全部教えて",
    facts: [/780円/, /12月3日/],
    fts: { range: { since: "2026-11-09", until: "2026-11-15" } },
    mcp: [{ tool: "list_decisions", args: { since: "2026-11-09", until: "2026-11-15" } }],
    note: "探す語が無い質問。全文検索では期間の書き起こしを全部読ませるしかない。会議が長くなるほど差が開く（実際の1時間の会議の書き起こしは数万字）。",
  },
  {
    q: "解約導線の見直しは結論が出た？",
    facts: [/議論が必要|結論が出ていない/],
    fts: { query: "解約" },
    mcp: [{ tool: "search", args: { query: "解約" } }],
    note: "語がそのまま発言に出る質問では、全文検索でも答えられる（差が小さい例）。構造の側は要約の「結論が出ていない」と、比較表の Next Action（担当・期限）も同時に返す。",
  },
];

const ftsMaterial = (c: Case) => {
  if (c.fts.query) {
    const hits = r.fullTextSearch(c.fts.query);
    return { how: `全文検索「${c.fts.query}」（当たった発言と前後1発言）`, text: hits.join("\n\n") || "（当たりなし）" };
  }
  return { how: `期間の書き起こしを全部（${c.fts.range!.since}〜${c.fts.range!.until}）`, text: r.fullTranscripts(c.fts.range) };
};
const mcpMaterial = (c: Case) => ({
  how: c.mcp.map((x) => `${x.tool}(${JSON.stringify(x.args)})`).join(" → "),
  text: c.mcp.map((x) => JSON.stringify(callTool(r, x.tool, x.args as Record<string, unknown>), null, 1)).join("\n"),
});

const judge = (text: string, facts: RegExp[]) => `${facts.filter((f) => f.test(text)).length}/${facts.length}`;
const fence = (t: string, max = 1800) => "```\n" + (t.length > max ? t.slice(0, max) + `\n…（以下略、全${t.length}字）` : t) + "\n```";

const out: string[] = [
  "# 比較：構造化した記録（MCP）と、書き起こしの全文検索",
  "",
  "`pnpm eval:mcp` が出力したもの。会議はダミー（`server/src/mcp/fixture.ts`。架空の家計簿アプリ「ポケット帳」のチーム3会議）。",
  "どちらの方式も同じ3会議を対象にし、話者の名前は両方に付けてある（差は「構造」だけ）。",
  "**注意**：ダミーの会議は差が見えるように作ったもの（言い換え・名前を呼ばない依頼など、実際の会議でよく起きることを入れた）。実際の会議での割合を示すものではない。また、決定事項・要約・Next Action は会議の後に手元の LLM が作ったもので、誤りが入りうる（MCP は根拠の発言を get_transcript で返せるようにしてある）。",
  "",
  "「事実」は答えに要る事実が LLM に渡る材料に入っているかの機械判定。「関係ない会議」は質問と関係ない会議（オフィス移転の相談）の混入。",
  "",
  "| 質問 | 全文検索：事実 | 全文検索：字数 | 全文検索：関係ない会議 | MCP：事実 | MCP：字数 | MCP：関係ない会議 |",
  "|---|---|---|---|---|---|---|",
];
const details: string[] = [];
for (const c of CASES) {
  const a = ftsMaterial(c);
  const b = mcpMaterial(c);
  out.push(`| ${c.q} | ${judge(a.text, c.facts)} | ${a.text.length} | ${a.text.includes(OFF_TOPIC) ? "あり" : "なし"} | ${judge(b.text, c.facts)} | ${b.text.length} | ${b.text.includes(OFF_TOPIC) ? "あり" : "なし"} |`);
  details.push(`## ${c.q}`, "", c.note, "", `**全文検索**：${a.how}`, "", fence(a.text), "", `**MCP**：${b.how}`, "", fence(b.text), "");
}
out.push("", "字数は JSON の空白を含む。MCP の側は構造（日付・話題・担当など）の分だけ字数が増えることがあるが、会議が長くなっても書き起こし全体の長さには比例しない。", "", ...details);
console.log(out.join("\n"));

// MCP（Model Context Protocol）の stdio サーバー（#166）。依存を増やさないよう、使う分（initialize・tools/list・tools/call・ping）だけを JSON-RPC で実装する
import { type Records, RecordsError } from "./records.js";

export const SERVER_INFO = { name: "yamagara", version: "0.1.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = `Yamagara は手元の Mac で録った会議の記録です。書き起こしだけでなく、話題の区間（見出し・話者）、決定事項、Next Action（担当・期限・本人の担当か）、要約、自分の名前が出た瞬間が構造として残っています。
質問に答えるときは、まず list_meetings / list_decisions / list_next_actions / search で構造から当たりを付け（関連する過去の会議をたどるときは get_connections）、根拠の発言が要るときだけ get_transcript で該当の話題（topic 番号）を読んでください。会議全体の書き起こしを最初から読む必要はありません。
答えには会議の日付・タイトル・時刻（mm:ss）を添えてください。`;

const date = { type: "string", description: "YYYY-MM-DD（会議の開始日、手元の時刻）" };
export const TOOLS = [
  {
    name: "list_meetings",
    description: "会議の一覧（新しい順）。日付・タイトル・長さ・話者・話題の見出し・要約・決定事項と Next Action の件数。query はタイトル・要約・話題の見出しに対する絞り込み",
    inputSchema: { type: "object", properties: { since: date, until: date, query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } } },
  },
  {
    name: "get_meeting",
    description: "1会議の構造化された記録：要約・決定事項・Next Action（担当・期限・どの話題で出たか）・話題の区間（番号・見出し・時刻・話者・雑談か）・自分の名前が出た瞬間・話者ごとの発言数。書き起こしは含まない（get_transcript で話題ごとに読む）",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "get_transcript",
    description: "会議の発言（[mm:ss] 話者: 発言）。topic（get_meeting の話題の番号）または from/to（mm:ss）で区間を、speaker で話者を絞れる。長いときは max_chars で切る",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" }, topic: { type: "integer", minimum: 0 }, from: { type: "string" }, to: { type: "string" }, speaker: { type: "string" }, max_chars: { type: "integer", minimum: 500, maximum: 50000 } },
      required: ["id"],
    },
  },
  {
    name: "search",
    description: "複数の会議を横断して語で探す（空白区切りは AND）。当たりごとに、決定事項・Next Action・話題・要約・発言のどれに出たか、どの話題の中か、話者、時刻を付けて返す。構造化された当たりが先",
    inputSchema: { type: "object", properties: { query: { type: "string" }, since: date, until: date, speaker: { type: "string", description: "この話者の発言だけ" }, limit: { type: "integer", minimum: 1, maximum: 100 } }, required: ["query"] },
  },
  {
    name: "list_decisions",
    description: "期間内の会議で決まったこと（会議ごとの決定事項）。query で絞れる",
    inputSchema: { type: "object", properties: { since: date, until: date, query: { type: "string" } } },
  },
  {
    name: "list_next_actions",
    description: "期間内の会議の Next Action（担当・期限・本人の担当か・出た話題）。mine=true で自分の担当だけ、assignee で担当者を絞る",
    inputSchema: { type: "object", properties: { since: date, until: date, assignee: { type: "string" }, mine: { type: "boolean" } } },
  },
  {
    name: "get_connections",
    description:
      "会議同士のつながり（Yamagara の「つながり」タブと同じ計算）。話題の近い会議同士の線（近さ・近かった話題の組）と、3件以上の会議にまたがる話題のまとまり（名前・入っている会議と見出し）。id を渡すとその会議とつながる会議だけ。手元に保存済みの埋め込みだけで計算する",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "この会議のつながりだけを返す（省略で全体）" } } },
  },
] as const;

type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : undefined);

export function callTool(records: Records, name: string, a: Args): unknown {
  switch (name) {
    case "list_meetings":
      return records.listMeetings({ since: str(a.since), until: str(a.until), query: str(a.query), limit: int(a.limit) });
    case "get_meeting":
      return records.getMeeting(String(a.id ?? ""));
    case "get_transcript":
      return records.getTranscript(String(a.id ?? ""), { topic: int(a.topic), from: str(a.from), to: str(a.to), speaker: str(a.speaker), maxChars: int(a.max_chars) });
    case "search":
      return records.search(String(a.query ?? ""), { since: str(a.since), until: str(a.until), speaker: str(a.speaker), limit: int(a.limit) });
    case "list_decisions":
      return records.listDecisions({ since: str(a.since), until: str(a.until), query: str(a.query) });
    case "list_next_actions":
      return records.listNextActions({ since: str(a.since), until: str(a.until), assignee: str(a.assignee), mine: typeof a.mine === "boolean" ? a.mine : undefined });
    case "get_connections":
      return records.getConnections({ id: str(a.id) });
    default:
      throw new RecordsError(`ツール ${name} はありません`);
  }
}

type Msg = { jsonrpc: "2.0"; id?: string | number | null; method?: string; params?: Record<string, unknown> };

/** 1通の JSON-RPC を処理して返事を返す（通知なら null） */
export function handle(records: Records, msg: Msg): object | null {
  if (msg.id === undefined || msg.id === null) return null; // 通知（notifications/initialized など）
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
  const err = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      try {
        const data = callTool(records, name, (msg.params?.arguments ?? {}) as Args);
        return ok({ content: [{ type: "text", text: JSON.stringify(data, null, 1) }] });
      } catch (e) {
        // 利用者が直せる問題（オフ・id 違いなど）はツールの結果として返し、LLM に伝える
        if (e instanceof RecordsError) return ok({ content: [{ type: "text", text: e.message }], isError: true });
        return ok({ content: [{ type: "text", text: `内部エラー: ${(e as Error).message}` }], isError: true });
      }
    }
    default:
      return err(-32601, `Method not found: ${msg.method}`);
  }
}

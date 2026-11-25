import assert from "node:assert/strict";
import test from "node:test";
import { labelHash, textHash, units } from "../meetingGraphCore.js";
import { dummyDb } from "./fixture.js";
import { Records } from "./records.js";
import { handle, TOOLS } from "./server.js";

const call = (r: Records, name: string, args: object = {}) => {
  const res = handle(r, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as { result: { content: { text: string }[]; isError?: boolean } };
  return res.result;
};
const data = (r: Records, name: string, args: object = {}) => JSON.parse(call(r, name, args).content[0].text);

test("既定（設定なし）はオフで、どのツールも会議を返さない", () => {
  const r = new Records(dummyDb(null));
  assert.equal(r.access(), "off");
  for (const t of TOOLS) {
    const res = call(r, t.name, { id: "m1", query: "料金" });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /オフ/);
  }
});

test("shared では「エージェントに見せる」を選んだ会議だけを出す", () => {
  const r = new Records(dummyDb("shared"));
  assert.deepEqual(data(r, "list_meetings").map((m: { id: string }) => m.id), ["m2", "m1"]);
  assert.equal(call(r, "get_meeting", { id: "m3" }).isError, true);
  assert.equal(data(r, "search", { query: "トライアル" }).hits.some((h: { meetingId: string }) => h.meetingId === "m3"), false);
  const all = new Records(dummyDb("all"));
  assert.deepEqual(data(all, "list_meetings").map((m: { id: string }) => m.id), ["m3", "m2", "m1"]);
});

test("get_meeting は話題の区間・話者の名前・Next Action の出た話題を返し、書き起こしは含まない", () => {
  const m = data(new Records(dummyDb()), "get_meeting", { id: "m1" });
  assert.deepEqual(m.decisions, ["有料プランの月額は680円で始め、半年後に見直す", "無料トライアルは14日で出す"]);
  assert.deepEqual(m.topics.map((t: { heading: string }) => t.heading), ["週末の過ごし方", "有料プランの月額", "無料トライアルの期間", "解約導線の見直し"]);
  assert.equal(m.topics[0].smallTalk, true);
  assert.deepEqual(m.topics[2].speakers, ["鈴木", "佐藤", "山田"]);
  assert.equal(m.nextActions[0].mine, true);
  assert.equal(m.nextActions[0].topic, "無料トライアルの期間");
  assert.equal(m.marks[0].kind, "自分の名前が出た");
  assert.ok(!JSON.stringify(m).includes("キャンプ"));
});

test("get_transcript は話題の番号と話者で区間を絞る", () => {
  const r = new Records(dummyDb());
  const t = data(r, "get_transcript", { id: "m1", topic: 2 });
  assert.equal(t.topic, "無料トライアルの期間");
  assert.equal(t.text.trim().split("\n").length, 5);
  assert.match(t.text, /^\[04:00\] 鈴木: /);
  const sato = data(r, "get_transcript", { id: "m1", speaker: "佐藤" });
  assert.ok(sato.text.trim().split("\n").every((l: string) => l.includes("佐藤: ")));
  assert.equal(data(r, "get_transcript", { id: "m1" }).truncated, false);
  const cut = data(r, "get_transcript", { id: "m1", max_chars: 500 });
  assert.equal(cut.truncated, true);
  assert.ok(cut.text.length <= 500);
  assert.equal(call(r, "get_transcript", { id: "m1", topic: 9 }).isError, true);
});

test("search は決定事項など構造化された当たりを先に返し、発言にはどの話題の中かを付ける", () => {
  const s = data(new Records(dummyDb()), "search", { query: "780円" });
  assert.equal(s.hits[0].kind, "決定事項");
  const said = s.hits.find((h: { kind: string }) => h.kind === "発言");
  assert.equal(said.topic, "月額の見直し");
  assert.equal(said.speaker, "鈴木");
  assert.ok(data(new Records(dummyDb()), "search", { query: "ｒｅｌｅａｓｅ" }).total === 0);
});

test("list_next_actions は自分の担当・担当者・期間で絞れる", () => {
  const r = new Records(dummyDb());
  const mine = data(r, "list_next_actions", { mine: true });
  assert.deepEqual(mine.map((a: { text: string }) => a.text), ["自動更新の案内文を2回分用意する", "14日トライアルの規約の文言を法務に確認する"]);
  assert.deepEqual(data(r, "list_next_actions", { assignee: "鈴木" }).map((a: { due: string }) => a.due), ["11/26"]);
  assert.equal(data(r, "list_next_actions", { since: "2026-11-05" }).length, 2);
});

test("list_decisions は期間で絞れ、会議の日付が付く", () => {
  const d = data(new Records(dummyDb()), "list_decisions", { since: "2026-11-01", until: "2026-11-03" });
  assert.deepEqual(d.map((x: { date: string }) => x.date), ["2026-11-02", "2026-11-02"]);
});

test("プロトコル: initialize・tools/list・通知・不明なメソッド", () => {
  const r = new Records(dummyDb());
  const init = handle(r, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26" } }) as { result: { protocolVersion: string; capabilities: object } };
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.ok("tools" in init.result.capabilities);
  const list = handle(r, { jsonrpc: "2.0", id: 1, method: "tools/list" }) as { result: { tools: { name: string }[] } };
  assert.deepEqual(list.result.tools.map((t) => t.name), ["list_meetings", "get_meeting", "get_transcript", "search", "list_decisions", "list_next_actions", "get_connections"]);
  assert.equal(handle(r, { jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal((handle(r, { jsonrpc: "2.0", id: 2, method: "resources/list" }) as { error: { code: number } }).error.code, -32601);
});

test("stdio: 起動したサーバーに initialize と tools/call を送ると、読み取り専用で答える", async () => {
  const { mkdtempSync, writeFileSync, statSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawn } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "yamagara-mcp-"));
  writeFileSync(join(dir, "yamagara.db"), dummyDb("shared").serialize());
  const before = statSync(join(dir, "yamagara.db")).mtimeMs;
  const p = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "server/src/mcp/main.ts"], { env: { ...process.env, DATA_DIR: dir } });
  const lines: string[] = [];
  let buf = "";
  const got = new Promise<void>((done) =>
    p.stdout.on("data", (d) => {
      buf += d;
      const parts = buf.split("\n");
      buf = parts.pop()!;
      lines.push(...parts.filter(Boolean));
      if (lines.length >= 2) done();
    }),
  );
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_decisions", arguments: { query: "月額" } } }) + "\n");
  await got;
  p.kill();
  const [init, res] = lines.map((l) => JSON.parse(l));
  assert.equal(init.result.serverInfo.name, "yamagara");
  assert.match(res.result.content[0].text, /780円/);
  assert.equal(statSync(join(dir, "yamagara.db")).mtimeMs, before);
});

// つながり（get_connections）。アプリが保存する埋め込みを、話題ごとに作った方向で代わりに入れる
function withVectors(db: ReturnType<typeof dummyDb>, themes: Record<string, number>) {
  // 比べる単位は 200 字以上なので、話題ごとに長い発言を足す
  const tps = db.prepare("SELECT meeting_id, start_ms FROM meeting_moments WHERE kind = 'topic'").all() as { meeting_id: string; start_ms: number }[];
  for (const t of tps) db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, speaker, text) VALUES (?, ?, ?, '話者A', ?)").run(t.meeting_id, t.start_ms + 1, t.start_ms + 2, "詳しい説明".repeat(50));
  const rows = db.prepare("SELECT id, title, started_at FROM meetings").all() as { id: string; title: string; started_at: string }[];
  units(db, rows).forEach((u, i) => {
    // 同じ話題に入れるものは共通の向き、それ以外は1つずつ別の向き（平均を引いても互いに近くならないように）
    const v = new Float32Array(64);
    v[i] = 1;
    v[32 + (themes[`${u.unit.meetingId}@${u.unit.start}`] ?? 10 + i)] = 3;
    db.prepare("INSERT INTO topic_vectors VALUES (?, ?, ?, ?)").run(u.unit.meetingId, u.unit.start, textHash(u.text), Buffer.from(v.buffer));
  });
  return db;
}
// m1「無料トライアルの期間」・m2「法務確認の結果」・m3「新オフィスの候補」を同じ話題に、m1・m2 の月額同士も近くする
const THEMES = { "m1@240000": 0, "m2@0": 0, "m3@0": 0, "m1@60000": 1, "m2@120000": 1 };

test("get_connections（all）は線とまとまりを返し、まとまりの名前は保存済みのものを使う", () => {
  const db = withVectors(dummyDb("all"), THEMES);
  db.prepare("INSERT INTO meeting_group_labels VALUES (?, ?)").run(labelHash(["無料トライアルの期間", "法務確認の結果", "新オフィスの候補"]), "トライアルと法務");
  const g = data(new Records(db), "get_connections");
  assert.equal(g.groups.length, 1);
  assert.equal(g.groups[0].label, "トライアルと法務");
  assert.deepEqual(g.groups[0].meetings.map((m: { id: string }) => m.id).sort(), ["m1", "m2", "m3"]);
  const pairs = g.edges.map((e: { a: { id: string }; b: { id: string } }) => [e.a.id, e.b.id].sort().join("-")).sort();
  assert.deepEqual(pairs, ["m1-m2", "m1-m3", "m2-m3"]);
  const m12 = g.edges.find((e: { a: { id: string }; b: { id: string } }) => [e.a.id, e.b.id].sort().join("-") === "m1-m2");
  assert.equal(m12.topics.length, 2);
  const one = data(new Records(db), "get_connections", { id: "m3" });
  assert.deepEqual(one.connected.map((c: { id: string }) => c.id).sort(), ["m1", "m2"]);
  assert.equal(one.connected.find((c: { id: string }) => c.id === "m1").topics[0].here, "新オフィスの候補");
});

test("get_connections（shared）は見せない会議を線の相手にも、まとまりにも出さない", () => {
  const db = withVectors(dummyDb("shared"), THEMES);
  const r = new Records(db);
  const g = data(r, "get_connections");
  const text = JSON.stringify(g);
  assert.doesNotMatch(text, /m3|新オフィス/);
  assert.equal(g.groups.length, 0); // 2件だけでは、まとまりにしない
  assert.deepEqual(g.edges.map((e: { a: { id: string }; b: { id: string } }) => [e.a.id, e.b.id].sort().join("-")), ["m1-m2"]);
  assert.equal(call(r, "get_connections", { id: "m3" }).isError, true);
  assert.doesNotMatch(JSON.stringify(data(r, "get_connections", { id: "m1" })), /m3|新オフィス/);
});

test("get_connections は埋め込みの無い話題を比べず、DB に書き込まない", () => {
  const db = dummyDb("all");
  const before = db.prepare("SELECT COUNT(*) AS n FROM topic_vectors").get();
  const g = data(new Records(db), "get_connections");
  assert.deepEqual(g.edges, []);
  assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM topic_vectors").get(), before);
  assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM meeting_group_labels").get(), { n: 0 });
});

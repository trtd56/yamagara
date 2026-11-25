// テストと比較（#166）用のダミーの会議。架空のチーム・架空の製品で、本物の会議の内容は使っていない。
// yamagara.db と同じテーブル（MCP が読む分だけ）をメモリ上に作る
import Database from "better-sqlite3";

const SCHEMA = `
CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE transcript_segments (id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, speaker TEXT, text TEXT NOT NULL);
CREATE TABLE next_actions (meeting_id TEXT NOT NULL, idx INTEGER NOT NULL, text TEXT NOT NULL, assignee TEXT, due TEXT, mine INTEGER NOT NULL DEFAULT 0, start_ms INTEGER, PRIMARY KEY (meeting_id, idx));
CREATE TABLE speaker_names (meeting_id TEXT NOT NULL, label TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT, PRIMARY KEY (meeting_id, label));
CREATE TABLE meeting_moments (id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL, kind TEXT NOT NULL, start_ms INTEGER NOT NULL, speaker TEXT, text TEXT NOT NULL, term TEXT, relevant INTEGER, chat INTEGER);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE agent_shares (meeting_id TEXT PRIMARY KEY, rel_path TEXT NOT NULL, shared_at TEXT);
CREATE TABLE meeting_summaries (meeting_id TEXT PRIMARY KEY, key TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE topic_vectors (meeting_id TEXT NOT NULL, start_ms INTEGER NOT NULL, hash TEXT NOT NULL, vec BLOB NOT NULL, PRIMARY KEY (meeting_id, start_ms));
CREATE TABLE meeting_group_labels (hash TEXT PRIMARY KEY, label TEXT NOT NULL);
`;

type Seg = [string, string, string]; // [mm:ss, 話者ラベル, 発言]
type Dummy = {
  id: string;
  title: string;
  startedAt: string;
  names: Record<string, string>;
  topics: [string, string, boolean?][]; // [mm:ss, 見出し, 雑談か]
  segs: Seg[];
  actions: { text: string; assignee: string | null; due: string | null; mine: boolean; at: string }[];
  mentions?: [string, string, string][]; // [mm:ss, 語, 発言]
  summary?: { summary: string; decisions: string[] };
  shared?: boolean;
};

const ms = (t: string) => t.split(":").map(Number).reduce((a, n) => a * 60 + n, 0) * 1000;

// 架空の家計簿アプリ「ポケット帳」のチーム。自分＝山田（マイク＝話者A）
export const DUMMY: Dummy[] = [
  {
    id: "m1",
    title: "ポケット帳 料金プラン検討",
    startedAt: "2026-11-02T01:00:00.000Z",
    names: { 話者A: "山田", 話者B: "佐藤", 話者C: "鈴木" },
    topics: [
      ["00:00", "週末の過ごし方", true],
      ["01:00", "有料プランの月額"],
      ["04:00", "無料トライアルの期間"],
      ["07:00", "解約導線の見直し"],
    ],
    segs: [
      ["00:05", "話者B", "週末は子どもとキャンプに行ってきました"],
      ["00:20", "話者C", "いいですね、この時期は夜が冷えますよね"],
      ["01:00", "話者A", "じゃあ本題で、有料プランの値段をどうするかです"],
      ["01:20", "話者B", "競合の家計簿アプリはだいたい月480円から980円くらいです"],
      ["01:50", "話者C", "うちは銀行連携が多いので、980円でも安いくらいだと思います"],
      ["02:30", "話者A", "ただ最初は入りやすくしたいので、680円案も残したいです"],
      ["03:10", "話者B", "それなら680円で始めて、半年後に見直すのはどうでしょう"],
      ["03:40", "話者A", "そうしましょう。まず680円でいきます"],
      ["04:00", "話者C", "次にお試し期間ですが、7日だと銀行連携まで終わらない人が多いです"],
      ["04:40", "話者B", "30日にすると、その間に使わなくなる人も出ます"],
      ["05:20", "話者A", "14日で一度出して、継続率を見て決めたいです"],
      ["05:50", "話者C", "山田さん、14日の場合の規約の文言を法務に確認してもらえますか"],
      ["06:10", "話者A", "わかりました、来週の水曜までに聞いておきます"],
      ["07:00", "話者B", "解約の画面が3階層深いという問い合わせが続いています"],
      ["07:40", "話者C", "設定の一番上に出すのは反対意見もあるので、もう少し議論が必要ですね"],
      ["08:20", "話者B", "競合の解約画面を比べた表を作ってきます、金曜までに"],
    ],
    actions: [
      { text: "14日トライアルの規約の文言を法務に確認する", assignee: "山田", due: "11/5（水）", mine: true, at: "06:10" },
      { text: "競合の解約画面の比較表を作る", assignee: "佐藤", due: "11/7（金）", mine: false, at: "08:20" },
    ],
    mentions: [["05:50", "山田", "山田さん、14日の場合の規約の文言を法務に確認してもらえますか"]],
    summary: {
      summary: "ポケット帳の有料プランの月額とお試し期間、解約導線を話した。月額は680円で始め、お試しは14日で出す。解約導線は結論が出ていない。",
      decisions: ["有料プランの月額は680円で始め、半年後に見直す", "無料トライアルは14日で出す"],
    },
    shared: true,
  },
  {
    id: "m2",
    title: "ポケット帳 週次定例",
    startedAt: "2026-11-09T01:00:00.000Z",
    names: { 話者A: "山田", 話者B: "佐藤", 話者C: "鈴木" },
    topics: [
      ["00:00", "法務確認の結果"],
      ["02:00", "月額の見直し"],
      ["05:00", "リリース日"],
    ],
    segs: [
      ["00:10", "話者A", "法務からは、14日でも自動更新の案内を2回出せば問題ないそうです"],
      ["00:40", "話者C", "よかった、それならお試しは予定どおりですね"],
      ["02:00", "話者B", "先週の680円ですが、銀行連携のサーバー代を入れると赤字になりそうです"],
      ["02:40", "話者C", "試算だと少なくとも780円は必要です"],
      ["03:20", "話者A", "では780円に上げましょう。半年後の見直しはそのままで"],
      ["05:00", "話者C", "リリースは12月3日の水曜で調整しています"],
      ["05:30", "話者B", "ストアの審査を考えると、申請は11月26日までですね"],
      ["06:00", "話者A", "鈴木さん、申請の段取りをお願いできますか"],
      ["06:20", "話者C", "はい、26日までに申請します"],
    ],
    actions: [
      { text: "ストアに審査を申請する", assignee: "鈴木", due: "11/26", mine: false, at: "06:20" },
      { text: "自動更新の案内文を2回分用意する", assignee: "山田", due: null, mine: true, at: "00:10" },
    ],
    summary: {
      summary: "法務確認の結果、14日トライアルは自動更新の案内を2回出せば問題ない。サーバー代の試算から月額を780円に上げる。リリースは12月3日。",
      decisions: ["月額を680円から780円に変更する", "リリースは12月3日、ストア申請は11月26日まで"],
    },
    shared: true,
  },
  {
    id: "m3",
    title: "オフィス移転の相談",
    startedAt: "2026-11-10T05:00:00.000Z",
    names: { 話者A: "山田", 話者B: "高橋" },
    topics: [["00:00", "新オフィスの候補"]],
    segs: [
      ["00:10", "話者B", "候補のビルは駅から5分で、会議室の利用料金は月額に含まれます"],
      ["00:50", "話者A", "お試しで1か月だけ借りることはできますか"],
      ["01:20", "話者B", "トライアル契約は無いので、最短でも半年です"],
    ],
    actions: [],
    summary: { summary: "オフィス移転の候補ビルを確認した。決まったことはない。", decisions: [] },
    shared: false,
  },
];

export function dummyDb(access: string | null = "shared") {
  const db = new Database(":memory:");
  db.exec(SCHEMA);
  if (access) db.prepare("INSERT INTO settings (key, value) VALUES ('mcp_access', ?)").run(access);
  for (const m of DUMMY) {
    db.prepare("INSERT INTO meetings (id, title, status, started_at, ended_at) VALUES (?, ?, 'done', ?, ?)").run(m.id, m.title, m.startedAt, null);
    for (const [t, label, text] of m.segs) db.prepare("INSERT INTO transcript_segments (meeting_id, start_ms, end_ms, speaker, text) VALUES (?, ?, ?, ?, ?)").run(m.id, ms(t), ms(t) + 15_000, label, text);
    for (const [label, name] of Object.entries(m.names)) db.prepare("INSERT INTO speaker_names (meeting_id, label, name) VALUES (?, ?, ?)").run(m.id, label, name);
    for (const [t, h, chat] of m.topics) db.prepare("INSERT INTO meeting_moments (meeting_id, kind, start_ms, text, chat) VALUES (?, 'topic', ?, ?, ?)").run(m.id, ms(t), h, chat ? 1 : 0);
    for (const [t, term, text] of m.mentions ?? []) db.prepare("INSERT INTO meeting_moments (meeting_id, kind, start_ms, text, term) VALUES (?, 'mention', ?, ?, ?)").run(m.id, ms(t), text, term);
    m.actions.forEach((a, i) => db.prepare("INSERT INTO next_actions VALUES (?, ?, ?, ?, ?, ?, ?)").run(m.id, i, a.text, a.assignee, a.due, a.mine ? 1 : 0, ms(a.at)));
    if (m.summary) db.prepare("INSERT INTO meeting_summaries VALUES (?, 'k', ?)").run(m.id, JSON.stringify(m.summary));
    if (m.shared) db.prepare("INSERT INTO agent_shares (meeting_id, rel_path) VALUES (?, 'x.md')").run(m.id);
  }
  return db;
}

import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MeetingRecord } from "./meetingRecord.js";
import { indexLine, renderPath, saveToFolder, toFileMarkdown, upsertIndex } from "./recordFolder.js";

const at = (y: number, mo: number, d: number, h = 10, mi = 0) => new Date(y, mo - 1, d, h, mi).toISOString();
const rec = (title: string, startedAt = at(2026, 11, 2)): MeetingRecord => ({
  title,
  startedAt,
  transcript: "[00:01] A: こんにちは",
  moments: [
    { kind: "topic", startMs: 0, speaker: null, text: "見積もりの確認" },
    { kind: "mention", startMs: 1000, speaker: "A", text: "山田さんどうですか", term: "山田" },
    { kind: "topic", startMs: 2000, speaker: null, text: "次回の日程" },
  ],
});

test("テンプレートの変数を日付とタイトルで埋め、フォルダを掘る", () => {
  assert.equal(renderPath("{yyyy}/{mm}/{yyyy}-{mm}-{dd}-{title}.md", rec("定例")), "2026/11/2026-11-02-定例.md");
  assert.equal(renderPath("{yyyy}{mm}{dd}_{HH}{MM}_{title}", rec("定例", at(2026, 1, 5, 9, 7))), "20260105_0907_定例.md");
  assert.equal(renderPath("{unknown}-{title}.md", rec("a")), "{unknown}-a.md");
});

test("タイトルのパス区切りや .. でテンプレートの外へ出ない", () => {
  assert.equal(renderPath("{title}.md", rec("../../etc/passwd")), "__.._etc_passwd.md");
  assert.equal(renderPath("../{title}.md", rec("a:b")), "a_b.md");
});

test("frontmatterに日付・タイトル・話題・キーワードを書く", () => {
  const md = toFileMarkdown(rec('引用"あり"'));
  assert.ok(md.startsWith('---\ndate: 2026-11-02\ntitle: "引用\\"あり\\""\ntopics:\n  - "見積もりの確認"\n  - "次回の日程"\nkeywords:\n  - "山田"\n---\n# '));
});

test("index.mdは同じ会議の行を置き換え、別の会議は末尾に足す", () => {
  let idx = upsertIndex(null, "m1", "- one <!-- meeting:m1 -->");
  idx = upsertIndex(idx, "m2", "- two <!-- meeting:m2 -->");
  idx = upsertIndex(idx, "m1", "- one again <!-- meeting:m1 -->");
  assert.equal(idx, "# 会議の記録\n\n- one again <!-- meeting:m1 -->\n- two <!-- meeting:m2 -->\n");
});

test("保存し直すと上書きし、タイトルが変わったら前のファイルを消す", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yamagara-records-"));
  try {
    const template = "{yyyy}/{mm}/{yyyy}-{mm}-{dd}-{title}.md";
    const first = await saveToFolder({ dir, template, meetingId: "m1", record: rec("定例") });
    await saveToFolder({ dir, template, meetingId: "m2", record: rec("1on1", at(2026, 11, 3)) });
    const second = await saveToFolder({ dir, template, meetingId: "m1", record: rec("定例 [改]"), previousPath: first });
    assert.deepEqual((await readdir(join(dir, "2026/11"))).sort(), ["2026-11-02-定例 [改].md", "2026-11-03-1on1.md"]);
    assert.match(await readFile(second, "utf8"), /^---\ndate: 2026-11-02\ntitle: "定例 \[改\]"/);
    const idx = await readFile(join(dir, "index.md"), "utf8");
    assert.equal(
      idx,
      "# 会議の記録\n\n" +
        "- 2026-11-02 [定例 \\[改\\]](<2026/11/2026-11-02-定例 [改].md>) — 話題: 見積もりの確認 / 次回の日程 — 印: 1 <!-- meeting:m1 -->\n" +
        "- 2026-11-03 [1on1](<2026/11/2026-11-03-1on1.md>) — 話題: 見積もりの確認 / 次回の日程 — 印: 1 <!-- meeting:m2 -->\n",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("index.mdの行に要約（先頭120字）と決定事項の数を入れる。要約が無い会議は従来どおり", () => {
  const r = { ...rec("定例"), summary: { summary: "見積もりを\n確認した。", decisions: ["次回は金曜"] } };
  assert.equal(indexLine("m1", r, "a.md"), "- 2026-11-02 [定例](<a.md>) — 見積もりを 確認した。 — 話題: 見積もりの確認 / 次回の日程 — 決定事項: 1 — 印: 1 <!-- meeting:m1 -->");
  assert.equal(indexLine("m1", rec("定例"), "a.md"), "- 2026-11-02 [定例](<a.md>) — 話題: 見積もりの確認 / 次回の日程 — 印: 1 <!-- meeting:m1 -->");
});

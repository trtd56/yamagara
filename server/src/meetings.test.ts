import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "meetings-"));
Object.assign(process.env, { DATA_DIR: dir, YAMAGARA_SKIP_ENV_FILE: "1" });
const { db } = await import("./db.js");
const { autoTitle, createMeeting, defaultTitle, renameMeeting } = await import("./meetings.js");
const { isDefaultTitle } = await import("./meetingGraph.js");
after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const source = (id: string) => (db.prepare("SELECT title_source FROM meetings WHERE id = ?").get(id) as { title_source: string }).title_source;

test("defaultTitle: MTG-日時（会議のつながりでも中身の無いタイトルとして扱う）", () => {
  const t = defaultTitle(new Date(2026, 10, 5, 9, 3));
  assert.equal(t, "MTG-2026-11-05 09:03");
  assert.ok(isDefaultTitle(t));
});

test("タイトル無しで作ると仮のタイトル、手で変えると以後は自動で付け直さない", async () => {
  const m = createMeeting();
  assert.match(m.title, /^MTG-\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(source(m.id), "default");
  assert.equal(renameMeeting(m.id, "  採用計画  ").title, "採用計画");
  assert.equal(source(m.id), "user");
  db.prepare("INSERT INTO meeting_moments (meeting_id, kind, start_ms, speaker, text) VALUES (?, 'topic', 0, NULL, '別の見出し')").run(m.id);
  await autoTitle(m.id);
  assert.equal((db.prepare("SELECT title FROM meetings WHERE id = ?").get(m.id) as { title: string }).title, "採用計画");
  assert.throws(() => renameMeeting(m.id, " "));
});

test("タイトルを付けて作れば手で付けた扱い", () => {
  assert.equal(source(createMeeting("定例").id), "user");
});

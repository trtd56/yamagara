import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { toMarkdown, type MeetingRecord } from "./meetingRecord.js";

// 会議の記録を指定フォルダへMarkdownで保存し、フォルダ直下の index.md に1会議1行で載せる（#89）



const pad = (n: number) => String(n).padStart(2, "0");
// ファイル名に使えない文字・パス区切り・先頭のドットを潰す（テンプレートの外へ出られないように）
const safe = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/^\.+/, "_").trim() || "untitled";

/** テンプレート変数: {yyyy} {mm} {dd} {HH} {MM}（開始日時、ローカル時刻）と {title} */
export function renderPath(template: string, r: Pick<MeetingRecord, "title" | "startedAt">): string {
  const d = new Date(r.startedAt);
  const vars: Record<string, string> = {
    yyyy: String(d.getFullYear()),
    mm: pad(d.getMonth() + 1),
    dd: pad(d.getDate()),
    HH: pad(d.getHours()),
    MM: pad(d.getMinutes()),
    title: safe(r.title),
  };
  const out = template.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
  const parts = out.split(/[\\/]+/).filter((p) => p && p !== "." && p !== "..");
  if (!parts.length) throw new Error(`テンプレートからファイル名を作れません: ${template}`);
  if (!parts[parts.length - 1].endsWith(".md")) parts[parts.length - 1] += ".md";
  return parts.join("/");
}

const localDate = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const topicsOf = (r: MeetingRecord) => [...new Set(r.moments.filter((m) => m.kind === "topic").map((m) => m.text))];
const keywordsOf = (r: MeetingRecord) => [...new Set(r.moments.map((m) => m.term).filter((t): t is string => !!t))];
const yamlList = (xs: string[]) => (xs.length ? xs.map((x) => `\n  - ${JSON.stringify(x)}`).join("") : " []");

/** 先頭にfrontmatter（日付・タイトル・話題・キーワード）を付けた本文 */
export function toFileMarkdown(r: MeetingRecord): string {
  const fm = ["---", `date: ${localDate(r.startedAt)}`, `title: ${JSON.stringify(r.title)}`, `topics:${yamlList(topicsOf(r))}`, `keywords:${yamlList(keywordsOf(r))}`, "---", ""];
  return fm.join("\n") + toMarkdown(r);
}

const marker = (meetingId: string) => `<!-- meeting:${meetingId} -->`;

/** index.md の1行: 日付・タイトル（ファイルへのリンク）・要約（先頭120字）・話題の見出し・決定事項の数・自分が関わった印の数。行末の印で会議を見分ける */
export function indexLine(meetingId: string, r: MeetingRecord, relPath: string): string {
  const topics = topicsOf(r);
  const mentions = r.moments.filter((m) => m.kind === "mention").length;
  const title = r.title.replace(/[[\]]/g, "\\$&");
  const summary = r.summary?.summary.replace(/\s+/g, " ").slice(0, 120);
  const decisions = r.summary ? ` — 決定事項: ${r.summary.decisions.length}` : "";
  return `- ${localDate(r.startedAt)} [${title}](<${relPath}>)${summary ? ` — ${summary}` : ""} — 話題: ${topics.length ? topics.join(" / ") : "なし"}${decisions} — 印: ${mentions} ${marker(meetingId)}`;
}

const INDEX_HEADER = ["# 会議の記録", ""];

/** 同じ会議の行があれば置き換え、なければ末尾に足す */
export function upsertIndex(current: string | null, meetingId: string, line: string): string {
  const lines = current ? current.replace(/\n+$/, "").split("\n") : [...INDEX_HEADER];
  const i = lines.findIndex((l) => l.endsWith(marker(meetingId)));
  if (i >= 0) lines[i] = line;
  else lines.push(line);
  return lines.join("\n") + "\n";
}

const readOrNull = (p: string) => readFile(p, "utf8").catch(() => null);

/**
 * 保存して、保存先の絶対パスを返す。同じ会議は上書きし、タイトル変更などでパスが変わったら前のファイルを消す。
 * previousPath は前回この会議を保存したパス（integration_results に残っているもの）
 */
export async function saveToFolder(opts: { dir: string; template: string; meetingId: string; record: MeetingRecord; previousPath?: string | null }): Promise<string> {
  const dir = resolve(opts.dir);
  const rel = renderPath(opts.template, opts.record);
  const path = join(dir, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, toFileMarkdown(opts.record));
  const prev = opts.previousPath ? resolve(opts.previousPath) : null;
  const inside = (p: string) => {
    const r = relative(dir, p);
    return !!r && !r.startsWith("..") && !isAbsolute(r) && r !== "index.md";
  };
  if (prev && prev !== path && inside(prev)) await rm(prev, { force: true });
  const indexPath = join(dir, "index.md");
  await writeFile(indexPath, upsertIndex(await readOrNull(indexPath), opts.meetingId, indexLine(opts.meetingId, opts.record, rel.split(sep).join("/"))));
  return path;
}

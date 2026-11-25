import { forwardRef, type ReactNode, useEffect, useRef, useState } from "react";
import { api, type Moment, type RecordMark, type Segment } from "./api";
import { fmt, speakerClass } from "./format";
import { PastHeading, PastQuotes } from "./PastQuotes";

// メイン画面（#61）: 自分の席から見た会議の記録。会議中は Mac の通知で知らせ（#153）、ここで見返す
const AROUND_MS = 30_000;

// 関係した瞬間1件。名前・キーワード（moments）に、↺ 前に自分が話した話題・✓ 自分のToDoかも（#153）を合わせる
type Hit = Moment | (RecordMark & { speaker: null; relevant?: undefined });
const ICON: Record<Hit["kind"], string> = { mention: "📣", keyword: "🏷", todo: "✓", past: "↺", topic: "" };
const LABEL: Partial<Record<Hit["kind"], string>> = { todo: "自分のToDoかも", past: "前に自分が話した話題" };

type Props = {
  meetingId: string;
  segments: Segment[];
  moments: Moment[];
  top?: ReactNode;
  extras?: ReactNode;
};

export function MeetingRecord({ meetingId, segments, moments, top, extras }: Props) {
  const topics = moments.filter((m) => m.kind === "topic");
  const [marks, setMarks] = useState<RecordMark[]>([]);
  // 話題が区切られる・書き起こしが伸びるたびに読み直す
  useEffect(() => {
    let alive = true;
    api.marks(meetingId).then((m) => alive && setMarks(m)).catch(() => {});
    return () => {
      alive = false;
    };
  }, [meetingId, topics.length, segments.length]);
  const mentions: Hit[] = [
    ...moments.filter((m) => m.kind === "mention" || m.kind === "keyword"),
    ...marks.map((m) => ({ ...m, speaker: null }) as Hit),
  ].sort((a, b) => a.startMs - b.startMs);
  // 話題の塊ごとの書き起こし。先頭の塊は会議の頭から
  const blockOf = (i: number) =>
    segments.filter((x) => x.start_ms >= (i ? topics[i].startMs : 0) && (i === topics.length - 1 || x.start_ms < topics[i + 1].startMs));
  const indexAt = (ms: number) => topics.reduce((k, t, i) => (t.startMs <= ms ? i : k), 0);
  return (
    <div className="record">
      {top}
      <section>
        <h3>話題の移り変わり</h3>
        {topics.length ? (
          <>
            {mentions.length > 0 && <p className="hint">印の付いた話題は、あなたに関係したことがあった所です。印を押すと要約が開きます。</p>}
            <ol className="topics">
              {topics.map((t, i) => (
                <TopicRow key={t.startMs} meetingId={meetingId} t={t} segments={blockOf(i)} hits={mentions.filter((m) => indexAt(m.startMs) === i)} />
              ))}
            </ol>
          </>
        ) : (
          <p className="empty">記録された話題はありません（録音中に話題が区切られると、ここに残ります）</p>
        )}
      </section>

      {/* 見出しが無い会議だけ、関係した瞬間を発話ごとに出す */}
      {!topics.length && mentions.length > 0 && (
        <section>
          <h3>あなたに関係した瞬間</h3>
          {mentions.map((m) => <MentionRow key={`${m.kind}-${m.startMs}`} meetingId={meetingId} m={m} segments={segments} />)}
        </section>
      )}

      {extras}

      {/* 書き起こしは話題ごとに開いて読む（#131）。話題が無い会議だけ全文を残す */}
      {!topics.length && segments.length > 0 && (
        <details className="transcript">
          <summary>文字起こし全文（{segments.length}件）</summary>
          {segments.map((s) => (
            <SegmentLine key={s.id} s={s} />
          ))}
        </details>
      )}
    </div>
  );
}

/**
 * 話題の行（#109）。見出しを押すとその塊の書き起こしが開く。
 * 関係したことがあった行は横に印（📣🏷✓↺）を付け、印を押すとその話題の要約が開く（#155）
 */
function TopicRow({ meetingId, t, segments, hits }: { meetingId: string; t: Moment; segments: Segment[]; hits: Hit[] }) {
  const [open, setOpen] = useState<null | "transcript" | "related">(null);
  const toggle = (v: "transcript" | "related") => setOpen((o) => (o === v ? null : v));
  const kinds = [...new Set(hits.map((m) => m.kind))];
  return (
    <li className={open ? "open" : ""}>
      <div className="topic-line">
        <button className="topic-head" onClick={() => toggle("transcript")}>
          <span className="toggle">{open === "transcript" ? "▾" : "▸"}</span>
          <span className="ts">{fmt(t.startMs)}</span> {t.text}
          <small className="count">{segments.length}件</small>
        </button>
        {hits.length > 0 && (
          <button className={`topic-marks ${open === "related" ? "on" : ""}`} onClick={() => toggle("related")} title="あなたに関係したことを見る">
            {kinds.map((k) => (
              <span key={k} className={`mark ${k}`}>{ICON[k]}</span>
            ))}
            {hits.length > 1 && <small>{hits.length}</small>}
          </button>
        )}
      </div>
      {open === "transcript" && (
        <div className="around">
          {segments.map((s) => (
            <SegmentLine key={s.id} s={s} />
          ))}
        </div>
      )}
      {open === "related" && <RelatedPanel meetingId={meetingId} t={t} hits={hits} segments={segments} />}
    </li>
  );
}

/** 件数で作る簡単なまとめ（要約を作れないとき・作っている間に出す） */
function countLine(hits: Hit[]) {
  const n = (k: Hit["kind"]) => hits.filter((m) => m.kind === k).length;
  const terms = [...new Set(hits.filter((m) => m.kind === "keyword" && m.term).map((m) => m.term))];
  return [
    n("mention") && `名前が${n("mention")}回出ました`,
    n("todo") && `あなたへの依頼かもしれない発言が${n("todo")}件あります`,
    terms.length && `キーワード「${terms.join("」「")}」が出ました`,
    n("past") && "前にあなたが話した話題です",
  ].filter(Boolean).join("。");
}

/** 話題の「あなたに関係したこと」。要約 → 理由の一覧 → 過去の事例、「詳しく見る」で元の発話へ（#155） */
function RelatedPanel({ meetingId, t, hits, segments }: { meetingId: string; t: Moment; hits: Hit[]; segments: Segment[] }) {
  const [digest, setDigest] = useState<string | null | undefined>(undefined);
  const [detail, setDetail] = useState(false);
  const first = useRef<HTMLParagraphElement>(null);
  const live = hits.filter((m) => m.kind !== "past");
  useEffect(() => {
    let alive = true;
    setDigest(undefined);
    if (!live.length) return setDigest(null);
    api.topicDigest(meetingId, t.startMs).then((r) => alive && setDigest(r.text)).catch(() => alive && setDigest(null));
    return () => {
      alive = false;
    };
  }, [meetingId, t.startMs, live.map((m) => m.startMs).join(",")]);
  useEffect(() => {
    if (detail) first.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [detail]);
  const hitAt = new Set(live.map((m) => m.startMs));
  const firstHit = segments.find((s) => hitAt.has(s.start_ms))?.id;
  const past = hits.find((m) => m.kind === "past") as RecordMark | undefined;
  const firstMention = live.find((m) => m.kind === "mention");
  return (
    <div className="related">
      <p className="digest">
        {digest === undefined ? <small>要約を作っています…</small> : digest || countLine(hits)}
      </p>
      <ul className="reasons">
        {live.map((m) => (
          <Reason key={`${m.kind}-${m.startMs}`} meetingId={meetingId} m={m} />
        ))}
      </ul>
      {(past?.quote || firstMention) && (
        <div className="past-quotes">
          <small>過去の事例（前にあなたが話したこと）</small>
          {past?.quote && <PastHeading q={past.quote} />}
          {firstMention && <PastQuotes meetingId={meetingId} startMs={firstMention.startMs} bare />}
        </div>
      )}
      <button className="link" onClick={() => setDetail((d) => !d)}>
        {detail ? "▾ 元の発話を閉じる" : "▸ 詳しく見る（元の発話）"}
      </button>
      {detail && (
        <div className="around">
          {segments.map((s) => (
            <SegmentLine key={s.id} s={s} hit={hitAt.has(s.start_ms)} ref={s.id === firstHit ? first : undefined} />
          ))}
        </div>
      )}
    </div>
  );
}

/** 関係した理由1件（1行）と「関係あった／なかった」（#71） */
function Reason({ meetingId, m }: { meetingId: string; m: Hit }) {
  const [relevant, setRelevant] = useState(m.relevant ?? null);
  const answer = (v: boolean) => {
    const next = relevant === v ? null : v;
    api.setRelevance(meetingId, m.kind, m.startMs, next).then(() => setRelevant(next));
  };
  return (
    <li className={`moment ${m.kind}`}>
      <span className="ts">{fmt(m.startMs)}</span> {ICON[m.kind]} {LABEL[m.kind] && <b>{LABEL[m.kind]}: </b>}
      {m.speaker && <b>{m.speaker}: </b>}
      {m.text}
      {(m.kind === "mention" || m.kind === "keyword") && (
        <span className="relevance">
          {m.term && <small>「{m.term}」に反応</small>}
          <button className={relevant === true ? "on" : ""} onClick={() => answer(true)}>関係あった</button>
          <button className={relevant === false ? "on" : ""} onClick={() => answer(false)}>なかった</button>
        </span>
      )}
    </li>
  );
}

function MentionRow({ meetingId, m, segments }: { meetingId: string; m: Hit; segments: Segment[] }) {
  const [open, setOpen] = useState(false);
  // 「関係あった／なかった」（#71）。同じほうをもう一度押すと取り消す
  const [relevant, setRelevant] = useState(m.relevant ?? null);
  const answer = (v: boolean) => {
    const next = relevant === v ? null : v;
    api.setRelevance(meetingId, m.kind, m.startMs, next).then(() => setRelevant(next));
  };
  const around = segments.filter((s) => Math.abs(s.start_ms - m.startMs) <= AROUND_MS);
  return (
    <div className={`moment ${m.kind}`}>
      <button className="moment-head" onClick={() => setOpen((o) => !o)}>
        <span className="ts">{fmt(m.startMs)}</span> {ICON[m.kind]} {m.speaker && <b>{m.speaker}: </b>}
        {m.text} <span className="toggle">{open ? "▾" : "▸ 前後30秒"}</span>
      </button>
      <span className="relevance">
        {m.term && <small>「{m.term}」に反応</small>}
        <button className={relevant === true ? "on" : ""} onClick={() => answer(true)}>関係あった</button>
        <button className={relevant === false ? "on" : ""} onClick={() => answer(false)}>なかった</button>
      </span>
      {open && (
        <div className="around">
          {m.kind === "mention" && <PastQuotes meetingId={meetingId} startMs={m.startMs} />}
          {around.map((s) => (
            <SegmentLine key={s.id} s={s} hit={s.start_ms === m.startMs} />
          ))}
        </div>
      )}
    </div>
  );
}

const SegmentLine = forwardRef<HTMLParagraphElement, { s: Segment; hit?: boolean }>(function SegmentLine({ s, hit = false }, ref) {
  return (
    <p ref={ref} className={hit ? "seg hit" : "seg"}>
      <span className="ts">{fmt(s.start_ms)}</span>
      {s.speaker && <span className={`speaker ${speakerClass(s.label ?? s.speaker)}`}>{s.speaker}</span>}
      {s.text}
    </p>
  );
});

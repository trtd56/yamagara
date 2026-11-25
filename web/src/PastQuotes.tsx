import { useEffect, useState } from "react";
import { api, type Quote } from "./api";

// 呼ばれたときの「何て答えればいいんだっけ」（#72）。過去の会議で自分が言ったことをそのまま出す
export function PastQuotes({ meetingId, startMs, bare = false }: { meetingId: string; startMs: number; bare?: boolean }) {
  const [quotes, setQuotes] = useState<Quote[] | null>(null);
  useEffect(() => void api.pastQuotes(meetingId, startMs).then(setQuotes).catch(() => setQuotes([])), [meetingId, startMs]);
  if (!quotes?.length) return null;
  // bare: 呼び出し側がすでに枠と見出しを出しているとき（#155 の話題ごとのまとめ）
  if (bare) return <>{quotes.map((q) => <PastHeading key={`${q.meetingId}-${q.startMs}`} q={q} />)}</>;
  return (
    <div className="past-quotes">
      <small>過去に話した話題</small>
      {quotes.map((q) => <PastHeading key={`${q.meetingId}-${q.startMs}`} q={q} />)}
    </div>
  );
}

/** 過去の参照は見出しで出し、押すとそのとき自分が言ったことが開く（#129） */
export function PastHeading({ q }: { q: Quote }) {
  return (
    <details className="past-heading" title={`手がかり: ${q.terms.join("、")}`}>
      <summary>
        <span className="when">
          {q.startedAt.slice(5, 10).replace("-", "/")} {q.title}
        </span>
        {q.heading ?? "（見出しなし）"}
      </summary>
      <p>「{q.text}」</p>
    </details>
  );
}

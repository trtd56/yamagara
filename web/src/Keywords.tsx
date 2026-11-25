import { useEffect, useState } from "react";
import { api, type KeywordState, type KeywordSuggestion } from "./api";

// 見張るキーワード（#64）。登録した語が会議中に出ると、帯の色が変わる

/** 会議の後に出す「見張りませんか？」。自分のマイク側でよく言っていた語を推薦する */
export function KeywordSuggestions({ meetingId }: { meetingId: string }) {
  const [items, setItems] = useState<KeywordSuggestion[] | null>(null);
  useEffect(() => void api.keywordSuggestions(meetingId).then(setItems).catch(() => setItems([])), [meetingId]);
  if (!items?.length) return null;
  const decide = (term: string, status: "watching" | "dismissed") =>
    api.setKeyword(term, status).then(() => setItems((xs) => xs?.filter((x) => x.term !== term) ?? null));
  return (
    <section className="suggest">
      <h3>見張りませんか？</h3>
      <small>この会議であなたがよく口にした言葉です。見張ると、会議中に出たときに帯の色が変わります</small>
      <div className="chips">
        {items.map((x) => (
          <span key={x.term} className="chip">
            <button className="add" onClick={() => decide(x.term, "watching")} title={`この会議で${x.count}回、過去の会議で${x.pastCount}回`}>
              ＋ {x.term}
            </button>
            <button className="dismiss" onClick={() => decide(x.term, "dismissed")} title="今後は推薦しない">
              ×
            </button>
          </span>
        ))}
      </div>
    </section>
  );
}

/** 名前とキーワードの設定（設定 › パーソナライズ。#113） */
export function KeywordSettings() {
  const [s, setS] = useState<KeywordState | null>(null);
  const [error, setError] = useState("");
  useEffect(() => void api.keywords().then(setS), []);
  // 成功したかを返す（入力欄は成功したときだけ空にする）
  const run = (p: Promise<KeywordState>) =>
    p.then(
      (x) => (setS(x), setError(""), true),
      (e) => (setError(String(e.message ?? e)), false),
    );
  if (!s) return null;
  return (
    <div className="keywords settings-page">
      <h2>名前・見張りキーワード</h2>
      <p className="hint">自分の名前や担当案件の言葉を登録すると、名前が出たときは会議中に Mac の通知で知らせ、会議の記録にも印を付けます。</p>
      {error && <div className="error">{error}</div>}
      <section>
        <h3>名前</h3>
        <small>呼ばれたら帯が光ります。文字起こしで読み違えられる表記（例: 山田→山中）も並べて登録できます</small>
        <TermForm placeholder="例: 山田" onAdd={(t) => run(api.addName(t))} />
        <div className="chips">
          {s.names.map((n) => (
            <span key={n} className="chip">
              {n}
              {/^[ぁ-んー]{1,3}$/.test(n) && <small title="普通の言葉の中にも出やすく、誤検知が増えます"> ⚠</small>}
              <button className="dismiss" onClick={() => run(api.removeName(n))} title="名前から外す">
                ×
              </button>
            </span>
          ))}
          {!s.names.length && <p className="empty">未設定です。名前を登録すると、呼ばれたときに帯が光ります</p>}
        </div>
      </section>
      <section>
        <h3>キーワード</h3>
        <small>会議中に出たら、帯の色が変わります</small>
        <TermForm placeholder="例: インフラ移行" onAdd={(t) => run(api.setKeyword(t))} />
        <div className="chips">
          {s.keywords.map((k) => (
            <span key={k} className="chip" title={feedbackTitle(s.feedback[k])}>
              {k}
              {quiet(s, k) && <small> 🔕</small>}
              <button className="dismiss" onClick={() => run(api.removeKeyword(k))} title="見張りをやめる">
                ×
              </button>
            </span>
          ))}
          {!s.keywords.length && <p className="empty">まだありません。会議の後に推薦も出ます</p>}
        </div>
        {s.keywords.some((k) => quiet(s, k)) && (
          <small>
            🔕 は「関係なかった」が{s.quietAfter}回以上続いたので、出ても帯の色を変えていません（記録には残ります）。不要なら × で見張りを外せます
          </small>
        )}
      </section>
    </div>
  );
}

const quiet = (s: KeywordState, k: string) => {
  const f = s.feedback[k];
  return !!f && f.yes === 0 && f.no >= s.quietAfter;
};
const feedbackTitle = (f?: { yes: number; no: number }) => (f ? `関係あった ${f.yes}回 / なかった ${f.no}回` : undefined);

function TermForm({ placeholder, onAdd }: { placeholder: string; onAdd: (term: string) => Promise<boolean> }) {
  const [term, setTerm] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (term.trim()) onAdd(term.trim()).then((ok) => ok && setTerm(""));
      }}
    >
      <input value={term} onChange={(e) => setTerm(e.target.value)} placeholder={placeholder} />
      <button>追加</button>
    </form>
  );
}

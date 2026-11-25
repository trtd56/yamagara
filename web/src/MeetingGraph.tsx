import { useEffect, useMemo, useState } from "react";
import { api, type MeetingGraph } from "./api";

// 会議同士のつながり（#111）。縦に時間（上が新しい）、横に話題のまとまりごとの列を並べる。
// 1つの会議が複数の話題を扱っていれば、同じ行の複数の列にカードが出る（主な列は会議名、ほかの列はその列に入った見出し）。
// 列の中の線は同じ話題の流れ、列をまたぐ点線は話題の重ならない会議同士の近さを表す。
// 会議を押すと、その会議と線でつながる会議だけを残して他を薄くする
const COL_W = 210;
const CARD_W = 186;
const ROW_H = 46;
const CARD_H = 36;
const DATE_W = 64;
const HEAD_H = 34;
const COLORS = ["#0969da", "#cf222e", "#1a7f37", "#8250df", "#bc4c00", "#bf3989", "#0a7f86", "#9a6700", "#6639ba", "#57606a"];
const colorOf = (g: number) => (g < 0 ? "#9aa1a9" : COLORS[g % COLORS.length]);

type Node = MeetingGraph["nodes"][number];
type Edge = MeetingGraph["edges"][number];
type Column = { group: number; label: string; nodes: Node[] };
/** 列に置くカード。main = その会議の主な列か */
type Card = { node: Node; col: number; main: boolean; label: string; x: number; y: number };

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
const inGroup = (v: Node, g: number) => (g < 0 ? v.group < 0 : v.groups.some((x) => x.group === g));

/** 列の並び：最近動きのあった話題を左に。どのまとまりにも入らない会議は右端の「その他」 */
function columns(g: MeetingGraph, showOther: boolean): Column[] {
  const cols = g.groups.map((x) => ({ group: x.id, label: x.label, nodes: g.nodes.filter((v) => inGroup(v, x.id)) }));
  cols.sort((a, b) => latest(b.nodes).localeCompare(latest(a.nodes)));
  const other = g.nodes.filter((v) => v.group < 0);
  if (showOther && other.length) cols.push({ group: -1, label: "その他", nodes: other });
  return cols;
}
const latest = (ns: Node[]) => ns.reduce((m, v) => (v.startedAt > m ? v.startedAt : m), "");

export function MeetingGraphView({ onOpen }: { onOpen: (id: string) => void }) {
  const [g, setG] = useState<MeetingGraph | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [showOther, setShowOther] = useState(false);
  useEffect(() => {
    api.graph().then(setG).catch((e) => setError(String(e.message ?? e)));
  }, []);

  const view = useMemo(() => {
    if (!g) return null;
    const cols = columns(g, showOther);
    // 行：表示する会議を新しい順に1行ずつ。複数の列に入る会議も1行
    const shown = [...new Map(cols.flatMap((c) => c.nodes).map((v) => [v.id, v])).values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const rowOf = new Map(shown.map((v, i) => [v.id, i]));
    const cards: Card[] = cols.flatMap((c, i) =>
      c.nodes.map((v) => {
        const main = v.group === c.group;
        const label = main ? v.title : (v.groups.find((x) => x.group === c.group)?.topics[0] ?? v.title);
        return { node: v, col: i, main, label, x: DATE_W + i * COL_W, y: HEAD_H + rowOf.get(v.id)! * ROW_H };
      }),
    );
    const cardsOf = new Map<string, Card[]>();
    for (const c of cards) cardsOf.set(c.node.id, [...(cardsOf.get(c.node.id) ?? []), c]);
    const edges = g.edges.filter((e) => cardsOf.has(e.source) && cardsOf.has(e.target));
    const neighbors = new Map<string, Edge[]>();
    for (const e of edges) {
      neighbors.set(e.source, [...(neighbors.get(e.source) ?? []), e]);
      neighbors.set(e.target, [...(neighbors.get(e.target) ?? []), e]);
    }
    return { cols, shown, cards, cardsOf, edges, neighbors, width: DATE_W + cols.length * COL_W, height: HEAD_H + shown.length * ROW_H };
  }, [g, showOther]);

  if (error) return <div className="error">{error}</div>;
  if (!g || !view) return <p className="empty">会議のつながりを計算中…（初回は話題ごとの埋め込みを作るので時間がかかります）</p>;
  if (!g.nodes.length) return <p className="empty">終了した会議がありません</p>;

  const { cols, shown, cards, cardsOf, edges, neighbors, width, height } = view;
  const other = (e: Edge, id: string) => (e.source === id ? e.target : e.source);
  const near = selected ? new Set([selected, ...(neighbors.get(selected) ?? []).map((e) => other(e, selected))]) : null;
  const node = selected ? g.nodes.find((v) => v.id === selected) : null;
  const otherCount = g.nodes.filter((v) => v.group < 0).length;
  const label = (grp: number) => (grp < 0 ? "その他" : (g.groups.find((x) => x.id === grp)?.label ?? ""));
  /** 2つの会議のカードの組のうち、同じ列にあるもの。無ければ一番近い列同士 */
  const pairOf = (e: Edge) => {
    let best: [Card, Card] | null = null;
    for (const a of cardsOf.get(e.source)!) for (const b of cardsOf.get(e.target)!) if (!best || Math.abs(a.col - b.col) < Math.abs(best[0].col - best[1].col)) best = [a, b];
    return best!;
  };

  return (
    <div className="graph-view">
      <div className="graph-head">
        <h2>会議のつながり</h2>
        <label className="graph-toggle">
          <input type="checkbox" checked={showOther} onChange={(e) => setShowOther(e.target.checked)} />
          どの話題にも入らない会議も出す（{otherCount}件）
        </label>
      </div>
      <p className="hint">縦は時間（上が新しい）、列は話題のまとまりです。いくつかの話題を扱った会議は、同じ行の複数の列に出ます。点線は、列は違っても内容の近い会議です。会議を押すとつながる会議だけが残ります。</p>
      <div className="graph-body">
        <div className="timeline" onClick={() => setSelected(null)}>
          <div className="timeline-inner" style={{ width, height }}>
            {/* 列の見出しは縦にスクロールしても上に残す */}
            <div className="timeline-heads" style={{ width, height: HEAD_H }}>
              {cols.map((c, i) => (
                <div key={c.group} className="timeline-col-head" style={{ left: DATE_W + i * COL_W, width: CARD_W, borderColor: colorOf(c.group) }} title={c.label}>
                  {c.label}
                  <small>{c.nodes.length}件</small>
                </div>
              ))}
            </div>
            {shown.map((v, row) => {
              const prev = shown[row - 1];
              if (prev && day(prev.startedAt) === day(v.startedAt)) return null;
              return (
                <div key={`d-${v.id}`} className="timeline-date" style={{ top: HEAD_H + row * ROW_H }}>
                  {day(v.startedAt)}
                </div>
              );
            })}
            <svg className="timeline-lines" width={width} height={height}>
              {/* 列の中の流れ：同じ列の会議を時間順に結ぶ */}
              {cols.map((c, i) => {
                const ys = cards.filter((x) => x.col === i).map((x) => x.y + CARD_H / 2).sort((p, q) => p - q);
                if (ys.length < 2 || c.group < 0) return null;
                const x = DATE_W + i * COL_W + CARD_W / 2;
                return <line key={c.group} x1={x} y1={ys[0]} x2={x} y2={ys.at(-1)!} stroke={colorOf(c.group)} strokeOpacity={near ? 0.12 : 0.3} strokeWidth={2} />;
              })}
              {/* 同じ会議が複数の列に出ているとき、同じ行のカードを結ぶ */}
              {shown.map((v) => {
                const cs = cardsOf.get(v.id)!;
                if (cs.length < 2) return null;
                const xs = cs.map((c) => c.x).sort((p, q) => p - q);
                const y = cs[0].y + CARD_H / 2;
                return <line key={`m-${v.id}`} x1={xs[0] + CARD_W} y1={y} x2={xs.at(-1)!} y2={y} stroke="#8c959f" strokeOpacity={near && !near.has(v.id) ? 0.08 : 0.5} strokeWidth={1.5} />;
              })}
              {edges.map((e) => {
                const [a, b] = pairOf(e);
                const on = !near || e.source === selected || e.target === selected;
                if (a.col === b.col) {
                  // 同じ列の中のつながりは流れの線で足りるので、選んだときだけ弧で示す
                  if (!near || !on) return null;
                  const x = a.x - 6;
                  const ya = a.y + CARD_H / 2, yb = b.y + CARD_H / 2;
                  return <path key={`${e.source}-${e.target}`} d={`M${x + 6},${ya} C${x - 14},${ya} ${x - 14},${yb} ${x + 6},${yb}`} fill="none" stroke={colorOf(cols[a.col].group)} strokeWidth={2} />;
                }
                const [l, r] = a.x < b.x ? [a, b] : [b, a];
                const x1 = l.x + CARD_W, x2 = r.x, dx = (x2 - x1) / 2;
                const y1 = l.y + CARD_H / 2, y2 = r.y + CARD_H / 2;
                return (
                  <path
                    key={`${e.source}-${e.target}`}
                    d={`M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`}
                    fill="none"
                    stroke="#8c959f"
                    strokeDasharray="4 3"
                    strokeOpacity={on ? 0.35 + e.sim / 2 : 0.06}
                    strokeWidth={on && near ? 2 : 1.2}
                  />
                );
              })}
            </svg>
            {cards.map((c) => {
              const v = c.node;
              const cls = ["timeline-card", c.main ? "" : "sub", selected === v.id ? "on" : "", near && !near.has(v.id) ? "dim" : ""].join(" ");
              return (
                <button
                  key={`${v.id}@${c.col}`}
                  className={cls}
                  style={{ left: c.x, top: c.y, width: CARD_W, height: CARD_H, borderLeftColor: colorOf(cols[c.col].group) }}
                  title={c.main ? v.title : `${v.title}\n（この列の話題：${c.label}）`}
                  onClick={(e) => (e.stopPropagation(), setSelected(selected === v.id ? null : v.id))}
                  onDoubleClick={() => onOpen(v.id)}
                >
                  {c.label}
                </button>
              );
            })}
          </div>
        </div>
        <aside className="graph-side">
          {node ? (
            <div className="graph-card">
              <b>{node.title}</b>
              <small>{new Date(node.startedAt).toLocaleString()}</small>
              {node.groups.length > 0 ? (
                node.groups.map((x) => (
                  <div key={x.group} className="graph-topics">
                    <span className="graph-topic-head">
                      <span className="dot" style={{ background: colorOf(x.group) }} />
                      {label(x.group)}
                    </span>
                    <ul>
                      {x.topics.map((t, i) => <li key={i}>{t}</li>)}
                    </ul>
                  </div>
                ))
              ) : (
                node.topics.length > 0 && (
                  <ul>
                    {node.topics.map((t, i) => <li key={i}>{t}</li>)}
                  </ul>
                )
              )}
              <button onClick={() => onOpen(node.id)}>この会議を開く</button>
              {(neighbors.get(node.id)?.length ?? 0) > 0 && (
                <>
                  <h3>近い会議</h3>
                  <ul className="near">
                    {neighbors
                      .get(node.id)!
                      .map((e) => ({ e, v: g.nodes.find((x) => x.id === other(e, node.id))! }))
                      .sort((a, b) => b.v.startedAt.localeCompare(a.v.startedAt))
                      .map(({ e, v }) => {
                        // 近かった話題の組（自分側 → 相手側）
                        const [mine, theirs] = e.source === node.id ? e.topics[0] : [e.topics[0][1], e.topics[0][0]];
                        return (
                          <li key={v.id} onClick={() => setSelected(v.id)} title={`${mine} ↔ ${theirs}`}>
                            <span className="dot" style={{ background: colorOf(v.group) }} />
                            <span className="label">
                              {v.title}
                              <small>{theirs}</small>
                            </span>
                            <small>{day(v.startedAt)}</small>
                          </li>
                        );
                      })}
                  </ul>
                </>
              )}
            </div>
          ) : (
            <small className="hint">会議を押すと、中身と近い会議が出ます。ダブルクリックで会議を開きます。</small>
          )}
        </aside>
      </div>
    </div>
  );
}

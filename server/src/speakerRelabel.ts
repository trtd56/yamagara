import type { DiarizedSpan } from "./diarize.js";
import { systemSpeakerLabel } from "./speakers.js";

/** 分離結果の話者IDを、初出時刻順の並びにする */
export function diarizationSpeakerOrder(spans: DiarizedSpan[]): string[] {
  const order: string[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) if (!order.includes(s.speaker)) order.push(s.speaker);
  return order;
}

export function bestOverlapSpan(segStartSec: number, segEndSec: number, spans: DiarizedSpan[]): DiarizedSpan | null {
  let best: DiarizedSpan | null = null;
  let bestOverlap = 0;
  for (const s of spans) {
    const overlap = Math.min(segEndSec, s.end) - Math.max(segStartSec, s.start);
    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      best = s;
    }
  }
  return best;
}

/** システム音声チャンネル: 分離クラスタ i → 話者B, 話者C, … */
export function systemLabelsForDiarization(order: string[]): Map<string, string> {
  const labels = new Map<string, string>();
  for (const id of order) labels.set(id, systemSpeakerLabel(order.indexOf(id)));
  return labels;
}

export type RelabelSegment = { id: number; start_ms: number; end_ms: number };

export function relabelSegmentsByDiarization(
  segments: RelabelSegment[],
  spans: DiarizedSpan[],
  labelByDiarId: Map<string, string>,
  apply: (label: string, segmentId: number) => void,
) {
  if (!spans.length || !labelByDiarId.size) return;
  for (const seg of segments) {
    const best = bestOverlapSpan(seg.start_ms / 1000, seg.end_ms / 1000, spans);
    if (!best) continue;
    const label = labelByDiarId.get(best.speaker);
    if (label) apply(label, seg.id);
  }
}

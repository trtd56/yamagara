/** 録音の書き起こしが残っている間・終了処理の間は、会議の詳細をポーリングし続ける */
export function hasMeetingBackgroundWork(detail: null | { capture?: { pending?: number }; meeting?: { status?: string }; finishStage?: string | null }) {
  return !!detail?.capture?.pending || detail?.meeting?.status === "processing" || !!detail?.finishStage;
}

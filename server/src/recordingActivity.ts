// Includes capture shutdown/draining; no recording setting or detector changes.
// Counts protect a newly started session while an older session with the same
// meeting ID is still draining. Each successful begin has one matching end.
const active = new Map<string, number>();
export const recordingWorkActive = () => active.size > 0;
export function setRecordingWork(id: string, running: boolean) {
 const count=active.get(id)??0;
 if(running) active.set(id,count+1);
 else if(count>1) active.set(id,count-1);
 else active.delete(id);
}

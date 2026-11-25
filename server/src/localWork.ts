// 端末内の重い処理を直列化。STT > Recap > 他モデル の順に優先する。
export type WorkKind="stt"|"recap"|"model";
const priority:Record<WorkKind,number>={stt:0,recap:1,model:2};
export function createLocalWork() {
  let active:WorkKind|null=null,order=0,scheduled=false;
  type Job={kind:WorkKind;order:number;run:()=>Promise<unknown>;resolve:(v:unknown)=>void;reject:(e:unknown)=>void};
  const jobs:Job[]=[];
  const finish=()=>{active=null;schedule();};
  const pump=()=>{
    scheduled=false;if(active||!jobs.length)return;
    jobs.sort((a,b)=>priority[a.kind]-priority[b.kind]||a.order-b.order);
    const job=jobs.shift()!;active=job.kind;
    Promise.resolve().then(job.run).then(job.resolve,job.reject).finally(finish);
  };
  const schedule=()=>{if(!scheduled){scheduled=true;queueMicrotask(pump);}};
  const run=<T>(kind:WorkKind,fn:()=>Promise<T>):Promise<T>=>
    new Promise((resolve,reject)=>{jobs.push({kind,order:order++,run:fn,resolve:v=>resolve(v as T),reject});schedule();});
  return {run};
}
export const localWork=createLocalWork();

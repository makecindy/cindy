// Sampling itself takes time. Keep a distinct actual end sample rather than
// rounding an early timer wake-up to the requested recovery duration.
export async function sampleRecovery({durationMs,sampleMs,sample,wait,
  now=()=>performance.now(),stopped=()=>false}) {
  await sample('idle-start',0);
  const start=now();
  while(now()-start<durationMs && !stopped()) {
    await wait(Math.max(1,Math.min(sampleMs,durationMs-(now()-start))));
    if(!stopped())await sample('idle',now()-start);
  }
  if(durationMs>0 && !stopped())await sample('idle-end',now()-start);
  return now()-start;
}

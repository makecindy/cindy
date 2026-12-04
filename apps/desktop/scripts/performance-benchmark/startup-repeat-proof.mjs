import path from 'node:path';
import {readBoundedJson} from './analyze.mjs';

// Verify the archived warmup and the three independent direct milestones before
// treating any individual startup reading as repetition-qualified.
export async function startupRepeatProof(raw,file,sha,spec) {
  const fresh=raw?.schema==='cindy-package-startup-fresh-v1';
  if(!fresh && raw?.schema!=='cindy-package-startup-prepared-v1') return null;
  const scene=fresh?'package-startup':'package-startup-prepared';
  const name=fresh?'direct-startup.json':'report.json';
  const parent=path.dirname(file), role=path.dirname(parent), directory=path.dirname(role);
  if(scene!==spec?.sceneId || path.basename(file)!==name || path.basename(parent)!==scene ||
    !/^r[123]$/.test(path.basename(role)) || path.basename(directory)!==scene) return null;
  const processes=new Set(),profiles=new Set(),build=raw.package;
  for(const sample of ['warmup','r1','r2','r3']) {
    const dir=path.join(directory,sample,scene);
    const rec=await readBoundedJson(path.join(dir,name)).catch(()=>null);
    if(!rec || (sample===path.basename(role) && rec.sha256!==sha)) return null;
    const v=rec.value;
    if(v.schema!==raw.schema || (fresh?v.runId:v.priorRunId)!==spec.runId || v.status!=='passed' ||
      !v.mainExited || !Number.isFinite(v.processToComposerEditableDomMs) ||
      !['exeSha256','asarSha256','sourceRevision','buildSourceDigest'].every(k=>build?.[k] && v.package?.[k]===build[k])) return null;
    const launch=fresh?(await readBoundedJson(path.join(dir,'launch.json'))).value:v;
    if(!launch.mainPid || !launch.mainCreatedUtc || !launch.profileDir) return null;
    processes.add(launch.mainPid+'@'+launch.mainCreatedUtc);profiles.add(launch.profileDir);
  }
  return processes.size===4 && profiles.size===4 ? {formalStartup:true}:null;
}

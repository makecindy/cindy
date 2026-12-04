import path from 'node:path';
import {open,realpath} from 'node:fs/promises';

const MAX_LOG_BYTES=256*1024;
const matchesPath=(a,b)=>typeof a==='string'&&typeof b==='string'&&path.relative(a,b)==='';
const dateName=t=>{const d=new Date(t);return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');};

async function boundedProfileText(profile,relative,limit,tail=false){
  const target=path.resolve(profile,relative);
  if(!matchesPath(await realpath(target),target))return null;
  const h=await open(target,'r');
  try{
    const size=(await h.stat()).size;
    if(!tail&&size>limit)return null;
    const n=Math.min(size,limit),buf=Buffer.alloc(n);
    const result=await h.read(buf,0,n,size-n);
    return result.bytesRead===n?buf.toString('utf8'):null;
  }finally{await h.close();}
}

// The caller already proved the live PID, creation time, binary and CDP socket.
// Refuse stale/restored logs unless the current profile record and an actual
// Electron creation clock independently match that exact process.
export async function readOwnedStartupProgress(launch, at=Date.now(), requiredStage=null){
  const created=Date.parse(launch?.mainCreatedUtc);
  if(!Number.isSafeInteger(launch?.mainPid)||launch.mainPid<=0||!Number.isFinite(created)||created>at||at-created>120_000)return null;
  try{
    const record=JSON.parse(await boundedProfileText(launch.profileDir,path.join('.dev-instances',launch.mainPid+'.json'),16*1024));
    if(record?.schemaVersion!==1||record.pid!==launch.mainPid||record.state==='failed'||!['starting','ready'].includes(record.state)
      ||!matchesPath(record.userDataDir,launch.profileDir)||!matchesPath(record.rootDir,path.join(launch.packageDir,'resources','app.asar'))
      ||!matchesPath(record.processIdentity?.executablePath,launch.exePath)||!Number.isFinite(record.processIdentity?.startedAtMs)
      ||Math.abs(record.processIdentity.startedAtMs-created)>1)return null;
    const days=[...new Set([dateName(created),dateName(at)])];
    const chunks=[];
    for(const day of days){
      const chunk=await boundedProfileText(launch.profileDir,path.join('logs','main-'+day+'.log'),MAX_LOG_BYTES,true).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
      if(chunk)chunks.push(chunk);
    }
    let boot=false,clock=false,lastStage=null,stageElapsedMs=null;
    for(const line of chunks.join('\n').split(/\r?\n/)){
      const header=/^\[([^\]]+)\] \[INFO \] \[([^\]]+)\] (.*)$/.exec(line);
      if(!header)continue;
      const stamp=Date.parse(header[1]);
      if(!Number.isFinite(stamp)||stamp<created||stamp>at)continue;
      const [, ,category,message]=header;
      if(category==='logger'&&message.startsWith('=== App started ===')){
        boot=true;clock=false;lastStage=null;continue;
      }
      if(!boot)continue;
      if(category==='lifecycle'&&/arming shutdown|before.quit|runQuitDisposers/i.test(message))return null;
      if(category!=='startup')continue;
      if(message.startsWith('clock ')){
        const anchor=/^clock source=electron-creation created=(\d+) wall=\d+ uptime=\d+$/.exec(message);
        clock=!!anchor&&Math.abs(Number(anchor[1])-created)<=1;lastStage=null;continue;
      }
      if(!clock)continue;
      const m=/^milestone (main-code-loaded|client-endpoints-ready|main-window-(?:created|document-loaded|first-frame-ready|renderer-i18n-ready|main-entry-pre-app-ready|app-render-submitted|protected-shell-committed|composer-editable-dom|composer-visible-interactive)) t\+(\d+)ms$/.exec(message);
      if(m&&(requiredStage?m[1]===requiredStage:m[1]!=='main-window-composer-visible-interactive')&&Math.abs(stamp-created-Number(m[2]))<=1000){lastStage=m[1];stageElapsedMs=Number(m[2]);}
    }
    return clock&&lastStage?{pid:launch.mainPid,createdAtMs:created,lastStage,stageElapsedMs}:null;
  }catch{return null;}
}

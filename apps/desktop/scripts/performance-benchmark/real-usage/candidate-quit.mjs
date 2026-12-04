import { execFile } from 'node:child_process';
import { readdir, open, stat } from 'node:fs/promises';
import path from 'node:path';

// Hold a read-only OS process handle from before Browser.close until the OS
// reports its exit. A reused PID, hidden executable or failed lookup is no proof.
const watch = `
$ErrorActionPreference='Stop'
$p=[Diagnostics.Process]::GetProcessById([int]$env:CINDY_QUIT_PID)
try {
  $handle=$p.Handle
  if ($p.HasExited -or $p.StartTime.ToUniversalTime().ToString('o') -cne $env:CINDY_QUIT_CREATED -or
      -not [string]::Equals($p.MainModule.FileName,$env:CINDY_QUIT_EXE,[StringComparison]::OrdinalIgnoreCase)) {
    throw 'unverified generation'
  }
  [Console]::Out.WriteLine('READY')
  [Console]::Out.Flush()
  if ($p.WaitForExit(23000)) {
    [Console]::Out.WriteLine((@{exited=$true;exitCode=$p.ExitCode;exitUtc=$p.ExitTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress))
  } else { [Console]::Out.WriteLine('{"exited":false}') }
} finally { $p.Dispose() }`;

export function waitOwnedWindowsExit(identity,exe,requestClose) {
  return new Promise((resolve,reject)=>{
    let output='', requestedAtMs=null;
    const child=execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',watch],{
      windowsHide:true,timeout:35000,env:{...process.env,CINDY_QUIT_PID:String(identity.pid),
        CINDY_QUIT_CREATED:identity.createdUtc,CINDY_QUIT_EXE:exe},
    },(error,stdout)=>{
      if (error || requestedAtMs===null) return reject(Error('Owned exit handle unavailable or generation changed'));
      try {
        const native=JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
        resolve({...native,requestedAtMs});
      } catch { reject(Error('Invalid OS exit receipt')); }
    });
    child.stdout.on('data',chunk=>{
      output+=chunk;
      if (requestedAtMs===null && output.startsWith('READY') && output.includes('\n')) {
        requestedAtMs=Date.now();
        try { requestClose(); } catch(error){child.kill();reject(error);}
      }
    });
  });
}

async function logFiles(dir) {
  return (await readdir(dir)).filter(name=>/^main-\d{4}-\d{2}-\d{2}\.log$/.test(name)).sort();
}

export async function candidateQuitLogCursor(profile) {
  const dir=path.join(profile,'logs'), files=new Map();
  for (const name of await logFiles(dir)) files.set(name,(await stat(path.join(dir,name))).size);
  return {dir,files};
}

export async function candidateQuitLogSuffix(cursor) {
  const parts=[];
  for (const name of await logFiles(cursor.dir)) {
    const handle=await open(path.join(cursor.dir,name),'r');
    try {
      const {size}=await handle.stat(),offset=cursor.files.get(name)??0;
      if (size<offset || size-offset>4*1024*1024) throw Error('Shutdown log replaced or too large');
      if (size===offset) continue;
      let text='';
      for await (const chunk of handle.createReadStream({start:offset,end:size-1,encoding:'utf8',autoClose:false})) text+=chunk;
      parts.push(text);
    } finally {await handle.close();}
  }
  return parts.join('\n');
}

export function classifyCandidateQuit(pid, native, text) {
  const rows=Array.from(text.matchAll(/^\[([^\]]+)\] \[([A-Z]+) *\] \[lifecycle\] ([^\r\n]+)$/gm),
    m=>({at:Date.parse(m[1]),level:m[2],message:m[3]}));
  const one=(predicate)=>{const found=rows.filter(predicate);return found.length===1?found[0]:null;};
  const armed=one(r=>r.message==='arming shutdown hard-kill watchdog: pid='+pid+' grace=20s');
  const began=one(r=>r.message==='beginShutdown timeoutMs=16000 reason=before-quit');
  const done=one(r=>r.message==='runQuitDisposers completed');
  const exitAt=Date.parse(native.exitUtc);
  const fault=rows.some(r=>['WARN','ERROR','FATAL'].includes(r.level) && /disposer|shutdown|watchdog/i.test(r.message));
  const clean=native.exited===true && native.exitCode===0 && armed && began && done && !fault
    && Number.isFinite(native.requestedAtMs) && native.requestedAtMs<=armed.at && armed.at<=began.at
    && began.at<=done.at && done.at<=exitAt && exitAt-armed.at<20000;
  return {exited:native.exited===true,released:clean?true:null,disposition:clean?'os-exit':
    native.exited?'unconfirmed-graceful-exit':'unknown-not-exited',residentReason:null,
    exitCode:native.exitCode??null,requestedUtc:new Date(native.requestedAtMs).toISOString(),exitUtc:native.exitUtc??null,
    requestToOsExitMs:Number.isFinite(exitAt)?exitAt-native.requestedAtMs:null,
    disposerElapsedMs:began&&done?done.at-began.at:null,watchdogGraceMs:20000,disposerFault:fault};
}

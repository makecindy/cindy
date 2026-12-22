import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const baseline = '5cb79e5dc213d4b669ddd4d15c5430f2a9775208';
const observer = String.raw`
import { appendFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
const captures = [];
const originalChildren = new WeakMap();
let childSerial=0;
let currentStage = 'first', slot;
const calls = new Set();
const record = (kind, fields = {}) => appendFileSync(process.env.LIFECYCLE_DIAG, JSON.stringify({
  run: process.env.GITHUB_RUN_ID, time: performance.now(), kind, stage: currentStage, ...fields
}) + '\n');
function failure(error) {
  console.error(error);
  const code = v => ['ERR_ASSERTION','ECONNREFUSED','ETIMEDOUT','ECONNRESET','ENOENT','EACCES','ABORT_ERR'].includes(v) ? v : undefined;
  return { category: error?.code === 'ERR_ASSERTION' ? 'assertion' : 'runtime', code: code(error?.code), cause: code(error?.cause?.code) };
}
function identify(pid, source, port, child) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  let cmd = "$p=Get-CimInstance Win32_Process -Filter 'ProcessId="+pid+"';";
  if (port) cmd += "$tcp=(Get-NetTCPConnection -State Listen -LocalPort "+Number(port)+" -ErrorAction SilentlyContinue).OwningProcess;";
  cmd += "@{born=if($p){$p.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString()};listener=$tcp} | ConvertTo-Json -Compress";
  const began=performance.now();
  captures.push(new Promise(resolve => execFile('powershell.exe',['-NoProfile','-NonInteractive','-Command',cmd],
    {timeout:10000, windowsHide:true}, (err,out) => {
      try {
        const sample=err ? {unknown:true} : JSON.parse(out);
        const identity=child && originalChildren.get(child);
        if(identity && child.exitCode===null && child.signalCode===null) identity.birth=sample.born ?? null;
        record('os-observation',{source,pid,began,childId:identity?.id,...sample});
      } finally { resolve(); }
    })));
}
function watch(child, role) {
  const identity={id:++childSerial,role,birth:null};
  originalChildren.set(child,identity);
  record('spawn',{...identity,pid:child.pid}); identify(child.pid,role,null,child);
  child.once('exit',(code,signal)=>record('exit',{...identity,pid:child.pid,code,signal}));
}
function signalFrom(source, child) {
  const requested='SIGTERM';
  record('signal-request',{source,original:originalChildren.get(child),target:child.pid,requested});
  const sent=child.kill(requested);
  record('signal-result',{source,target:child.pid,sent});
  return sent;
}
globalThis.observeLifecycleStop = (event, fields) => {
  record(event,{slot,...fields});
  if (fields.target) identify(fields.target.pid,slot,fields.target.port);
};
async function observedStop(label) {
  slot=label; calls.add(slot);

  try {
    const reply=await requestHostStop(profile);
    record('stop-result',{slot,stopping:reply.stopping,status:reply.running===false?'no-endpoint':'returned'});
    return reply;
  } catch(e) { record('stop-error',{slot,...failure(e)}); throw e; }
}
`;

function change(src: string, from: string, to: string) {
  assert.ok(src.indexOf(from) >= 0 && src.indexOf(from) === src.lastIndexOf(from), 'Historical source does not match its audited version');
  return src.replace(from, () => to);
}

export function observedSources(driver: string, control: string) {
  let source = change(driver, 'const children = new Set();', observer + '\nconst children = new Set();');
  source = change(source,'async function stopBackground() {\n  await requestHostStop(profile);',
    "async function stopBackground(label) {\n  await observedStop(label);");
  source = change(source, "children.add(child);\n  child.once", "children.add(child); watch(child,'supervisor');\n  child.once");
  source = change(source, "children.add(child);\n  let output", "children.add(child); watch(child,currentStage);\n  let output");
  source = change(source, "const deadline = setTimeout", "record('watchdog-armed',{ms:30000});\nconst deadline = setTimeout");
  source = change(source, "for (const child of children) child.kill('SIGTERM');",
    "record('watchdog-fired',{members:[...children].map(c=>c.pid)}); for (const child of children) signalFrom('watchdog',child);");
  source = change(source, 'const second = launch();', "currentStage='duplicate'; const second = launch();");
  source = change(source, 'assert.deepEqual(await requestHostStop(profile),', "currentStage='foreground-stop'; assert.deepEqual(await observedStop('foreground'),");
  source = change(source, 'const replacement = launch();', "currentStage='replacement'; const replacement = launch();");
  source = change(source, "replacement.child.kill('SIGTERM');", "signalFrom('body-replacement',replacement.child);");
  source = change(source, 'background = await attachFromShortLivedLauncher();', "currentStage='background'; background = await attachFromShortLivedLauncher();");
  source = change(source, '  await stopBackground();', "  currentStage='background-stop'; await stopBackground('background-body');");
  source = change(source, '} finally {\n  clearTimeout(deadline);', `  record('body-ok');
} catch(e) { record('body-first-error', failure(e)); throw e; } finally {
  record('cleanup-begin'); clearTimeout(deadline); record('watchdog-cleared');
  try {`);
  source = change(source,"for (const child of remaining) child.kill('SIGTERM');","for (const child of remaining) signalFrom('finally',child);");
  source = change(source,'if (background || readHostEndpoint(profile)) await stopBackground();',
    "if (background || readHostEndpoint(profile)) await stopBackground('finally');");
  source = change(source,'await fs.rm(profile, { recursive: true, force: true });',
    `await fs.rm(profile, { recursive: true, force: true });
  } catch(e) { record('cleanup-error',failure(e)); throw e; } finally {
    for (const name of ['foreground','background-body','finally']) if (!calls.has(name)) record('stop-not-called',{slot:name});
    await Promise.allSettled(captures);
  }`);
  const selected = change(control,'  if (!endpoint) return { stopping: false', `  globalThis.observeLifecycleStop?.('stop-attempt',{
    target:endpoint && {pid:endpoint.pid,instance:endpoint.instanceId,port:Number(new URL(endpoint.baseUrl).port)}
  });
  if (!endpoint) return { stopping: false`);
  const tap = change(selected, '  if (!response.ok)', `  if (pathname === '/control/stop') globalThis.observeLifecycleStop?.('stop-http',{status:response.status,instance:endpoint.instanceId});
  if (!response.ok)`);
  return { driver: source, control: tap };
}

if (import.meta.main) {
  const root = path.resolve(process.argv[2]);
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.platform, 'win32');
  assert.equal(execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),baseline);
  const files = ['apps/host/scripts/lifecycle.e2e.mjs','apps/host/src/control.mjs'].map(f=>path.join(root,f));
  const [driver, control] = await Promise.all(files.map(f=>readFile(f,'utf8')));
  const observed = observedSources(driver, control);
  await writeFile(files[0], observed.driver);
  await writeFile(files[1], observed.control);
}

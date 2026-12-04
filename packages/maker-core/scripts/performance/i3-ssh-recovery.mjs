/**
 * I3 isolated SSH/Pi-manager transport fault injection.
 * Run only after building packages/maker-pi-manager/dist/pi-manager.mjs.
 * This creates its own /tmp/cindy-i3-* directory and kills only its own ssh
 * bridge. It does not use credentials in files or touch Cindy's installed daemon.
 *
 * Pass --run --host TEST_ALIAS --out NEW_DIRECTORY for an allocated target.
 */
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { tsImport } from 'tsx/esm/api';
import { dirname, resolve } from 'node:path';
import { Duplex } from 'node:stream';


const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const options = new Map();
let mode;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--preflight' || arg === '--run') {
    if (mode) throw new Error('Choose one mode');
    mode = arg === '--preflight' ? 'preflight' : 'ssh-functional';
  } else {
    if (!['--out', '--host'].includes(arg) || !args[i + 1] || options.has(arg)) throw new Error('Invalid I3 options');
    options.set(arg, args[++i]);
  }
}
if (!mode || !options.get('--out')) throw new Error('Expected --preflight|--run --out NEW_DIRECTORY');
const hostAlias = options.get('--host') ?? process.env.CINDY_PERF_SSH_HOST ?? null;
if (mode === 'ssh-functional' && !hostAlias) throw new Error('An explicitly assigned SSH host is required');
if (hostAlias !== null && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(hostAlias)) throw new Error('Invalid SSH alias');
const here = resolve(options.get('--out'));
mkdirSync(here); // Exclusive creation before any fixture write or SSH process.
const bundle = resolve(repo, 'packages/maker-pi-manager/dist/pi-manager.mjs');
const { RpcClient } = await tsImport('../../../maker-pi-manager/src/client.ts', import.meta.url);
const output = resolve(here, 'report.json');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const inputFiles = [fileURLToPath(import.meta.url), bundle, resolve(repo,'packages/maker-pi-manager/src/codec.ts'), resolve(repo,'packages/maker-pi-manager/src/protocol.ts'),
  resolve(repo, 'packages/maker-remote-ssh/src/RemoteHost.ts'),
  ...['client.ts','server.ts','session-registry.ts'].map(file => resolve(repo, 'packages/maker-pi-manager/src', file))];
const fingerprints = () => Object.fromEntries(inputFiles.map(file =>
  [file, existsSync(file) ? hash(readFileSync(file)) : null]));
const sshOptions = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10'];
const result = { startedAt: new Date().toISOString(), hostAlias, mode, passed: false, phases: [],
  identity: { controlSessionId: 'i3-isolated', appTaskId: null, traceId: null, binding: 'isolated-pi-manager-protocol' },
  sshProcessesStarted: 0, sourceBefore: fingerprints() };
const save = () => writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
const spawnSsh = (command) => { result.sshProcessesStarted++; return spawn('ssh', [...sshOptions, hostAlias, command], {
  stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
}); };
const capture = (child, timeoutMs = 15_000) => new Promise((resolveResult, reject) => {
  let stdout = '';
  let stderr = '';
  const timer = setTimeout(() => { child.kill(); reject(new Error('SSH command timeout')); }, timeoutMs);
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-300); });
  child.once('error', (error) => { clearTimeout(timer); reject(error); });
  child.once('exit', (code) => {
    clearTimeout(timer);
    if (code !== 0) reject(new Error(`SSH command failed (${code}): ${stderr}`));
    else resolveResult(stdout.trim());
  });
});
const command = (text, timeoutMs) => capture(spawnSsh(text), timeoutMs);
const stage = async (localPath, remotePath) => {
  const child = spawnSsh(`cat > ${remotePath} && chmod 600 ${remotePath}`);
  const done = capture(child, 30_000);
  createReadStream(localPath).pipe(child.stdin);
  await done;
};
const waitFor = async (probe, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('I3 condition timeout');
};
const piFixture = `import fs from 'node:fs';
let counter=0, buffer='';
process.stdin.on('data',chunk=>{
  buffer+=chunk.toString();let newline;
  while((newline=buffer.indexOf('\\n'))>=0){
    const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
    let request;try{request=JSON.parse(line)}catch{continue}
    if(request.type==='increment'){
      counter++;
      fs.appendFileSync(process.env.I3_EVENT_PATH,JSON.stringify({id:request.id,sequence:counter})+'\\n');
      setTimeout(()=>process.stdout.write(JSON.stringify({type:'response',id:request.id,success:true,data:{counter}})+'\\n'),2500);
    }else if(request.type==='get_state'){
      process.stdout.write(JSON.stringify({type:'response',id:request.id,success:true,data:{counter}})+'\\n');
    }
  }
});
`;
const supervisorFixture = `import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
const root=process.cwd(), socket=root+'/manager.sock';
const child=spawn(process.execPath,[root+'/pi-manager.mjs','daemon','--socket',socket],{cwd:root,stdio:['ignore','ignore','pipe']});
let stopped=false;
const stop=()=>{if(!stopped){stopped=true;child.kill('SIGTERM')}};
process.stdin.resume();process.stdin.on('end',stop);process.on('SIGTERM',stop);
let attempts=0;const timer=setInterval(()=>{
  if(existsSync(socket)){clearInterval(timer);console.log(JSON.stringify({ready:true,pid:child.pid}))}
  else if(++attempts>100){clearInterval(timer);console.log(JSON.stringify({ready:false}));stop()}
},100);
child.on('exit',()=>{clearInterval(timer);process.exit(stopped?0:1)});
`;
const localPi = resolve(here, 'i3-fake-pi-20261123.mjs');
const localSupervisor = resolve(here, 'i3-supervisor-20261123.mjs');
if (mode === 'preflight') {
  writeFileSync(localPi, piFixture);
  writeFileSync(localSupervisor, supervisorFixture);
  for (const fixture of [localPi, localSupervisor]) {
    const checked = spawnSync(process.execPath, ['--check', fixture], { encoding: 'utf8' });
    if (checked.status !== 0) throw new Error(`${fixture}: ${checked.stderr}`);
  }
  result.passed = true;
  result.sourceAfter = fingerprints();
  result.localFixtureSyntaxChecks = 2;
  save();
  process.stdout.write(JSON.stringify({ mode, passed: true, output, sshProcessesStarted: 0 }) + String.fromCharCode(10));
  process.exit(0);
}

let root;
let supervisor;
const bridges = [];
const clients = [];
const phase = (name, value) => { result.phases.push({ name, ...value }); save(); };
async function managerClient() {
  const child = spawnSsh(`node ${root}/pi-manager.mjs bridge --socket ${root}/manager.sock`);
  bridges.push(child);
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const client = new RpcClient(stream, { requestTimeoutMs: 8_000 });
  clients.push(client);
  await client.hello();
  return client;
}
function piBridge(sockPath) {
  const child = spawnSsh(`node ${root}/pi-manager.mjs bridge --socket ${sockPath}`);
  bridges.push(child);
  let buffer = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let message; try { message = JSON.parse(line); } catch { continue; }
      const entry = pending.get(message.id);
      if (entry) { pending.delete(message.id); entry.resolve(message); }
    }
  });
  const request = (id, type, timeoutMs = 8_000) => new Promise((resolveRequest, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Pi response timeout: ${id}`)); }, timeoutMs);
    pending.set(id, {
      resolve: (message) => { clearTimeout(timer); resolveRequest(message); },
    });
    child.stdin.write(`${JSON.stringify({ id, type })}\n`);
  });
  return { child, request };
}

try {
  if (!existsSync(bundle)) throw new Error(`Build Pi manager bundle first: ${bundle}`);
  root = await command('mktemp -d /tmp/cindy-i3-XXXXXXXX');
  if (!/^\/tmp\/cindy-i3-[A-Za-z0-9]+$/.test(root)) throw new Error('Unexpected isolated remote path');
  result.remoteDirectory = root;
  save();
  writeFileSync(localPi, piFixture);
  writeFileSync(localSupervisor, supervisorFixture);
  await stage(bundle, `${root}/pi-manager.mjs`);
  await stage(localPi, `${root}/fake-pi.mjs`);
  await stage(localSupervisor, `${root}/supervisor.mjs`);
  supervisor = spawnSsh(`cd ${root} && node supervisor.mjs`);
  const supervisorReady = await new Promise((resolveReady, reject) => {
    let text = '';
    const timer = setTimeout(() => reject(new Error('Manager did not start')), 12_000);
    supervisor.stdout.on('data', (chunk) => {
      text += chunk.toString();
      const newline = text.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      try { resolveReady(JSON.parse(text.slice(0, newline))); } catch (error) { reject(error); }
    });
    supervisor.once('error', reject);
  });
  if (supervisorReady.ready !== true) throw new Error('Manager startup failed');
  phase('manager_ready', { managerPid: supervisorReady.pid });

  const manager = await managerClient();
  const params = {
    sessionId: 'i3-isolated', cmd: `cd ${root} && exec node fake-pi.mjs`,
    env: { I3_EVENT_PATH: `${root}/events.jsonl` }, envHash: 'i3-fixed-v1', restart: false,
  };
  const ensured = await manager.request('pi/ensure', params);
  const before = (await manager.request('pi/list', {})).sessions.find((s) => s.sessionId === params.sessionId);
  if (!before?.pid || ensured.isReattach) throw new Error('Fresh Pi fixture not established');
  phase('session_created', { sessionId: params.sessionId, piPid: before.pid, isReattach: ensured.isReattach });

  const first = piBridge(ensured.sockPath);
  const firstPending = first.request('inflight-1', 'increment').then(
    (response) => ({ received: true, response }),
    (error) => ({ received: false, error: error.message }),
  );
  await waitFor(async () => {
    try { return (await command(`cat ${root}/events.jsonl`)).includes('inflight-1'); }
    catch { return false; }
  });
  const disconnectAt = performance.now();
  first.child.kill();
  await Promise.race([once(first.child, 'exit'), new Promise((_, reject) => setTimeout(() => reject(new Error('Bridge did not exit')), 5_000))]);
  phase('transport_dropped_after_execution', { firstBridgeExited: true });
  await new Promise((r) => setTimeout(r, 2_750));
  const second = piBridge(ensured.sockPath);
  const state = await second.request('state-after-reconnect', 'get_state');
  const after = (await manager.request('pi/list', {})).sessions.find((s) => s.sessionId === params.sessionId);
  if (after?.pid !== before.pid || state.data?.counter !== 1) throw new Error('Recovered Pi state or PID changed');
  phase('reattached_state', { sessionId: params.sessionId, piPid: after.pid, counter: state.data.counter, reconnectElapsedMs: performance.now() - disconnectAt });
  const settled = await second.request('after-reconnect-2', 'increment');
  if (settled.data?.counter !== 2) throw new Error('Post-reconnect request failed');
  const rawEvents = await command(`cat ${root}/events.jsonl`);
  writeFileSync(resolve(here, 'remote-events.jsonl'), rawEvents);
  result.eventLedgerSha256 = hash(Buffer.from(rawEvents));
  const events = rawEvents.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  if (events.length !== 2 || events[0].id !== 'inflight-1' || events[1].id !== 'after-reconnect-2') {
    throw new Error('Unexpected executed-request ledger');
  }
  const pendingOutcome = await Promise.race([
    firstPending, new Promise((resolvePending) => setTimeout(() => resolvePending({ received: false, reason: 'old_bridge_timeout' }), 6_000)),
  ]);
  phase('request_reconciliation', {
    firstResponseReceived: pendingOutcome.received,
    executedIds: events.map((event) => event.id),
    postReconnectCounter: settled.data.counter,
    note: 'Old response can be lost after execution; no implicit replay or completion claim.',
  });
  await manager.request('pi/kill', { sessionId: params.sessionId });
  const final = (await manager.request('pi/list', {})).sessions.filter((s) => s.sessionId === params.sessionId);
  if (final.length) throw new Error('Pi fixture survived cleanup');
  phase('session_cleanup', { remainingSessions: final.length });
  result.passed = true;
} catch (error) {
  result.failure = String(error?.message ?? error).slice(0, 500);
  process.exitCode = 1;
} finally {
  for (const client of clients) client.dispose();
  for (const bridge of bridges) { try { bridge.kill(); } catch { /* already exited */ } }
  if (supervisor) {
    supervisor.stdin.end();
    await Promise.race([once(supervisor, 'exit').catch(() => undefined), new Promise((r) => setTimeout(r, 4_000))]);
    if (supervisor.exitCode === null) supervisor.kill();
  }
  if (/^\/tmp\/cindy-i3-[A-Za-z0-9]+$/.test(root)) {
    try {
      // Remove only this allocation's named fixture files and empty directories.
      await command(`cd ${root} && rm -f -- events.jsonl fake-pi.mjs pi-manager.mjs supervisor.mjs && for d in socks env; do if test -d "$d"; then rmdir -- "$d" || exit 1; fi; done && cd / && rmdir -- ${root}`);
      result.remoteDirectoryRemoved=true;
    } catch {
      result.remoteDirectoryRemoved=false;
      result.passed=false;process.exitCode=1;
      result.failure??='Owned remote directory cleanup incomplete';
    }
  }
  result.sourceAfter = fingerprints();
  if (JSON.stringify(result.sourceBefore) !== JSON.stringify(result.sourceAfter)) result.passed = false;
  result.injectedWaitMs = 2750;
  result.finishedAt = new Date().toISOString();
  save();
  process.stdout.write(`${JSON.stringify({ passed: result.passed, failure: result.failure, output })}\n`);
}

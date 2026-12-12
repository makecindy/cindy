import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { observedSources } from './host-package-lifecycle-diagnosis.ts';

const root = path.resolve(process.argv[2]);
const { driver, control } = observedSources(await readFile(path.join(root, 'apps/host/scripts/lifecycle.e2e.mjs'), 'utf8'),
  await readFile(path.join(root, 'apps/host/src/control.mjs'), 'utf8'));
const scratch = await mkdtemp(path.join(os.tmpdir(), 'stop diagnosis '));
try {
  const socket = createServer();
  await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = (socket.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => socket.close(e => e ? reject(e) : resolve()));
  const audit = path.join(scratch, 'trace.jsonl');
  const entry = path.join(scratch, 'observed.mjs');
  const stderr = spawnSync(process.execPath, ['-e', "process.stderr.write('SYNTHETIC_PRIVATE_STDERR')"], { encoding: 'utf8' }).stderr;
  const switched = control.replace('function requestHostStop(profile) {', `function requestHostStop(profile) {
    const file=path.join(profile,'host-endpoint.json');
    const prior=readHostEndpoint(profile); if(prior.instanceId!=='synthetic-old') throw new Error('Missing initial endpoint');
    fs.writeFileSync(file,JSON.stringify({...prior,pid:2,instanceId:'synthetic-new'}));`);
  await writeFile(path.join(scratch, 'control.mjs'), switched.replace("signal: AbortSignal.timeout(5_000),\n  });", `signal: AbortSignal.timeout(5_000),
  }).catch(e => { e.message=${JSON.stringify(stderr + '-cleanup')}; throw e; });`));
  await writeFile(entry, driver.replace("from '../src/control.mjs'", "from './control.mjs'")
    .replace('const first = launch();', `await fs.writeFile(path.join(profile,'host-endpoint.json'),JSON.stringify({
      instanceId:'synthetic-old',pid:process.pid,baseUrl:'http://127.0.0.1:${port}'}));
    await fs.writeFile(path.join(profile,'host-api-token'),'synthetic');
    assert.fail(${JSON.stringify(stderr + '-body')});
    const first = launch();`));
  const result = spawnSync(process.execPath, [entry], { encoding: 'utf8', timeout: 25_000,
    env: { ...process.env, HOME: scratch, USERPROFILE: scratch, TMP: scratch, TEMP: scratch, TMPDIR: scratch, LIFECYCLE_DIAG: audit } });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  for (const stage of ['body','cleanup']) assert.ok(result.stderr.includes(stderr + '-' + stage));
  const published = await readFile(audit, 'utf8');
  assert.ok(!published.includes(stderr), 'Subprocess stderr reached published evidence');
  const events = published.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.find(e => e.kind === 'body-first-error')?.category, 'assertion');
  assert.equal(events.find(e => e.kind === 'cleanup-error')?.cause, 'ECONNREFUSED');
  assert.equal(events.filter(e => e.kind === 'stop-attempt').length, 1);
  assert.deepEqual(events.find(e => e.kind === 'stop-attempt').target, { pid: 2, instance: 'synthetic-new', port });
  assert.deepEqual(events.filter(e => e.kind === 'stop-not-called').map(e => e.slot), ['foreground','background-body']);
  assert.ok(events.find(e => e.kind === 'stop-error' && e.slot === 'finally'));
  assert.ok(events.find(e => e.kind === 'watchdog-armed' && e.ms === 30000));
} finally { await rm(scratch, { recursive: true, force: true }); }

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { captureReporterKey, createTrafficHourStore, type CaptureReporter } from '../../../../desktop/src/main/device-link/linkTrafficHourStoreCore.js';
import { bindCaptureReports } from '../../../../desktop/src/main/host-window-adapters/m10CaptureReports.js';
import { bindCaptureTrafficSettlement } from './captureTrafficSettlement.js';

type IpcMainInvokeEvent = Parameters<typeof bindCaptureReports>[0];

async function fixture(t: TestContext) {
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'm10-traffic-')));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  let identity: CaptureReporter = { owner: 'A', ownerGeneration: 1, reporter: 'capture', generation: 1, stream: 'session', transport: 'direct-link' };
  let held = true;
  const lease = { profile, assertCurrent() { if (!held) throw new Error('hold'); } };
  const log = { warn() {} };
  const endpoint = () => bindCaptureTrafficSettlement(profile, () => identity, lease, log);
  const directory = ownerScopedPath(profile, 'A', 'device-link', 'traffic-v1');
  const store = createTrafficHourStore(directory, log);
  return { profile, directory, store, endpoint, lease, current: () => identity,
    change(value: Partial<CaptureReporter>) { identity = { ...identity, ...value }; }, revoke() { held = false; } };
}

function frame(id: CaptureReporter, time: number, sequence: number, sent: number) {
  return { source: captureReporterKey(id), time, sequence, sent, received: sent * 2 };
}

test('settles the captured hour on disk across out-of-order reports, replay and separate transports', async t => {
  const f = await fixture(t);
  const first = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
  let clock = first - 1;
  const event = { sender: { isDestroyed: () => false, mainFrame: {} } } as IpcMainInvokeEvent;
  Object.assign(event, { senderFrame: event.sender.mainFrame });
  const direct = { assertSender(e: IpcMainInvokeEvent) { assert.equal(e, event); }, retiringSender: () => false };
  const files = { assertSender() { throw new Error('wrong window'); }, retiringSender: () => false };
  for (const transport of ['direct-link', 'agent-net-rtc'] as const) {
    f.change({ transport });
    const host = f.endpoint();
    const frames: Parameters<typeof host.report>[0][] = [];
    const link = { identity: host.identity, async report(sample: typeof frames[number]) { frames.push(sample); } };
    clock = first - 1;
    const capture = bindCaptureReports(event, { direct, files }, () => link, () => clock);
    await capture.sample(event, transport, 7, 11);
    clock += 1;
    await capture.sample(event, transport, 10, 13);
    await capture.sample(event, transport, 19, 17);
    for (const i of [2, 0, 1, 2]) await host.report(frames[i]);
  }
  const rows = (await f.store.read()).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(rows, [[Math.floor((first - 1) / 15000), 7, 11, 7, 11], [first / 15000, 12, 6, 12, 6]]);
});

test('rejects a stale connection, file stream or account even for the last sample', async t => {
  const f = await fixture(t);
  f.change({ transport: 'file-peer' });
  const host = f.endpoint(), sample = frame(host.identity, Date.now(), 1, 13);
  for (const change of [{ generation: 2 }, { stream: 'other file' }, { owner: 'B' }, { ownerGeneration: 2 }, { transport: 'direct-link' as const }]) {
    f.change({ ...host.identity, ...change });
    await assert.rejects(host.report(sample), /reporter changed/);
  }
  assert.deepEqual(await fs.readdir(f.profile), []);
  f.change(host.identity);
  await assert.rejects(host.report({ ...sample, source: sample.source + 'other' }), /Wrong capture source/);
  const sender = { mainFrame: {}, isDestroyed: () => false };
  const event = { sender, senderFrame: sender.mainFrame } as unknown as IpcMainInvokeEvent;
  const files = { assertSender(e: IpcMainInvokeEvent) { assert.equal(e.sender, sender); }, retiringSender: () => true };
  const direct = { assertSender() { throw new Error('wrong window'); }, retiringSender: () => false };
  const capture = bindCaptureReports(event, { direct, files }, () => host);
  await capture.sample(event, 'file-peer', 13, 26);
  const final = capture.takeFinal(event.sender);
  f.change({ owner: 'B', ownerGeneration: 2 });
  await assert.rejects(final(40, 80), /reporter changed/);
  assert.deepEqual((await f.store.read()).map(row => row.slice(1)), [[13, 26, 0, 0]]);
  await assert.rejects(fs.access(ownerScopedPath(f.profile, 'B')), { code: 'ENOENT' });
});

test('revocation at journal publication writes no bucket, a hold after publication preserves the receipt', async t => {
  const f = await fixture(t);
  const host = f.endpoint(), sample = frame(host.identity, Date.now(), 1, 7);
  const write = fs.writeFile.bind(fs);
  const hook = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    await write(...args);
    if (String(args[0]).includes('.pending.')) f.revoke();
  });
  await assert.rejects(host.report(sample), /hold/);
  assert.deepEqual(await fs.readdir(f.directory), []);
  hook.mock.restore();
  const g = await fixture(t), next = g.endpoint();
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    await rename(...args);
    if (String(args[1]).endsWith('.pending')) g.revoke();
  });
  await next.report(frame(next.identity, sample.time, 1, 7));
  assert.deepEqual((await g.store.read()).map(row => row.slice(1)), [[7, 14, 0, 0]]);
});

test('recovers a committed sample after a failed checkpoint and merges a Desktop meter delta exactly once', async t => {
  const f = await fixture(t), host = f.endpoint(), sample = frame(host.identity, Date.now(), 1, 20);
  const rename = fs.rename.bind(fs);
  const fault = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    if (String(args[1]).endsWith('.cursors')) throw new Error('interrupted');
    await rename(...args);
  });
  await assert.rejects(host.report(sample), /interrupted/);
  fault.mock.restore();
  const tick = Math.floor(sample.time / 15_000);
  assert.deepEqual(await f.store.read(), [[tick, 20, 40, 0, 0]]);
  await f.store.mergeHour(Math.floor(tick / 240), [[tick, 1, 1, 0, 0]]);
  await f.endpoint().report(sample);
  assert.deepEqual(await f.store.read(), [[tick, 21, 41, 0, 0]]);
  assert.ok(!(await fs.readdir(f.directory)).some(name => name.endsWith('.pending')));
});

test('two OS processes replaying the same owner and reporter share one committed hour', async t => {
  const f = await fixture(t), id = f.current(), sample = frame(id, Date.now(), 1, 29);
  const module = new URL('./captureTrafficSettlement.ts', import.meta.url).href;
  const lock = path.join(f.directory, Math.floor(sample.time / 3_600_000) % 25 + '.json.lock');
  const code = `import fs from 'node:fs/promises';
    import {bindCaptureTrafficSettlement} from ${JSON.stringify(module)};
    let waiting = false;
    const [profile,id,sample,lock] = JSON.parse(process.argv[1]);
    const open = fs.open.bind(fs);
    fs.open = async function(file, ...args) {
      try { return await open(file,...args); } catch (error) {
        if (!waiting && file === lock && error.code === 'EEXIST') { waiting = true; process.send('waiting'); }
        throw error;
      }
    };
    const port = bindCaptureTrafficSettlement(profile,()=>id,{profile,assertCurrent(){}},{warn(){}});
    await port.report(sample);`;
  await fs.mkdir(f.directory, { recursive: true });
  const jobs: Promise<unknown>[] = [];
  try {
    await withCrossProcessLock(lock, { label: 'test-hour' }, async status => {
      assert.ok(status.held);
      await Promise.all([1, 2].map(() => {
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code,
          JSON.stringify([f.profile, id, sample, lock])], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], timeout: 15_000 });
        let errors = '';
        child.stderr!.on('data', data => { errors += data; });
        const done = once(child, 'close').then(([status]) => assert.equal(status, 0, errors));
        jobs.push(done);
        return Promise.race([once(child, 'message').then(([message]) => assert.equal(message, 'waiting')),
          done.then(() => { throw new Error('child bypassed bucket lock'); })]);
      }));
      assert.deepEqual(await fs.readdir(f.directory), [path.basename(lock)]);
    });
  } finally { await Promise.all(jobs); }
  const [row] = await f.store.read();
  assert.deepEqual(row, [Math.floor(sample.time / 15_000), 29, 58, 0, 0]);
});

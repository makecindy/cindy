import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CLOUD_GUEST_BACKOFF_MS,
  CLOUD_GUEST_CHECK_MS,
  CLOUD_GUEST_DEADLINE_GRACE_MS,
  CLOUD_GUEST_OUTPUT_LIMIT,
  CLOUD_GUEST_RETRY_MS,
  cloudGuestUnitReport,
  createCloudGuestCommands,
  readCloudGuestTake,
  type CloudGuestReport,
} from './cloud-guest-commands.ts';

const ID = '0f4c3a5e-8d61-4c2b-9a77-2f0d8c1e6b11';
const UNIT = `cindy-host-command-${ID}.service`;
const RESULT = 'CINDY_HOST_UPDATE_RESULT {"result":"updated","from":"0.1.168","to":"0.1.200"}';

class StatusError extends Error {
  constructor(readonly statusCode: number, readonly retryAt?: number) { super(`status ${statusCode}`); }
}

async function machine(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloud guest '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'state', 'commands');
  const cgroupRoot = path.join(root, 'cgroup');
  const calls: string[][] = [];
  const reports: { id: string; report: CloudGuestReport }[] = [];
  const takes: unknown[] = [];
  const timers: { run: () => void; ms: number }[] = [];
  const state = {
    now: 1_000_000,
    ready: true,
    unit: 'ActiveState=active\nSubState=running\nLoadState=loaded\nResult=success\nExecMainStatus=0\n',
    showCode: 0 as number | null,
    startCode: 0 as number | null,
    takeError: null as Error | null,
    reportError: null as Error | null,
  };
  const populated = async (value: 0 | 1) => {
    await mkdir(path.join(cgroupRoot, UNIT), { recursive: true });
    await writeFile(path.join(cgroupRoot, UNIT, 'cgroup.events'), `populated ${value}\nfrozen 0\n`);
  };
  const commands = createCloudGuestCommands({
    dir,
    cgroupRoot,
    ready: () => state.ready,
    now: () => state.now,
    async take() {
      if (state.takeError) throw state.takeError;
      return takes.shift() ?? { command: null, pollSeconds: 60 };
    },
    async report(id, report) {
      if (state.reportError) throw state.reportError;
      reports.push({ id, report });
      return { recorded: true };
    },
    async run(file, args) {
      calls.push([file, ...args]);
      if (args.includes('show')) return { code: state.showCode, stdout: state.unit };
      if (args.includes('/usr/bin/systemd-run')) return { code: state.startCode, stdout: '' };
      return { code: 0, stdout: '' };
    },
    schedule(run, ms) {
      const timer = { run, ms };
      timers.push(timer);
      return () => { timers.splice(timers.indexOf(timer), 1); };
    },
    log: { info() {}, warn() {} },
  });
  const next = async () => {
    const timer = timers.shift();
    assert.ok(timer, 'a tick is scheduled');
    timer.run();
    const deadline = Date.now() + 10_000;
    while (timers.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
    return timers[0]?.ms;
  };
  return { dir, cgroupRoot, calls, reports, takes, timers, state, populated, commands, next };
}

const update = { id: ID, name: 'cindy-host-update', script: '#!/bin/sh\necho hi\n', timeoutSeconds: 10800 };

test('takes the updater once, runs it as root outside the Host, and reports how it ended after the restart', async t => {
  const m = await machine(t);
  m.commands.start();
  m.takes.push({ command: update, pollSeconds: 60 });
  assert.equal(await m.next(), CLOUD_GUEST_CHECK_MS);
  const started = m.calls.find(call => call.includes('/usr/bin/systemd-run'))!;
  assert.deepEqual(started.slice(0, 2), ['/usr/bin/sudo', '-n']);
  assert.ok(started.includes(`--unit=${UNIT}`));
  assert.ok(started.includes('--remain-after-exit'));
  assert.ok(started.includes('--property=RuntimeMaxSec=10800'));
  assert.ok(started.includes(`--property=StandardOutput=append:${path.join(m.dir, `${ID}.log`)}`));
  assert.deepEqual(started.slice(-2), ['/bin/sh', path.join(m.dir, `${ID}.sh`)]);
  assert.equal(await readFile(path.join(m.dir, `${ID}.sh`), 'utf8'), update.script);
  assert.deepEqual(JSON.parse(await readFile(path.join(m.dir, `${ID}.json`), 'utf8')),
    { id: ID, name: 'cindy-host-update', startedAt: 1_000_000, timeoutSeconds: 10800 });

  await m.populated(1);
  m.calls.length = 0;
  assert.equal(await m.next(), CLOUD_GUEST_CHECK_MS);
  assert.equal(m.calls.length, 0, 'nothing is spawned in the Host while the updater may be checking that the Host is idle');
  assert.equal(m.reports.length, 0);

  await writeFile(path.join(m.dir, `${ID}.log`), 'x'.repeat(CLOUD_GUEST_OUTPUT_LIMIT) + '\n' + RESULT + '\n');
  await m.populated(0);
  m.state.unit = 'LoadState=loaded\nActiveState=active\nSubState=exited\nResult=success\nExecMainStatus=0\n';
  assert.equal(await m.next(), CLOUD_GUEST_RETRY_MS);
  assert.equal(m.reports.length, 1);
  assert.equal(m.reports[0]!.id, ID);
  assert.equal(m.reports[0]!.report.status, 'SUCCESS');
  assert.equal(m.reports[0]!.report.exitCode, 0);
  assert.equal(m.reports[0]!.report.output.length, CLOUD_GUEST_OUTPUT_LIMIT);
  assert.ok(m.reports[0]!.report.output.endsWith(RESULT + '\n'));
  assert.ok(m.calls.some(call => call.join(' ') === `/usr/bin/sudo -n /usr/bin/systemctl stop ${UNIT}`));
  assert.ok(m.calls.some(call => call.join(' ') === `/usr/bin/sudo -n /usr/bin/systemctl reset-failed ${UNIT}`));
  assert.deepEqual(await readdir(m.dir), []);

  assert.equal(await m.next(), 60_000);
  assert.equal(m.reports.length, 1);
});

test('a restarted Host reports a run its predecessor started, and keeps it until the report is accepted', async t => {
  const m = await machine(t);
  await mkdir(m.dir, { recursive: true });
  await writeFile(path.join(m.dir, `${ID}.json`), JSON.stringify({ id: ID, name: 'cindy-host-update', startedAt: 999_000, timeoutSeconds: 10800 }));
  await writeFile(path.join(m.dir, `${ID}.log`), `${RESULT}\n`);
  m.state.unit = 'LoadState=loaded\nActiveState=failed\nSubState=failed\nResult=exit-code\nExecMainStatus=4\n';
  m.state.reportError = new StatusError(503);
  m.commands.start();
  assert.equal(await m.next(), CLOUD_GUEST_CHECK_MS);
  assert.ok(await readFile(path.join(m.dir, `${ID}.json`), 'utf8'));

  m.state.reportError = null;
  assert.equal(await m.next(), CLOUD_GUEST_RETRY_MS);
  assert.deepEqual(m.reports, [{ id: ID, report: { status: 'FAILED', exitCode: 4, output: `${RESULT}\n` } }]);
  assert.deepEqual(await readdir(m.dir), []);
});

test('reports a run whose unit is gone or ran out of time, and gives up on one past its deadline', async t => {
  const m = await machine(t);
  await mkdir(m.dir, { recursive: true });
  await writeFile(path.join(m.dir, `${ID}.json`), JSON.stringify({ id: ID, name: 'cindy-host-update', startedAt: 1_000_000, timeoutSeconds: 60 }));
  await m.populated(1);
  m.state.now = 1_000_000 + 60_000 + CLOUD_GUEST_DEADLINE_GRACE_MS + 1;
  m.state.unit = 'LoadState=loaded\nActiveState=active\nSubState=running\n';
  m.commands.start();
  assert.equal(await m.next(), CLOUD_GUEST_RETRY_MS);
  assert.deepEqual(m.reports, [{ id: ID, report: { status: 'TIMEOUT', exitCode: null, output: '' } }]);

  assert.deepEqual(cloudGuestUnitReport('LoadState=not-found\nActiveState=inactive\nResult=success\n', RESULT),
    { status: 'FAILED', exitCode: null, output: RESULT });
  assert.deepEqual(cloudGuestUnitReport('LoadState=loaded\nActiveState=failed\nResult=timeout\nExecMainStatus=0\n', ''),
    { status: 'TIMEOUT', exitCode: null, output: '' });
  assert.deepEqual(cloudGuestUnitReport('LoadState=loaded\nActiveState=failed\nResult=signal\nExecMainStatus=9\n', ''),
    { status: 'FAILED', exitCode: null, output: '' });
  assert.deepEqual(cloudGuestUnitReport('LoadState=loaded\nActiveState=inactive\nResult=success\n', ''),
    { status: 'FAILED', exitCode: null, output: '' });
  assert.equal(cloudGuestUnitReport('LoadState=loaded\nActiveState=activating\n', ''), null);
  assert.equal(cloudGuestUnitReport('LoadState=loaded\nActiveState=active\nSubState=running\n', ''), null);
  assert.equal(cloudGuestUnitReport('', ''), null);
});

test('refuses a command it does not know or cannot start, so the update ends at once instead of waiting', async t => {
  const m = await machine(t);
  m.commands.start();
  m.takes.push({ command: { ...update, name: 'rm-everything' }, pollSeconds: 60 });
  await m.next();
  assert.deepEqual(m.reports, [{ id: ID, report: { status: 'FAILED', exitCode: null, output: '' } }]);
  assert.equal(m.calls.some(call => call.includes('/usr/bin/systemd-run')), false);

  m.reports.length = 0;
  m.state.startCode = 1;
  m.takes.push({ command: update, pollSeconds: 60 });
  await m.next();
  assert.deepEqual(m.reports, [{ id: ID, report: { status: 'FAILED', exitCode: null, output: '' } }]);
  assert.deepEqual(await readdir(m.dir), []);

  assert.equal(readCloudGuestTake({ command: { ...update, id: '../x' }, pollSeconds: 60 }), null);
  assert.equal(readCloudGuestTake({ command: null, pollSeconds: 'soon' }), null);
});

test('waits while signed out, backs off when refused, and stops asking where the supplier runs commands itself', async t => {
  const m = await machine(t);
  m.state.ready = false;
  m.commands.start();
  m.commands.start();
  assert.equal(m.timers.length, 1);
  assert.equal(await m.next(), CLOUD_GUEST_RETRY_MS);
  m.state.ready = true;
  m.state.takeError = new StatusError(403);
  assert.equal(await m.next(), CLOUD_GUEST_BACKOFF_MS);
  m.state.takeError = new StatusError(429, 1_000_000 + 5_000);
  assert.equal(await m.next(), 5_000);
  m.state.takeError = null;
  m.takes.push({ command: null, pollSeconds: 5 });
  assert.equal(await m.next(), 30_000);
  m.takes.push({ command: null, pollSeconds: null });
  const last = m.timers.shift()!;
  last.run();
  const deadline = Date.now() + 10_000;
  while (m.takes.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(m.takes.length, 0, 'the last answer was read');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(m.timers.length, 0);
  m.commands.start();
  assert.equal(m.timers.length, 0);
});

test('stops polling when the Host shuts down', async t => {
  const m = await machine(t);
  m.commands.start();
  m.commands.stop();
  assert.equal(m.timers.length, 0);
});

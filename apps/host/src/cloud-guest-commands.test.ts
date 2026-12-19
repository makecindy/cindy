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
  createCloudGuestCommandController,
  createCloudGuestCommands,
  matchesCloudGuestToken,
  readCloudGuestTake,
  type CloudGuestIdentity,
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
  await new Promise(resolve => setImmediate(resolve));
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

function jwtWithPayload(payload: unknown): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('matchesCloudGuestToken verifies enrolled org membership and fails closed on malformed tokens', () => {
  const guest: CloudGuestIdentity = { membershipId: 'mem-1', organizationId: 'org-1' };
  assert.equal(matchesCloudGuestToken(jwtWithPayload({ sub: 'mem-1', ctx: 'org', org: 'org-1' }), guest), true);
  assert.equal(matchesCloudGuestToken(jwtWithPayload({ sub: 'mem-2', ctx: 'org', org: 'org-1' }), guest), false);
  assert.equal(matchesCloudGuestToken(jwtWithPayload({ sub: 'mem-1', ctx: 'org', org: 'org-2' }), guest), false);
  assert.equal(matchesCloudGuestToken(jwtWithPayload({ sub: 'mem-1', ctx: 'personal', org: 'org-1' }), guest), false);
  assert.equal(matchesCloudGuestToken(jwtWithPayload({ sub: 'mem-1', org: 'org-1' }), guest), false);
  assert.equal(matchesCloudGuestToken(jwtWithPayload('not-json'), guest), false);
  assert.equal(matchesCloudGuestToken(jwtWithPayload([1, 2, 3]), guest), false);
  assert.equal(matchesCloudGuestToken(jwtWithPayload(null), guest), false);
  assert.equal(matchesCloudGuestToken('not-a-jwt', guest), false);
  assert.equal(matchesCloudGuestToken('a..c', guest), false);
  assert.equal(matchesCloudGuestToken(null, guest), false);
  assert.equal(matchesCloudGuestToken(undefined, guest), false);
  assert.equal(matchesCloudGuestToken(jwtWithPayload({ sub: 'mem-1', ctx: 'org', org: 'org-1' }), { membershipId: '', organizationId: 'org-1' }), false);
});

async function waitForTimer(timers: { run: () => void; ms: number }[]): Promise<number | undefined> {
  const deadline = Date.now() + 10_000;
  while (timers.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(timers.length > 0, 'expected timer to be scheduled');
  return timers[0]?.ms;
}

test('preserves pending receipts and skips polling when account readiness drops mid-flight', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloud guest switch '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'commands');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${ID}.json`), JSON.stringify({ id: ID, name: 'cindy-host-update', startedAt: 999_000, timeoutSeconds: 10800 }));
  await writeFile(path.join(dir, `${ID}.log`), `${RESULT}\n`);

  let ready = true;
  let takeCalls = 0;
  const reports: { id: string; report: CloudGuestReport }[] = [];
  const timers: { run: () => void; ms: number }[] = [];
  let reportEntered: ReturnType<typeof deferred<void>> | null = null;
  let reportGate: ReturnType<typeof deferred<void>> | null = null;
  let showEntered: ReturnType<typeof deferred<void>> | null = null;
  let showGate: ReturnType<typeof deferred<void>> | null = null;

  const commands = createCloudGuestCommands({
    dir,
    cgroupRoot: path.join(root, 'cgroup'),
    ready: () => ready,
    now: () => 1_000_000,
    async take() {
      takeCalls += 1;
      return { command: null, pollSeconds: 60 };
    },
    async report(id, report) {
      if (reportGate) {
        reportEntered?.resolve();
        await reportGate.promise;
        throw new StatusError(403);
      }
      reports.push({ id, report });
      return { recorded: true };
    },
    async run(_file, args) {
      if (args.includes('show')) {
        if (showGate) {
          showEntered?.resolve();
          await showGate.promise;
        }
        return { code: 0, stdout: 'LoadState=loaded\nActiveState=active\nSubState=exited\nResult=success\nExecMainStatus=0\n' };
      }
      return { code: 0, stdout: '' };
    },
    schedule(run, ms) {
      const timer = { run, ms };
      timers.push(timer);
      return () => { timers.splice(timers.indexOf(timer), 1); };
    },
    log: { info() {}, warn() {} },
  });

  showEntered = deferred<void>();
  showGate = deferred<void>();
  commands.start();
  timers.shift()!.run();
  await showEntered.promise;
  ready = false;
  showGate.resolve();
  showGate = null;
  showEntered = null;
  assert.equal(await waitForTimer(timers), CLOUD_GUEST_RETRY_MS);
  assert.equal(reports.length, 0);
  assert.equal(takeCalls, 0);
  assert.ok(await readFile(path.join(dir, `${ID}.json`), 'utf8'));

  ready = true;
  reportEntered = deferred<void>();
  reportGate = deferred<void>();
  timers.shift()!.run();
  await reportEntered.promise;
  ready = false;
  reportGate.resolve();
  reportGate = null;
  reportEntered = null;
  assert.equal(await waitForTimer(timers), CLOUD_GUEST_RETRY_MS);
  assert.ok(await readFile(path.join(dir, `${ID}.json`), 'utf8'));

  ready = true;
  reportEntered = deferred<void>();
  reportGate = deferred<void>();
  timers.shift()!.run();
  await reportEntered.promise;
  commands.stop();
  commands.start();
  reportGate.resolve();
  reportGate = null;
  reportEntered = null;
  assert.equal(await waitForTimer(timers), 0);
  assert.ok(await readFile(path.join(dir, `${ID}.json`), 'utf8'));

  timers.shift()!.run();
  assert.equal(await waitForTimer(timers), CLOUD_GUEST_RETRY_MS);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.id, ID);
  assert.deepEqual(await readdir(dir), []);
});

test('does not latch finished, launch, or apply 30m backoff when readiness drops or generation changes during take', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cloud guest take '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'commands');
  let ready = true;
  let runCalls = 0;
  const timers: { run: () => void; ms: number }[] = [];
  let takeEntered = deferred<void>();
  let takeGate = deferred<unknown>();

  const commands = createCloudGuestCommands({
    dir,
    cgroupRoot: path.join(root, 'cgroup'),
    ready: () => ready,
    now: () => 1_000_000,
    take: () => {
      takeEntered.resolve();
      return takeGate.promise;
    },
    report: async () => ({ recorded: true }),
    run: async () => {
      runCalls += 1;
      return { code: 0, stdout: '' };
    },
    schedule(run, ms) {
      const timer = { run, ms };
      timers.push(timer);
      return () => { timers.splice(timers.indexOf(timer), 1); };
    },
    log: { info() {}, warn() {} },
  });

  commands.start();
  timers.shift()!.run();
  await takeEntered.promise;
  ready = false;
  takeGate.resolve({ command: null, pollSeconds: null });
  assert.equal(await waitForTimer(timers), CLOUD_GUEST_RETRY_MS);

  ready = true;
  takeEntered = deferred<void>();
  takeGate = deferred<unknown>();
  timers.shift()!.run();
  await takeEntered.promise;
  commands.stop();
  commands.start();
  takeGate.resolve({ command: null, pollSeconds: null });
  assert.equal(await waitForTimer(timers), 0);

  ready = true;
  takeEntered = deferred<void>();
  takeGate = deferred<unknown>();
  timers.shift()!.run();
  await takeEntered.promise;
  ready = false;
  takeGate.resolve({ command: update, pollSeconds: 60 });
  assert.equal(await waitForTimer(timers), CLOUD_GUEST_RETRY_MS);
  assert.equal(runCalls, 0);

  ready = true;
  takeEntered = deferred<void>();
  takeGate = deferred<unknown>();
  timers.shift()!.run();
  await takeEntered.promise;
  ready = false;
  takeGate.reject(new StatusError(403));
  assert.equal(await waitForTimer(timers), CLOUD_GUEST_RETRY_MS);

  ready = true;
  takeEntered = deferred<void>();
  takeGate = deferred<unknown>();
  timers.shift()!.run();
  await takeEntered.promise;
  commands.stop();
  commands.start();
  takeGate.reject(new StatusError(403));
  assert.equal(await waitForTimer(timers), 0);
});

test('persists terminal failure for failed systemd-run and retries without relying on systemctl show', async t => {
  const m = await machine(t);
  m.state.startCode = 1;
  m.state.showCode = 1;
  m.state.reportError = new StatusError(503);
  m.takes.push({ command: update, pollSeconds: 60 });
  m.commands.start();
  assert.equal(await m.next(), CLOUD_GUEST_CHECK_MS);
  const saved = JSON.parse(await readFile(path.join(m.dir, `${ID}.json`), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(saved.terminalReport, { status: 'FAILED', exitCode: null, output: '' });

  m.state.reportError = null;
  m.calls.length = 0;
  assert.equal(await m.next(), CLOUD_GUEST_RETRY_MS);
  assert.equal(m.calls.some(call => call.includes('show')), false);
  assert.deepEqual(m.reports, [{ id: ID, report: { status: 'FAILED', exitCode: null, output: '' } }]);
  assert.deepEqual(await readdir(m.dir), []);
});

test('cloud guest command controller coalesces reads, sanitizes and throttles read errors, and gates runner on enrolled account', async () => {
  const guest: CloudGuestIdentity = { membershipId: 'mem-1', organizationId: 'org-1' };
  let readAttempts = 0;
  let active = false;
  let starts = 0;
  let stops = 0;
  let currentNow = 1_000_000;
  const warnings: unknown[][] = [];
  let readGate = deferred<CloudGuestIdentity | null>();

  const controller = createCloudGuestCommandController({
    readGuest: () => {
      readAttempts += 1;
      return readGate.promise;
    },
    isReady: () => active,
    now: () => currentNow,
    createRunner: () => ({
      start() { starts += 1; },
      stop() { stops += 1; },
    }),
    log: { warn(...args: unknown[]) { warnings.push(args); } },
  });

  controller.start();
  controller.start();
  assert.equal(readAttempts, 1);
  readGate.reject(new SyntaxError('Unexpected token in {"receipt":"secret-receipt-value"}'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 0);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0], ['cloud_guest_commands.unavailable', 'code=invalid_json']);

  readGate = deferred<CloudGuestIdentity | null>();
  controller.start();
  readGate.reject(new SyntaxError('secret-receipt-value-2'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warnings.length, 1);

  currentNow += CLOUD_GUEST_RETRY_MS;
  readGate = deferred<CloudGuestIdentity | null>();
  active = true;
  controller.start();
  assert.equal(readAttempts, 3);
  controller.stop();
  readGate.resolve(guest);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 0);

  active = false;
  controller.start();
  assert.equal(readAttempts, 3);
  assert.equal(starts, 0);
  assert.equal(stops, 1);

  active = true;
  controller.start();
  assert.equal(starts, 1);

  controller.stop();
  assert.equal(stops, 2);

  let absentReads = 0;
  const absentController = createCloudGuestCommandController({
    readGuest: async () => {
      absentReads += 1;
      return null;
    },
    isReady: () => true,
    createRunner: () => {
      throw new Error('should not construct runner when enrollment is absent');
    },
    log: { warn() {} },
  });
  absentController.start();
  await new Promise(resolve => setImmediate(resolve));
  absentController.start();
  assert.equal(absentReads, 1);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendFile, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { driveRound, entry, publish, rounds } from '../packaged-attach/upgrade/windows-driver.ts';
import { cooperativeProbe } from '../packaged-attach/upgrade/windows-singleton-probe.ts';
import { releaseOnFailure, windowsUpdateLog } from '../packaged-attach/upgrade/windows-update-log.ts';

type Ports = Parameters<typeof driveRound>[1];
const exe = 'C:\\app\\Cindy.exe', file = 'C:\\app\\a.dll', hash = 'a'.repeat(64);
const old = { pid: 11, birth: '10', image: exe, parent: 1, command: '', windowPid: 11 };
const updater = { ...old, pid: 12, parent: 11, birth: '11', command: 'update --pid 11', image: 'C:\\temp\\cindy-update-12\\cindy-updater-12.exe' };
const first = { ...old, pid: 13, parent: 12, birth: '18', windowPid: 13 };
const host = { pid: 7, image: 'C:\\service\\host.exe', cwd: 'C:\\service', birth: '3', owner: 'owner', instance: 'service', generation: 1 };
const observer = { pid: 8, image: 'C:\\tools\\observer.exe', cwd: 'C:\\tools' };
const request = { sessionId: 's', requestId: 'r', kind: 'pending' };
const blocker = { ...request, category: 'conversation' as const };
async function fixture(t: TestContext, round: typeof rounds[number]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'windows-upgrade-driver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'update.log');
  await writeFile(log, '');
  const append = (s: string) => appendFile(log, '[2026-01-01 01:02:03.000] [INFO] ' + s + '\n');
  const calls: string[] = [];
  const retry = round === 'updater-retry', close = round === 'abandoned-old-relaunched', manual = round === 'manual-relaunch';
  const successor = { ...first, pid: 14, windowPid: 14, parent: manual ? 8 : 12, birth: '22' };
  let probe: ReturnType<typeof cooperativeProbe> | undefined;
  let released = false, busy = true, applied = '';
  const p: Ports = {
    platform: 'win32', old, log, versions: { old: '1', next: '2' },
    gate: { packages: true, gui: true, privateAccount: true, pipeVerified: true, prerequisites: true, install: 'C:\\app', host, probes: [observer] },
    baseline: { 'a.dll': hash }, candidate: { 'a.dll': 'b'.repeat(64) }, additions: [],
    admission: [{
      state: async () => ({ pid: old.pid, versionReady: '2', taskReadable: true, active: busy ? [blocker] : [],
        pending: busy ? [request] : [], confirmVisible: false, applyCount: 0, replacements: 0 }),
      click: async id => {
        calls.push(busy ? 'later' : 'apply');
        if (!busy) applied = id;
        return { clickId: id, query: { clickId: id, busy, categories: busy ? [blocker.category] : [] },
          confirmation: busy ? { clickId: id, action: 'later' } : null };
      },
      resolve: async () => { busy = false; return 1; }, applySources: async () => [applied],
    }, blocker],
    armExit: async () => async () => ({ pid: 11, birth: '10', exitAt: '15', code: 0 }),
    hold: async (_root, _a, _b, _exe, logPath, signal) => {
      const read = await windowsUpdateLog(logPath);
      return { file, read, released: releaseOnFailure(read, async () => { released = true; calls.push('release'); }, signal) };
    },
    start: async () => {
      if (probe) {
        probe.forward(probe.namespace, exe, { pid: first.pid, birth: first.birth, parent: first.parent, image: exe });
        await append('[installer] LAUNCH VERIFIED: Cindy.exe');
      } else {
        await append('[copy] attempt 5 failed for ' + file + ': busy (os error 32)');
        await append('[installer] install failed: locked');
      }
    },
    rollback: async () => {
      assert.ok(released);
      calls.push('rollback');
      await append('[installer] rollback succeeded');
      return { rollback_failed: false, relaunch_on_close: true, can_retry: true };
    },
    snapshot: async () => ({ ...p.baseline }),
    click: async (action, labels, target) => {
      calls.push(action);
      assert.deepEqual(target, updater);
      assert.deepEqual(labels, action === 'retry' ? ['Retry', '重试', '重試'] : ['Close Updater', '关闭更新器', '關閉更新程式']);
      return { at: '19', zip: 'C:\\temp\\cindy-update-12\\retry.zip' };
    },
    updater: async () => ({ updater, temp: 'C:\\temp', pinnedHash: hash, updaterHash: hash }), singletonImage: observer.image, installProbe: async s => { probe = s; },
    revokeProbe: async s => {
      if (probe) assert.equal(s.namespace, probe.namespace);
      calls.push('revoke');
      probe = undefined;
    },
    firstLaunch: async () => first, livingMain: async () => { calls.push('count'); return []; },
    manualStart: async () => { calls.push('manual'); return { at: '20', pid: 14, parent: 8 }; },
    oldAttachment: async () => ({ pid: 14, birth: '22', host }),
    observe: async () => ({ old, updater, successor, exit: { pid: 11, birth: '10', code: 0, exitAt: '15' }, attempt: retry ? 2 : 1,
      attempts: [...(retry ? [{ number: 1, pid: 0, birth: '', after: '15' }] : []), { number: retry ? 2 : 1, pid: 14, birth: '22', after: '19' }],
      sameHost: [host, host], probes: [observer], temp: 'C:\\temp', installExe: exe, version: close ? '1' : '2',
      expectedVersion: '2', lines: [], pinnedHash: hash, updaterHash: hash }),
  };
  return { dir, calls, p, append };
}

for (const round of rounds) test(round + ' binds the expected process and records outstanding window evidence', async t => {
  const { p, calls, dir } = await fixture(t, round);
  const result = await driveRound(round, p);
  assert.equal(result.stages.at(-1), 'launch-bound', JSON.stringify(result));
  assert.deepEqual(calls, round === 'safe-upgrade' ? ['later', 'apply'] : round === 'manual-relaunch' ? ['count', 'revoke', 'manual'] :
    ['release', 'rollback', round === 'updater-retry' ? 'retry' : 'close']);
  assert.equal(result.status, 'blocked');
  assert.equal(result.recoveryOutcome, round === 'abandoned-old-relaunched' ? round : null);
  assert.ok(result.reasons.includes('windows-w1-observer-missing') && result.reasons.includes('windows-same-host-attach-missing'));
  if (round === 'manual-relaunch') assert.ok(result.reasons.includes('windows-singleton-probe-unverified'));
  const row = { ...result, sensitive: 'omit-me' };
  assert.equal(await publish(dir, [row]), 2);
  const json = await readFile(path.join(dir, 'receipt.json'), 'utf8');
  assert.ok(!json.includes('omit-me'));
  assert.deepEqual(JSON.parse(json).rounds, [result]);
  assert.deepEqual((await readdir(dir)).sort(), ['receipt.json', 'update.log']);
});

test('rollback errors, wrong bytes and an unrelated successor stop recovery', async t => {
  for (const fault of ['event', 'retry', 'file', 'addition', 'parent', 'host', 'updater-hash']) {
    const round = fault === 'host' ? 'abandoned-old-relaunched' : 'updater-retry';
    const { p, calls } = await fixture(t, round);
    const { rollback, observe } = p;
    if (fault === 'event' || fault === 'retry') p.rollback = async () => ({ ...await rollback(), rollback_failed: fault === 'event', can_retry: fault !== 'retry' });
    if (fault === 'updater-hash') {
      const identify = p.updater;
      p.updater = async () => ({ ...await identify(), updaterHash: 'e'.repeat(64) });
    }
    if (fault === 'file') p.snapshot = async () => p.candidate;
    if (fault === 'addition') p.snapshot = async () => ({ ...p.baseline, foreign: hash });
    if (fault === 'parent') p.observe = async () => ({ ...await observe(), successor: { ...first, parent: 99, pid: 14, windowPid: 14, birth: '22' } });
    if (fault === 'host') p.oldAttachment = async () => ({ pid: 14, birth: '22', host: { ...host, generation: 2 } });
    assert.equal((await driveRound(round, p)).status, 'failed', fault);
    if (['event', 'retry', 'file', 'addition', 'updater-hash'].includes(fault)) assert.ok(!calls.includes('retry'), fault);
  }
});

test('an early exit, a missed handoff or a surviving main prevents manual restart', async t => {
  for (const fault of ['early', 'no-hit', 'living', 'wrong-target', 'no-marker']) {
    const { p, append, calls } = await fixture(t, 'manual-relaunch');
    const start = p.start;
    if (fault === 'early') p.start = async () => { await start(); await append('[installer] install failed: early exit'); };
    if (fault === 'no-hit') p.installProbe = async () => {};
    if (fault === 'wrong-target' || fault === 'no-marker') p.installProbe = async probe => {
      p.start = async () => {
        probe.forward(probe.namespace, fault === 'wrong-target' ? 'C:\\other.exe' : exe,
          { pid: first.pid, birth: first.birth, image: exe, parent: updater.pid });
        if (fault !== 'no-marker') await append('[installer] LAUNCH VERIFIED: Cindy.exe');
      };
    };
    if (fault === 'living') p.livingMain = async () => [first.pid];
    const result = await driveRound('manual-relaunch', p);
    assert.equal(result.status, 'failed');
    if (fault !== 'living') assert.ok(result.reasons.includes('injection-missed'));
    assert.ok(!calls.includes('manual'));
    assert.equal(calls.filter(call => call === 'revoke').length, 1);
  }
  assert.throws(() => cooperativeProbe('C:\\app', 'C:\\tools\\otherCindy.exe'));
  assert.throws(() => cooperativeProbe('C:\\app', 'C:\\app\\tool.exe'));
  const probe = cooperativeProbe('C:\\app', observer.image);
  assert.throws(() => probe.forward('unrelated', exe, first));
});

test('a partially installed probe is cleaned up and a failed revoke prevents launch', async t => {
  for (const fault of ['install', 'first-revoke', 'cleanup']) {
    const { p, calls } = await fixture(t, 'manual-relaunch');
    const { installProbe, revokeProbe } = p;
    let active = false, attempts = 0;
    p.installProbe = async probe => {
      await installProbe(probe);
      active = true;
      if (fault === 'install' || fault === 'cleanup') throw Error('injection-missed');
    };
    p.revokeProbe = async probe => {
      attempts++;
      if (fault === 'cleanup' || (fault === 'first-revoke' && attempts === 1)) throw Error('busy');
      await revokeProbe(probe);
      active = false;
    };
    const result = await driveRound('manual-relaunch', p);
    assert.equal(result.status, 'failed');
    assert.equal(active, fault === 'cleanup');
    assert.equal(attempts, fault === 'first-revoke' ? 2 : 1);
    assert.ok(!calls.includes('manual'));
    if (fault === 'cleanup') assert.ok(result.reasons.includes('injection-missed') && result.reasons.includes('windows-probe-revoke-failed'));
  }
});

test('protected observers and missing prerequisites leave structured blocked evidence', async t => {
  const { p, dir, calls, append } = await fixture(t, 'safe-upgrade');
  p.gate.gui = false;
  assert.ok((await driveRound('safe-upgrade', p)).reasons.includes('windows-preflight-missing'));
  assert.deepEqual(calls, []);
  p.gate.gui = true;
  const observe = p.observe;
  p.observe = async () => { await append('[proc-sweep] kill host (pid 7) → true'); return observe(); };
  const result = await driveRound('safe-upgrade', p);
  assert.ok(result.reasons.includes('windows-protected-sweep'));
  assert.equal(result.status, 'blocked');
  assert.equal(result.sweepKills, 1);
  assert.equal(await entry(dir, []), 2);
  const rows = JSON.parse(await readFile(path.join(dir, 'receipt.json'), 'utf8')).rounds;
  assert.deepEqual(rows.map((row: typeof result) => row.round), rounds);
  assert.ok(rows.every((row: typeof result) => row.status === 'blocked' && row.reasons.includes('windows-candidate-pins-missing')));
  const unpinned = async (pins: string[]) => {
    await entry(dir, pins);
    return JSON.parse(await readFile(path.join(dir, 'receipt.json'), 'utf8')).rounds
      .every((row: typeof result) => row.reasons.includes('windows-candidate-pins-missing'));
  };
  assert.equal(await unpinned(['A'.repeat(40), 'B'.repeat(64), 'C'.repeat(40), 'D'.repeat(64)]), false);
  assert.equal(await unpinned(['a'.repeat(40), 'B'.repeat(64), 'A'.repeat(40), 'd'.repeat(64)]), true);
  assert.equal(await unpinned(['a'.repeat(40), 'B'.repeat(64), 'c'.repeat(40), 'b'.repeat(64)]), true);
});

test('the workflow command exits with the status in its four-round receipt', async t => {
  const { dir } = await fixture(t, 'safe-upgrade');
  const script = fileURLToPath(new URL('../packaged-attach/upgrade/windows-driver.ts', import.meta.url));
  const command = process.platform === 'win32' ? script : path.join(dir, 'command.ts');
  if (command !== script) await symlink(script, command);
  for (const pins of [[], ['a'.repeat(40), 'b'.repeat(64), 'c'.repeat(40), 'd'.repeat(64)]]) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', command, dir, ...pins], { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    const row = JSON.parse(await readFile(path.join(dir, 'receipt.json'), 'utf8'));
    assert.equal(row.exitCode, result.status);
    assert.deepEqual(row.rounds.map((r: {round: string}) => r.round), rounds);
    assert.ok(row.rounds.every((r: { reasons: string[] }) => r.reasons.includes('windows-candidate-pins-missing') === !pins.length));
  }
});

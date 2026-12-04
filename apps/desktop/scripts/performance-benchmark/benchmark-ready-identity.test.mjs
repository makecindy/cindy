import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {observeStartupLog, projectLauncherFailure} from './full-desktop-startup.mjs';
import {verifyHiddenBenchmarkReady} from '../../../../scripts/restart-desktop-remote.mjs';

const root = path.resolve('checkout');
const userDataDir = path.join(root, 'profile');
const owner = {pid: 32096, state: 'ready', ready: true, commitVerified: true,
  rootDir: root, commit: 'revision', userDataDir, isolated: true, profileKind: 'isolated-sandbox', region: 'global'};
const report = (instances, ok = true) => ({processScan: {ok}, match: true,
  expected: {rootDir: root, commit: owner.commit}, instances});
const context = {isolated: true, sandbox: 'fixture'};
const ready = {pid: owner.pid};
const wait = async () => {};

test('recheck binds the registered process when its independent ready evidence arrives', async () => {
  let calls = 0;
  const result = await verifyHiddenBenchmarkReady(ready, userDataDir, context, {
    scan: () => ++calls === 1 ? report([]) : report([owner]), wait,
  });
  assert.equal(calls, 2);
  assert.equal(result.pid, owner.pid);
  assert.equal(result.state, 'ready');
});

test('sibling PID, wrong profile, stale source, bad scan or registration alone never attest readiness', async () => {
  for (const sample of [report([{...owner, pid: 1}]), report([{...owner, userDataDir: root}]),
    report([{...owner, isolated: false}]), report([{...owner, profileKind: 'shared'}]),
    report([{...owner, commit: 'stale'}]), report([{...owner, ready: false}]), report([owner], false)]) {
    let calls = 0;
    const result = await verifyHiddenBenchmarkReady(ready, userDataDir, context, {scan: () => {calls++; return sample;}, wait});
    assert.equal(result.state, 'failed');
    assert.equal(calls, 3);
  }
});

test('unreadable identity never leaks raw process data and an absent ready PID skips discovery', async () => {
  let calls = 0;
  const scan = () => {calls++; throw Error('secret personal command');};
  const result = await verifyHiddenBenchmarkReady(ready, userDataDir, context, {scan, wait});
  assert.equal(result.code, 'WHOAMI_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  const invalid = await verifyHiddenBenchmarkReady({}, userDataDir, context, {scan, wait});
  assert.equal(invalid.code, 'WHOAMI_MISMATCH');
  assert.equal(calls, 1);
});

test('a refused wrapper never reads or attributes shared wall time, milestones or clock', async () => {
  const parsed = await observeStartupLog(null, null, () => assert.fail('shared log read without proof'), 0);
  assert.equal(parsed, null);
  const incomplete = await observeStartupLog({pid: 4242, launchId: 'nonce'}, null, async () => '', 0);
  assert.ok(incomplete.reasons.includes('process-creation-unavailable'));
});

test('wrapper failure classification preserves its verification phase without recording raw exception details', () => {
  const failure = projectLauncherFailure('DESKTOP_DEV_STEP=launching\nDESKTOP_DEV_STEP=process-verification\n'
    + 'DESKTOP_DEV_VERDICT=failed\ncode=WHOAMI_UNAVAILABLE\nmessage=Benchmark process verification exception', 'secret');
  assert.deepEqual(failure, {stage: 'process-verification', code: 'WHOAMI_UNAVAILABLE', reason: 'process-verification-exception'});
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { ControlledHostStopResult } from '../../../desktop/src/main/hostAttachConsistencyCore.js';
import {
  parseReplacementStop,
  REPLACEMENT_STOP_EXIT_CODES,
  stopHostForReplacement,
  type ReplacementStopPorts,
  type ReplacementStopRequest,
} from './hostReplacementStopCore.js';

const endpoint = { instanceId: '00000000-0000-4000-8000-000000000001', baseUrl: 'http://127.0.0.1:4321', pid: 4321 };

function host(overrides: Partial<ReplacementStopPorts> = {}, result: ControlledHostStopResult = { status: 'stopped', alreadyStopped: false }) {
  const stops: unknown[] = [];
  const ports: ReplacementStopPorts = {
    profileUsesHost: () => true,
    tasksRunning: async () => false,
    lockFree: () => false,
    readEndpoint: () => ({ state: 'present', endpoint }),
    otherDesktopRunning: async () => false,
    stop: async (target, request) => { stops.push([target, request]); return result; },
    cleanExitRecorded: () => true,
    ...overrides,
  };
  return { stops, outcome: (request: ReplacementStopRequest = { intent: 'upgrade', mode: 'stop' }) => stopHostForReplacement(request, ports) };
}

test('a running Host counts as stopped only when it also left its clean exit record', async () => {
  const clean = host();
  assert.equal(await clean.outcome(), 'stopped');
  assert.deepEqual(clean.stops, [[endpoint, { intent: 'upgrade', mode: 'stop' }]]);
  assert.equal(await host({ cleanExitRecorded: () => false }).outcome(), 'restartRequired');
});

test('a free profile means no Host is running, even with a leftover address file, and nothing is asked to stop', async () => {
  for (const state of ['absent', 'invalid'] as const) {
    const idle = host({ lockFree: () => true, readEndpoint: () => ({ state }) });
    assert.equal(await idle.outcome(), 'notRunning');
    assert.deepEqual(idle.stops, []);
  }
  const stale = host({ lockFree: () => true, cleanExitRecorded: () => false });
  assert.equal(await stale.outcome(), 'notRunning');
  assert.deepEqual(stale.stops, []);
});

test('a profile that never moved to the Host is left alone even while the older desktop holds it', async () => {
  const older = host({ profileUsesHost: () => false, readEndpoint: () => ({ state: 'absent' }), otherDesktopRunning: async () => true });
  for (const mode of ['stop', 'stop-if-idle', 'check'] as const) assert.equal(await older.outcome({ intent: 'upgrade', mode }), 'notRunning', mode);
  assert.deepEqual(older.stops, []);
});

test('checking reports whether tasks are running and never stops the Host', async () => {
  const check: ReplacementStopRequest = { intent: 'uninstall', mode: 'check' };
  for (const [overrides, expected] of [
    [{ tasksRunning: async () => true }, 'busy'],
    [{ tasksRunning: async () => false }, 'idle'],
    [{ tasksRunning: async () => { throw new Error('Host control request failed (409)'); } }, 'notStarted'],
    [{ lockFree: () => true }, 'notRunning'],
    [{ readEndpoint: () => ({ state: 'absent' as const }) }, 'notStarted'],
  ] as const) {
    const checked = host(overrides);
    assert.equal(await checked.outcome(check), expected);
    assert.deepEqual(checked.stops, []);
  }
});

test('the command accepts only its documented forms and leaves the plain stop alone', () => {
  assert.equal(parseReplacementStop([]), null);
  assert.deepEqual(parseReplacementStop(['--for=upgrade']), { intent: 'upgrade', mode: 'stop' });
  assert.deepEqual(parseReplacementStop(['--if-idle', '--for=uninstall']), { intent: 'uninstall', mode: 'stop-if-idle' });
  assert.deepEqual(parseReplacementStop(['--for=uninstall', '--check']), { intent: 'uninstall', mode: 'check' });
  for (const args of [['--for='], ['--for=user'], ['--for=upgrade', '--force'], ['--for=upgrade', '--check', '--if-idle'], ['--for=upgrade', '--for=uninstall']])
    assert.throws(() => parseReplacementStop(args), /Usage/, args.join(' '));
});

test('a problem that is visible beforehand never starts a stop', async () => {
  for (const blocked of [
    { readEndpoint: () => ({ state: 'absent' as const }) },
    { readEndpoint: () => ({ state: 'invalid' as const }) },
    { otherDesktopRunning: async () => true },
    { otherDesktopRunning: async () => { throw new Error('EBUSY'); } },
    { profileUsesHost: () => { throw new Error('EPERM'); } },
    { lockFree: () => { throw new Error('EPERM'); } },
  ]) {
    const attempt = host(blocked);
    assert.equal(await attempt.outcome(), 'notStarted');
    assert.deepEqual(attempt.stops, []);
  }
});

test('a refused stop leaves the Host usable, while an accepted stop that cannot be confirmed asks for a restart', async () => {
  for (const reason of ['requests_active', 'instance_changed', 'stop_unauthorized', 'stop_rejected', 'missing_token'])
    assert.equal(await host({}, { status: 'unconfirmed', reason }).outcome(), 'notStarted', reason);
  for (const reason of ['stop_transport_failed', 'stop_unconfirmed_body', 'unexpected_replacement', 'directory_changed'])
    assert.equal(await host({}, { status: 'unconfirmed', reason }).outcome(), 'restartRequired', reason);
  assert.equal(await host({}, { status: 'unconfirmed', reason: 'tasks_running' }).outcome({ intent: 'uninstall', mode: 'stop-if-idle' }), 'busy');
  assert.equal(await host({}, { status: 'timeout', pidAlive: true, endpointPresent: false, lockBusy: true }).outcome(), 'restartRequired');
});

test('every outcome has its own exit code and none can be mistaken for a plain success or crash', () => {
  const codes = Object.values(REPLACEMENT_STOP_EXIT_CODES);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) assert.ok(code > 2 && code < 64);
});

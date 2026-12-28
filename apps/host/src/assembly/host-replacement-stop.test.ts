import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readHostEndpoint } from '../control.mjs';
import { stopHostForReplacement, type ReplacementStopRequest } from '../agent/hostReplacementStopCore.js';
import { replacementStopPorts, runReplacementStopCommand } from './host-replacement-stop.js';

const child = fileURLToPath(new URL('../test-support/replacement-stop-child.ts', import.meta.url));

async function runningHost(t: TestContext, mode: 'clean' | 'unclean') {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-replacement-')));
  const record = path.join(profile, 'clean-exit');
  fs.writeFileSync(path.join(profile, 'host-api-token'), 'synthetic-token');
  const host = fork(child, [profile, record, mode], { execArgv: process.execArgv, stdio: 'ignore' });
  const seen: unknown[] = [];
  const waiting = new Map<unknown, () => void>();
  host.on('message', message => { seen.push(message); waiting.get(message)?.(); });
  const saw = (message: string) => seen.includes(message) ? Promise.resolve()
    : new Promise<void>(resolve => { waiting.set(message, resolve); });
  const exited = once(host, 'exit');
  t.after(async () => {
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL');
    await exited;
    fs.rmSync(profile, { recursive: true, force: true });
  });
  await Promise.race([saw('ready'), exited.then(() => { throw new Error('Host fixture exited before it was ready'); })]);
  const ports = { ...replacementStopPorts(profile), profileUsesHost: () => true, otherDesktopRunning: async () => false, cleanExitRecorded: () => fs.existsSync(record) };
  return { profile, host, seen, saw, exited, stop: (mode: ReplacementStopRequest['mode'] = 'stop', intent: ReplacementStopRequest['intent'] = 'upgrade') =>
    stopHostForReplacement({ intent, mode }, ports) };
}

test('replacing files waits for a request the closed desktop left behind, then for the Host process to be gone', async t => {
  const running = await runningHost(t, 'clean');
  const endpoint = readHostEndpoint(running.profile)!;
  const abandoned = new AbortController();
  const request = fetch(endpoint.baseUrl + '/sessions', { headers: { authorization: 'Bearer synthetic-token' }, signal: abandoned.signal });
  await running.saw('request-running');
  abandoned.abort();
  await assert.rejects(request);
  let outcome: string | undefined;
  const stopped = running.stop().then(result => { outcome = result; });
  const health = await fetch(endpoint.baseUrl + '/me', { headers: { authorization: 'Bearer synthetic-token' } });
  assert.equal(health.status, 500);
  assert.deepEqual([outcome, running.seen.includes('stopping:upgrade')], [undefined, false]);
  running.host.send('finish-request');
  await stopped;
  assert.equal(outcome, 'stopped');
  assert.ok(running.seen.includes('stopping:upgrade'));
  assert.equal(readHostEndpoint(running.profile), null);
  assert.deepEqual(await running.exited, [0, null]);
  assert.equal(await running.stop(), 'notRunning');
});

test('checking and a refused idle stop leave a working Host running, and it stops once its task has ended', async t => {
  const running = await runningHost(t, 'clean');
  assert.equal(await running.stop('check'), 'idle');
  running.host.send('start-task');
  await running.saw('task-started');
  assert.equal(await running.stop('check'), 'busy');
  assert.equal(await running.stop('stop-if-idle', 'uninstall'), 'busy');
  assert.deepEqual([running.host.exitCode, running.seen.some(message => String(message).startsWith('stopping'))], [null, false]);
  running.host.send('end-task');
  await running.saw('task-ended');
  assert.equal(await running.stop('stop-if-idle', 'uninstall'), 'stopped');
  assert.ok(running.seen.includes('stopping:uninstall'));
});

test('a Host that disappears without its clean exit record is reported as needing a restart, not as stopped', async t => {
  const running = await runningHost(t, 'unclean');
  assert.equal(await running.stop(), 'restartRequired');
  assert.equal(readHostEndpoint(running.profile), null);
  assert.deepEqual(await running.exited, [1, null]);
});

test('a killed Host no longer runs, so its leftover address does not block replacement', async t => {
  const running = await runningHost(t, 'clean');
  running.host.kill('SIGKILL');
  await running.exited;
  assert.notEqual(readHostEndpoint(running.profile), null);
  assert.equal(await running.stop(), 'notRunning');
});

test('the plain stop command keeps its behaviour and the waiting form refuses other platforms', { skip: process.platform === 'win32' }, async () => {
  assert.equal(await runReplacementStopCommand([]), null);
  await assert.rejects(runReplacementStopCommand(['--for=upgrade']), /only available on Windows/);
});

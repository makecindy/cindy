import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostService } from '../service.mjs';
import { registerTerminalReplyPaths, routeHostTerminal } from './terminal.ts';

const replyIdentity = [() => 'owner', () => '1'] as const;

test('terminal route denies PTY metadata, output replay and writes to an untrusted caller', async () => {
  const calls: string[] = [];
  const service = { replyIdentity, invoke: async (pathname: string) => { calls.push(pathname); return { ok: true }; } };
  for (const pathname of [
    '/api/terminal/create', '/api/terminal/write', '/api/terminal/resize',
    '/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/restart',
    '/api/terminal/list', '/api/terminal/read', '/api/terminal/kill', '/api/terminal/set-default-shell-pref',
  ]) {
    const result = await routeHostTerminal({ pathname, body: {}, trustedNativeClient: false, held: false, service });
    assert.equal(result.status, 403, pathname);
    assert.deepEqual(result.body, { error: 'PERMISSION_DENIED' });
  }
  for (const pathname of [
    '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
  ]) {
    const result = await routeHostTerminal({ pathname, body: {}, trustedNativeClient: false, held: false, service });
    assert.equal(result.status, 200, pathname);
  }
  assert.deepEqual(calls, [
    '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
  ]);
});

test('terminal list remains native-only during a profile hold', async () => {
  const sessions = [{ id: 'tab' }];
  let calls = 0;
  const invoke = createHostService({
    profileHold: () => ({ reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP' }),
    windowTerminal: { replyIdentity, invoke: async () => { calls++; return sessions; } },
  });
  assert.deepEqual(await invoke('/api/terminal/list', {}, { trustedNativeClient: false }), {
    status: 403, body: { error: 'PERMISSION_DENIED' },
  });
  assert.equal(calls, 0);
  const result = await invoke('/api/terminal/list', {}, { trustedNativeClient: true });
  assert.ok('finalizeReply' in result && typeof result.finalizeReply === 'function');
  assert.deepEqual(result.finalizeReply(), { status: 200, body: sessions });
  assert.equal(calls, 1);
});

test('terminal route keeps safe reads and stop available during hold, but blocks writes', async () => {
  const calls: string[] = [];
  const service = { replyIdentity, invoke: async (pathname: string) => { calls.push(pathname); return { ok: true }; } };
  for (const pathname of ['/api/terminal/create', '/api/terminal/write', '/api/terminal/resize', '/api/terminal/restart', '/api/terminal/set-default-shell-pref']) {
    const result = await routeHostTerminal({ pathname, body: {}, trustedNativeClient: true, held: true, service });
    assert.equal(result.status, 409, pathname);
    assert.deepEqual(result.body, { error: 'HOST_PROFILE_IN_USE_BY_DESKTOP' });
  }
  for (const pathname of ['/api/terminal/list', '/api/terminal/read', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref', '/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/shutdown']) {
    const result = await routeHostTerminal({ pathname, body: {}, trustedNativeClient: true, held: true, service });
    assert.equal(result.status, 200, pathname);
  }
  assert.deepEqual(calls, ['/api/terminal/list', '/api/terminal/read', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref', '/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/shutdown']);
});

test('terminal route reports unavailable service without calling a missing handler', async () => {
  const result = await routeHostTerminal({ pathname: '/api/terminal/list', body: {}, trustedNativeClient: true, held: false });
  assert.equal(result.status, 412);
  assert.deepEqual(result.body, { error: 'HOST_TERMINAL_UNAVAILABLE' });
});

test('terminal HTTP registers a reply scope for every operation except shutdown', async () => {
  const service = { replyIdentity, invoke: async () => ({ ok: true }) };
  for (const pathname of [
    '/api/terminal/list', '/api/terminal/read', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
    '/api/terminal/create', '/api/terminal/write', '/api/terminal/resize', '/api/terminal/set-default-shell-pref',
    '/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/restart',
  ]) {
    const result = await routeHostTerminal({ pathname, body: {}, trustedNativeClient: true, held: false, service });
    assert.deepEqual(result.finalizeReply?.(), { status: 200, body: { ok: true } }, pathname);
  }
  const shutdown = await routeHostTerminal({
    pathname: '/api/terminal/shutdown', body: {}, trustedNativeClient: true, held: false, service,
  });
  assert.deepEqual(shutdown, { status: 200, body: { ok: true } });
});

test('terminal HTTP rejects a duplicate reply scope during registration', () => {
  assert.throws(() => registerTerminalReplyPaths(['/api/terminal/read', '/api/terminal/read']),
    /has two reply scopes/);
});

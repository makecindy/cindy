import assert from 'node:assert/strict';
import test from 'node:test';
import { routeHostTerminal } from './terminal.ts';

test('terminal route denies terminal output replay and writes to an untrusted caller', async () => {
  const calls: string[] = [];
  const service = { invoke: async (pathname: string) => { calls.push(pathname); return { ok: true }; } };
  for (const pathname of [
    '/api/terminal/create', '/api/terminal/write', '/api/terminal/resize',
    '/api/terminal/stop', '/api/terminal/dispose', '/api/terminal/restart',
    '/api/terminal/read', '/api/terminal/kill', '/api/terminal/set-default-shell-pref',
  ]) {
    const result = await routeHostTerminal({ pathname, body: {}, trustedNativeClient: false, held: false, service });
    assert.equal(result.status, 403, pathname);
    assert.deepEqual(result.body, { error: 'PERMISSION_DENIED' });
  }
  for (const pathname of [
    '/api/terminal/list', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
  ]) {
    const result = await routeHostTerminal({ pathname, body: {}, trustedNativeClient: false, held: false, service });
    assert.equal(result.status, 200, pathname);
  }
  assert.deepEqual(calls, [
    '/api/terminal/list', '/api/terminal/list-available-shells', '/api/terminal/get-default-shell-pref',
  ]);
});

test('terminal route keeps safe reads and stop available during hold, but blocks writes', async () => {
  const calls: string[] = [];
  const service = { invoke: async (pathname: string) => { calls.push(pathname); return { ok: true }; } };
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

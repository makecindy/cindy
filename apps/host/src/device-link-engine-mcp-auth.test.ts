import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DL_SUBSCRIBE_CHANNEL, DeviceLinkClient, ENGINE_MCP_AUTH_CHANGED_CHANNEL, PROTOCOL_VERSION } from '@cindy/device-link';
import WebSocket from 'ws';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../desktop/src/main/appSessionState.js';
import { createEngineMcpAuthService } from '../../desktop/src/main/engine-mcp-auth/engineMcpAuthService.js';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.js';
import { createHostDeviceLink } from './device-link.js';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';
import { lifoCleanup } from './test-support/cleanup.mjs';

const OWNER = 'synthetic-mcp-owner';

async function until(condition: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('loopback fixture did not settle');
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function connectPhone(input: Parameters<typeof lifoCleanup>[0]) {
  const t = lifoCleanup(input);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-mcp-auth-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureAppDataDir(path.join(profile, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  commitVolatileAppSession('cloud', OWNER, true);

  let hold: string | null = null;
  let emit = (_event: unknown) => {};
  const opened: string[] = [];
  const service = createEngineMcpAuthService({
    canOpenBrowser: () => true,
    openExternal: async url => { opened.push(url); },
    sshHostName: () => null,
    publish: () => emit({ type: 'plugin_push', channel: ENGINE_MCP_AUTH_CHANGED_CHANNEL, payload: {}, ownerStamp: getActiveDataOwnerPushStamp() }),
  });
  t.after(() => service.dispose());

  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'phone'] } as never);
  t.after(() => relay.close());
  const host = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: (listener: typeof emit) => { emit = listener; return () => {}; },
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    profileHold: () => hold, profileHoldGeneration: () => 0,
    deviceDirectory: async () => ['host', 'phone'],
    engineMcpAuth: service,
  } as never);
  t.after(() => host.stop());
  const phone = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => 'synthetic-phone',
    getHello: () => ({ deviceName: 'phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false }),
    createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }),
  } as never);
  t.after(() => phone.stop());
  const pushes: string[] = [];
  phone.onFrame(frame => { if (frame.kind === 'push') pushes.push((frame.payload as { channel: string }).channel); });
  await host.setEnabled(true);
  phone.start();
  await until(() => host.state().status === 'online' && phone.getStatus() === 'online');
  await phone.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });

  const invoke = async (channel: string, ...args: unknown[]) =>
    await phone.invoke('host', { channel, args }) as { ok: boolean; result?: unknown };
  assert.equal((await invoke(DL_SUBSCRIBE_CHANNEL, { topics: ['sessions'] })).ok, true);
  const list = async () => ((await invoke('engine-mcp-auth:list')).result as { notices: { id: string; action: string; state: string }[] }).notices;

  return { profile, service, relay, host, phone, invoke, list, pushes, opened, setHold: (next: string | null) => { hold = next; } };
}

test('a phone sees, starts, and dismisses the same service notice as the computer', async input => {
  const { profile, service, invoke, list, pushes, opened, setHold } = await connectPhone(input);
  const runtime = service.openRuntime({
    sessionId: 'task', engine: 'codex', workingDir: profile, processKey: {},
    resolveConnection: async () => ({ configHome: null, url: 'https://service.example/mcp', isolated: false }),
    startLogin: async () => ({ authorizationUrl: 'https://login.example/authorize', completed: new Promise(() => {}) }),
  });
  runtime.report('docs', 'expired');
  await until(() => service.handleList().notices.length === 1);
  await until(() => pushes.includes(ENGINE_MCP_AUTH_CHANGED_CHANNEL));
  const [notice] = await list();
  assert.equal(notice!.action, 'login');
  assert.doesNotMatch(JSON.stringify(notice), /service\.example/);

  setHold('HOST_PROFILE_IN_USE_BY_DESKTOP: synthetic');
  assert.equal((await invoke('engine-mcp-auth:login', { id: notice!.id })).ok, false);
  assert.deepEqual(opened, []);
  setHold(null);
  assert.deepEqual((await invoke('engine-mcp-auth:login', { id: notice!.id })).result, { status: 'opened' });
  assert.deepEqual(opened, ['https://login.example/authorize']);
  assert.equal((await list())[0]!.state, 'waiting');
  assert.equal((await invoke('engine-mcp-auth:dismiss', { id: '../../etc' })).ok, false);
  assert.deepEqual((await invoke('engine-mcp-auth:dismiss', { id: notice!.id })).result, { dismissed: true });
  assert.deepEqual(await list(), []);
  assert.deepEqual(service.handleList(), { notices: [] });
});

type Connected = Awaited<ReturnType<typeof connectPhone>>;
const changes: [string, (connected: Connected) => Promise<unknown> | void, boolean][] = [
  ['the phone was removed', ({ host }) => host.revoke('phone'), false],
  ['remote control was turned off', ({ host }) => host.setEnabled(false), false],
  ['the desktop app took over the data', ({ setHold }) => setHold('HOST_PROFILE_IN_USE_BY_DESKTOP: synthetic'), false],
  ['the phone lost its connection and came back', async ({ relay, phone }) => {
    relay.sockets.get('phone')!.terminate();
    await until(() => phone.getStatus() !== 'online');
    await until(() => phone.getStatus() === 'online');
    await phone.openLink('host', { controllerName: 'phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test', capabilities: [] });
  }, true],
];
for (const [label, change, opens] of changes) {
  test(`login ${opens ? 'still opens' : 'does not open'} the browser when ${label} before the address arrived`, async input => {
    const connected = await connectPhone(input);
    const { profile, service, invoke, opened } = connected;
    let answer: ((login: { authorizationUrl: string; completed: Promise<boolean> }) => void) | undefined;
    service.openRuntime({
      sessionId: 'task', engine: 'codex', workingDir: profile, processKey: {},
      resolveConnection: async () => ({ configHome: null, url: 'https://service.example/mcp', isolated: false }),
      startLogin: () => new Promise(resolve => { answer = resolve; }),
    }).report('docs', 'expired');
    await until(() => service.handleList().notices.length === 1);
    const pending = invoke('engine-mcp-auth:login', { id: service.handleList().notices[0]!.id }).catch(() => null);
    await until(() => answer !== undefined);
    await change(connected);
    answer!({ authorizationUrl: 'https://login.example/authorize', completed: new Promise(() => {}) });
    await until(() => opened.length > 0 || service.handleList().notices[0]!.loginFailed);
    assert.deepEqual(opened, opens ? ['https://login.example/authorize'] : []);
    assert.equal(service.handleList().notices[0]!.state, opens ? 'waiting' : 'needs-login');
    void pending;
  });
}

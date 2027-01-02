import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import WebSocket from 'ws';
import {
  DeviceLinkClient,
  PROTOCOL_VERSION,
  REMOTE_AGENT_CHANNEL,
  REMOTE_AGENT_PLUGIN_ENGINE_KIND,
} from '@cindy/device-link';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.js';
import { saveRemoteAgentLimits } from '../../desktop/src/main/remote-agent/host/limitsStore.js';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createHostBuiltinRemoteHosting } from './agent/remote-agent-builtin-hosting.js';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.js';
import { createHostDeviceLink } from './device-link.js';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';

interface HostedHandleRecord {
  sessionId: string;
  kind: string;
  closed: boolean;
  turnRunning: boolean;
  canResume: boolean;
  doneEmitted: boolean;
  emitDone: () => void;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    // real-wait: poll real loopback WebSocket relay and hosted session state
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function setupFixture(t: TestContext) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-limits-')));
  const ownerId = `owner-limits-${randomUUID().slice(0, 8)}`;
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
  const limitsFile = path.join(ownerDir, 'remote-agent-limits.json');

  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'ctrl-a', 'ctrl-b'] } as never);
  const handles: HostedHandleRecord[] = [];
  let defaultTurnRunning = true;
  let defaultCanResume = true;

  const maker = {
    listAvailableAgents: () => ['claude-code'],
    startHostedAgentSession: async (kind: string, options: { sessionId: string; model: string }) => {
      const end = Promise.withResolvers<void>();
      let emitEvent: ((ev: { type: 'done' }) => void) | null = null;
      const pendingEvents: Array<{ type: 'done' }> = [];
      const record: HostedHandleRecord = {
        sessionId: options.sessionId,
        kind,
        closed: false,
        turnRunning: defaultTurnRunning,
        canResume: defaultCanResume,
        doneEmitted: false,
        emitDone() {
          record.turnRunning = false;
          if (emitEvent) emitEvent({ type: 'done' });
          else pendingEvents.push({ type: 'done' });
        },
      };
      handles.push(record);
      return {
        id: options.sessionId,
        agentKind: kind,
        requestSessionId: `sdk-${options.sessionId}`,
        model: options.model,
        onEvent: () => () => {},
        events: () => ({
          async *[Symbol.asyncIterator]() {
            while (!record.closed) {
              while (pendingEvents.length > 0) {
                const ev = pendingEvents.shift()!;
                record.doneEmitted = true;
                yield ev;
              }
              const next = await new Promise<{ type: 'done' } | null>(resolve => {
                emitEvent = ev => { emitEvent = null; resolve(ev); };
                void end.promise.then(() => { emitEvent = null; resolve(null); });
              });
              if (!next) break;
              record.doneEmitted = true;
              yield next;
            }
          },
        }),
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        isTurnRunning: () => record.turnRunning,
        canResumeAfterClose: () => record.canResume,
        setInteractionResolver() {},
        send: async () => {},
        steer: async () => {},
        abort: async () => {},
        close: async () => {
          record.closed = true;
          end.resolve();
        },
      };
    },
    forkSdkSession: async () => { throw new Error('unused'); },
  };

  const providerView = (id: string) => ({
    id,
    name: id,
    source: 'builtin' as const,
    agents: ['claude-code' as const],
    auth: { method: 'apiKey' as const },
    routing: { 'claude-code': { baseUrl: 'https://example.invalid' } },
    connected: true,
    models: { 'claude-code': [{ id: 'model-a', name: 'Model A' }] },
  });

  const host = createHostDeviceLink({
    profileDir: profile,
    worktree: createHostWorktreeLifecycle(profile),
    version: 'test',
    sessionInTurn: () => false,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 404, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('unused'); },
    closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    deviceDirectory: async () => ['host', 'ctrl-a', 'ctrl-b'],
    remoteAgentPluginEngines: {
      isOffered: (providerId: string) => providerId === 'acp-plugin:example:engine',
      supportsHostToolsOnly: () => false,
      checkHostedReserve: async () => 'ok' as const,
      getMaker: () => maker as never,
    },
    remoteAgentBuiltinHosting: createHostBuiltinRemoteHosting({
      getMaker: () => maker as never,
      readProviders: async () => [providerView('provider-open')] as never,
      isRemoteProviderInvocationAllowed: providerId => providerId === 'provider-open',
      modelAccess: () => ({ allows: () => true, read: () => ({ models: null, providerModels: null, memberBudget: null }) }) as never,
      readInheritedReserve: () => 0,
      readBoundSubscriptionBelowReserve: async () => undefined,
      readBoundPluginEngineBelowReserve: async () => undefined,
      piAgentHome: () => path.join(profile, 'pi-agent-home'),
      createFastModePolicy: () => ({ isAllowed: () => true }) as never,
      purge: { claudeTranscripts: async () => {}, claudeArtifacts: async () => {}, piSubagentRuns: async () => {} },
    }),
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);

  const clients: DeviceLinkClient[] = [];
  const connectController = async (deviceId: 'ctrl-a' | 'ctrl-b') => {
    const client = new DeviceLinkClient({
      getWsUrl: () => relay.url,
      getToken: async () => `synthetic-${deviceId}`,
      getHello: () => ({ deviceName: deviceId, platform: 'darwin', appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (address: string, headers: Record<string, string>) => new WebSocket(address, { headers }),
    } as never);
    clients.push(client);
    client.start();
    await waitFor(() => client.getStatus() === 'online', `${deviceId} online`);
    await client.openLink('host', {
      controllerName: deviceId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [],
    });
    return client;
  };

  t.after(async () => {
    for (const client of clients) client.stop();
    await host.stop();
    await relay.close();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });

  await host.setEnabled(true);
  await waitFor(() => host.state().status === 'online', 'host online');

  const caps = async (client: DeviceLinkClient) => {
    const res = await client.invoke('host', {
      channel: REMOTE_AGENT_CHANNEL,
      args: [{ op: 'caps' }],
    }) as { ok: boolean; result?: { maxRuns: number; idleReclaimMinutes?: number; runCapacityAvailable?: boolean }; error?: unknown };
    assert.equal(res.ok, true, JSON.stringify(res));
    return res.result!;
  };

  const openRun = (
    client: DeviceLinkClient,
    sessionId: string,
    opts: { groupAssigned?: boolean; agentKind?: 'claude-code' | typeof REMOTE_AGENT_PLUGIN_ENGINE_KIND; providerId?: string } = {},
  ) => client.invoke('host', {
    channel: REMOTE_AGENT_CHANNEL,
    args: [{
      op: 'open',
      runId: randomUUID(),
      agentKind: opts.agentKind ?? 'claude-code',
      payload: {
        json: {
          sessionId,
          virtualWorkspace: true,
          ...(opts.groupAssigned ? { groupAssigned: true } : {}),
          workspace: { workingDir: profile, platform: process.platform },
          options: {
            providerId: opts.providerId ?? (opts.agentKind === REMOTE_AGENT_PLUGIN_ENGINE_KIND ? 'acp-plugin:example:engine' : 'provider-open'),
            model: 'model-a',
            permissionMode: 'ask',
            workingDir: profile,
          },
        },
      },
    }],
  }) as Promise<{ ok: boolean; result?: { runId: string }; error?: string }>;

  return {
    limitsFile,
    handles,
    setDefaultTurnRunning(value: boolean) { defaultTurnRunning = value; },
    setDefaultCanResume(value: boolean) { defaultCanResume = value; },
    connectController,
    caps,
    openRun,
    writeLimitsFile(limits: Record<string, unknown>) {
      fs.writeFileSync(limitsFile, JSON.stringify(limits), { mode: 0o600 });
    },
  };
}

test('Host enforces configured remote-agent-limits.json for both direct device-link and provider-group assigned tasks', async t => {
  const f = await setupFixture(t);
  f.writeLimitsFile({ perDevice: 1, total: 2, idleMinutes: 5 });

  const ctrlA = await f.connectController('ctrl-a');
  const ctrlB = await f.connectController('ctrl-b');

  const initialCaps = await f.caps(ctrlA);
  assert.equal(initialCaps.maxRuns, 1);
  assert.equal(initialCaps.idleReclaimMinutes, 5);
  assert.equal(initialCaps.runCapacityAvailable, true);

  const directOpen = await f.openRun(ctrlA, 'sess-direct-1');
  assert.equal(directOpen.ok, true, JSON.stringify(directOpen));
  await waitFor(() => f.handles.length === 1, 'direct run started');
  assert.equal((await f.caps(ctrlA)).runCapacityAvailable, false);
  assert.equal((await f.caps(ctrlB)).runCapacityAvailable, true);

  const secondDirect = await f.openRun(ctrlA, 'sess-direct-2');
  assert.equal(secondDirect.ok, false, JSON.stringify(secondDirect));
  assert.match(JSON.stringify(secondDirect), /REMOTE_AGENT_BUSY.*DEVICE_LIMIT/);

  const groupFromA = await f.openRun(ctrlA, 'sess-group-a', { groupAssigned: true });
  assert.equal(groupFromA.ok, false, JSON.stringify(groupFromA));
  assert.match(JSON.stringify(groupFromA), /REMOTE_AGENT_BUSY.*DEVICE_LIMIT/);

  const groupFromB = await f.openRun(ctrlB, 'sess-group-b', { groupAssigned: true });
  assert.equal(groupFromB.ok, true, JSON.stringify(groupFromB));
  await waitFor(() => f.handles.length === 2, 'group-assigned run started');
  assert.equal((await f.caps(ctrlB)).runCapacityAvailable, false);

  f.writeLimitsFile({ perDevice: 2, total: 2, idleMinutes: 5 });
  const raisedPerDeviceCaps = await f.caps(ctrlA);
  assert.equal(raisedPerDeviceCaps.maxRuns, 2);
  assert.equal(raisedPerDeviceCaps.runCapacityAvailable, false);

  const overTotal = await f.openRun(ctrlA, 'sess-over-total', { groupAssigned: true });
  assert.equal(overTotal.ok, false, JSON.stringify(overTotal));
  assert.match(JSON.stringify(overTotal), /REMOTE_AGENT_BUSY.*TOTAL_LIMIT/);

  const pluginGroupOverTotal = await f.openRun(ctrlB, 'sess-plugin-group', {
    agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND,
    groupAssigned: true,
  });
  assert.equal(pluginGroupOverTotal.ok, false, JSON.stringify(pluginGroupOverTotal));
  assert.match(JSON.stringify(pluginGroupOverTotal), /REMOTE_AGENT_BUSY.*TOTAL_LIMIT/);
});

test('Host enforces separate ownerPerDevice / ownerTotal limits when configured', async t => {
  const f = await setupFixture(t);
  f.writeLimitsFile({ perDevice: 8, total: 16, ownerPerDevice: 1, ownerTotal: 1, idleMinutes: 0 });

  const ctrlA = await f.connectController('ctrl-a');
  const ctrlB = await f.connectController('ctrl-b');

  assert.equal((await f.caps(ctrlA)).runCapacityAvailable, true);
  assert.equal((await f.openRun(ctrlA, 'sess-owner-1')).ok, true);
  await waitFor(() => f.handles.length === 1, 'owner run started');

  assert.equal((await f.caps(ctrlA)).runCapacityAvailable, false);
  assert.equal((await f.caps(ctrlB)).runCapacityAvailable, false);

  const deniedDevice = await f.openRun(ctrlA, 'sess-owner-2', { groupAssigned: true });
  assert.equal(deniedDevice.ok, false, JSON.stringify(deniedDevice));
  assert.match(JSON.stringify(deniedDevice), /REMOTE_AGENT_BUSY.*DEVICE_LIMIT/);

  const deniedTotal = await f.openRun(ctrlB, 'sess-owner-3', { groupAssigned: true });
  assert.equal(deniedTotal.ok, false, JSON.stringify(deniedTotal));
  assert.match(JSON.stringify(deniedTotal), /REMOTE_AGENT_BUSY.*TOTAL_LIMIT/);
});

test('Host applies remote-agent-limits.json changes immediately without restart (idleMinutes and task limits)', async t => {
  const f = await setupFixture(t);
  f.setDefaultTurnRunning(false);
  f.setDefaultCanResume(true);
  f.writeLimitsFile({ perDevice: 1, total: 2, idleMinutes: 0 });

  const ctrlA = await f.connectController('ctrl-a');
  const capsDisabled = await f.caps(ctrlA);
  assert.equal(capsDisabled.maxRuns, 1);
  assert.equal(capsDisabled.idleReclaimMinutes, 0);

  const first = await f.openRun(ctrlA, 'sess-idle-1');
  assert.equal(first.ok, true, JSON.stringify(first));
  await waitFor(() => f.handles.length === 1, 'first idle run started');
  f.handles[0].emitDone();
  await waitFor(() => f.handles[0].doneEmitted, 'first run completed turn');
  // real-wait: allow runHost event loop to observe the terminal done event
  await new Promise(resolve => setTimeout(resolve, 30));

  const blocked = await f.openRun(ctrlA, 'sess-idle-2', { groupAssigned: true });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.match(JSON.stringify(blocked), /REMOTE_AGENT_BUSY.*DEVICE_LIMIT/);
  assert.equal(f.handles[0].closed, false, 'idleMinutes=0 must not reclaim the idle run');

  f.writeLimitsFile({ perDevice: 1, total: 2, idleMinutes: 5 });
  const capsEnabled = await f.caps(ctrlA);
  assert.equal(capsEnabled.idleReclaimMinutes, 5);

  const reclaimed = await f.openRun(ctrlA, 'sess-idle-2', { groupAssigned: true });
  assert.equal(reclaimed.ok, true, JSON.stringify(reclaimed));
  await waitFor(() => f.handles[0].closed && f.handles.length === 2, 'idle run reclaimed and replacement started');

  await saveRemoteAgentLimits({ perDevice: 2, total: 4, idleMinutes: 12 });
  const capsRaised = await f.caps(ctrlA);
  assert.equal(capsRaised.maxRuns, 2);
  assert.equal(capsRaised.idleReclaimMinutes, 12);
  assert.equal(capsRaised.runCapacityAvailable, true);

  const third = await f.openRun(ctrlA, 'sess-idle-3');
  assert.equal(third.ok, true, JSON.stringify(third));
  await waitFor(() => f.handles.length === 3, 'third run started');
  assert.equal(f.handles[1].closed, false, 'second run must stay open after raising perDevice to 2');

  await saveRemoteAgentLimits(null);
  const capsDefault = await f.caps(ctrlA);
  assert.equal(capsDefault.maxRuns, 16);
  assert.equal(capsDefault.idleReclaimMinutes, 30);
});

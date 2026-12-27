import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activeOwnerScopeKey, commitVolatileAppSession } from '../../../appSessionState.js';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../device-link/invoke-context.js';
import { admitTaskAction, assertTaskActionCurrent, TaskActionAuthorizationError } from '../../../maker-ipc/taskActionAuthorization.js';
import { configureUserDataDir } from '../../../userDataPath.js';
import { addBotImConnectionRecord, secretKeyPrefixFor } from '../botImConnectionStore.js';
import { createTeammateImRuntime, type BotImRuntimePorts, type BotImTransportInstance } from '../botImConnectionRuntimeCore.js';
import type { IMStatus } from '@cindy/im';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'cindy-im-registry-'));
  configureUserDataDir(directory);
  commitVolatileAppSession('cloud', 'fixture-owner', true);
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

function fixture() {
  let epoch = 1;
  const windows = [vi.fn(), vi.fn()];
  const secrets = new Map<string, string>();
  const callbacks = new Set<(status: IMStatus) => void>();
  const guards: Array<() => void> = [];
  const dispose = vi.fn(async () => {});
  const ports: BotImRuntimePorts = {
    activeOwnerScopeKey, isAppSessionBoundaryPending: () => false,
    captureWriter() {
      const original = epoch;
      return () => { if (epoch !== original) throw new Error('LEASE_RETIRED'); };
    },
    assertWritable: () => {}, credentials: { read: key => secrets.get(key) ?? null, remove: key => secrets.delete(key) },
    readBotProfileStatus: async () => 'active', archiveLanes: async () => [], directDeliveryDirectory: () => directory,
    clearDirectDeliveries: () => {}, readWechatChannelSettings: () => ({ version: 1, workingDir: null, workingDirAvailable: true }),
    writeWechatBinding: vi.fn(() => ({ version: 1 as const, workingDir: null, workingDirAvailable: true })),
    updateRoutingIdentity: async (_id, _identity, check) => { check(); return null; },
    onConnectionsChanged: payload => windows.forEach(send => send(payload)), onWechatSettingsChanged: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const runtime = createTeammateImRuntime(ports, {
    create(_row, check) {
      guards.push(check);
      const im = { dispose, getOwnerOpenId: () => null, getStatus: () => ({ kind: 'idle' }),
        onStatusChange(listener: (status: IMStatus) => void) {
          callbacks.add(listener);
          return () => callbacks.delete(listener);
        } };
      return { kind: 'feishu', im, orchestrator: { unregister: vi.fn() } } as unknown as BotImTransportInstance;
    },
    settingsIdentity: () => ({ telegramToken: null, feishuAppId: null, discordToken: null, wecomBotId: null, dingtalkAppKey: null }),
    listKnownGroups: async () => [], removeWechatCompanionBinding: async () => {},
  });
  return { runtime, ports, secrets, windows, callbacks, guards, dispose, revoke() { epoch++; } };
}

it('shares one live transport across consumers and delivers status to both windows only for the original lease', async () => {
  const { runtime, windows, callbacks, guards, dispose, revoke } = fixture();
  const row = await addBotImConnectionRecord({ botId: 'fixture', channel: 'feishu' });
  const live = runtime.instantiate(row, () => {});
  expect(runtime.live(row.id)).toBe(live);
  expect(() => runtime.instantiate(row, () => {})).toThrow('CONNECTION_ALREADY_RUNNING');
  callbacks.forEach(listener => listener({ kind: 'idle' }));
  for (const send of windows) expect(send).toHaveBeenCalledWith(expect.objectContaining({ connections: [expect.objectContaining({ id: row.id })] }));
  revoke();
  callbacks.forEach(listener => listener({ kind: 'idle' }));
  expect(guards[0]).toThrow('LEASE_RETIRED');
  for (const send of windows) expect(send).toHaveBeenCalledTimes(1);
  dispose.mockRejectedValueOnce(new Error('still open'));
  await expect(runtime.releaseInstance(row.id, live)).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  expect(runtime.live(row.id)).toBe(live);
  await runtime.releaseInstance(row.id, live);
  const successor = runtime.instantiate(row, () => {});
  await runtime.releaseInstance(row.id, live);
  expect(runtime.live(row.id)).toBe(successor);
  expect(dispose).toHaveBeenCalledTimes(2);
  await runtime.stopBotImConnections(true);
});

it.each(['initial', 'final'])('keeps the last routing identity when a delayed write is followed by %s', async last => {
  const { runtime, ports, callbacks } = fixture();
  const row = { ...await addBotImConnectionRecord({ botId: 'fixture', channel: 'feishu' }), botContextId: 'initial' };
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const writes: string[] = [];
  ports.updateRoutingIdentity = async (_id, identity, check) => {
    if (identity === 'intermediate') {
      entered.resolve();
      await resume.promise;
    }
    check();
    writes.push(identity);
    return { ...row, botContextId: identity };
  };
  runtime.instantiate(row, () => {});
  const connect = (appId: string) => callbacks.forEach(listener => listener({ kind: 'connected', appId }));
  connect('intermediate');
  await entered.promise;
  connect('intermediate');
  connect(last);
  connect(last);
  resume.resolve();
  await vi.waitFor(() => expect(writes).toEqual(['intermediate', last]));
  expect(runtime.instances.get(row.id)?.record.botContextId).toBe(last);
  await runtime.stopBotImConnections(true);
});

it.each(['failure', 'replacement', 'owner change'])('rechecks queued identity updates after %s', async outcome => {
  const { runtime, ports, callbacks, revoke } = fixture();
  const row = await addBotImConnectionRecord({ botId: 'fixture', channel: 'feishu' });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const committed: string[] = [];
  ports.updateRoutingIdentity = async (_id, identity, check) => {
    if (identity === 'first') {
      started.resolve();
      await resume.promise;
      if (outcome === 'failure') throw new Error('temporary write failure');
    }
    check();
    committed.push(identity);
    return { ...row, botContextId: identity };
  };
  const transport = runtime.instantiate(row, () => {});
  callbacks.forEach(listener => listener({ kind: 'connected', appId: 'first' }));
  await started.promise;
  callbacks.forEach(listener => listener({ kind: 'connected', appId: 'next' }));
  if (outcome === 'replacement') {
    await runtime.releaseInstance(row.id, transport);
    runtime.instantiate(row, () => {});
  }
  if (outcome === 'owner change') revoke();
  resume.resolve();
  await vi.waitFor(() => expect(ports.log.warn).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 2));
  expect(committed).toEqual(outcome === 'failure' ? ['next'] : []);
  expect(runtime.instances.get(row.id)?.record.botContextId).toBe(outcome === 'failure' ? 'next' : row.botContextId);
  await runtime.stopBotImConnections(true);
});

it('rejects duplicate app credentials from the original registry without creating another transport', async () => {
  const { runtime, secrets, guards } = fixture();
  const row = await addBotImConnectionRecord({ botId: 'first', channel: 'feishu' });
  secrets.set(secretKeyPrefixFor(row.id) + 'feishu_bot_app_id', 'fixture-app');
  await expect(runtime.addBotImConnection({ channel: 'feishu', botId: 'second', service: 'feishu', appId: 'fixture-app', appSecret: 'fixture-secret' }))
    .rejects.toThrow('APP_IN_USE');
  expect(runtime.buildBotImConnectionListPayload().connections.map(connection => connection.id)).toEqual([row.id]);
  expect(guards).toHaveLength(0);
});

it('drains a pending WeChat binding and rejects its saved commit after switching away and back', async () => {
  const { runtime, ports } = fixture();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const editing = runtime.setWechatCompanionBinding('fixture', async commit => {
    entered.resolve();
    await resume.promise;
    commit();
  });
  await entered.promise;
  commitVolatileAppSession('cloud', 'other');
  commitVolatileAppSession('cloud', 'fixture-owner');
  const stopped = vi.fn();
  const drain = runtime.beginBotImRetirement().then(stopped);
  await expect(runtime.startBotImConnections()).rejects.toThrow('IM_RETIRED');
  expect(stopped).not.toHaveBeenCalled();
  resume.resolve();
  await expect(editing).rejects.toThrow('OWNER_SCOPE_CHANGED');
  await drain;
  expect(ports.writeWechatBinding).not.toHaveBeenCalled();
  expect(stopped).toHaveBeenCalledOnce();
});

it('creates transports and starts them outside task action and device invocation contexts', async () => {
  const { runtime } = fixture();
  const resources: AsyncResource[] = [];
  const im = () => ({
    dispose: vi.fn(async () => {}),
    getOwnerOpenId: () => null,
    getStatus: () => ({ kind: 'connected' }),
    onStatusChange: (_listener: (status: IMStatus) => void) => {
      resources.push(new AsyncResource('synthetic-status-listener'));
      return () => {};
    },
    saveCredentials: async () => {
      resources.push(new AsyncResource('synthetic-feishu-connect'));
      return { verdict: 'connected' };
    },
    init: async () => {
      resources.push(new AsyncResource('synthetic-feishu-init'));
    },
  });
  runtime.configureBotImConnectionRuntime({
    removeWechatCompanionBinding: async () => {},
    create: () => {
      resources.push(new AsyncResource('synthetic-feishu-transport'));
      return { kind: 'feishu', im: im() as never, orchestrator: { unregister: vi.fn() } as never };
    },
    settingsIdentity: () => ({ telegramToken: null, feishuAppId: null, wecomBotId: null, dingtalkAppKey: null, discordToken: null }),
    listKnownGroups: async () => [],
  });
  await addBotImConnectionRecord({ botId: 'fixture', channel: 'feishu' });
  let current = true;
  const assertCurrentSync = () => { if (!current) throw new TaskActionAuthorizationError(); };
  const call = {
    sessionId: 'setup', server: 'cindy_helper' as const, tool: 'manage_teammate_channels',
    args: { teammate_id: 'companion', operation: { action: 'adopt_personal_bot', channel: 'feishu' } },
  };
  const decision = await admitTaskAction(call, {
    key: 'adoption', ownerInput: true, delegated: true,
    assertCurrent: async () => assertCurrentSync(), assertCurrentSync,
  });
  if (!decision.ok || !decision.run) throw new Error('expected guarded adoption');
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'test', channel: 'adopt' }, () => decision.run!(async () => {
    await runtime.startBotImConnections();
    await runtime.addBotImConnection({
      botId: 'fixture', channel: 'feishu', service: 'feishu', appId: 'app', appSecret: 'secret',
    });
  }));
  current = false;
  expect(resources.length).toBeGreaterThanOrEqual(4);
  for (const resource of resources) {
    expect(resource.runInAsyncScope(() => getDeviceLinkInvokeContext())).toBeNull();
    await expect(resource.runInAsyncScope(() => assertTaskActionCurrent())).resolves.toBeUndefined();
    resource.emitDestroy();
  }
  const expired = await admitTaskAction(call, {
    key: 'adoption', ownerInput: true, delegated: true,
    assertCurrent: async () => assertCurrentSync(), assertCurrentSync,
  });
  expect(expired).toMatchObject({ ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
  await runtime.stopBotImConnections(true);
});

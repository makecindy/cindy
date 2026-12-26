import fs from 'node:fs';
import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activeOwnerScopeKey, commitVolatileAppSession, ownerScopedUserDataPath } from '../../../appSessionState.js';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../device-link/invoke-context.js';
import { admitTaskAction, assertTaskActionCurrent, TaskActionAuthorizationError } from '../../../maker-ipc/taskActionAuthorization.js';
import { configureUserDataDir } from '../../../userDataPath.js';
import { addBotImConnectionRecord, listBotImConnections, secretKeyPrefixFor } from '../botImConnectionStore.js';
import { createPersonalAdoption } from '../botImPersonalAdoptionCore.js';
import { createTeammateImRuntime, SECRET_KEYS_BY_CHANNEL, type BotImRuntimePorts, type BotImTransportInstance } from '../botImConnectionRuntimeCore.js';
import type { IMStatus } from '@cindy/im';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'cindy-im-registry-'));
  configureUserDataDir(directory);
  commitVolatileAppSession('cloud', 'fixture-owner', true);
});
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

function fixture(overrides: Partial<BotImRuntimePorts> = {}) {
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
    ...overrides,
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

it('aborts removeBotImConnectionsForBot before unbinding when bot-im-connections.json is unreadable and succeeds on retry', async () => {
  const unbindPluginConnectionsForBot = vi.fn(async () => {});
  const { runtime, ports } = fixture();
  ports.unbindPluginConnectionsForBot = unbindPluginConnectionsForBot;
  const saved = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'a1b2c3d4e5f6' });
  const target = ownerScopedUserDataPath('bot-im-connections.json');
  const before = fs.readFileSync(target, 'utf8');

  commitVolatileAppSession('cloud', 'other-owner', true);
  expect(listBotImConnections()).toEqual([]);
  commitVolatileAppSession('cloud', 'fixture-owner', true);

  const origRead = fs.readFileSync.bind(fs);
  let failRead = true;
  const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
    if (failRead && p === target) {
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    }
    return origRead(p, opts as never);
  }) as typeof fs.readFileSync);

  try {
    await expect(runtime.removeBotImConnectionsForBot('bot-a')).rejects.toThrow(/unreadable/);
    expect(unbindPluginConnectionsForBot).not.toHaveBeenCalled();
    expect(origRead(target, 'utf8')).toBe(before);

    failRead = false;
    await runtime.removeBotImConnectionsForBot('bot-a');
    expect(unbindPluginConnectionsForBot).toHaveBeenCalledWith('bot-a');
    expect(listBotImConnections().map((row) => row.id)).not.toContain(saved.id);

    const corrupt = '{"connections":';
    fs.writeFileSync(target, corrupt, 'utf8');
    await expect(runtime.removeBotImConnectionsForBot('bot-a')).resolves.toBeUndefined();
    expect(origRead(target, 'utf8')).toBe(corrupt);
  } finally {
    readSpy.mockRestore();
  }
});

it('fails assertBotImConnectionAddable before stopping the personal bot when bot-im-connections.json is unreadable', async () => {
  const { runtime } = fixture();
  await addBotImConnectionRecord({ botId: 'bot-existing', channel: 'telegram' }, { id: () => 'a1b2c3d4e5f6' });
  const target = ownerScopedUserDataPath('bot-im-connections.json');
  const before = fs.readFileSync(target, 'utf8');

  commitVolatileAppSession('cloud', 'other-owner', true);
  expect(listBotImConnections()).toEqual([]);
  commitVolatileAppSession('cloud', 'fixture-owner', true);

  const personalSecrets = new Map<string, string>([
    ['telegram-bot-token', '123456:abcdefghijklmnopqrstuvwxyz'],
    ['telegram-owner-user-id', '42'],
  ]);
  const stop = vi.fn(async () => {});
  const start = vi.fn(async () => {});
  const adoption = createPersonalAdoption({
    secrets: {
      isAvailable: () => true,
      read: (key) => personalSecrets.get(key) ?? null,
      write: (key, value) => { personalSecrets.set(key, value); return true; },
      remove: (key) => personalSecrets.delete(key),
    },
    keys: SECRET_KEYS_BY_CHANNEL,
    assertWritable: () => {},
    activeOwnerScopeKey,
    isAppSessionBoundaryPending: () => false,
    findBotImConnectionByIdentity: runtime.findBotImConnectionByIdentity,
    assertBotImConnectionAddable: runtime.assertBotImConnectionAddable,
    addBotImConnection: runtime.addBotImConnection,
    removeBotImConnection: runtime.removeBotImConnection,
    clearPersonalChannelChoice: () => false,
  });
  adoption.configureBotImPersonalAdoption({
    isReady: () => true,
    personal: {
      telegram: { identity: () => '123456:abcdefghijklmnopqrstuvwxyz', stop, start, clear: async () => {} },
    },
    telegramGroupActivation: () => undefined,
  });

  const origRead = fs.readFileSync.bind(fs);
  const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
    if (p === target) {
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    }
    return origRead(p, opts as never);
  }) as typeof fs.readFileSync);

  try {
    await expect(runtime.assertBotImConnectionAddable({
      botId: 'bot-new',
      channel: 'telegram',
      token: '123456:abcdefghijklmnopqrstuvwxyz',
      ownerUserId: '42',
    })).rejects.toThrow(/unreadable/);

    await expect(adoption.adoptPersonalBot({ botId: 'bot-new', channel: 'telegram' }))
      .rejects.toThrow(/unreadable/);
    expect(stop).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(origRead(target, 'utf8')).toBe(before);
  } finally {
    readSpy.mockRestore();
  }
});

it('aborts removeBotImConnectionsForBot when file turns unreadable mid-delete and cleans up completely on retry', async () => {
  let onWechatRead: (() => void) | undefined;
  let onArchiveLanes: (() => void) | undefined;
  const { runtime, secrets } = fixture({
    readWechatChannelSettings: () => {
      onWechatRead?.();
      return { version: 1, workingDir: null, workingDirAvailable: true };
    },
    archiveLanes: async () => {
      onArchiveLanes?.();
      return [];
    },
  });
  const saved = await addBotImConnectionRecord({ botId: 'bot-a', channel: 'feishu' }, { id: () => 'a1b2c3d4e5f6' });
  const secretKey = `${secretKeyPrefixFor(saved.id)}feishu_bot_app_id`;
  secrets.set(secretKey, 'app-mid-delete');
  const target = ownerScopedUserDataPath('bot-im-connections.json');
  const before = fs.readFileSync(target, 'utf8');

  let failStat = false;
  const origRead = fs.readFileSync.bind(fs);
  const origStat = fs.statSync.bind(fs);
  const statSpy = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, opts?: unknown) => {
    if (failStat && p === target) {
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    }
    return origStat(p, opts as never);
  }) as typeof fs.statSync);

  try {
    onWechatRead = () => { failStat = true; };
    await expect(runtime.removeBotImConnectionsForBot('bot-a')).rejects.toThrow(/unreadable/);
    expect(origRead(target, 'utf8')).toBe(before);

    failStat = false;
    onWechatRead = undefined;
    await addBotImConnectionRecord({ botId: 'bot-a', channel: 'telegram' }, { id: () => 'b2c3d4e5f6a1' });
    const withTwo = origRead(target, 'utf8');
    const doc = JSON.parse(withTwo);
    doc.connections[saved.id].botContextId = 'ctx-1';
    fs.writeFileSync(target, JSON.stringify(doc), 'utf8');

    onArchiveLanes = () => { failStat = true; };
    await expect(runtime.removeBotImConnectionsForBot('bot-a')).rejects.toThrow(/unreadable/);
    expect(secrets.has(secretKey)).toBe(false);
    expect(JSON.parse(origRead(target, 'utf8')).connections[saved.id]).toBeDefined();

    failStat = false;
    onArchiveLanes = undefined;
    await runtime.removeBotImConnectionsForBot('bot-a');
    expect(listBotImConnections().filter((row) => row.botId === 'bot-a')).toEqual([]);
  } finally {
    statSpy.mockRestore();
  }
});

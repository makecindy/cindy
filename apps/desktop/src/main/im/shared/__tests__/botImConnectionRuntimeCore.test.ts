import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { activeOwnerScopeKey, commitVolatileAppSession } from '../../../appSessionState.js';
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOwnedWorkerLedger, createOwnedWorkerReceiver, type LeadOwnedWorker } from '../orcaRemoteWorkerWorktreeCore.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeviceLinkError, deviceShareGuestPeer, deviceShareHostPeer, providerShareGuestPeer, providerShareHostPeer,
  sharedTaskGuestPeer, sharedTaskHostPeer, type InvokeResultPayload,
} from '@cindy/device-link';

import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc.js';
import type { OrcaRemotePendingReport } from '../../../shared/orcaRemoteWorker.js';
import { createOrcaTeamService, ORCA_AUTO_BRIDGE_FAILURE_HEADER, type OrcaTeamService, type OrcaTeamServiceDeps, type OrcaWorkerRecordSnapshot, type WorkerTerminalTurnCapture } from '../orcaTeamService.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { withSendToSessionLock } from '../sendToSessionLock.js';
import { createOrcaRemoteWorkerHost, type OrcaRemoteWorkerExistingSession } from '../orcaRemoteWorkerHost.js';
import { orcaModelDiscoveryFailure, throwOrcaServiceFailure } from '../orcaServiceFailure.js';
import { getWorkerCreationErrorMessage } from '../../../renderer/features/cc-agent/collaborationErrors';
import type { TFunction } from 'i18next';

const store = vi.hoisted(() => ({
  readInputDeliveryReceipts: vi.fn(async (_lead: string, ids: string[]) => ids.map(clientId => ({ clientId, state: 'pending' as const }))),
  archiveSingleWorkerSession: vi.fn(async () => undefined),
  getActiveTeamByLead: vi.fn(async () => ({ id: 'team-1' })),
  getTeamById: vi.fn(async (_teamId?: string) => ({ id: 'team-1', leadSessionId: 'lead-1' })),
  readOwnedRemoteWorkerRegistration: vi.fn(async (_entry: LeadOwnedWorker) => 'missing' as 'missing' | 'attached' | 'archived' | 'changed'),
  settleOwnedRemoteWorkerRegistration: vi.fn(async () => undefined),
  getRemoteWorkerByProxySession: vi.fn(async (_sessionId: string) => null),
  listActiveRemoteWorkers: vi.fn(async () => []),
  listUnreleasedEndedRemoteWorkers: vi.fn(async () => []),
  markWorkerRemoteReleased: vi.fn(async () => undefined),
  saveWorkerRemoteReport: vi.fn(async (_id: string, _pending: OrcaRemotePendingReport | null,
    _messageId?: string, _markWorkerDone?: boolean) => undefined),
  markWorkerRemoteStopConfirmed: vi.fn(async () => undefined),
  getWorkerRemoteReleaseState: vi.fn(async () => ({ remoteStopConfirmedAt: null as number | null, remoteReleasedAt: null as number | null })),
  saveRemoteWorkerOpen: vi.fn(async () => undefined),
  removeRemoteWorkerOpen: vi.fn(async () => undefined),
  listOrphanRemoteWorkerOpens: vi.fn(async (_sessionId?: string) => []),
  addRemoteWorker: vi.fn(async () => undefined),
  removeWorker: vi.fn(async () => undefined),
}));
vi.mock('../../localDb/orcaTeamStore.js', () => store);
vi.mock('../../localDb/agentInputQueueSnapshots.js', () => ({ readInputDeliveryReceipts: store.readInputDeliveryReceipts }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

import {
  createOrcaRemoteWorkers,
  invokeDeviceValue,
  isExecutionDeviceCandidate,
  workerArchiveFailure,
  type OrcaRemoteWorkersDeps,
} from '../orcaRemoteWorkers.js';

function device(overrides: Partial<DeviceLinkDeviceView>): DeviceLinkDeviceView {
  return {
    deviceId: 'mac-mini',
    name: 'Mac mini',
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: null,
    online: true,
    busy: false,
    remoteControlEnabled: true,
    controlEnabled: true,
    isSelf: false,
    ...overrides,
  };
}

const ok = (result: unknown): InvokeResultPayload => ({ ok: true, result }) as InvokeResultPayload;
const fail = (code: string, message: string): InvokeResultPayload =>
  ({ ok: false, error: { code, message } }) as InvokeResultPayload;

function setup(opts: {
  getOwnerToken?: () => unknown;
  devices?: DeviceLinkDeviceView[];
  directoryState?: { stale?: boolean; partial?: boolean; accountDirectory?: boolean };
  listDevices?: OrcaRemoteWorkersDeps['listDevices'];
  handle?: (deviceId: string, channel: string, args: unknown[]) => InvokeResultPayload | undefined | Promise<InvokeResultPayload | undefined>;
  getTeamService?: () => OrcaTeamService | null;
  readLeadTitle?: OrcaRemoteWorkersDeps['readLeadTitle'];
  ownedWorktrees?: Parameters<typeof createOrcaRemoteWorkers>[0]['ownedWorktrees'];
} = {}) {
  const devices = opts.devices ?? [device({})];
  const acceptedInputs = new Map<string, string>();
  const remoteInvoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
    const custom = await opts.handle?.(deviceId, channel, args);
    if (custom) return custom;
    switch (channel) {
      case 'maker:orca:remote-worker:caps':
        return ok({ version: 1 });
      case 'maker:orca:remote-worker:open':
        return ok({
          sessionId: (args[0] as { sessionId: string }).sessionId,
          workingDir: '/Users/demo/Interviews',
          model: 'claude-opus-5-5',
          agentKind: 'claude-code',
        });
      case 'local-db:sessions:get':
        return ok({ id: 'remote-1', status: 'active', agentKind: 'cc', workingDir: '/Users/demo/Interviews', model: 'm' });
      case 'local-db:history:messages':
        return ok({ items: [], terminal: null });
      case 'maker:input:enqueue':
        acceptedInputs.set((args[1] as { clientId: string }).clientId, 'cc');
        return ok({});
      case 'local-db:messages:around-client-id': {
        const clientId = args[1] as string;
        const agentKind = acceptedInputs.get(clientId);
        return ok(agentKind ? [{ clientId, role: 'user', agentKind }] : []);
      }
      case 'maker:orca:remote-worker:archive':
        return ok({ runtimeClosed: true });
      case 'maker:abort-session':
        return ok(undefined);
      case 'maker:orca:remote-worker:release':
        return ok({ released: true });
      default:
        return fail('CHANNEL_NOT_ALLOWED', channel);
    }
  });
  const workers = createOrcaRemoteWorkers({
    getOwnerToken: opts.getOwnerToken,
    ownedWorktrees: opts.ownedWorktrees,
    remoteInvoke,
    listDevices: opts.listDevices ?? (async () => ({ devices, ...opts.directoryState })),
    getTeamService: opts.getTeamService ?? (() => null),
    notifyBlockedInput: vi.fn(),
    broadcastOrcaWorkerChanged: vi.fn(),
    readLeadTitle: opts.readLeadTitle ?? (async () => '访谈整理'),
    log: { info: vi.fn(), warn: vi.fn() },
  });
  return { workers, remoteInvoke };
}

const openInput = {
  deviceId: 'mac-mini',
  workerId: 'w-1',
  teamId: 'team-1',
  leadSessionId: 'lead-1',
  label: 'transcriber',
  role: 'developer',
  agent: 'claude-code' as const,
  permissionMode: 'auto' as const,
  title: 'transcriber',
};

const proxySeed = { title: 'transcriber', agentKind: 'cc', model: 'claude-opus-5-5',
  effort: null, permissionMode: 'auto', fastMode: false };

function baseDeps() {
  return {
    getLiveSession: vi.fn(() => null),
    dispatchWorkerMessage: vi.fn(async () => ({ ok: true, local: true })),
    hasPendingWorkerInput: vi.fn(async () => true),
    archiveWorkerSession: vi.fn(async () => undefined),
    withSessionSendLock: withSendToSessionLock,
  } as unknown as OrcaTeamServiceDeps;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.saveWorkerRemoteReport.mockReset().mockResolvedValue(undefined);
  store.readOwnedRemoteWorkerRegistration.mockReset().mockResolvedValue('missing');
});

describe('invokeDeviceValue', () => {
  it('unwraps the tunnel result and keeps the original error code', async () => {
    await expect(invokeDeviceValue(async () => ok(3), 'd', 'c', [])).resolves.toBe(3);
    await expect(
      invokeDeviceValue(async () => fail('IPC_ERROR', '[NOT_FOUND] gone'), 'd', 'c', []),
    ).rejects.toMatchObject({ message: '[NOT_FOUND] gone' });
    await expect(
      invokeDeviceValue(async () => fail('DEVICE_OFFLINE', 'offline'), 'd', 'c', []),
    ).rejects.toThrow(/^\[DEVICE_OFFLINE\]/);
  });

  it('marks link errors that hit an in-flight request', async () => {
    const lost = Object.assign(new DeviceLinkError('INVOKE_TIMEOUT' as never, 'lost'), {
      inFlight: true,
    });
    await expect(
      invokeDeviceValue(async () => Promise.reject(lost), 'd', 'c', []),
    ).rejects.toMatchObject({ message: '[INVOKE_TIMEOUT] lost', inFlight: true });
  });
});

describe('execution devices', () => {
  it('reports an execution computer that disconnects during model discovery', async () => {
    const { workers, remoteInvoke } = setup({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:models' ? fail('DEVICE_OFFLINE', 'work computer disconnected') : undefined });
    try {
      const result = await workers.readModels('mac-mini', { agent: 'codex' })
        .catch(error => orcaModelDiscoveryFailure(error, true));
      expect(result).toEqual({ ok: false, errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
        message: '[DEVICE_OFFLINE] work computer disconnected' });
      expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:orca:remote-worker:models']);
    } finally { workers.stop(); }
  });

  it('only requests a catalog snapshot after the execution computer declares support', async () => {
    let supported = false;
    const result = { agentDeviceId: null, codex: [] };
    const { workers, remoteInvoke } = setup({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:caps'
        ? ok({ version: 1, ...(supported ? { modelCatalogSnapshot: true } : {}) })
        : ok(result) });
    const request = { agentDeviceId: null, snapshotOnly: true, omitLocations: true } as const;
    try {
      await expect(workers.readModels('mac-mini', request)).rejects.toThrow(/UNSUPPORTED_CAPABILITY/);
      expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:orca:remote-worker:caps']);
      supported = true;
      await expect(workers.readModels('mac-mini', request)).resolves.toEqual(result);
      expect(remoteInvoke).toHaveBeenLastCalledWith('mac-mini', 'maker:orca:remote-worker:models', [request]);
    } finally { workers.stop(); }
  });

  it('refuses a legacy catalog that ignores a requested shared model source', async () => {
    const { workers, remoteInvoke } = setup({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:models' ? ok({ codex: [] }) : undefined });
    try {
      await expect(workers.readModels('mac-mini', { agentDeviceId: 'share:original' })).rejects.toThrow(/UNSUPPORTED_CAPABILITY/);
      expect(remoteInvoke).toHaveBeenCalledTimes(1);
    } finally { workers.stop(); }
  });

  it('only offers other online desktops that allow remote control', () => {
    expect(isExecutionDeviceCandidate(device({}))).toBe(true);
    expect(isExecutionDeviceCandidate(device({ online: false }))).toBe(false);
    expect(isExecutionDeviceCandidate(device({ remoteControlEnabled: false }))).toBe(false);
    expect(isExecutionDeviceCandidate(device({ controlEnabled: false }))).toBe(false);
    expect(isExecutionDeviceCandidate(device({ isSelf: true }))).toBe(false);
    expect(isExecutionDeviceCandidate(device({ platform: 'ios' }))).toBe(false);
  });

  it('lists outdated devices as unsupported and leaves out devices that did not answer', async () => {
    const { workers } = setup({
      devices: [
        device({}),
        device({ deviceId: 'old-pc', name: 'Old PC', platform: 'win32' }),
        device({ deviceId: 'flaky', name: 'Flaky' }),
      ],
      handle: (deviceId, channel) =>
        channel !== 'maker:orca:remote-worker:caps'
          ? undefined
          : deviceId === 'old-pc'
            ? fail('CHANNEL_NOT_ALLOWED', channel)
            : deviceId === 'flaky'
              ? fail('DEVICE_OFFLINE', 'offline')
              : undefined,
    });
    await expect(workers.listExecutionDevices()).resolves.toEqual([
      { deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', supported: true },
      { deviceId: 'old-pc', name: 'Old PC', platform: 'win32', supported: false },
    ]);
  });

  it('leaves out devices whose cap check is blocked by transport policy', async () => {
    const { workers } = setup({
      devices: [
        device({}),
        device({ deviceId: 'blocked', name: 'Blocked' }),
      ],
      handle: (deviceId, channel) =>
        channel === 'maker:orca:remote-worker:caps' && deviceId === 'blocked'
          ? fail('CHANNEL_NOT_ALLOWED', 'Transport disabled by current host policy')
          : undefined,
    });
    await expect(workers.listExecutionDevices()).resolves.toEqual([
      { deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', supported: true },
    ]);
  });

  it('lists usable devices first in a stable order', async () => {
    const { workers } = setup({
      devices: [
        device({ deviceId: 'old-pc', name: 'Old PC' }),
        device({ deviceId: 'b', name: 'Beta' }),
        device({ deviceId: 'a', name: 'Alpha' }),
      ],
      handle: (deviceId, channel) =>
        channel === 'maker:orca:remote-worker:caps' && deviceId === 'old-pc'
          ? fail('CHANNEL_NOT_ALLOWED', channel)
          : undefined,
    });
    expect((await workers.listExecutionDevices()).map((d) => d.deviceId)).toEqual([
      'a',
      'b',
      'old-pc',
    ]);
  });

  it.each([
    [{}, true],
    [{ stale: true }, false],
    [{ partial: true }, false],
  ] as const)('keeps lookup provenance for directory state %j', async (directoryState, authoritative) => {
    const { workers, remoteInvoke } = setup({ directoryState });
    await expect(workers.listExecutionDirectory()).resolves.toEqual({
      authoritative,
      devices: [{ deviceId: 'mac-mini', name: 'Mac mini', platform: 'darwin', supported: true }],
    });
    expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith('mac-mini', 'maker:orca:remote-worker:caps', []);
  });
});

describe('Worker execution computer identity', () => {
  const invalid = [
    sharedTaskHostPeer('task', 'pc'), sharedTaskGuestPeer('task', 'member', 'pc'),
    deviceShareHostPeer('device', 'pc'), deviceShareGuestPeer('device', 'member', 'pc'),
    providerShareHostPeer('model', 'pc'), providerShareGuestPeer('model', 'member', 'pc'),
    'share:original', '', ' pc ', 'bad id', 'pc\u0000', 'x'.repeat(129),
  ];

  it('only probes eligible computers and rejects other targets before model reads and creation', async () => {
    const excluded = [...invalid.map(deviceId => device({ deviceId })), device({ deviceId: 'other', app: 'other-app' })];
    const cloud = device({ deviceId: 'cloud-device-0123456789abcdef01234567', busy: true });
    const { workers, remoteInvoke } = setup({ devices: [...excluded, cloud] });
    try {
      expect((await workers.listExecutionDevices()).map(row => row.deviceId)).toEqual([cloud.deviceId]);
      expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith(cloud.deviceId, 'maker:orca:remote-worker:caps', []);
      remoteInvoke.mockClear();
      for (const { deviceId } of excluded) {
        await expect(workers.readModels(deviceId, { agentDeviceId: null })).rejects.toThrow(/REMOTE_AGENT_DEVICE_UNREACHABLE/);
        await expect(workers.readRemotePluginEngineSupport(deviceId)).resolves.toBeNull();
        await expect(workers.openRemoteWorker({ ...openInput, deviceId })).resolves.toMatchObject({
          ok: false, errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
        });
      }
      expect(remoteInvoke).not.toHaveBeenCalled();
    } finally { workers.stop(); }
  });

  it('rejects invalid targets even when the directory fails and retains the ordinary computer fallback', async () => {
    const { workers, remoteInvoke } = setup({ listDevices: async () => { throw new Error('offline'); } });
    try {
      for (const deviceId of invalid) {
        await expect(workers.openRemoteWorker({ ...openInput, deviceId })).resolves.toMatchObject({
          ok: false, errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
        });
      }
      expect(remoteInvoke).not.toHaveBeenCalled();
      await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: true });
    } finally { workers.stop(); }
  });
});

describe('openRemoteWorker', () => {
  it.each([
    ['REMOTE_AGENT_SHARE_PAUSED', 'REMOTE_AGENT_SHARE_PAUSED'],
    ['REMOTE_AGENT_SHARE_REMOVED', 'REMOTE_AGENT_SHARE_REMOVED'],
    ['PROVIDER_ROUTE_UNAVAILABLE', 'PROVIDER_ROUTE_UNAVAILABLE'],
    ['DEVICE_LINK_ACCESS_REVOKED', 'DEVICE_LINK_ACCESS_REVOKED'],
    ['REMOTE_AGENT_SHARE_UNAVAILABLE', 'REMOTE_AGENT_SHARE_UNAVAILABLE'],
    ['DEVICE_LINK_DEVICE_OFFLINE', 'REMOTE_AGENT_DEVICE_UNREACHABLE'],
    ['REMOTE_AGENT_DEVICE_UNREACHABLE', 'REMOTE_AGENT_DEVICE_UNREACHABLE'],
  ])('preserves nested Agent admission failure %s as %s', async (code, expected) => {
    const { workers, remoteInvoke } = setup({ handle: (_device, channel) => {
      if (channel === 'maker:orca:remote-worker:caps') return ok({ version: 1, agentDevice: true });
      if (channel === 'maker:orca:remote-worker:open') return fail('IPC_ERROR', `[${code}] Agent route unavailable`);
      return undefined;
    } });
    try {
      await expect(workers.openRemoteWorker({ ...openInput, agentDeviceId: 'provider-pc' }))
        .resolves.toMatchObject({ ok: false, errorCode: expected,
          message: code === 'DEVICE_LINK_ACCESS_REVOKED'
            ? 'The model computer has revoked access from the task computer.' : expect.stringContaining(code) });
      expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:orca:remote-worker:open')).toHaveLength(1);
      expect(store.addRemoteWorker).not.toHaveBeenCalled();
      expect(store.removeRemoteWorkerOpen).not.toHaveBeenCalled();
    } finally { workers.stop(); }
  });

  it('sends the route default intent in the Lead data and preserves fallback effort', async () => {
    const { workers, remoteInvoke } = setup({ handle: (_device, channel, args) => {
      if (channel === 'maker:orca:remote-worker:caps') return ok({ version: 1, modelGroup: true });
      if (channel === 'maker:orca:remote-worker:open') return ok({
        sessionId: (args[0] as { sessionId: string }).sessionId, agentKind: 'claude-code',
        model: 'luna', effort: 'low', workingDir: '/worker',
      });
      return undefined;
    } });
    try {
      await expect(workers.openRemoteWorker({
        ...openInput, model: 'fallback', modelGroup: 'coding', effort: 'high', routeTaskEffort: null,
      })).resolves.toMatchObject({ ok: true, model: 'luna', proxySession: { effort: 'low' } });
      const open = remoteInvoke.mock.calls.find(([, channel]) => channel === 'maker:orca:remote-worker:open');
      expect(open?.[2][0]).toMatchObject({ modelGroup: 'coding', effort: 'high', lead: { routeTaskEffort: null } });
      expect(open?.[2][0]).not.toHaveProperty('routeTaskEffort');
    } finally { workers.stop(); }
  });

  it.each([false, true])('opens the plugin Worker on a compatible host only (%s)', async supported => {
    const route = { agent: 'acp' as const, model: 'plugin-model', agentDeviceId: 'provider-pc',
      providerId: 'acp-plugin:example:engine' };
    const { workers, remoteInvoke } = setup({ handle: (_device, channel, args) => {
      if (channel === 'maker:orca:remote-worker:caps') return ok({ version: 1, agentDevice: true,
        ...(supported ? { pluginEngines: true } : {}) });
      if (channel === 'maker:orca:remote-worker:open') return ok({
        sessionId: (args[0] as { sessionId: string }).sessionId, agentKind: 'acp',
        model: route.model, workingDir: '/worker', agentDeviceId: route.agentDeviceId, providerId: route.providerId,
      });
      return undefined;
    } });
    try {
      const result = await workers.openRemoteWorker({ ...openInput, ...route });
      const open = remoteInvoke.mock.calls.find(call => call[1] === 'maker:orca:remote-worker:open');
      if (supported) {
        expect(open?.[2][0]).toMatchObject({ agentKind: 'acp', model: route.model, providerId: route.providerId,
          agentDeviceId: route.agentDeviceId });
        expect(result).toMatchObject({ ok: true, agent: 'acp', model: route.model,
          proxySession: { agentKind: 'acp', agentDeviceId: route.agentDeviceId, providerId: route.providerId } });
      } else {
        expect(open).toBeUndefined();
        expect(result).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
      }
    } finally { workers.stop(); }
  });

  it.each([false, true])('negotiates the independent model computer (supported=%s)', async supported => {
    const { workers, remoteInvoke } = setup({ handle: (_device, channel, args) => {
      if (channel === 'maker:orca:remote-worker:caps') return ok({ version: 1, ...(supported ? { agentDevice: true } : {}) });
      if (channel === 'maker:orca:remote-worker:open') return ok({ sessionId: (args[0] as {sessionId: string}).sessionId,
        agentKind: 'codex', model: 'remote-only', workingDir: '/worker', agentDeviceId: 'provider-pc', providerId: 'openai' });
      return undefined;
    } });
    try {
      const result = await workers.openRemoteWorker({ ...openInput, agentDeviceId: 'provider-pc', model: 'remote-only' });
      if (supported) {
        expect(result).toMatchObject({ ok: true, model: 'remote-only', agentDeviceId: 'provider-pc', providerId: 'openai' });
        expect(remoteInvoke.mock.calls.find(call => call[1] === 'maker:orca:remote-worker:open')?.[2][0]).toMatchObject({ agentDeviceId: 'provider-pc' });
        if (!result.ok) throw Error('expected successful open');
        await workers.recordRemoteWorker({ ...openInput, proxySessionId: result.proxySessionId,
          proxySession: result.proxySession, remoteSessionId: result.remoteSessionId });
        expect(store.addRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
          proxySession: expect.objectContaining({ agentDeviceId: 'provider-pc' }),
        }));
      } else {
        expect(result).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
        expect(remoteInvoke.mock.calls.some(call => call[1] === 'maker:orca:remote-worker:open')).toBe(false);
      }
    } finally { workers.stop(); }
  });
  it.each([
    [false, true, false],
    [true, false, true],
    [true, undefined, true],
    [undefined, true, true],
    [undefined, undefined, false],
  ] as const)('uses admitted remote Fast %s with requested Fast %s (old hosts omit it)', async (fastMode, requested, expected) => {
    const { workers } = setup({ handle: (_device, channel, args) =>
      channel === 'maker:orca:remote-worker:open' ? ok({
        sessionId: (args[0] as { sessionId: string }).sessionId,
        agentKind: 'claude-code', model: 'device-model', workingDir: '/remote',
        ...(fastMode !== undefined ? { fastMode } : {}),
      }) : undefined });
    try {
      const result = await workers.openRemoteWorker({ ...openInput, fast: requested });
      expect(result).toMatchObject({ ok: true, proxySession: { fastMode: expected } });
      if (!result.ok) throw Error('expected successful open');
      await workers.recordRemoteWorker({ ...openInput, proxySessionId: result.proxySessionId,
        proxySession: result.proxySession, remoteSessionId: result.remoteSessionId });
      expect(store.addRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
        proxySession: expect.objectContaining({ fastMode: expected }),
      }));
    } finally { workers.stop(); }
  });

  it.each([
    ['medium', undefined, 'medium'],
    ['low', 'high', 'low'],
    ['', 'high', ''],
    [undefined, 'xhigh', 'xhigh'],
    [undefined, undefined, null],
  ] as const)('uses admitted remote effort %s with requested effort %s (old hosts omit it)', async (effort, requested, expected) => {
    const { workers } = setup({ handle: (_device, channel, args) =>
      channel === 'maker:orca:remote-worker:open' ? ok({
        sessionId: (args[0] as { sessionId: string }).sessionId,
        agentKind: 'claude-code', model: 'device-model', workingDir: '/remote',
        ...(effort !== undefined ? { effort } : {}),
      }) : undefined });
    const result = await workers.openRemoteWorker({ ...openInput, effort: requested });
    expect(result).toMatchObject({ ok: true, proxySession: { effort: expected } });
    workers.stop();
  });

  it('opens the device task and defers the local proxy until Worker association', async () => {
    const { workers, remoteInvoke } = setup();
    const result = await workers.openRemoteWorker({ ...openInput, workingDir: '/Users/demo/Interviews' });
    expect(result).toMatchObject({
      ok: true,
      agent: 'claude-code',
      model: 'claude-opus-5-5',
      workingDir: '/Users/demo/Interviews',
    });
    const open = remoteInvoke.mock.calls.find(([, channel]) => channel === 'maker:orca:remote-worker:open');
    expect(open?.[2][0]).toMatchObject({
      agentKind: 'claude-code',
      permissionMode: 'auto',
      workingDir: '/Users/demo/Interviews',
      lead: { leadSessionId: 'lead-1', leadTitle: '访谈整理', workerLabel: 'transcriber' },
    });
    expect(store.addRemoteWorker).not.toHaveBeenCalled();
    if (!result.ok) throw Error('expected successful open');
    await workers.recordRemoteWorker({ workerId: 'w-1', teamId: 'team-1', leadSessionId: 'lead-1',
      proxySessionId: result.proxySessionId, proxySession: result.proxySession,
      remoteSessionId: result.remoteSessionId, deviceId: 'mac-mini', label: 'transcriber', role: 'developer' });
    expect(store.addRemoteWorker).toHaveBeenCalledWith(expect.objectContaining({
      proxySessionId: result.proxySessionId, proxySession: proxySeed,
    }));
    workers.stop();
  });

  it('refuses an offline device without falling back to this computer', async () => {
    const { workers, remoteInvoke } = setup({ devices: [device({ online: false })] });
    await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({
      ok: false,
      errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
    });
    expect(remoteInvoke).not.toHaveBeenCalled();
    expect(store.addRemoteWorker).not.toHaveBeenCalled();
  });

  it.each(['DEVICE_OFFLINE', 'NOT_CONNECTED'])('reports a device that cannot be reached before the Worker opens as unreachable (%s)', async (code) => {
    const { workers } = setup({
      handle: (_d, channel) => channel === 'maker:orca:remote-worker:caps' ? fail(code, 'not reached') : undefined,
    });
    await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({
      ok: false,
      errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
    });
    expect(store.addRemoteWorker).not.toHaveBeenCalled();
    workers.stop();
  });

  it('reports an outdated device as unsupported', async () => {
    const { workers } = setup({
      handle: (_d, channel) =>
        channel === 'maker:orca:remote-worker:caps' ? fail('CHANNEL_NOT_ALLOWED', channel) : undefined,
    });
    await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
    });
  });

  it('explains a rejected directory on the device', async () => {
    const { workers } = setup({
      handle: (_d, channel) =>
        channel === 'maker:orca:remote-worker:open' ? fail('CHANNEL_NOT_ALLOWED', 'path guard') : undefined,
    });
    await expect(
      workers.openRemoteWorker({ ...openInput, workingDir: '/nope' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS', message: expect.stringContaining('/nope') });
  });
});

describe('start', () => {
  it('rebuilds tracking for the current account each time it runs', async () => {
    const row = {
      workerId: 'w-1',
      teamId: 'team-1',
      leadSessionId: 'lead-1',
      proxySessionId: 'proxy-1',
      deviceId: 'mac-mini',
      remoteSessionId: 'remote-1',
      label: 'transcriber',
      role: 'developer',
      lastBridgedMessageId: null,
    };
    let owner = {};
    const { workers } = setup({ getOwnerToken: () => owner });
    store.listActiveRemoteWorkers.mockResolvedValueOnce([row] as never);
    await workers.start();
    expect(workers.runtime.isRemote('proxy-1')).toBe(true);
    owner = {};
    store.listActiveRemoteWorkers.mockResolvedValueOnce([] as never);
    await workers.start();
    expect(workers.runtime.isRemote('proxy-1')).toBe(false);
    workers.stop();
  });

  it('keeps accepted reports when ensureReady starts the same owner again', async () => {
    const { workers } = setup();
    const row = { ...openInput, proxySessionId: 'proxy-1', remoteSessionId: 'remote-1', lastBridgedMessageId: null };
    store.listActiveRemoteWorkers.mockResolvedValueOnce([row] as never);
    await workers.start();
    await workers.runtime.dispatch({ proxySessionId: 'proxy-1', rawContent: 'task', clientId: 'c-1' });
    await workers.start();
    expect(store.listActiveRemoteWorkers).toHaveBeenCalledOnce();
    expect(workers.runtime.hasPendingReport('proxy-1')).toBe(true);
    workers.stop();
  });

  it('restores the TeamService report identity before tracking its durable pending input', async () => {
    const restore = vi.fn();
    const service = { restoreWorkerPendingReport: restore, captureWorkerTerminalTurn: vi.fn(() => ({ autoBridgeIdentity: {} })) };
    const { workers } = setup({ getTeamService: () => service as unknown as OrcaTeamService });
    const row = { ...openInput, proxySessionId: 'proxy-1', remoteSessionId: 'remote-1', lastBridgedMessageId: null,
      pendingReport: { clientIds: ['c-1'], baselineMessageId: null } };
    store.listActiveRemoteWorkers.mockResolvedValueOnce([row] as never);
    await workers.start();
    expect(restore).toHaveBeenCalledWith('proxy-1', row);
    expect(restore.mock.invocationCallOrder[0]).toBeLessThan(service.captureWorkerTerminalTurn.mock.invocationCallOrder[0]!);
    expect(workers.runtime.hasPendingReport('proxy-1')).toBe(true);
    workers.stop();
  });

  it('does not install an old account snapshot after another owner has restored', async () => {
    let owner = {};
    const { workers } = setup({ getOwnerToken: () => owner });
    let resolveRows!: (rows: never[]) => void;
    const gate = new Promise<never[]>((resolve) => { resolveRows = resolve; });
    store.listActiveRemoteWorkers.mockImplementationOnce(() => gate);
    const first = workers.start();
    await vi.waitFor(() => expect(store.listActiveRemoteWorkers).toHaveBeenCalledOnce());
    owner = {};
    store.listActiveRemoteWorkers.mockResolvedValueOnce([]);
    await workers.start();
    resolveRows([{ ...openInput, proxySessionId: 'old-proxy', remoteSessionId: 'remote-1' }] as never[]);
    await first;
    expect(workers.runtime.isRemote('old-proxy')).toBe(false);
    workers.stop();
  });
});

describe('wrapTeamDeps', () => {
  const restoredRow = { workerId: 'w-1', teamId: 'team-1', leadSessionId: 'lead-1',
    proxySessionId: 'proxy-1', deviceId: 'mac-mini', remoteSessionId: 'remote-1', lastBridgedMessageId: null };

  it('blocks resume, dispatch and local bootstrap detection until routing has restored', async () => {
    let restoreRows!: (rows: never[]) => void;
    store.listActiveRemoteWorkers.mockImplementationOnce(() => new Promise(resolve => { restoreRows = resolve; }));
    const { workers, remoteInvoke } = setup();
    const base = baseDeps();
    base.resumeWorkerSession = vi.fn(async () => undefined);
    const wrapped = workers.wrapTeamDeps(base);
    const starting = workers.start();
    const detecting = workers.isRemoteWorker('proxy-1');
    const resuming = wrapped.resumeWorkerSession({ sessionId: 'proxy-1' } as never, {} as never);
    const sending = wrapped.dispatchWorkerMessage({ targetSessionId: 'proxy-1', message: 'work', workerId: 'w-1',
      dispatchMeta: { source: 'mcp', context: 'send_to_worker' } } as never);
    expect(base.resumeWorkerSession).not.toHaveBeenCalled();
    expect(base.dispatchWorkerMessage).not.toHaveBeenCalled();
    restoreRows([restoredRow] as never[]);
    try {
      await starting;
      await expect(detecting).resolves.toBe(true);
      await resuming;
      await expect(sending).resolves.toMatchObject({ ok: true });
      expect(base.resumeWorkerSession).not.toHaveBeenCalled();
      expect(base.dispatchWorkerMessage).not.toHaveBeenCalled();
      expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(true);
    } finally { workers.stop(); }
  });

  it('preserves the remote input when its first-task receipt cannot be confirmed', async () => {
    const { workers, remoteInvoke } = setup({ handle: (_device, channel) =>
      channel === 'maker:input:enqueue' ? fail('INVOKE_TIMEOUT', 'lost acknowledgement') : undefined });
    store.listActiveRemoteWorkers.mockResolvedValueOnce([restoredRow] as never);
    const rollback = vi.fn();
    try {
      await workers.start();
      const result = await workers.wrapTeamDeps(baseDeps()).dispatchWorkerMessage({
        targetSessionId: 'proxy-1', message: 'work', workerId: 'w-1',
        dispatchMeta: { source: 'orca', context: 'create_worker/proxy-1/initial_task' },
        onAcceptedRollback: rollback,
      });
      expect(result).toMatchObject({ ok: false, dispatchOutcome: { code: 'DELIVERY_UNKNOWN' } });
      expect(result).not.toHaveProperty('clientId');
      expect(rollback).not.toHaveBeenCalled();
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(true);
      expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
    } finally { workers.stop(); }
  });

  it('rejects image attachments for cross-device workers instead of silently dropping them', async () => {
    const { workers, remoteInvoke } = setup();
    const base = baseDeps();
    const wrapped = workers.wrapTeamDeps(base);
    store.listActiveRemoteWorkers.mockResolvedValueOnce([restoredRow] as never);
    try {
      await workers.start();
      const result = await wrapped.dispatchWorkerMessage({
        targetSessionId: 'proxy-1', message: 'look at this', workerId: 'w-1',
        imagePaths: ['C:/tmp/a.png'],
        dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
      } as never);
      expect(result.ok).toBe(false);
      expect(result.dispatchOutcome).toMatchObject({
        code: 'SEND_FAILED', accepted: false,
        message: expect.stringContaining('image attachments'),
      });
      expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
    } finally { workers.stop(); }
  });

  it('does not fall back locally when restoring routes fails', async () => {
    store.listActiveRemoteWorkers.mockRejectedValueOnce(new Error('database unavailable'));
    const { workers } = setup();
    const base = baseDeps();
    try {
      await expect(workers.wrapTeamDeps(base).dispatchWorkerMessage({ targetSessionId: 'proxy-1' } as never))
        .rejects.toThrow('database unavailable');
      expect(base.dispatchWorkerMessage).not.toHaveBeenCalled();
    } finally { workers.stop(); }
  });

  it('rejects a pending dispatch when the database owner changes during restore', async () => {
    let owner = {};
    let restoreRows!: (rows: never[]) => void;
    store.listActiveRemoteWorkers.mockImplementationOnce(() => new Promise(resolve => { restoreRows = resolve; }));
    const { workers, remoteInvoke } = setup({ getOwnerToken: () => owner });
    const base = baseDeps();
    const sending = workers.wrapTeamDeps(base).dispatchWorkerMessage({ targetSessionId: 'proxy-1' } as never);
    const rejected = expect(sending).rejects.toThrow('owner changed');
    owner = {};
    restoreRows([restoredRow] as never[]);
    try {
      await rejected;
      expect(base.dispatchWorkerMessage).not.toHaveBeenCalled();
      expect(remoteInvoke).not.toHaveBeenCalled();
    } finally { workers.stop(); }
  });

  it('recognizes an archived durable route even though it is not polled', async () => {
    store.getRemoteWorkerByProxySession.mockResolvedValueOnce(restoredRow as never);
    const { workers } = setup();
    try {
      await expect(workers.isRemoteWorker('proxy-1')).resolves.toBe(true);
      expect(workers.runtime.isRemote('proxy-1')).toBe(false);
    } finally { workers.stop(); }
  });

  it('retries an offline rollback after restart and only then deletes the cleanup row', async () => {
    store.getRemoteWorkerByProxySession.mockResolvedValueOnce(restoredRow as never);
    store.getWorkerRemoteReleaseState.mockResolvedValueOnce({ remoteStopConfirmedAt: null, remoteReleasedAt: null,
      removeAfterRelease: true } as never);
    const first = setup({ handle: (_device, channel) => channel === 'maker:abort-session'
      ? fail('DEVICE_OFFLINE', 'offline') : undefined });
    await expect(first.workers.rollbackCreatedWorker('proxy-1')).resolves.toBe(true);
    expect(store.removeWorker).toHaveBeenCalledOnce();
    expect(store.markWorkerRemoteReleased).not.toHaveBeenCalled();
    first.workers.stop();
    store.listUnreleasedEndedRemoteWorkers.mockResolvedValueOnce([restoredRow] as never);
    store.getWorkerRemoteReleaseState.mockResolvedValueOnce({ remoteStopConfirmedAt: null, remoteReleasedAt: null,
      removeAfterRelease: true } as never);
    const second = setup();
    try {
      await second.workers.releaseEnded([]);
      expect(store.markWorkerRemoteStopConfirmed).toHaveBeenCalledOnce();
      expect(store.markWorkerRemoteReleased).toHaveBeenCalledOnce();
      expect(store.removeWorker).toHaveBeenCalledTimes(2);
      expect(second.remoteInvoke.mock.calls.map(([, channel]) => channel))
        .toEqual(['maker:abort-session', 'maker:orca:remote-worker:release']);
    } finally { second.workers.stop(); }
  });

  it.each(['maker:abort-session', 'maker:orca:remote-worker:release'] as const)(
    'stops a rollback release once the operation lease is lost while waiting on %s', async waitingOn => {
      let revoked = false;
      const check = () => { if (revoked) throw new Error('rollback lease revoked'); };
      store.getRemoteWorkerByProxySession.mockResolvedValueOnce(restoredRow as never);
      store.getWorkerRemoteReleaseState.mockResolvedValueOnce({ remoteStopConfirmedAt: null, remoteReleasedAt: null,
        removeAfterRelease: true } as never);
      const { workers, remoteInvoke } = setup({ handle: (_device, channel) => {
        if (channel === waitingOn) revoked = true;
        return undefined;
      } });
      try {
        await expect(workers.rollbackCreatedWorker('proxy-1', check)).rejects.toThrow('rollback lease revoked');
        const channels = remoteInvoke.mock.calls.map(([, channel]) => channel);
        expect(channels).toEqual(waitingOn === 'maker:abort-session'
          ? ['maker:abort-session'] : ['maker:abort-session', 'maker:orca:remote-worker:release']);
        expect(store.markWorkerRemoteStopConfirmed).toHaveBeenCalledTimes(waitingOn === 'maker:abort-session' ? 0 : 1);
        expect(store.markWorkerRemoteReleased).not.toHaveBeenCalled();
        expect(store.removeWorker).toHaveBeenCalledOnce();
      } finally { workers.stop(); }
    },
  );

  async function trackedWorker(setupOpts?: Parameters<typeof setup>[0]) {
    const ctx = setup(setupOpts);
    await ctx.workers.recordRemoteWorker({
      workerId: 'w-1',
      teamId: 'team-1',
      leadSessionId: 'lead-1',
      proxySessionId: 'proxy-1',
      proxySession: proxySeed,
      deviceId: 'mac-mini',
      remoteSessionId: 'remote-1',
      label: 'transcriber',
      role: 'developer',
      workingDir: '/Users/demo/Interviews',
    });
    return ctx;
  }

  function reportService() {
    let capture: WorkerTerminalTurnCapture = {
      sessionId: 'proxy-1', manualInterrupt: null, autoBridgeIdentity: null,
    };
    const service = {
      captureWorkerTerminalTurn: vi.fn(() => capture),
      captureWorkerText: vi.fn(),
      handleWorkerTerminalTurn: vi.fn(async () => { capture = { ...capture, autoBridgeIdentity: null }; }),
      handleWorkerTurnStarted: vi.fn(async () => undefined),
      settleReportedWorker: vi.fn(async (reported: WorkerTerminalTurnCapture) => {
        if (capture.autoBridgeIdentity === reported.autoBridgeIdentity)
          capture = { ...capture, autoBridgeIdentity: null };
      }),
    };
    const history: Array<{ id: string; clientId?: string; role: string; content: string }> = [];
    const handle = (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:input:enqueue') {
        const clientId = (args[1] as { clientId: string }).clientId;
        history.push({ id: `input-${clientId}`, clientId, role: 'user', content: 'Lead input' });
        return ok({});
      }
      if (channel === 'maker:input:get-projection') {
        return ok({ deliveryReceipts: (args[1] as { deliveryClientIds: string[] }).deliveryClientIds
          .map((clientId) => ({ clientId, state: 'accepted' })) });
      }
      if (channel === 'maker:list-active') return ok({ sessions: [] });
      if (channel === 'local-db:history:messages') {
        const roles = (args[0] as { roles: string[] }).roles;
        return ok({ items: history.filter((row) => roles.includes(row.role)).slice().reverse(), hasMore: false });
      }
      return undefined;
    };
    const onAccepted = async () => {
      capture = { sessionId: 'proxy-1', manualInterrupt: null, autoBridgeIdentity: {} };
    };
    return { service, history, handle, onAccepted, capture: () => capture };
  }

  async function trackedTeam(setupOpts: Parameters<typeof setup>[0] = {}) {
    let service!: OrcaTeamService;
    const ctx = await trackedWorker({ ...setupOpts, getTeamService: () => service });
    let worker = { id: 'w-1', teamId: 'team-1', leadSessionId: 'lead-1', sessionId: 'proxy-1',
      status: 'idle', session: { ...proxySeed, agentKind: 'claude-code' } } as OrcaWorkerRecordSnapshot;
    store.saveWorkerRemoteReport.mockImplementation(async (_id, _pending, _messageId, markWorkerDone) => {
      if (markWorkerDone) worker = { ...worker, status: 'done' };
      return undefined;
    });
    const deps = {
      ...baseDeps(),
      getWorkerLinkBySessionId: vi.fn(async () => ({ workerId: 'w-1', teamId: 'team-1',
        workerSessionId: 'proxy-1', leadSessionId: 'lead-1' })),
      listWorkersByLead: async () => [worker],
      getManualInterrupt: () => null,
      clearManualInterrupt: vi.fn(),
      hasSendToSessionLock: () => false,
      markWorkerIdle: vi.fn(async () => { worker = { ...worker, status: 'idle' }; }),
      markWorkerIdleIfStatus: vi.fn(async (_id: string, expected: string) => {
        if (worker.status !== expected) return false;
        worker = { ...worker, status: 'idle' };
        return true;
      }),
      restoreWorkerDoneIfIdle: vi.fn(async () => {
        if (worker.status !== 'idle') return false;
        worker = { ...worker, status: 'done' };
        return true;
      }),
      updateWorkerStatus: vi.fn(async (_id: string, status: OrcaWorkerRecordSnapshot['status']) => {
        worker = { ...worker, status };
      }),
      broadcastOrcaWorkerChanged: vi.fn(),
      onLeadWorkerReportsSettled: vi.fn(),
      sendAutoBridgeToLead: vi.fn(async () => ({ accepted: true })),
      log: { info: vi.fn(), warn: vi.fn() },
    };
    service = createOrcaTeamService(ctx.workers.wrapTeamDeps(deps));
    return { ...ctx, service, deps, getWorker: () => worker };
  }

  it.each([
    ['sendToWorker', 'w-1'], ['sendToWorker', 'proxy-1'],
    ['interruptWorker', 'w-1'], ['interruptWorker', 'proxy-1'],
  ] as const)('reports the resolved proxy identity for %s by %s', async (operation, targetSessionId) => {
    const h = await trackedTeam();
    try {
      await expect(h.service[operation]({ callerLeadSessionId: 'lead-1', targetSessionId, message: 'work' }))
        .resolves.toMatchObject({ ok: true, workerId: 'w-1', workerSessionId: 'proxy-1' });
      const enqueues = h.remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue');
      expect(enqueues).toEqual([['mac-mini', 'maker:input:enqueue', ['remote-1', expect.anything()]]]);
    } finally {
      h.workers.stop();
    }
  });

  it('returns an accepted first task without inferring its Agent from the session', async () => {
    const h = await trackedTeam({ handle: (_device, channel, args) => {
      if (channel === 'maker:input:enqueue') return fail('INVOKE_TIMEOUT', 'lost ACK');
      if (channel === 'maker:input:get-projection') {
        const { deliveryClientIds } = args[1] as { deliveryClientIds: string[] };
        return ok({ deliveryReceipts: deliveryClientIds.map(clientId => ({ clientId, state: 'accepted' })) });
      }
      if (channel === 'local-db:messages:around-client-id') return fail('INVOKE_TIMEOUT', 'history unavailable');
    } });
    try {
      const result = await h.service.dispatchWorkerTask({ targetSessionId: 'proxy-1', message: 'work',
        dispatchMeta: { source: 'orca', context: 'create_worker/proxy-1/initial_task' } });
      expect(result).toMatchObject({ dispatched: false, queued: true, queuedMessageId: expect.any(String) });
      if (!result.queued || !result.queuedMessageId) throw new Error('Expected a queued message ID');
      const target = { callerLeadSessionId: 'lead-1', workerRef: 'w-1' };
      await expect(h.service.listWorkerQueuedMessages(target)).resolves.toMatchObject({
        ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
      });
      await expect(h.service.cancelWorkerQueuedMessage({
        ...target, queuedMessageId: result.queuedMessageId,
      })).resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
      await expect(h.service.mergeWorkerQueuedMessages({
        ...target, queuedMessageIds: [result.queuedMessageId, 'another-id'], message: 'combined',
      })).resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
      expect(h.remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
    } finally { h.workers.stop(); }
  });
  it.each(['queued', 'persisted', 'different-turn', 'started'] as const)(
    'reports a newly created remote Worker task at the %s boundary', async boundary => {
      const h = await trackedTeam({ handle: (_device, channel, args) => {
        if (channel !== 'maker:input:get-projection') return undefined;
        const [clientId] = (args[1] as { deliveryClientIds: string[] }).deliveryClientIds;
        return ok({
          deliveryReceipts: [{ clientId, state: boundary === 'queued' ? 'pending' : 'accepted' }],
          ...(boundary === 'started' || boundary === 'different-turn'
            ? { dispatchedInput: { clientId: boundary === 'started' ? clientId : 'unrelated', agentKind: 'pi' } }
            : {}),
        });
      } });
      try {
        const result = await h.service.dispatchWorkerTask({
          targetSessionId: 'proxy-1', message: 'initial assignment',
          dispatchMeta: { source: 'test', context: 'create_worker/proxy-1/initial_task' },
        });
        expect(result).toMatchObject(boundary === 'started'
          ? { dispatched: true, agentKind: 'pi' }
          : { dispatched: false, queued: true, queuedMessageId: expect.any(String) });
        expect(h.remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
      } finally {
        h.workers.stop();
      }
    },
  );

  it.each([false, true])('keeps the Worker and adds an update hint only for an older executor (reasons=%s)', async reasons => {
    const generic = '供应电脑尚未确认此 Worker 已停止，Worker 已保留。';
    const h = await trackedTeam({ handle: (_device, channel) => {
      if (channel === 'maker:orca:remote-worker:archive') return fail('IPC_ERROR', `[UNSUPPORTED_CAPABILITY] ${generic}`);
      if (channel === 'maker:orca:remote-worker:caps') return ok({ version: 1, workerBridge: true, ...(reasons ? { archiveReasons: true } : {}) });
      return undefined;
    } });
    try {
      store.getRemoteWorkerByProxySession.mockResolvedValue(restoredRow as never);
      const result = await h.service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'w-1' });
      expect(result).toEqual({
        ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
        message: reasons ? generic : `${generic} 若 Worker 所在电脑上的 Cindy 不是最新版本，请先更新它后重试归档。`,
      });
      expect(store.archiveSingleWorkerSession).not.toHaveBeenCalled();
    } finally {
      store.getRemoteWorkerByProxySession.mockResolvedValue(null);
      h.workers.stop();
    }
  });

  it.each(['done', 'error'] as const)('archives a %s Worker only after the execution host confirms its stop', async status => {
    let confirmed = false;
    const h = await trackedTeam({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:archive'
        ? confirmed ? ok({ runtimeClosed: true }) : fail('IPC_ERROR', '[UNSUPPORTED_CAPABILITY] No stop receipt')
        : channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, workerBridge: true, archiveReasons: true }) : undefined });
    try {
      await h.deps.updateWorkerStatus('w-1', status);
      store.getRemoteWorkerByProxySession.mockResolvedValue(restoredRow as never);
      const archive = () => h.service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'w-1' });
      await expect(archive()).resolves.toEqual({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'No stop receipt' });
      expect(h.getWorker().status).toBe(status);
      expect(h.deps.clearManualInterrupt).not.toHaveBeenCalled();
      expect(store.archiveSingleWorkerSession).not.toHaveBeenCalled();
      confirmed = true;
      await expect(archive()).resolves.toMatchObject({ ok: true });
      expect(store.archiveSingleWorkerSession).toHaveBeenCalledOnce();
      expect(h.workers.runtime.isRemote('proxy-1')).toBe(false);
    } finally {
      store.getRemoteWorkerByProxySession.mockResolvedValue(null);
      h.workers.stop();
    }
  });

  it('confirms only the provider generation observed by this public archive call', async () => {
    const targets = ['first', 'second'];
    const requests: unknown[] = [];
    const h = await trackedTeam({ handle: (_device, channel, args) => {
      if (channel !== 'maker:orca:remote-worker:archive') return undefined;
      const payload = args[0] as { sessionId: string; prepare?: true; target?: { runId: string } };
      requests.push(payload);
      if (payload.prepare) return ok({ sessionId: payload.sessionId, target: { deviceId: 'lead-pc', runId: targets.shift() } });
      return payload.target?.runId === 'second' ? ok({ runtimeClosed: true }) : fail('INVOKE_TIMEOUT', 'lost reply');
    } });
    try {
      store.getRemoteWorkerByProxySession.mockResolvedValue(restoredRow as never);
      const archive = () => h.service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'w-1' });
      await expect(archive()).rejects.toThrow('lost reply');
      expect(store.archiveSingleWorkerSession).not.toHaveBeenCalled();
      await expect(archive()).resolves.toMatchObject({ ok: true });
      expect(requests).toEqual(['first', 'second'].flatMap(runId => [
        { sessionId: 'remote-1', prepare: true }, { sessionId: 'remote-1', target: { deviceId: 'lead-pc', runId } },
      ]));
    } finally {
      store.getRemoteWorkerByProxySession.mockResolvedValue(null);
      h.workers.stop();
    }
  });

  it.each(['idle', 'release'] as const)('retains remote done without background evidence but honors explicit %s', async (action) => {
    const report = reportService();
    const h = await trackedTeam({ handle: report.handle });
    try {
      await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'proxy-1', message: 'A' });
      report.history.push({ id: 'reply-a', role: 'assistant', content: 'Background work started' });
      await h.workers.runtime.pollNow();
      expect(h.getWorker().status).toBe('done');
      expect(h.workers.runtime.isTurnRunning('proxy-1')).toBe(false);
      const result = await h.service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'w-1', expectedStatus: 'done' });
      expect(result).toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });
      expect(h.getWorker().status).toBe('done');
      expect(h.remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:abort-session')).toBe(false);

      if (action === 'release') store.getRemoteWorkerByProxySession.mockResolvedValueOnce(restoredRow as never);
      await expect(action === 'idle'
        ? h.service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'w-1' })
        : h.service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'w-1', onlyIfIdle: true }))
        .resolves.toEqual(action === 'idle'
          ? { ok: true, workerId: 'w-1', remoteRuntimeRetained: true }
          : expect.objectContaining({ ok: true }));
      expect(h.getWorker().status).toBe(action === 'idle' ? 'idle' : 'done');
      expect(h.remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:abort-session')).toBe(action === 'idle');
      if (action === 'release') {
        expect(store.archiveSingleWorkerSession).toHaveBeenCalledWith('proxy-1', expect.any(Function));
        expect(h.remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:orca:remote-worker:archive')).toBe(true);
        expect(store.markWorkerRemoteReleased).toHaveBeenCalledWith('w-1');
        expect(h.workers.runtime.isRemote('proxy-1')).toBe(false);
      }
    } finally { h.workers.stop(); }
  });

  it.each(['running', 'pending-report'] as const)('refuses explicit remote release with %s', async (state) => {
    const report = reportService();
    const h = await trackedTeam({ handle: report.handle });
    let restoreRunning = () => {};
    try {
      await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'proxy-1', message: 'A' });
      if (state === 'running') {
        report.history.push({ id: 'reply-a', role: 'assistant', content: 'Reported' });
        await h.workers.runtime.pollNow();
        const running = vi.spyOn(h.workers.runtime, 'isTurnRunning').mockReturnValue(true);
        restoreRunning = () => running.mockRestore();
      }
      await expect(h.service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'w-1', onlyIfIdle: true }))
        .resolves.toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });
      expect(store.archiveSingleWorkerSession).not.toHaveBeenCalled();
      expect(h.remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:abort-session')).toBe(false);
      expect(h.workers.runtime.isRemote('proxy-1')).toBe(true);
    } finally { restoreRunning(); h.workers.stop(); }
  });

  it.each(['refused', 'retirement failed', 'unknown'] as const)(
    'reconciles a missing remote session through the Lead queue when delivery is %s', async outcome => {
      const h = await trackedTeam({ handle: (_device, channel) => {
        if (channel === 'maker:list-active') return ok({ sessions: [] });
        if (channel === 'maker:input:get-projection') return fail('IPC_ERROR', '[NOT_FOUND] Session remote-1 not found');
      } });
      try {
        await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'proxy-1', message: 'A' });
        h.deps.sendAutoBridgeToLead.mockImplementationOnce(async () => {
          if (outcome === 'retirement failed') {
            store.saveWorkerRemoteReport.mockRejectedValueOnce(new Error('storage unavailable'));
            return { accepted: true };
          }
          store.readInputDeliveryReceipts.mockResolvedValueOnce([]);
          return { accepted: false, reportRejected: outcome === 'refused', deliveryUnknown: outcome === 'unknown' };
        });
        const { runtime } = h.workers;
        await runtime.pollNow();
        expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledWith('lead-1', expect.stringContaining('无法确认'),
          'w-1', undefined, expect.any(String));
        expect(runtime.hasPendingReport('proxy-1')).toBe(true);
        expect(h.getWorker().status).toBe('error');
        await runtime.pollNow();
        await runtime.pollNow();
        expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledTimes(outcome === 'refused' ? 2 : 1);
        expect(store.saveWorkerRemoteReport).toHaveBeenLastCalledWith('w-1', null);
        expect(runtime.hasPendingReport('proxy-1')).toBe(false);
        expect(h.getWorker().status).toBe('error');
        expect(h.remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue')).toHaveLength(1);
      } finally { h.workers.stop(); }
    },
  );

  it.each([true, false])('reconciles an automatic handoff without sending twice after retirement fails (visible input: %s)', async (visibleInput) => {
    const report = reportService();
    const h = await trackedTeam({ handle: report.handle });
    try {
      await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'proxy-1', message: 'A' });
      let deliveryId: string | undefined;
      let sourceAnchor: unknown;
      h.deps.sendAutoBridgeToLead.mockImplementation(async (...args: unknown[]) => {
        const saved = store.saveWorkerRemoteReport.mock.calls.at(-1)?.[1];
        deliveryId = saved?.delivery?.clientId;
        expect(deliveryId).toBeTruthy();
        expect(args[4]).toBe(deliveryId);
        sourceAnchor = args[5];
        store.saveWorkerRemoteReport.mockRejectedValueOnce(new Error('crash after Lead queue commit'));
        return { accepted: true };
      });
      if (!visibleInput) report.history[0].content = '[UI_ACTION_TRIGGER] hidden input';
      report.history.push({ id: 'reply-a', role: 'assistant', content: 'A completed' });
      await h.workers.runtime.pollNow();
      expect(h.workers.runtime.hasPendingReport('proxy-1')).toBe(true);
      expect(h.service.hasPendingWorkerReports('lead-1')).toBe(true);
      await h.workers.runtime.pollNow();
      expect(store.readInputDeliveryReceipts).toHaveBeenCalledWith('lead-1', [deliveryId]);
      expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledOnce();
      expect(sourceAnchor).toBe(visibleInput ? report.history[0].clientId : undefined);
      expect(h.workers.runtime.hasPendingReport('proxy-1')).toBe(false);
      expect(h.service.hasPendingWorkerReports('lead-1')).toBe(false);
      expect(h.getWorker().status).toBe('done');
    } finally { h.workers.stop(); }
  });

  it('does not auto-report a turn retired by an in-flight manual report', async () => {
    const report = reportService();
    let releaseHistory!: () => void, historyEntered!: () => void;
    const historyGate = new Promise<void>(resolve => { releaseHistory = resolve; });
    const historyStarted = new Promise<void>(resolve => { historyEntered = resolve; });
    let pauseHistory = false;
    const h = await trackedTeam({ handle: async (device, channel, args) => {
      if (pauseHistory && channel === 'local-db:history:messages' && (args[0] as { roles: string[] }).roles.includes('user')) {
        historyEntered(); await historyGate;
      }
      return report.handle(device, channel, args);
    } });
    try {
      await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'proxy-1', message: 'A' });
      const input = h.remoteInvoke.mock.calls.find(([, channel]) => channel === 'maker:input:enqueue')![2][1] as { clientId: string };
      report.history.push({ id: 'reply-a', role: 'assistant', content: 'A completed' });
      pauseHistory = true;
      const poll = h.workers.runtime.pollNow();
      await historyStarted;
      let releaseManual!: () => void, manualEntered!: () => void, autoEntered!: () => void;
      const manualGate = new Promise<void>(resolve => { releaseManual = resolve; });
      const manualStarted = new Promise<void>(resolve => { manualEntered = resolve; });
      const autoStarted = new Promise<void>(resolve => { autoEntered = resolve; });
      const run = h.workers.runtime.runReportDelivery;
      const spy = vi.spyOn(h.workers.runtime, 'runReportDelivery').mockImplementation((...args) => { autoEntered(); return run(...args); });
      const manualSend = vi.fn(async () => { manualEntered(); await manualGate; return true; });
      const manual = h.workers.runReportDelivery('proxy-1', [input.clientId], manualSend, Boolean);
      await manualStarted;
      releaseHistory();
      await autoStarted;
      releaseManual();
      await Promise.all([manual, poll]);
      expect(manualSend).toHaveBeenCalledOnce();
      expect(h.deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
      expect(h.workers.runtime.hasPendingReport('proxy-1')).toBe(false);
      expect(h.service.hasPendingWorkerReports('lead-1')).toBe(false);
      spy.mockRestore();
    } finally { releaseHistory(); h.workers.stop(); }
  });

  it.each(['lookup', 'retirement'] as const)('keeps a report retryable after Team %s fails', async (failure) => {
    const report = reportService();
    const { workers, remoteInvoke, service, deps, getWorker } = await trackedTeam({ handle: report.handle });
    try {
      await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'proxy-1', message: 'A' });
      const enqueue = remoteInvoke.mock.calls.find(([, channel]) => channel === 'maker:input:enqueue')!;
      const clientId = (enqueue[2][1] as { clientId: string }).clientId;
      store.saveWorkerRemoteReport.mockClear();
      if (failure === 'lookup') deps.getWorkerLinkBySessionId.mockRejectedValueOnce(new Error('storage unavailable'));
      else store.saveWorkerRemoteReport.mockRejectedValueOnce(new Error('storage unavailable'));

      await expect(workers.captureReportSettlement('proxy-1', [clientId])()).rejects.toThrow('storage unavailable');
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(true);
      expect(service.hasPendingWorkerReports('lead-1')).toBe(true);
      expect(getWorker().status).toBe('running');
      if (failure === 'retirement') expect(store.saveWorkerRemoteReport).toHaveBeenCalledOnce();
      else expect(store.saveWorkerRemoteReport).not.toHaveBeenCalled();

      report.history.push({ id: 'result-a', role: 'assistant', content: 'A completed' });
      await workers.runtime.pollNow();
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(false);
      expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
      expect(getWorker().status).toBe('done');
      expect(deps.onLeadWorkerReportsSettled).toHaveBeenCalledOnce();
    } finally { workers.stop(); }
  });

  it('waits for the host accepted lifecycle before reporting an immediate remote reply', async () => {
    const report = reportService();
    const { workers } = await trackedWorker({ handle: report.handle, getTeamService: () => report.service as unknown as OrcaTeamService });
    const wrapped = workers.wrapTeamDeps(baseDeps());
    let finishCommit!: () => void;
    let enteredCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => { finishCommit = resolve; });
    const entered = new Promise<void>((resolve) => { enteredCommit = resolve; });
    const dispatch = wrapped.dispatchWorkerMessage({
      targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
      dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
      onAccepted: report.onAccepted,
      onAcceptedCommit: async () => { enteredCommit(); await commitGate; },
    } as never);
    try {
      await entered;
      report.history.push({ id: 'reply-1', role: 'assistant', content: 'Immediate result' });
      await workers.runtime.pollNow();
      expect(report.service.handleWorkerTerminalTurn).not.toHaveBeenCalled();
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(true);
      finishCommit();
      await dispatch;
      await workers.runtime.pollNow();
      expect(report.service.handleWorkerTerminalTurn).toHaveBeenCalledWith(expect.objectContaining({
        finalText: 'Immediate result', capture: expect.objectContaining({ sessionId: 'proxy-1' }),
      }));
    } finally {
      finishCommit();
      await dispatch;
      workers.stop();
    }
  });

  it('keeps the old terminal capture when a new dispatch commits during report persistence', async () => {
    const report = reportService();
    const { workers } = await trackedWorker({ handle: report.handle, getTeamService: () => report.service as unknown as OrcaTeamService });
    const wrapped = workers.wrapTeamDeps(baseDeps());
    const dispatch = () => wrapped.dispatchWorkerMessage({
      targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
      dispatchMeta: { source: 'mcp', context: 'send_to_worker' }, onAccepted: report.onAccepted,
    } as never);
    try {
      await dispatch();
      const firstCapture = report.capture();
      report.history.push({ id: 'reply-1', role: 'assistant', content: 'First result' });
      report.service.handleWorkerTerminalTurn.mockImplementationOnce(async () => { await dispatch(); });
      await workers.runtime.pollNow();
      expect(report.capture()).not.toBe(firstCapture);
      expect(report.service.handleWorkerTerminalTurn).toHaveBeenCalledWith(expect.objectContaining({
        finalText: 'First result', capture: firstCapture,
      }));
      expect(report.service.captureWorkerText).not.toHaveBeenCalled();
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(true);
      report.history.push({ id: 'reply-2', role: 'assistant', content: 'Second result' });
      await workers.runtime.pollNow();
      expect(report.service.handleWorkerTerminalTurn).toHaveBeenLastCalledWith(expect.objectContaining({
        finalText: 'Second result', capture: expect.objectContaining({ sessionId: 'proxy-1' }),
      }));
    } finally { workers.stop(); }
  });

  it('serializes concurrent remote sends through accepted commit so the latest reply owns the latest capture', async () => {
    const report = reportService();
    const { workers } = await trackedWorker({ handle: report.handle, getTeamService: () => report.service as unknown as OrcaTeamService });
    const wrapped = workers.wrapTeamDeps(baseDeps());
    let releaseFirst!: () => void;
    let enteredFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const entered = new Promise<void>((resolve) => { enteredFirst = resolve; });
    const params = {
      targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
      dispatchMeta: { source: 'mcp', context: 'send_to_worker' }, onAccepted: report.onAccepted,
    };
    const first = wrapped.dispatchWorkerMessage({ ...params, onAccepted: async () => {
      enteredFirst(); await firstGate; await report.onAccepted();
    } } as never);
    let second: ReturnType<typeof wrapped.dispatchWorkerMessage> | undefined;
    try {
      await entered;
      second = wrapped.dispatchWorkerMessage(params as never);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(report.history.filter((row) => row.role === 'user')).toHaveLength(0);
      releaseFirst();
      const results = await Promise.all([first, second]);
      expect(results.every((result) => result.ok)).toBe(true);
      expect(report.history.filter((row) => row.role === 'user')).toHaveLength(2);
      report.history.push({ id: 'reply-final', role: 'assistant', content: 'Latest result' });
      const latestCapture = report.capture();
      await workers.runtime.pollNow();
      expect(report.service.handleWorkerTerminalTurn).toHaveBeenCalledOnce();
      expect(report.service.handleWorkerTerminalTurn).toHaveBeenCalledWith(expect.objectContaining({
        finalText: 'Latest result', capture: latestCapture,
      }));
    } finally {
      releaseFirst();
      await first;
      await second;
      workers.stop();
    }
  });

  it.each([false, true])('restores the previous report after an accepted callback rolls back (previous=%s)', async (previous) => {
    const report = reportService();
    const { workers } = await trackedWorker({ handle: report.handle, getTeamService: () => report.service as unknown as OrcaTeamService });
    const wrapped = workers.wrapTeamDeps(baseDeps());
    const params = {
      targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
      dispatchMeta: { source: 'mcp', context: 'send_to_worker' }, onAccepted: report.onAccepted,
    };
    try {
      if (previous) {
        await wrapped.dispatchWorkerMessage(params as never);
        report.history.push({ id: 'reply-1', role: 'assistant', content: 'First result' });
      }
      const historyBeforeRejectedDispatch = report.history.slice();
      await expect(wrapped.dispatchWorkerMessage({ ...params,
        onAccepted: async () => { throw new Error('accepted lifecycle rolled back'); },
      } as never)).rejects.toThrow('accepted lifecycle rolled back');
      expect(report.history).toEqual(historyBeforeRejectedDispatch);
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(previous);
      if (previous) {
        const previousCapture = report.capture();
        await workers.runtime.pollNow();
        expect(report.service.handleWorkerTerminalTurn).toHaveBeenCalledWith(expect.objectContaining({ finalText: 'First result', capture: previousCapture }));
      }
    } finally { workers.stop(); }
  });

  it.each(['plugin source revoked', 'worker status write failed'])(
    'does not enqueue remote work when accepted preflight rejects (%s)', async message => {
      const { workers, remoteInvoke } = await trackedWorker();
      const error = new Error(message);
      const onAcceptedRollback = vi.fn(async () => undefined);
      const onAcceptedCommit = vi.fn(async () => undefined);
      try {
        await expect(workers.wrapTeamDeps(baseDeps()).dispatchWorkerMessage({
          targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
          dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
          onAccepted: async () => { throw error; }, onAcceptedRollback, onAcceptedCommit,
        })).rejects.toBe(error);
        expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
        expect(onAcceptedRollback).toHaveBeenCalledOnce();
        expect(onAcceptedCommit).not.toHaveBeenCalled();
        expect(workers.runtime.hasPendingReport('proxy-1')).toBe(false);
      } finally { workers.stop(); }
    },
  );

  it('rolls back accepted state when remote enqueue is definitively rejected', async () => {
    const { workers } = await trackedWorker({ handle: (_device, channel) =>
      channel === 'maker:input:enqueue' ? fail('PERMISSION_DENIED', 'remote control disabled') : undefined });
    const onAccepted = vi.fn(async () => undefined);
    const onAcceptedRollback = vi.fn(async () => undefined);
    const onAcceptedCommit = vi.fn(async () => undefined);
    try {
      await expect(workers.wrapTeamDeps(baseDeps()).dispatchWorkerMessage({
        targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
        dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
        onAccepted, onAcceptedRollback, onAcceptedCommit,
      })).resolves.toMatchObject({ ok: false });
      expect(onAccepted).toHaveBeenCalledOnce();
      expect(onAcceptedRollback).toHaveBeenCalledOnce();
      expect(onAcceptedCommit).not.toHaveBeenCalled();
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(false);
    } finally { workers.stop(); }
  });

  it('reconciles Team pending when B fails after A was reported during B preparation', async () => {
    let rejectEnqueue = false;
    const { workers, remoteInvoke, service, deps, getWorker } = await trackedTeam({
      handle: (_device, channel) => channel === 'maker:input:enqueue' && rejectEnqueue
        ? fail('PERMISSION_DENIED', 'remote enqueue rejected') : undefined,
    });
    let release: (() => void) | undefined;
    try {
      const params = { callerLeadSessionId: 'lead-1', targetSessionId: 'proxy-1', message: 'A' };
      await expect(service.sendToWorker(params)).resolves.toMatchObject({ ok: true });
      const firstInput = remoteInvoke.mock.calls.find(([, channel]) => channel === 'maker:input:enqueue')!;
      const clientId = (firstInput[2][1] as { clientId: string }).clientId;
      const lookup = deps.getWorkerLinkBySessionId.getMockImplementation()!;
      deps.getWorkerLinkBySessionId.mockImplementationOnce(() => new Promise(resolve => {
        release = () => { void lookup().then(resolve); };
      }));
      const settle = workers.captureReportSettlement('proxy-1', [clientId])();
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      expect(service.hasPendingWorkerReports('lead-1')).toBe(true);
      expect(deps.onLeadWorkerReportsSettled).not.toHaveBeenCalled();
      remoteInvoke.mockClear();
      rejectEnqueue = true;
      const dispatchB = service.sendToWorker({ ...params, message: 'B' });
      await vi.waitFor(() => expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', 'local-db:sessions:get', ['remote-1']));
      release!();
      await settle;
      await expect(dispatchB).resolves.toMatchObject({ ok: false });
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(false);
      expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
      expect(getWorker().status).toBe('done');
      expect(deps.onLeadWorkerReportsSettled).toHaveBeenCalledTimes(2);
    } finally { release?.(); workers.stop(); }
  });

  it('preserves accepted rejection when its rollback also fails', async () => {
    const { workers, remoteInvoke } = await trackedWorker();
    const error = new Error('permission revoked');
    const onAcceptedRollback = vi.fn(async () => { throw new Error('rollback write failed'); });
    try {
      await expect(workers.wrapTeamDeps(baseDeps()).dispatchWorkerMessage({
        targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
        dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
        onAccepted: async () => { throw error; }, onAcceptedRollback,
      })).rejects.toBe(error);
      expect(onAcceptedRollback).toHaveBeenCalledOnce();
      expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(false);
    } finally { workers.stop(); }
  });

  it('preserves accepted rejection when restoring the report record fails', async () => {
    const { workers, remoteInvoke } = await trackedWorker();
    const error = new Error('permission revoked');
    store.saveWorkerRemoteReport.mockResolvedValueOnce(undefined);
    store.saveWorkerRemoteReport.mockRejectedValueOnce(new Error('report rollback write failed'));
    const onAcceptedRollback = vi.fn(async () => undefined);
    try {
      await expect(workers.wrapTeamDeps(baseDeps()).dispatchWorkerMessage({
        targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
        dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
        onAccepted: async () => { throw error; }, onAcceptedRollback,
      })).rejects.toBe(error);
      expect(store.saveWorkerRemoteReport).toHaveBeenCalledTimes(2);
      expect(onAcceptedRollback).toHaveBeenCalledOnce();
      expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
      expect(workers.runtime.hasPendingReport('proxy-1')).toBe(false);
    } finally { workers.stop(); }
  });

  it.each(['account change', 'worker release'])(
    'rechecks the dispatch after accepted preflight (%s)', async change => {
      let owner = {};
      const { workers, remoteInvoke } = setup({ getOwnerToken: () => owner });
      workers.runtime.track(restoredRow);
      const onAcceptedRollback = vi.fn(async () => undefined);
      const onAcceptedCommit = vi.fn(async () => undefined);
      try {
        await expect(workers.wrapTeamDeps(baseDeps()).dispatchWorkerMessage({
          targetSessionId: 'proxy-1', workerId: 'w-1', message: 'task',
          dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
          onAccepted: async () => {
            await Promise.resolve();
            if (change === 'account change') owner = {};
            else workers.runtime.untrack('proxy-1');
          }, onAcceptedRollback, onAcceptedCommit,
        })).resolves.toMatchObject({ ok: false });
        expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
        expect(onAcceptedRollback).toHaveBeenCalledOnce();
        expect(onAcceptedCommit).not.toHaveBeenCalled();
      } finally { workers.stop(); }
    },
  );

  it('treats an idle remote worker as not live so dispatch reports it as resumed', async () => {
    const { workers } = await trackedWorker();
    const wrapped = workers.wrapTeamDeps(baseDeps());
    expect(wrapped.getLiveSession('proxy-1')).toBeNull();
    workers.stop();
  });

  it('leaves local workers on the existing path', async () => {
    const { workers } = await trackedWorker();
    const base = baseDeps();
    const wrapped = workers.wrapTeamDeps(base);
    await wrapped.dispatchWorkerMessage({ targetSessionId: 'local-1' } as never);
    expect(base.dispatchWorkerMessage).toHaveBeenCalledTimes(1);
    await expect(wrapped.hasPendingWorkerInput('local-1')).resolves.toBe(true);
    workers.stop();
  });

  it('sends a Lead message for a remote worker to its device', async () => {
    const { workers, remoteInvoke } = await trackedWorker();
    const base = baseDeps();
    const onAccepted = vi.fn(async () => undefined);
    const result = await workers.wrapTeamDeps(base).dispatchWorkerMessage({
      targetSessionId: 'proxy-1',
      workerId: 'w-1',
      message: '转写这段访谈',
      dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
      onAccepted,
    } as never);
    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(base.dispatchWorkerMessage).not.toHaveBeenCalled();
    expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(true);
    workers.stop();
  });

  const remoteAgentKinds = ['claude-code', 'codex', 'pi'] as const;
  const remoteSwitchCases = remoteAgentKinds.flatMap(from => remoteAgentKinds
    .filter(to => to !== from).flatMap(to => ['dispatch', 'interrupt', 'queued'].map(mode => ({ from, to, mode }))));
  it.each(remoteSwitchCases)('returns the execution device Agent after $from → $to ($mode)', async ({ from, to, mode }) => {
    let dispatchCount = 0;
    const acceptedInputs = new Map<string, string>();
    const { workers, remoteInvoke } = await trackedWorker({ handle: (_device, channel, args) => {
      if (channel === 'local-db:sessions:get') return ok({ status: 'active',
        agentKind: from === 'claude-code' ? 'cc' : from,
        workingDir: '/remote/work', model: 'remote-model' });
      if (channel === 'maker:input:enqueue') {
        dispatchCount += 1;
        if (dispatchCount === 1 || mode !== 'queued') {
          acceptedInputs.set((args[1] as { clientId: string }).clientId, dispatchCount === 1 ? from : to);
        }
        return ok({});
      }
      if (channel === 'local-db:messages:around-client-id') {
        const clientId = args[1] as string;
        const agentKind = acceptedInputs.get(clientId);
        return ok(agentKind ? [{ clientId, role: 'user', agentKind }] : []);
      }
      if (channel === 'maker:list-active') return ok({ format: 'active-sessions-v2',
        sessions: [{ sessionId: 'remote-1', isTurnRunning: mode === 'queued' }] });
      return undefined;
    } });
    try {
      const wrapped = workers.wrapTeamDeps(baseDeps());
      const params = { targetSessionId: 'proxy-1', workerId: 'w-1', message: 'Continue',
        dispatchMeta: { source: 'mcp', context: 'send_to_worker' } };
      const first = await wrapped.dispatchWorkerMessage(params);
      expect(first).toMatchObject({ ok: true, mode: 'dispatched', agentKind: from });
      if (mode === 'queued') await workers.runtime.pollNow();
      const result = await (mode === 'interrupt'
        ? wrapped.reserveWorkerMessage(params)
        : wrapped.dispatchWorkerMessage(params));
      if (mode === 'queued') {
        expect(result).toMatchObject({ ok: true, mode: 'queued' });
        expect(result).not.toHaveProperty('agentKind');
      } else {
        expect(result).toMatchObject({ ok: true, mode: 'dispatched', agentKind: to });
      }
      const enqueueCalls = remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue');
      expect(enqueueCalls).toHaveLength(2);
      expect(enqueueCalls[1]![2][1]).toMatchObject({ createOpts: { agentKind: from } });
    } finally { workers.stop(); }
  });

  it('fails the dispatch when the device is offline instead of queueing it', async () => {
    let offline = false;
    const { workers } = await trackedWorker({
      handle: () => (offline ? fail('DEVICE_OFFLINE', 'offline') : undefined),
    });
    offline = true;
    const result = await workers.wrapTeamDeps(baseDeps()).dispatchWorkerMessage({
      targetSessionId: 'proxy-1',
      workerId: 'w-1',
      message: 'x',
      dispatchMeta: { source: 'mcp', context: 'send_to_worker' },
    } as never);
    expect(result).toMatchObject({
      ok: false,
      dispatchOutcome: { kind: 'host-send', accepted: false, code: 'HOST_NOT_READY' },
    });
    workers.stop();
  });

  it.each([false, true])('waits for the one reserved stop request before enqueue (stop fails=%s)', async fails => {
    let settleStop!: (result: InvokeResultPayload) => void;
    let enteredStop!: () => void;
    const stopping = new Promise<InvokeResultPayload>(resolve => { settleStop = resolve; });
    const entered = new Promise<void>(resolve => { enteredStop = resolve; });
    const { workers, remoteInvoke } = await trackedWorker({ handle: async (_device, channel) => {
      if (channel === 'maker:abort-session') { enteredStop(); return stopping; }
      return undefined;
    } });
    const wrapped = workers.wrapTeamDeps(baseDeps());
    let outcome: Awaited<ReturnType<typeof wrapped.requestWorkerInterrupt>> | undefined;
    const reservation = wrapped.reserveWorkerMessage({
      targetSessionId: 'proxy-1', workerId: 'w-1', message: 'replacement',
      dispatchMeta: { source: 'mcp', context: 'interrupt_worker' },
      onReserved: () => wrapped.requestWorkerInterrupt('proxy-1').then(result => { outcome = result; }),
    });
    try {
      await entered;
      expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:abort-session')).toHaveLength(1);
      expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
      settleStop(fails ? fail('INVOKE_TIMEOUT', 'stop unconfirmed') : ok(undefined));
      await expect(reservation).resolves.toMatchObject({ ok: true });
      expect(outcome).toEqual({ stopOutcome: fails ? 'unconfirmed' : 'requested', queuePaused: false });
      const channels = remoteInvoke.mock.calls.map(([, channel]) => channel);
      expect(channels.filter(channel => channel === 'maker:abort-session')).toHaveLength(1);
      expect(channels.indexOf('maker:abort-session')).toBeLessThan(channels.indexOf('maker:input:enqueue'));
    } finally {
      settleStop(ok(undefined)); await reservation; workers.stop();
    }
  });

  it('stops once when reserving a remote replacement without a boundary callback', async () => {
    const { workers, remoteInvoke } = await trackedWorker();
    try {
      await expect(workers.wrapTeamDeps(baseDeps()).reserveWorkerMessage({
        targetSessionId: 'proxy-1', workerId: 'w-1', message: 'replacement',
        dispatchMeta: { source: 'mcp', context: 'interrupt_worker' },
      })).resolves.toMatchObject({ ok: true });
      expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:abort-session')).toHaveLength(1);
    } finally { workers.stop(); }
  });

  it('archives a remote worker by releasing it on the device and keeping the task there', async () => {
    const { workers, remoteInvoke } = await trackedWorker();
    store.getRemoteWorkerByProxySession.mockResolvedValueOnce({
      workerId: 'w-1',
      teamId: 'team-1',
      leadSessionId: 'lead-1',
      proxySessionId: 'proxy-1',
      deviceId: 'mac-mini',
      remoteSessionId: 'remote-1',
      lastBridgedMessageId: null,
    } as never);
    const base = baseDeps();
    await workers.wrapTeamDeps(base).archiveWorkerSession('proxy-1');
    expect(base.archiveWorkerSession).not.toHaveBeenCalled();
    expect(store.archiveSingleWorkerSession).toHaveBeenCalledWith('proxy-1', expect.any(Function));
    expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', 'maker:orca:remote-worker:archive',
      [{ sessionId: 'remote-1', prepare: true }]);
    expect(store.markWorkerRemoteReleased).toHaveBeenCalledWith('w-1');
    expect(workers.runtime.isRemote('proxy-1')).toBe(false);
  });

  it('hands the caller check to the store when it archives a remote worker', async () => {
    const { workers } = await trackedWorker();
    store.getRemoteWorkerByProxySession.mockResolvedValueOnce(restoredRow as never);
    const assertCurrent = vi.fn();
    await workers.wrapTeamDeps(baseDeps()).archiveWorkerSession('proxy-1', async () => {}, assertCurrent);
    expect(store.archiveSingleWorkerSession).toHaveBeenCalledWith('proxy-1', expect.any(Function), assertCurrent);
  });

  it.each([
    fail('CHANNEL_NOT_ALLOWED', 'old host'),
    fail('DEVICE_OFFLINE', 'offline'),
    ok({ released: true }),
  ])('keeps the proxy available to retry until the host confirms close', async response => {
    let next = response;
    const { workers, remoteInvoke } = await trackedWorker({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:archive' ? next : undefined });
    store.getRemoteWorkerByProxySession.mockResolvedValue(restoredRow as never);
    try {
      const wrapped = workers.wrapTeamDeps(baseDeps());
      await expect(wrapped.archiveWorkerSession('proxy-1')).rejects.toThrow();
      expect(store.archiveSingleWorkerSession).not.toHaveBeenCalled();
      expect(store.markWorkerRemoteReleased).not.toHaveBeenCalled();
      expect(workers.runtime.isRemote('proxy-1')).toBe(true);
      next = ok({ runtimeClosed: true });
      await wrapped.archiveWorkerSession('proxy-1');
      expect(store.archiveSingleWorkerSession).toHaveBeenCalledOnce();
      expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toEqual([
        'maker:orca:remote-worker:archive', 'maker:orca:remote-worker:archive',
      ]);
    } finally {
      store.getRemoteWorkerByProxySession.mockResolvedValue(null);
      workers.stop();
    }
  });

  it('does not tell the user to update the Worker computer when transport policy blocks archive', async () => {
    const { workers } = await trackedWorker({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:archive'
        ? fail('CHANNEL_NOT_ALLOWED', 'Transport disabled by current host policy')
        : undefined });
    store.getRemoteWorkerByProxySession.mockResolvedValue(restoredRow as never);
    try {
      const wrapped = workers.wrapTeamDeps(baseDeps());
      await expect(wrapped.archiveWorkerSession('proxy-1')).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\] 暂时连不上 Worker 所在电脑/);
    } finally {
      store.getRemoteWorkerByProxySession.mockResolvedValue(null);
      workers.stop();
    }
  });

  it('refuses dispatch from a closed proxy while the local archive is retried', async () => {
    let releasedAt: number | undefined;
    const { workers, remoteInvoke } = await trackedWorker({ handle: (_device, channel) => {
      if (channel === 'maker:orca:remote-worker:archive') {
        releasedAt = 123;
        return ok({ runtimeClosed: true });
      }
      if (channel === 'local-db:sessions:get') {
        return ok({ status: 'active', orcaRemoteLead: { releasedAt } });
      }
      return undefined;
    } });
    store.getRemoteWorkerByProxySession.mockResolvedValueOnce(restoredRow as never).mockResolvedValueOnce(restoredRow as never);
    store.archiveSingleWorkerSession.mockRejectedValueOnce(new Error('permission revoked'));
    const base = baseDeps();
    const wrapped = workers.wrapTeamDeps(base);
    try {
      await expect(wrapped.archiveWorkerSession('proxy-1')).rejects.toThrow('permission revoked');
      expect(workers.runtime.isRemote('proxy-1')).toBe(true);
      await expect(wrapped.dispatchWorkerMessage({ targetSessionId: 'proxy-1', message: 'task',
        dispatchMeta: { source: 'mcp' } } as never)).resolves.toMatchObject({ ok: false });
      expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:input:enqueue')).toBe(false);
      expect(base.dispatchWorkerMessage).not.toHaveBeenCalled();
      await wrapped.archiveWorkerSession('proxy-1');
      expect(workers.runtime.isRemote('proxy-1')).toBe(false);
    } finally { workers.stop(); }
  });

  it('retries a Lead refusal until its captured report identity is settled', async () => {
    const report = reportService();
    const { workers } = await trackedWorker({ handle: report.handle, getTeamService: () => report.service as unknown as OrcaTeamService });
    await workers.wrapTeamDeps(baseDeps()).dispatchWorkerMessage({ targetSessionId: 'proxy-1', message: 'task',
      dispatchMeta: { source: 'mcp' }, onAccepted: report.onAccepted } as never);
    report.history.push({ id: 'reply-1', role: 'assistant', content: 'Result' });
    report.service.handleWorkerTerminalTurn.mockImplementationOnce(async () => undefined);
    await workers.runtime.pollNow();
    expect(workers.runtime.hasPendingReport('proxy-1')).toBe(true);
    await workers.runtime.pollNow();
    expect(workers.runtime.hasPendingReport('proxy-1')).toBe(false);
    expect(report.service.handleWorkerTerminalTurn).toHaveBeenCalledTimes(2);
    workers.stop();
  });

  it('stops a freshly dispatched Worker without waiting for the running poll and persists that phase', async () => {
    const { workers, remoteInvoke } = await trackedWorker();
    const row = { workerId: 'w-1', deviceId: 'mac-mini', remoteSessionId: 'remote-1', remoteStopConfirmedAt: null };
    store.listUnreleasedEndedRemoteWorkers.mockResolvedValueOnce([row] as never);
    await workers.releaseEnded(['proxy-1']);
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:abort-session')).toHaveLength(1);
    expect(store.markWorkerRemoteStopConfirmed).toHaveBeenCalledWith('w-1');
    expect(store.markWorkerRemoteStopConfirmed.mock.invocationCallOrder[0]).toBeLessThan(
      remoteInvoke.mock.invocationCallOrder[remoteInvoke.mock.calls.findIndex(([, channel]) => channel === 'maker:orca:remote-worker:release')]!,
    );
    store.listUnreleasedEndedRemoteWorkers.mockResolvedValueOnce([{ ...row, remoteStopConfirmedAt: Date.now() }] as never);
    store.getWorkerRemoteReleaseState.mockResolvedValueOnce({ remoteStopConfirmedAt: Date.now(), remoteReleasedAt: null });
    await workers.releaseEnded([]);
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:abort-session')).toHaveLength(1);
    workers.stop();
  });

  it('coalesces overlapping releases and rereads phase before processing a stale snapshot', async () => {
    let releaseGate!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const releasing = new Promise<void>((resolve) => { entered = resolve; });
    const { workers, remoteInvoke } = await trackedWorker({ handle: async (_device, channel) => {
      if (channel === 'maker:orca:remote-worker:release') { entered(); await gate; }
      return undefined;
    } });
    const row = { workerId: 'w-1', deviceId: 'mac-mini', remoteSessionId: 'remote-1' };
    store.listUnreleasedEndedRemoteWorkers.mockResolvedValueOnce([row] as never).mockResolvedValueOnce([row] as never);
    const first = workers.releaseEnded(['proxy-1']);
    await releasing;
    const second = workers.releaseEnded([]);
    await vi.waitFor(() => expect(store.listUnreleasedEndedRemoteWorkers).toHaveBeenCalledTimes(2));
    releaseGate();
    await Promise.all([first, second]);
    store.getWorkerRemoteReleaseState.mockResolvedValueOnce({ remoteStopConfirmedAt: 1, remoteReleasedAt: 2 });
    store.listUnreleasedEndedRemoteWorkers.mockResolvedValueOnce([row] as never);
    await workers.releaseEnded([]);
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:abort-session')).toHaveLength(1);
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:orca:remote-worker:release')).toHaveLength(1);
    workers.stop();
  });
});

describe('remote open recovery', () => {
  it.each(['archived', 'deleted'] as const)('rejects a lost open ACK retry after the task becomes %s and releases only its marker', async status => {
    let session: OrcaRemoteWorkerExistingSession | null = null;
    const host = createOrcaRemoteWorkerHost({
      getCaller: () => ({ controllerDeviceId: 'lead-device' }),
      readSession: async () => session,
      openSession: vi.fn(async (request, lead) => {
        session = { status: 'active', orcaRemoteLead: lead, workingDir: '/remote', model: 'device-model',
          agentKind: request.agentKind, effort: 'medium' };
        return { workingDir: '/remote', model: 'device-model', agentKind: request.agentKind, effort: 'medium' };
      }),
      writeRemoteLead: async (_id, lead) => { session = { ...session!, orcaRemoteLead: lead }; },
      withSessionLock: async <T,>(_id: string, task: () => Promise<T>) => task(),
      now: () => 123,
    });
    let loseOpenReply = true;
    const handle = async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:orca:remote-worker:open') {
        try {
          const result = await host.open(args[0]);
          if (loseOpenReply) {
            loseOpenReply = false;
            session = { ...session!, status };
            return fail('INVOKE_TIMEOUT', 'ACK lost');
          }
          return ok(result);
        } catch (err) { return fail('IPC_ERROR', (err as Error).message); }
      }
      if (channel === 'local-db:sessions:get') return ok(session);
      if (channel === 'maker:orca:remote-worker:release') return ok(await host.release(args[0]));
      return undefined;
    };
    const { workers, remoteInvoke } = setup({ handle });
    try {
      await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: false });
      expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:orca:remote-worker:open')).toHaveLength(2);
      expect(store.addRemoteWorker).not.toHaveBeenCalled();
      expect(store.removeRemoteWorkerOpen).not.toHaveBeenCalled();
      const [, remoteSessionId] = store.saveRemoteWorkerOpen.mock.calls[0] as unknown as [string, string];
      const receipt = { deviceId: 'mac-mini', remoteSessionId, createdAt: Date.now() };
      store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([receipt] as never[]);
      store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([receipt] as never[]);
      await workers.releaseEnded([]);
      expect(session).toMatchObject({ status, orcaRemoteLead: { releasedAt: 123 } });
      expect(store.removeRemoteWorkerOpen).toHaveBeenCalledWith(remoteSessionId);
      expect(store.archiveSingleWorkerSession).not.toHaveBeenCalled();
      expect(remoteInvoke.mock.calls.some(([, channel]) =>
        channel === 'maker:abort-session' || channel === 'maker:input:enqueue')).toBe(false);
    } finally { workers.stop(); }
  });

  it.each(['startup failed', '[INTERNAL] startup failed'])(
    'reconciles a persisted task after a non-timeout startup error (%s)', async message => {
      let session: OrcaRemoteWorkerExistingSession | null = null;
      const host = createOrcaRemoteWorkerHost({
        getCaller: () => ({ controllerDeviceId: 'lead-device' }),
        readSession: async () => session,
        openSession: async (_request, lead) => {
          session = { status: 'active', orcaRemoteLead: lead, workingDir: '/remote', model: 'device-model',
            agentKind: 'claude-code', effort: 'medium' };
          throw new Error(message);
        },
        writeRemoteLead: async (_id, lead) => { session = { ...session!, orcaRemoteLead: lead }; },
        withSessionLock: async <T,>(_id: string, task: () => Promise<T>) => task(),
        now: () => 123,
      });
      const handle = async (_device: string, channel: string, args: unknown[]) => {
        if (channel === 'maker:orca:remote-worker:open') {
          try { return ok(await host.open(args[0])); }
          catch (err) { return fail('IPC_ERROR', (err as Error).message); }
        }
        if (channel === 'local-db:sessions:get') return ok(session);
        if (channel === 'maker:orca:remote-worker:release') return ok(await host.release(args[0]));
        return undefined;
      };
      const first = setup({ handle });
      await expect(first.workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: false });
      expect(store.saveRemoteWorkerOpen).toHaveBeenCalledOnce();
      expect(store.removeRemoteWorkerOpen).not.toHaveBeenCalled();
      const [, remoteSessionId] = store.saveRemoteWorkerOpen.mock.calls[0] as unknown as [string, string];
      first.workers.stop();
      const receipt = { deviceId: 'mac-mini', remoteSessionId, createdAt: Date.now() };
      store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([receipt] as never[]);
      store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([receipt] as never[]);
      const second = setup({ handle });
      try {
        await second.workers.releaseEnded([]);
        expect(second.remoteInvoke.mock.calls.map(([, channel]) => channel))
          .toEqual(['local-db:sessions:get', 'maker:orca:remote-worker:release']);
        expect(session!.orcaRemoteLead!.releasedAt).toBe(123);
        expect(store.removeRemoteWorkerOpen).toHaveBeenCalledWith(remoteSessionId);
        expect(store.addRemoteWorker).not.toHaveBeenCalled();
      } finally { second.workers.stop(); }
    },
  );

  it.each(['CHANNEL_NOT_ALLOWED', 'ALREADY_EXISTS'])(
    'discards a definitive rejection without touching another task (%s)', async code => {
      const { workers, remoteInvoke } = setup({ handle: (_device, channel) =>
        channel === 'maker:orca:remote-worker:open' ? fail(code, 'not created') : undefined });
      await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: false });
      expect(store.removeRemoteWorkerOpen).toHaveBeenCalledOnce();
      expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:orca:remote-worker:release')).toBe(false);
      workers.stop();
    },
  );

  it('keeps another controller on the same host unaffected by a lost cleanup ACK', async () => {
    const sessions = new Map<string, OrcaRemoteWorkerExistingSession>();
    const hostFor = (controllerDeviceId: string) => createOrcaRemoteWorkerHost({
      getCaller: () => ({ controllerDeviceId }),
      readSession: async id => sessions.get(id) ?? null,
      openSession: async (request, lead) => {
        const opened = { workingDir: '/remote', model: 'device-model', agentKind: request.agentKind, effort: 'medium' };
        sessions.set(request.sessionId, { ...opened, status: 'active', orcaRemoteLead: lead });
        if (controllerDeviceId === 'first-controller') throw new Error('startup failed');
        return opened;
      },
      writeRemoteLead: async (id, lead) => { sessions.set(id, { ...sessions.get(id)!, orcaRemoteLead: lead }); },
      withSessionLock: async <T,>(_id: string, task: () => Promise<T>) => task(),
      now: () => 123,
    });
    const firstHost = hostFor('first-controller');
    const otherHost = hostFor('other-controller');
    const otherRequest = { sessionId: 'other-task', agentKind: 'claude-code', permissionMode: 'auto', title: 'Other',
      lead: { leadSessionId: 'other-lead', leadTitle: 'Other lead', workerLabel: 'other' } };
    const before = await otherHost.open(otherRequest);
    let loseReply = true;
    const { workers } = setup({ handle: async (_device, channel, args) => {
      if (channel === 'maker:orca:remote-worker:open') {
        try { return ok(await firstHost.open(args[0])); }
        catch (err) { return fail('IPC_ERROR', (err as Error).message); }
      }
      if (channel === 'local-db:sessions:get') return ok(sessions.get(args[0] as string));
      if (channel === 'maker:orca:remote-worker:release') {
        const result = await firstHost.release(args[0]);
        if (loseReply) { loseReply = false; return fail('INVOKE_TIMEOUT', 'ACK lost'); }
        return ok(result);
      }
      return undefined;
    } });
    try {
      await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: false });
      const [, remoteSessionId] = store.saveRemoteWorkerOpen.mock.calls[0] as unknown as [string, string];
      const receipt = { deviceId: 'mac-mini', remoteSessionId, createdAt: Date.now() };
      for (let attempt = 0; attempt < 2; attempt++) {
        store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([receipt] as never[]);
        store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([receipt] as never[]);
        await workers.releaseEnded([]);
        await expect(otherHost.open(otherRequest)).resolves.toEqual(before);
        expect(sessions.get('other-task')!.orcaRemoteLead!.releasedAt).toBeUndefined();
        if (attempt === 0) expect(store.removeRemoteWorkerOpen).not.toHaveBeenCalled();
      }
      expect(store.removeRemoteWorkerOpen).toHaveBeenCalledWith(remoteSessionId);
    } finally { workers.stop(); }
  });

  it.each([false, true])('does not touch a colliding existing task after association fails (remote=%s)', async remote => {
    const existing = { workerId: 'other-worker', teamId: 'other-team', leadSessionId: 'other-lead',
      proxySessionId: 'proxy-1', deviceId: 'other-device', remoteSessionId: 'other-remote', lastBridgedMessageId: null };
    const { workers, remoteInvoke } = setup();
    if (remote) workers.runtime.track(existing);
    store.addRemoteWorker.mockRejectedValueOnce(new Error('UNIQUE constraint failed: sessions.id'));
    store.getRemoteWorkerByProxySession.mockResolvedValueOnce(remote ? existing as never : null);
    const input = { ...openInput, proxySessionId: 'proxy-1', proxySession: proxySeed, remoteSessionId: 'new-remote' };
    try {
      await expect(workers.recordRemoteWorker(input)).rejects.toThrow('UNIQUE');
      await workers.discardRemoteWorker(input);
      expect(store.removeWorker).not.toHaveBeenCalled();
      expect(store.archiveSingleWorkerSession).not.toHaveBeenCalled();
      expect(workers.runtime.isRemote('proxy-1')).toBe(remote);
      expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:orca:remote-worker:release']);
      expect(remoteInvoke.mock.calls[0]![0]).toBe('mac-mini');
      expect(store.removeRemoteWorkerOpen).toHaveBeenCalledWith('new-remote');
    } finally { workers.stop(); }
  });

  it('recovers an open abandoned before association without creating a local proxy', async () => {
    const first = setup();
    const opened = await first.workers.openRemoteWorker(openInput);
    if (!opened.ok) throw Error('expected successful open');
    expect(store.addRemoteWorker).not.toHaveBeenCalled();
    first.workers.stop();
    const receipt = { deviceId: 'mac-mini', remoteSessionId: opened.remoteSessionId, createdAt: Date.now() };
    store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([receipt] as never[]);
    store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([receipt] as never[]);
    const second = setup();
    try {
      await second.workers.releaseEnded([]);
      expect(second.remoteInvoke.mock.calls.map(([, channel]) => channel))
        .toEqual(['local-db:sessions:get', 'maker:orca:remote-worker:release']);
      expect(store.removeRemoteWorkerOpen).toHaveBeenCalledWith(opened.remoteSessionId);
      expect(store.addRemoteWorker).not.toHaveBeenCalled();
      expect(store.archiveSingleWorkerSession).not.toHaveBeenCalled();
    } finally { second.workers.stop(); }
  });

  it('rechecks an orphan snapshot after a Worker has become associated', async () => {
    const { workers, remoteInvoke } = setup();
    let deliver!: (rows: never[]) => void;
    let entered!: () => void;
    const gate = new Promise<never[]>((resolve) => { deliver = resolve; });
    const reading = new Promise<void>((resolve) => { entered = resolve; });
    store.listOrphanRemoteWorkerOpens.mockImplementationOnce(async () => { entered(); return gate; });
    const cleanup = workers.releaseEnded([]);
    await reading;
    await workers.recordRemoteWorker({ ...openInput, proxySessionId: 'proxy-1', proxySession: proxySeed, remoteSessionId: 'remote-1' });
    store.listOrphanRemoteWorkerOpens.mockResolvedValueOnce([]);
    deliver([{ deviceId: 'mac-mini', remoteSessionId: 'remote-1', createdAt: Date.now() }] as never[]);
    await cleanup;
    expect(store.listOrphanRemoteWorkerOpens).toHaveBeenLastCalledWith('remote-1');
    expect(workers.runtime.isRemote('proxy-1')).toBe(true);
    expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:orca:remote-worker:release')).toBe(false);
    workers.stop();
  });

  it('rejects an old owner open that resumes after a new account starts', async () => {
    let owner = {};
    let finishList!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { finishList = resolve; });
    const listing = new Promise<void>((resolve) => { entered = resolve; });
    const invoke = vi.fn(async () => ok({ version: 1 }));
    let first = true;
    const workers = createOrcaRemoteWorkers({ getOwnerToken: () => owner, remoteInvoke: invoke,
      listDevices: async () => { if (first) { first = false; entered(); await gate; } return { devices: [device({})] }; },
      getTeamService: () => null, notifyBlockedInput: vi.fn(), broadcastOrcaWorkerChanged: vi.fn(), readLeadTitle: async () => 'Old Lead',
      log: { info: vi.fn(), warn: vi.fn() } });
    const opening = workers.openRemoteWorker(openInput);
    const rejected = expect(opening).rejects.toThrow('owner changed');
    await listing;
    workers.stop(); owner = {};
    await workers.start();
    finishList(); await rejected;
    expect(store.saveRemoteWorkerOpen).not.toHaveBeenCalled();
    expect(store.addRemoteWorker).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    workers.stop();
  });

  it('does not associate or discard an old creation in a new account', async () => {
    let owner = {};
    const { workers, remoteInvoke } = setup({ getOwnerToken: () => owner });
    const opened = await workers.openRemoteWorker(openInput);
    if (!opened.ok) throw Error('expected successful open');
    workers.stop(); owner = {}; await workers.start();
    const record = { ...openInput, proxySessionId: opened.proxySessionId, proxySession: opened.proxySession, remoteSessionId: opened.remoteSessionId };
    await expect(workers.recordRemoteWorker(record)).rejects.toThrow('owner changed');
    await workers.discardRemoteWorker(record);
    expect(store.addRemoteWorker).not.toHaveBeenCalled();
    expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:orca:remote-worker:release')).toBe(false);
    workers.stop();
  });

  it.each([['local', null], ['mac-mini', null], ['lead-pc', 'lead-pc']] as const)(
    'opens a remote Worker with provider %s on the requested route', async (provider, expected) => {
      const { workers, remoteInvoke } = setup({ handle: (_device, channel) =>
        channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, agentDevice: true }) : undefined });
      try {
        await workers.openRemoteWorker({ ...openInput, agentDeviceId: provider });
        expect(remoteInvoke).toHaveBeenCalledWith('mac-mini', 'maker:orca:remote-worker:open',
          [expect.objectContaining({ agentDeviceId: expected })]);
      } finally { workers.stop(); }
    });

  it('reuses the same remote session id after losing an open reply', async () => {
    let opens = 0;
    const { workers, remoteInvoke } = setup({ handle: (_device, channel) => {
      if (channel === 'maker:orca:remote-worker:open' && ++opens === 1) return fail('INVOKE_TIMEOUT', 'reply lost');
      return undefined;
    } });
    await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: true });
    const calls = remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:orca:remote-worker:open');
    expect(calls).toHaveLength(2);
    expect(calls[0]![2]).toEqual(calls[1]![2]);
    expect(store.saveRemoteWorkerOpen).toHaveBeenCalledOnce();
    workers.stop();
  });

  it('retains an uncertain open for durable cleanup when both replies are lost', async () => {
    const { workers } = setup({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:open' ? fail('INVOKE_TIMEOUT', 'reply lost') : undefined });
    await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: false });
    expect(store.saveRemoteWorkerOpen).toHaveBeenCalledOnce();
    expect(store.removeRemoteWorkerOpen).not.toHaveBeenCalled();
    workers.stop();
  });

  it('keeps the receipt and does not replay an open that may have persisted', async () => {
    const { workers, remoteInvoke } = setup({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:open'
        ? fail('IPC_ERROR', '[DELIVERY_UNKNOWN] Worker creation was not confirmed') : undefined });
    await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:orca:remote-worker:open')).toHaveLength(1);
    expect(store.saveRemoteWorkerOpen).toHaveBeenCalledOnce();
    expect(store.removeRemoteWorkerOpen).not.toHaveBeenCalled();
    workers.stop();
  });

  it.each(['ALREADY_EXISTS', 'REMOTE_AGENT_SHARE_PAUSED'])('retains an uncertain open when reconciliation receives %s', async code => {
    let opens = 0;
    const { workers } = setup({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:open'
        ? fail(++opens === 1 ? 'INVOKE_TIMEOUT' : 'IPC_ERROR', `[${code}] reply lost or rejected`) : undefined });
    await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({ ok: false, errorCode: 'INTERNAL' });
    expect(store.removeRemoteWorkerOpen).not.toHaveBeenCalled();
    workers.stop();
  });

  it.each(['REMOTE_WORKDIR_NOT_FOUND', 'REMOTE_WORKDIR_NOT_DIRECTORY', 'REMOTE_WORKDIR_INVALID', 'REMOTE_WORKDIR_UNAVAILABLE'])(
    'preserves the target directory error %s', async (code) => {
      const { workers } = setup({ handle: (_device, channel) => channel === 'maker:orca:remote-worker:open' ? fail(code, 'directory unavailable') : undefined });
      await expect(workers.openRemoteWorker({ ...openInput, workingDir: '/remote/folder' })).resolves.toMatchObject({ ok: false, errorCode: code });
      workers.stop();
    },
  );

  it.each([
    ['REMOTE_WORKDIR_NOT_FOUND', 'Remote working directory does not exist.', 'dirRejected'],
    ['REMOTE_WORKDIR_NOT_DIRECTORY', 'Remote working directory is not a directory.', 'dirRejected'],
    ['REMOTE_WORKDIR_INVALID', 'Remote working directory is invalid.', 'dirRejected'],
    ['REMOTE_WORKDIR_UNAVAILABLE', 'Remote working directory is unavailable. Reconnect the network drive and try again.', 'dirUnavailable'],
  ])('preserves the old execution computer IPC_ERROR %s through the creation error toast', async (code, message, key) => {
    const { workers } = setup({ handle: (_device, channel) =>
      channel === 'maker:orca:remote-worker:open' ? fail('IPC_ERROR', `[${code}] ${message}`) : undefined });
    try {
      const result = await workers.openRemoteWorker({ ...openInput, workingDir: '/remote/gone' });
      expect(result).toMatchObject({ ok: false, errorCode: code });
      if (result.ok) throw new Error('Expected directory rejection');
      let ipcError: unknown;
      try { throwOrcaServiceFailure(result); } catch (error) { ipcError = error; }
      const t = ((key: string, options?: { device?: string }) => `${key}:${options?.device ?? ''}`) as unknown as TFunction;
      expect(getWorkerCreationErrorMessage(ipcError, t, {
        executionDeviceId: 'mac-mini', executionDeviceName: 'Mac mini', workingDir: '/remote/gone',
      }, false)).toBe(`orca.createWorker.errors.${key}:Mac mini`);
    } finally {
      workers.stop();
    }
  });

  it('fails closed when inviting a remote companion from a peer without companionWorker cap', async () => {
    const { workers, remoteInvoke } = setup();
    const res = await workers.openRemoteWorker({ ...openInput, botId: 'bot_win_1', useCompanionModelDefaults: true });
    expect(res).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(remoteInvoke.mock.calls.filter(([, channel]) => channel === 'maker:orca:remote-worker:open')).toHaveLength(0);
    workers.stop();
  });

  it('opens, persists, projects, and cleans up remote companion Workers when peer supports companionWorker', async () => {
    const { workers, remoteInvoke } = setup({
      handle: (_device, channel, args) => {
        if (channel === 'maker:orca:remote-worker:caps') {
          return { ok: true, result: { version: 1, workerBridge: true, companionWorker: true } };
        }
        if (channel === 'maker:orca:remote-worker:open') {
          const req = (args[0] ?? {}) as Record<string, unknown>;
          return {
            ok: true,
            result: {
              sessionId: String(req.sessionId ?? 'remote-session'),
              workingDir: 'C:\\repo\\cindy',
              model: 'gpt-6.2-sol',
              agentKind: 'codex',
              companion: { id: 'bot_win_1', name: 'Win 搭子', avatar: '🖥️', avatarColor: '#2563eb' },
            },
          };
        }
        return undefined;
      },
    });
    const list = await workers.listExecutionDevices();
    expect(list[0]).toMatchObject({ deviceId: 'mac-mini', supportsCompanionWorker: true });

    const opened = await workers.openRemoteWorker({
      ...openInput,
      botId: 'bot_win_1',
      useCompanionModelDefaults: true,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error('expected ok');
    expect(opened.companion).toEqual({ id: 'bot_win_1', name: 'Win 搭子', avatar: '🖥️', avatarColor: '#2563eb' });
    const openPayload = remoteInvoke.mock.calls.find(([, ch]) => ch === 'maker:orca:remote-worker:open')?.[2]?.[0];
    expect(openPayload).toMatchObject({ botId: 'bot_win_1', useCompanionModelDefaults: true });

    await workers.recordRemoteWorker({
      workerId: 'w-remote-bot',
      teamId: 'team-1',
      leadSessionId: 'lead-1',
      proxySessionId: opened.proxySessionId,
      proxySession: opened.proxySession,
      deviceId: 'mac-mini',
      remoteSessionId: opened.remoteSessionId,
      label: 'win-bot',
      role: 'Win 搭子',
      workingDir: opened.workingDir,
      companion: opened.companion,
    });
    expect(workers.workerStatusProjection(opened.proxySessionId, 'mac-mini').bot).toEqual({
      id: 'bot_win_1',
      name: 'Win 搭子',
      avatar: '🖥️',
      avatarColor: '#2563eb',
    });

    await workers.discardRemoteWorker({
      proxySessionId: opened.proxySessionId,
      deviceId: 'mac-mini',
      remoteSessionId: opened.remoteSessionId,
    });
    expect(workers.workerStatusProjection(opened.proxySessionId, 'mac-mini').bot).toBeUndefined();
    workers.stop();
  });
});

describe('remote Worker-owned worktrees', () => {
  it('matches only the same Worker checkout across path separator formats', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-windows-path-'));
    try {
      const checkoutPath = 'C:\\repo\\.cindy-worktrees\\owned';
      const sameDirectory = 'C:/repo/.cindy-worktrees/owned';
      const differentDirectory = 'C:/repo/.cindy-worktrees/other';
      const request = { action: 'open', sessionId: 'remote-1', workerId: 'w-1', teamId: 'team-1', leadSessionId: 'lead-1',
        agentKind: 'codex', workingDir: 'C:\\repo', permissionMode: 'auto', title: 'Worker',
        lead: { leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'Worker' } };
      const open = (workerPath: string, file: string) => {
        let started = false;
        const ledger = createOwnedWorkerLedger(path.join(root, file), () => {});
        const receive = createOwnedWorkerReceiver({
          ledger,
          assertAccess: () => {},
          admitWrite: () => () => {},
          withSessionLock: withSendToSessionLock,
          prepare: async () => ({ baseRepo: 'C:\\repo', commit: 'abc', repoStamp: 'repo', gitStamp: 'git' }),
          inspect: async () => started ? 'bound' : 'none',
          create: async () => ({ path: checkoutPath, branch: 'cindy/owned', generation: 'original' }),
          start: async entry => {
            started = true;
            return { sessionId: entry.sessionId, workingDir: workerPath, model: 'test-model', agentKind: 'codex' };
          },
          settle: async () => 'settled',
        });
        return { ledger, receive: () => receive('lead-device', request) };
      };
      const matching = open(sameDirectory, 'target-match.json');
      await expect(matching.receive()).resolves.toMatchObject({
        state: 'ready', worker: { workingDir: sameDirectory },
      });
      expect(matching.ledger.read().target['remote-1']).toMatchObject({ phase: 'ready', checkout: { path: checkoutPath } });
      await expect(open(differentDirectory, 'target-different.json').receive()).rejects.toThrow('Worker worktree identity changed');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { firstTitle: 'Original Lead', retriedTitle: 'Renamed Lead' },
    { firstTitle: undefined, retriedTitle: 'Recovered Lead title' },
  ])('recovers the same worktree after the Lead title changes from $firstTitle', async ({ firstTitle, retriedTitle }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-retry-title-'));
    try {
      const ledger = () => createOwnedWorkerLedger(path.join(root, 'lead.json'), () => {});
      let started = false;
      const start = vi.fn(async (sessionId: string) => {
        started = true;
        return { sessionId, workingDir: '/checkout', model: 'test-model', agentKind: 'codex' as const };
      });
      const receive = createOwnedWorkerReceiver({
        ledger: createOwnedWorkerLedger(path.join(root, 'target.json'), () => {}),
        assertAccess: () => {},
        admitWrite: () => () => {},
        withSessionLock: withSendToSessionLock,
        prepare: async () => ({ baseRepo: '/explicit-project', commit: 'abc', repoStamp: 'repo', gitStamp: 'git' }),
        inspect: async () => started ? 'bound' : 'none',
        create: async () => ({ path: '/checkout', branch: 'cindy/owned', generation: 'original' }),
        start: entry => start(entry.sessionId),
        settle: async () => 'settled',
      });
      let loseReply = true;
      const invoke = vi.fn<NonNullable<OrcaRemoteWorkersDeps['ownedWorktrees']>['invoke']>(async (_device, request, preSend) => {
        preSend();
        const result = await receive('lead-device', request);
        if (loseReply) {
          loseReply = false;
          return fail('INVOKE_TIMEOUT', 'original reply lost');
        }
        return ok(result);
      });
      const ports = { ledger, captureWrite: () => () => {}, withLeadLock: withSendToSessionLock, invoke };
      const makeLead = (readLeadTitle: OrcaRemoteWorkersDeps['readLeadTitle']) => setup({
        readLeadTitle, ownedWorktrees: ports,
        handle: (_id, channel) => channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, ownedWorktree: 1 }) : undefined,
      }).workers;
      const input = { ...openInput, agent: 'codex' as const, workingDir: '/explicit-project', worktree: { sourceBranch: 'main' } };
      const first = makeLead(async () => {
        if (firstTitle === undefined) throw new Error('title temporarily unavailable');
        return firstTitle;
      });
      const restarted = makeLead(async () => retriedTitle);
      try {
        await expect(first.openRemoteWorker(input)).resolves.toMatchObject({
          ok: false, errorCode: 'DELIVERY_UNKNOWN', message: expect.stringContaining(input.workerId),
        });
        const [original] = Object.values(ledger().read().lead);
        expect(original).toMatchObject({ phase: 'opening', workerId: input.workerId });
        await expect(restarted.openRemoteWorker({ ...input, worktree: { sourceBranch: 'feature' } }))
          .resolves.toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
        expect(invoke).toHaveBeenCalledTimes(1);

        await expect(restarted.openRemoteWorker(input)).resolves.toMatchObject({
          ok: true, remoteSessionId: original!.sessionId, proxySessionId: original!.proxySessionId,
          worktree: { branch: 'cindy/owned' },
        });
        expect(invoke).toHaveBeenCalledTimes(2);
        expect(invoke.mock.calls[1]![1]).toEqual(invoke.mock.calls[0]![1]);
        expect(invoke.mock.calls[0]![1]).toMatchObject({ lead: { leadTitle: firstTitle ?? '' } });
        expect(start).toHaveBeenCalledExactlyOnceWith(original!.sessionId);
        expect(store.addRemoteWorker).not.toHaveBeenCalled();
      } finally {
        first.stop();
        restarted.stop();
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { failure: 'remote reply lost', phase: 'archiving', archiveRequests: 2, firstError: 'DELIVERY_UNKNOWN' },
    { failure: 'local finalization interrupted', phase: 'archived', archiveRequests: 1, firstError: 'local finalization interrupted' },
  ])('finishes an attached Worker archive after $failure', async ({ failure, phase, archiveRequests, firstError }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-archive-retry-'));
    try {
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const identity = { workerId: openInput.workerId, teamId: openInput.teamId, leadSessionId: openInput.leadSessionId,
        sessionId: 'remote-1' };
      const entry: LeadOwnedWorker = {
        ...identity, label: openInput.label, deviceId: openInput.deviceId, proxySessionId: 'proxy-1',
        signature: 'original', phase: 'attached',
        ready: { ...identity, state: 'ready', branch: 'cindy/owned', generation: 'original',
          worker: { sessionId: identity.sessionId, agentKind: 'codex', model: 'test-model', workingDir: '/checkout' } },
      };
      ledger.update(draft => { draft.lead[entry.sessionId] = entry; }, () => {});
      let archived = false;
      let lostReply = failure === 'remote reply lost';
      const invoke: NonNullable<Parameters<typeof createOrcaRemoteWorkers>[0]['ownedWorktrees']>['invoke'] =
        vi.fn(async (_device, request, preSend) => {
          preSend();
          if (lostReply) {
            lostReply = false;
            return fail('INVOKE_TIMEOUT', failure);
          }
          return ok({ ...request, state: 'archived' });
        });
      store.readOwnedRemoteWorkerRegistration.mockImplementation(async () => archived ? 'archived' : 'attached');
      store.settleOwnedRemoteWorkerRegistration.mockImplementationOnce(async () => { archived = true; });
      const row = { ...entry, remoteSessionId: entry.sessionId, worktreeBranch: entry.ready?.branch };
      store.getRemoteWorkerByProxySession.mockReset().mockImplementation(async sessionId =>
        sessionId === entry.proxySessionId ? row as never : null);

      const notice = (clientId: string, senderSessionId: string, displayText: string) => ({
        clientId, text: displayText, origin: { kind: 'orca', senderSessionId, displayText },
      } as AgentInputQueuedMessage);
      const queue = [
        notice('own-failure', entry.proxySessionId, ORCA_AUTO_BRIDGE_FAILURE_HEADER),
        notice('own-result', entry.proxySessionId, 'Task completed'),
        notice('other-failure', 'proxy-2', ORCA_AUTO_BRIDGE_FAILURE_HEADER),
      ];
      let service!: OrcaTeamService;
      const { workers } = setup({ getTeamService: () => service, ownedWorktrees: {
        ledger: () => ledger, captureWrite: () => () => {}, withLeadLock: withSendToSessionLock, invoke,
      } });
      try {
        const forgetWorkerSession = vi.fn();
        service = createOrcaTeamService(workers.wrapTeamDeps({
          ...baseDeps(),
          listWorkersByLead: async () => archived ? [] : [{
            id: entry.workerId, teamId: entry.teamId, leadSessionId: entry.leadSessionId, sessionId: entry.proxySessionId,
            status: 'error', session: { ...proxySeed, agentKind: 'claude-code' },
          } as OrcaWorkerRecordSnapshot],
          clearManualInterrupt: vi.fn(),
          forgetWorkerSession,
          broadcastOrcaWorkerChanged: vi.fn(),
          getSessionQueueSnapshot: async () => ({
            pendingQueue: [...queue], consumingClientIds: [], steeringClientIds: [],
            isWorking: true, willQueue: true, queuePaused: false,
          }),
          removeQueuedMessage: (leadSessionId, clientId, item) => {
            expect(leadSessionId).toBe(entry.leadSessionId);
            const index = queue.findIndex(row => row.clientId === clientId && row === item);
            if (index < 0) return false;
            queue.splice(index, 1);
            return true;
          },
          log: { info: vi.fn(), warn: vi.fn() },
        }));
        const beforeArchive = async () => {
          if (archived) throw new Error(failure);
        };
        await expect(workers.retryOwnedArchive(entry.leadSessionId, entry.workerId, beforeArchive)).resolves.toBeUndefined();
        await expect(service.archiveWorker({ callerLeadSessionId: entry.leadSessionId, workerId: entry.workerId, beforeArchive }))
          .rejects.toThrow(firstError);
        expect(ledger.read().lead[entry.sessionId]?.phase).toBe(phase);
        expect(queue.map(item => item.clientId)).toEqual(['own-failure', 'own-result', 'other-failure']);
        expect(forgetWorkerSession).not.toHaveBeenCalled();

        await expect(workers.retryOwnedArchive(entry.leadSessionId, entry.proxySessionId, async () => {}))
          .resolves.toMatchObject({ ok: true, workerId: entry.workerId, withdrawnFailureNotices: 1 });
        expect(queue.map(item => item.clientId)).toEqual(['own-result', 'other-failure']);
        expect(forgetWorkerSession).toHaveBeenCalledExactlyOnceWith(entry.proxySessionId);
        expect(invoke).toHaveBeenCalledTimes(archiveRequests);
        expect(ledger.read().lead[entry.sessionId]?.phase).toBe('archived');
      } finally {
        workers.stop();
      }
    } finally {
      store.getRemoteWorkerByProxySession.mockReset().mockResolvedValue(null);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('requires the versioned capability before sending or recording an open intent', async () => {
    const { workers, remoteInvoke } = setup();
    await expect(workers.openRemoteWorker({ ...openInput, workingDir: '/explicit-project', worktree: {} }))
      .resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:orca:remote-worker:caps']);
    expect(store.saveRemoteWorkerOpen).not.toHaveBeenCalled();
    expect(store.addRemoteWorker).not.toHaveBeenCalled();
  });

  it('does not fall back when an older receiver refuses the new channel after a capability response', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-old-worktree-'));
    try {
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const opens = vi.fn(async () => fail('CHANNEL_NOT_ALLOWED', 'unknown channel'));
      const { workers, remoteInvoke } = setup({
        handle: (_id, channel) => channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, ownedWorktree: 1 }) : undefined,
        ownedWorktrees: { ledger: () => ledger, captureWrite: () => () => {}, withLeadLock: withSendToSessionLock, invoke: opens },
      });
      await expect(workers.openRemoteWorker({ ...openInput, workingDir: '/explicit-project', worktree: {} }))
        .resolves.toMatchObject({ ok: false });
      expect(opens).toHaveBeenCalledExactlyOnceWith('mac-mini', expect.objectContaining({ action: 'open' }), expect.any(Function));
      expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:orca:remote-worker:caps']);
      expect(store.addRemoteWorker).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('stops the owned write when authority changes while the transport waits', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-write-'));
    try {
      let send: () => void = () => { throw new Error('No write pending'); };
      let reached: () => void = () => {};
      const waiting = new Promise<void>(resolve => { reached = resolve; });
      let allowed = true;
      const writePacket = vi.fn();
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const { workers, remoteInvoke } = setup({
        handle: (_id, channel) => channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, ownedWorktree: 1 }) : undefined,
        ownedWorktrees: {
          ledger: () => ledger, captureWrite: () => () => { if (!allowed) throw new Error('[PERMISSION_DENIED] revoked'); },
          withLeadLock: withSendToSessionLock,
          invoke: async (_device, _request, preSend) => {
            await new Promise<void>(resolve => { send = resolve; reached(); });
            preSend();
            writePacket();
            return ok({ state: 'pending' });
          },
        },
      });
      const opening = workers.openRemoteWorker({ ...openInput, workingDir: '/explicit-project', worktree: {} });
      await waiting;
      allowed = false;
      send();
      await expect(opening).resolves.toMatchObject({ ok: false });
      expect(writePacket).not.toHaveBeenCalled();
      expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toEqual(['maker:orca:remote-worker:caps']);
      expect(Object.values(ledger.read().lead)).toMatchObject([{ workerId: 'w-1', phase: 'opening' }]);
      expect(store.saveRemoteWorkerOpen).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('releases the label after a matching checkout failure receipt and can open it again', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-failed-worktree-'));
    try {
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const { workers } = setup({
        handle: (_id, channel) => channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, ownedWorktree: 1 }) : undefined,
        ownedWorktrees: {
          ledger: () => ledger, captureWrite: () => () => {}, withLeadLock: withSendToSessionLock,
          invoke: async (_device, request, preSend) => {
            preSend();
            if (request.workerId === openInput.workerId) {
              return ok({ ...request, state: 'abandoned', creationFailure: 'Git post-checkout 钩子执行失败（退出码 17）' });
            }
            return ok({ ...request, state: 'ready', branch: 'cindy/owned', generation: 'next',
              worker: { sessionId: request.sessionId, agentKind: 'codex', model: 'test-model', workingDir: '/checkout' } });
          },
        },
      });
      const request = { ...openInput, workingDir: '/explicit-project', worktree: {} };
      await expect(workers.openRemoteWorker(request)).resolves.toMatchObject({
        ok: false, errorCode: 'WORKTREE_CREATION_FAILED', message: expect.stringContaining('退出码 17'),
      });
      expect(store.addRemoteWorker).not.toHaveBeenCalled();
      await expect(workers.findPendingOwnedWorker(request)).resolves.toBeUndefined();
      expect(Object.values(ledger.read().lead)).toMatchObject([{ workerId: request.workerId, phase: 'archived' }]);
      await expect(workers.openRemoteWorker({ ...request, workerId: 'w-retry' })).resolves.toMatchObject({
        ok: true, worktree: { branch: 'cindy/owned' },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not release an opening after a checkout failure receipt for a different Worker', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mismatched-failure-'));
    try {
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const { workers } = setup({
        handle: (_id, channel) => channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, ownedWorktree: 1 }) : undefined,
        ownedWorktrees: {
          ledger: () => ledger, captureWrite: () => () => {}, withLeadLock: withSendToSessionLock,
          invoke: async (_device, request) => ok({ ...request, workerId: 'wrong-worker', state: 'abandoned',
            creationFailure: 'Git post-checkout 钩子执行失败（退出码 17）' }),
        },
      });
      const request = { ...openInput, workingDir: '/explicit-project', worktree: {} };
      await expect(workers.openRemoteWorker(request)).resolves.toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
      expect(Object.values(ledger.read().lead)).toMatchObject([{ workerId: request.workerId, phase: 'opening' }]);
      await expect(workers.findPendingOwnedWorker(request)).resolves.toMatchObject({ workerId: request.workerId });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([undefined, '/execution/project/.cindy-worktrees/retained'])(
    'releases an unattached name only after a matching terminal cleanup receipt (%s)',
    async retainedWorktreePath => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-precreated-settlement-'));
      try {
        const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
        const cleanupReplies = [
          fail('IPC_ERROR', '[PERMISSION_DENIED] Worker worktree access changed'),
          fail('DEVICE_OFFLINE', 'device offline'),
          fail('INVOKE_TIMEOUT', 'response lost'),
          ok({ state: 'abandoned', workerId: 'unrelated-worker', retainedWorktreePath }),
          ok({ state: 'abandoned', retainedWorktreePath }),
        ];
        const invoke = vi.fn<NonNullable<OrcaRemoteWorkersDeps['ownedWorktrees']>['invoke']>(
          async (_device, request, preSend) => {
            preSend();
            if (request.action === 'abandon') {
              const reply = cleanupReplies.shift()!;
              return reply.ok ? ok({ ...request, ...reply.result as object }) : reply;
            }
            if (request.workerId === openInput.workerId) return ok({ ...request, state: 'pending' });
            return ok({ ...request, state: 'ready', branch: 'cindy/owned', generation: 'new',
              worker: { sessionId: request.sessionId, agentKind: 'codex', model: 'test-model', workingDir: '/checkout' } });
          },
        );
        const { workers } = setup({
          handle: (_device, channel) => channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, ownedWorktree: 1 }) : undefined,
          ownedWorktrees: { ledger: () => ledger, captureWrite: () => () => {}, withLeadLock: withSendToSessionLock, invoke },
        });
        const request = { ...openInput, workingDir: '/explicit-project', worktree: {} };
        await expect(workers.openRemoteWorker(request)).resolves.toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN' });
        for (const errorCode of ['PERMISSION_DENIED', 'DELIVERY_UNKNOWN', 'DELIVERY_UNKNOWN', 'DELIVERY_UNKNOWN']) {
          await expect(workers.retryOwnedArchive(request.leadSessionId, request.workerId, async () => {}).catch(workerArchiveFailure))
            .resolves.toMatchObject({ ok: false, errorCode });
          await expect(workers.findPendingOwnedWorker(request)).rejects.toThrow(request.workerId);
        }
        await expect(workers.retryOwnedArchive(request.leadSessionId, request.workerId, async () => {}))
          .resolves.toEqual({ ok: true, workerId: request.workerId, retainedWorktreePath });
        expect(invoke.mock.calls.slice(1).map(([, request]) => [request.action, request.workerId]))
          .toEqual(Array.from({ length: 5 }, () => ['abandon', request.workerId]));
        expect(store.addRemoteWorker).not.toHaveBeenCalled();
        await expect(workers.findPendingOwnedWorker(request)).resolves.toBeUndefined();
        await expect(workers.openRemoteWorker({ ...request, workerId: 'same-label-new-id' })).resolves.toMatchObject({ ok: true });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('reattaches a DB-committed Worker even when the target is no longer ready', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-reattach-'));
    try {
      const file = path.join(root, 'ledger.json');
      let runtimeAvailable = true;
      const invoke: NonNullable<Parameters<typeof createOrcaRemoteWorkers>[0]['ownedWorktrees']>['invoke'] =
        vi.fn(async (_device, request, preSend) => {
          preSend();
          if (!runtimeAvailable) return ok({ ...request, state: 'pending' });
          return ok({ ...request, state: 'ready', branch: 'cindy/owned', generation: 'original',
            worker: { sessionId: request.sessionId, agentKind: 'codex', model: 'test-model', workingDir: '/checkout' } });
        });
      const ports = { ledger: () => createOwnedWorkerLedger(file, () => {}), captureWrite: () => () => {},
        withLeadLock: withSendToSessionLock, invoke };
      const first = setup({ ownedWorktrees: ports,
        handle: (_id, channel) => channel === 'maker:orca:remote-worker:caps' ? ok({ version: 1, ownedWorktree: 1 }) : undefined });
      const request = { ...openInput, agent: 'codex' as const, workingDir: '/explicit-project', worktree: {} };
      const opened = await first.workers.openRemoteWorker(request);
      if (!opened.ok) throw new Error(opened.message);
      expect(ports.ledger().read().lead[opened.remoteSessionId]?.phase).toBe('opening');
      runtimeAvailable = false;
      store.readOwnedRemoteWorkerRegistration.mockResolvedValue('attached');
      const afterRestart = setup({ ownedWorktrees: ports });
      const recovered = await afterRestart.workers.openRemoteWorker(request);
      expect(recovered).toMatchObject({ ok: true, recovered: true, proxySessionId: opened.proxySessionId });
      if (!recovered.ok || !recovered.worktree) throw new Error('Expected worktree recovery');
      await afterRestart.workers.recordRemoteWorker({
        ...request, ...recovered, worktree: recovered.worktree, recovered: true, label: request.label, role: request.role,
      });
      expect(store.addRemoteWorker).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(ports.ledger().read().lead[opened.remoteSessionId]?.phase).toBe('attached');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['archiving', 'opening'] as const)('keeps the original %s Worker ID without a fresh open', async phase => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pending-'));
    try {
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const entry: LeadOwnedWorker = { ...openInput, sessionId: 'original-session', workerId: 'original-worker',
        proxySessionId: 'original-proxy', signature: 'original', phase: 'opening' };
      ledger.update(draft => { draft.lead[entry.sessionId] = entry; }, () => {});
      const invoke = vi.fn(async () => ok({ ...entry, state: 'pending' }));
      const { workers, remoteInvoke } = setup({
        devices: [device({ online: false })],
        ownedWorktrees: { ledger: () => ledger, captureWrite: () => () => {}, withLeadLock: withSendToSessionLock, invoke },
      });
      if (phase === 'archiving') {
        await expect(workers.retryOwnedArchive(openInput.leadSessionId, 'original-worker', async () => {})).rejects.toThrow('DELIVERY_UNKNOWN');
        expect(ledger.read().lead[entry.sessionId]?.phase).toBe('archiving');
      }
      await expect(workers.openRemoteWorker({ ...openInput, workingDir: '/explicit-project', worktree: {} }))
        .resolves.toMatchObject({ ok: false, errorCode: 'DELIVERY_UNKNOWN', message: expect.stringContaining('original-worker') });
      if (phase === 'archiving') {
        await expect(workers.findPendingOwnedWorker(openInput)).rejects.toThrow('original-worker');
        await expect(workers.openRemoteWorker(openInput)).resolves.toMatchObject({
          ok: false, errorCode: 'DELIVERY_UNKNOWN', message: expect.stringContaining('original-worker'),
        });
      }
      expect(invoke).toHaveBeenCalledTimes(phase === 'archiving' ? 1 : 0);
      if (phase === 'archiving') expect(invoke).toHaveBeenCalledWith('mac-mini',
        expect.objectContaining({ action: 'abandon', workerId: 'original-worker' }), expect.any(Function));
      expect(remoteInvoke).not.toHaveBeenCalled();
      expect(store.saveRemoteWorkerOpen).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['invalid JSON', 'no worktree writer'])('ordinary remote creation, archive and team end survive %s', async fault => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-ordinary-'));
    try {
      const file = path.join(root, 'ledger.json');
      if (fault === 'invalid JSON') fs.writeFileSync(file, '{');
      const captureWrite = vi.fn(() => { throw new Error('worktree writer unavailable'); });
      const invoke = vi.fn();
      const { workers, remoteInvoke } = setup({ ownedWorktrees: {
        ledger: () => createOwnedWorkerLedger(file, () => {}), captureWrite,
        withLeadLock: withSendToSessionLock, invoke,
      } });
      const opened = await workers.openRemoteWorker(openInput);
      if (!opened.ok) throw new Error(opened.message);
      await workers.recordRemoteWorker({ ...openInput, ...opened });
      store.getRemoteWorkerByProxySession.mockResolvedValueOnce({
        ...openInput, proxySessionId: opened.proxySessionId, remoteSessionId: opened.remoteSessionId, remoteStopConfirmedAt: null,
      } as never);
      await expect(workers.retryOwnedArchive(openInput.leadSessionId, openInput.workerId, async () => {})).resolves.toBeUndefined();
      await workers.archive(opened.proxySessionId);
      const ending = vi.fn(async () => {});
      await workers.endTeamWithOwnedWorkers(openInput.teamId, ending);
      await expect(workers.archiveEndedOwnedWorkers({ teamId: openInput.teamId })).resolves.toMatchObject({ pendingWorkerArchives: [] });
      expect(ending).toHaveBeenCalledOnce();
      expect(remoteInvoke.mock.calls.map(([, channel]) => channel)).toContain('maker:orca:remote-worker:archive');
      expect(invoke).not.toHaveBeenCalled();
      expect(captureWrite).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('records archive ownership before the ended team becomes visible to the old release scan', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-release-'));
    try {
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const entry: LeadOwnedWorker = {
        sessionId: 'target', workerId: 'w-1', proxySessionId: 'proxy', teamId: 'team-1',
        deviceId: 'mac-mini', leadSessionId: 'lead-1', label: 'dev', phase: 'attached', signature: 'request',
      };
      ledger.update(draft => { draft.lead.target = entry; }, () => {});
      const invoke = vi.fn(async () => ok({ state: 'pending' }));
      const { workers, remoteInvoke } = setup({ ownedWorktrees: {
        ledger: () => ledger, captureWrite: () => () => {}, invoke, withLeadLock: withSendToSessionLock,
      } });
      await workers.endTeamWithOwnedWorkers(entry.teamId, async () => {
        expect(ledger.read().lead.target?.phase).toBe('archiving');
        const ended = [{ ...entry, worktreeBranch: 'cindy/owned', remoteSessionId: 'target' }];
        store.listUnreleasedEndedRemoteWorkers.mockResolvedValueOnce(ended as never[]);
        await workers.releaseEnded([entry.proxySessionId]);
      });
      await expect(workers.archiveEndedOwnedWorkers({ teamId: entry.teamId })).resolves.toMatchObject({
        pendingWorkerArchives: [{ workerId: 'w-1', status: 'archive_pending' }],
      });
      expect(invoke).toHaveBeenCalledWith('mac-mini', expect.objectContaining({ action: 'abandon', sessionId: 'target' }), expect.any(Function));
      expect(remoteInvoke).not.toHaveBeenCalled();
      expect(store.markWorkerRemoteReleased).not.toHaveBeenCalled();

      invoke.mockResolvedValueOnce(ok({ ...entry, state: 'abandoned' }));
      await expect(workers.archiveEndedOwnedWorkers({ leadSessionId: entry.leadSessionId }))
        .resolves.toEqual({ attempted: true, pendingWorkerArchives: [] });
      expect(invoke).toHaveBeenLastCalledWith('mac-mini',
        expect.objectContaining({ action: 'abandon', sessionId: 'target', workerId: 'w-1' }), expect.any(Function));
      expect(ledger.read().lead.target?.phase).toBe('archived');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('retries ended owned worktree archives on startup, periodic timer, and device reconnect without using legacy release', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-owned-retry-'));
    try {
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const attached: LeadOwnedWorker = {
        sessionId: 'remote-attached', workerId: 'w-attached', proxySessionId: 'proxy-attached',
        teamId: 'team-ended', deviceId: 'mac-mini', leadSessionId: 'lead-1', label: 'dev',
        phase: 'archiving', signature: 'sig-1',
        ready: {
          workerId: 'w-attached',
          teamId: 'team-ended',
          leadSessionId: 'lead-1',
          sessionId: 'remote-attached',
          state: 'ready',
          branch: 'cindy/w-attached',
          generation: 'sig-1',
          worker: { sessionId: 'remote-attached', agentKind: 'codex', model: 'test-model', workingDir: '/remote/wt' },
        },
      };
      const unattached: LeadOwnedWorker = {
        sessionId: 'remote-unattached', workerId: 'w-unattached', proxySessionId: 'proxy-unattached',
        teamId: 'team-ended', deviceId: 'other-pc', leadSessionId: 'lead-1', label: 'qa',
        phase: 'archiving', signature: 'sig-2',
      };
      const activeTeamWorker: LeadOwnedWorker = {
        sessionId: 'remote-active', workerId: 'w-active', proxySessionId: 'proxy-active',
        teamId: 'team-active', deviceId: 'mac-mini', leadSessionId: 'lead-2', label: 'ops',
        phase: 'archiving', signature: 'sig-3',
      };
      ledger.update(draft => {
        draft.lead[attached.sessionId] = attached;
        draft.lead[unattached.sessionId] = unattached;
        draft.lead[activeTeamWorker.sessionId] = activeTeamWorker;
      }, () => {});
      store.getTeamById.mockImplementation(async (teamId?: string) =>
        teamId === 'team-active'
          ? { id: 'team-active', leadSessionId: 'lead-2', status: 'active' } as never
          : { id: teamId ?? 'team-ended', leadSessionId: 'lead-1', status: 'completed' } as never,
      );
      store.readOwnedRemoteWorkerRegistration.mockImplementation(async (entry: LeadOwnedWorker) =>
        entry.sessionId === attached.sessionId ? 'archived' : 'missing',
      );
      const invoke = vi.fn(async (_deviceId: string, request: { action: string; sessionId: string }) => {
        if (request.sessionId === attached.sessionId) return fail('DEVICE_OFFLINE', 'offline');
        return ok({
          sessionId: unattached.sessionId,
          workerId: unattached.workerId,
          leadSessionId: unattached.leadSessionId,
          teamId: unattached.teamId,
          state: 'abandoned',
        });
      });
      const listDevices = vi.fn(async () => ({
        devices: [
          device({ deviceId: 'mac-mini', online: false }),
          device({ deviceId: 'other-pc', online: true }),
        ],
        accountDirectory: true,
      }));
      const { workers, remoteInvoke } = setup({
        listDevices,
        ownedWorktrees: {
          ledger: () => ledger,
          captureWrite: () => () => {},
          invoke,
          withLeadLock: withSendToSessionLock,
        },
      });

      await workers.retryPendingReleases('mac-mini');
      expect(invoke).not.toHaveBeenCalled();

      await workers.start();
      await vi.waitFor(() => {
        expect(ledger.read().lead[unattached.sessionId]?.phase).toBe('archived');
      });
      expect(ledger.read().lead[attached.sessionId]?.phase).toBe('archiving');
      expect(ledger.read().lead[activeTeamWorker.sessionId]?.phase).toBe('archiving');
      expect(invoke).toHaveBeenCalledWith(
        'other-pc',
        expect.objectContaining({ action: 'abandon', sessionId: unattached.sessionId }),
        expect.any(Function),
      );
      expect(invoke).toHaveBeenCalledWith(
        'mac-mini',
        expect.objectContaining({ action: 'archive', sessionId: attached.sessionId }),
        expect.any(Function),
      );
      expect(remoteInvoke).not.toHaveBeenCalled();

      invoke.mockResolvedValueOnce(ok({
        sessionId: attached.sessionId,
        workerId: attached.workerId,
        leadSessionId: attached.leadSessionId,
        teamId: attached.teamId,
        state: 'archived',
      }));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(ledger.read().lead[attached.sessionId]?.phase).toBe('archived');
      });
      expect(store.settleOwnedRemoteWorkerRegistration).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: attached.sessionId, workerId: attached.workerId }),
        expect.any(Function),
      );

      const reconnectEntry: LeadOwnedWorker = {
        sessionId: 'remote-reconnect', workerId: 'w-reconnect', proxySessionId: 'proxy-reconnect',
        teamId: 'team-ended', deviceId: 'mac-mini', leadSessionId: 'lead-1', label: 'build',
        phase: 'archiving', signature: 'sig-4',
      };
      const otherPeerEntry: LeadOwnedWorker = {
        sessionId: 'remote-other-peer', workerId: 'w-other-peer', proxySessionId: 'proxy-other-peer',
        teamId: 'team-ended', deviceId: 'other-pc', leadSessionId: 'lead-1', label: 'test',
        phase: 'archiving', signature: 'sig-5',
      };
      ledger.update(draft => {
        draft.lead[reconnectEntry.sessionId] = reconnectEntry;
        draft.lead[otherPeerEntry.sessionId] = otherPeerEntry;
      }, () => {});
      invoke.mockClear();
      listDevices.mockClear();
      await workers.retryPendingReleases('unrelated-pc');
      expect(listDevices).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();

      invoke.mockResolvedValueOnce(ok({
        sessionId: reconnectEntry.sessionId,
        workerId: reconnectEntry.workerId,
        leadSessionId: reconnectEntry.leadSessionId,
        teamId: reconnectEntry.teamId,
        state: 'abandoned',
      }));
      await workers.retryPendingReleases('mac-mini');
      expect(ledger.read().lead[reconnectEntry.sessionId]?.phase).toBe('archived');
      expect(ledger.read().lead[otherPeerEntry.sessionId]?.phase).toBe('archiving');

      workers.stop();
      invoke.mockClear();
      await workers.retryPendingReleases('other-pc');
      expect(invoke).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent owned retries, respects directory deletion and owner switch, and reports missing ledger entries as pending', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-owned-guards-'));
    try {
      const ledger = createOwnedWorkerLedger(path.join(root, 'ledger.json'), () => {});
      const entry: LeadOwnedWorker = {
        sessionId: 'remote-dup', workerId: 'w-dup', proxySessionId: 'proxy-dup',
        teamId: 'team-ended', deviceId: 'mac-mini', leadSessionId: 'lead-1', label: 'dev',
        phase: 'archiving', signature: 'sig-dup',
      };
      const deletedDeviceEntry: LeadOwnedWorker = {
        sessionId: 'remote-deleted-dev', workerId: 'w-del', proxySessionId: 'proxy-del',
        teamId: 'team-ended', deviceId: 'deleted-pc', leadSessionId: 'lead-1', label: 'qa',
        phase: 'archiving', signature: 'sig-del',
      };
      ledger.update(draft => {
        draft.lead[entry.sessionId] = entry;
        draft.lead[deletedDeviceEntry.sessionId] = deletedDeviceEntry;
      }, () => {});
      store.getTeamById.mockResolvedValue({ id: 'team-ended', leadSessionId: 'lead-1', status: 'completed' } as never);
      let resolveInvoke!: (value: InvokeResultPayload) => void;
      const invoke = vi.fn(() => new Promise<InvokeResultPayload>(resolve => { resolveInvoke = resolve; }));
      let owner = 'owner-a';
      const listDevices = vi.fn(async () => ({
        devices: [device({ deviceId: 'mac-mini', online: true })],
        accountDirectory: true,
      }));
      const { workers, remoteInvoke } = setup({
        getOwnerToken: () => owner,
        listDevices,
        ownedWorktrees: {
          ledger: () => ledger,
          captureWrite: () => () => {},
          invoke,
          withLeadLock: withSendToSessionLock,
        },
      });
      await workers.start();
      await vi.waitFor(() => {
        expect(invoke).toHaveBeenCalledTimes(1);
      });
      const overlapping = workers.retryPendingReleases('mac-mini');
      await vi.waitFor(() => {
        expect(listDevices).toHaveBeenCalledTimes(2);
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      resolveInvoke(ok({
        sessionId: entry.sessionId,
        workerId: entry.workerId,
        leadSessionId: entry.leadSessionId,
        teamId: entry.teamId,
        state: 'abandoned',
      }));
      await overlapping;
      expect(ledger.read().lead[entry.sessionId]?.phase).toBe('archived');
      expect(ledger.read().lead[deletedDeviceEntry.sessionId]?.phase).toBe('archiving');
      expect(invoke).toHaveBeenCalledTimes(1);

      const ownerSwitchEntry: LeadOwnedWorker = {
        sessionId: 'remote-owner-switch', workerId: 'w-switch', proxySessionId: 'proxy-switch',
        teamId: 'team-ended', deviceId: 'mac-mini', leadSessionId: 'lead-1', label: 'switch',
        phase: 'archiving', signature: 'sig-switch',
      };
      ledger.update(draft => {
        draft.lead[ownerSwitchEntry.sessionId] = ownerSwitchEntry;
      }, () => {});
      let resolveSwitchInvoke!: (value: InvokeResultPayload) => void;
      invoke.mockImplementationOnce(() => new Promise<InvokeResultPayload>(resolve => { resolveSwitchInvoke = resolve; }));
      const switchRetry = workers.retryPendingReleases('mac-mini');
      await vi.waitFor(() => {
        expect(invoke).toHaveBeenCalledTimes(2);
      });
      owner = 'owner-b';
      resolveSwitchInvoke(ok({
        sessionId: ownerSwitchEntry.sessionId,
        workerId: ownerSwitchEntry.workerId,
        leadSessionId: ownerSwitchEntry.leadSessionId,
        teamId: ownerSwitchEntry.teamId,
        state: 'abandoned',
      }));
      await switchRetry;
      expect(ledger.read().lead[ownerSwitchEntry.sessionId]?.phase).toBe('archiving');

      const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-empty-ledger-'));
      try {
        const emptyLedger = createOwnedWorkerLedger(path.join(emptyRoot, 'missing-ledger.json'), () => {});
        const { workers: w2 } = setup({
          ownedWorktrees: {
            ledger: () => emptyLedger,
            captureWrite: () => () => {},
            invoke: vi.fn(),
            withLeadLock: withSendToSessionLock,
          },
        });
        store.listUnreleasedEndedRemoteWorkers.mockResolvedValueOnce([
          {
            workerId: 'w-missing-ledger',
            teamId: 'team-ended',
            leadSessionId: 'lead-1',
            proxySessionId: 'proxy-missing',
            deviceId: 'mac-mini',
            remoteSessionId: 'remote-missing',
            worktreeBranch: 'cindy/w-missing',
          } as never,
        ]);
        await expect(w2.archiveEndedOwnedWorkers({ teamId: 'team-ended' })).resolves.toEqual({
          attempted: true,
          pendingWorkerArchives: [{ workerId: 'w-missing-ledger', status: 'archive_pending' }],
        });
        expect(remoteInvoke).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(emptyRoot, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('probes remote plugin engine support via caps and local model catalog without extra RPC on unsupported hosts', async () => {
    let caps: Record<string, unknown> = { version: 1 };
    const pluginEngines = [
      { providerId: 'acp-plugin:_root__alpha:main', name: 'Alpha', available: true, models: [{ id: 'default', label: 'Default' }] },
    ];
    let rawModelsPayload: unknown = { agentDeviceId: null, pluginEngines };
    const { workers, remoteInvoke } = setup({
      handle: (_device, channel) => {
        if (channel === 'maker:orca:remote-worker:caps') return ok(caps);
        if (channel === 'maker:orca:remote-worker:models') return ok(rawModelsPayload);
        return undefined;
      },
    });
    try {
      await expect(workers.readRemotePluginEngineSupport('mac-mini')).resolves.toEqual({
        supportsPluginEngines: false,
        pluginEngines: [],
      });
      expect(remoteInvoke.mock.calls.some(([, channel]) => channel === 'maker:orca:remote-worker:models')).toBe(false);

      caps = { version: 1, pluginEngines: true, modelCatalogSnapshot: true };
      await expect(workers.readRemotePluginEngineSupport('mac-mini')).resolves.toEqual({
        supportsPluginEngines: true,
        pluginEngines,
      });
      const modelsCall = remoteInvoke.mock.calls.find(([, channel]) => channel === 'maker:orca:remote-worker:models');
      expect(modelsCall?.[2][0]).toEqual({ agentDeviceId: null, snapshotOnly: true, omitLocations: true });

      rawModelsPayload = {
        agentDeviceId: null,
        pluginEngines: [null, { providerId: 123, available: true, models: [] }, { providerId: 'acp-plugin:bad:main', available: true }, ...pluginEngines],
      };
      await expect(workers.readRemotePluginEngineSupport('mac-mini')).resolves.toEqual({
        supportsPluginEngines: true,
        pluginEngines,
      });
    } finally {
      workers.stop();
    }
  });
});

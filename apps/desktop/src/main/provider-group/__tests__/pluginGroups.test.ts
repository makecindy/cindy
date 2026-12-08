import { describe, expect, it, vi } from 'vitest';
import type { RemoteAgentCaps } from '@cindy/device-link';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { normalizeLocalProviderGroupConfig, normalizeProviderGroupConfig, type ProviderGroupMember } from '../../../shared/providerGroup.js';
import { createProviderGroupDirectory } from '../directory.js';
import { createProviderGroupRouter } from '../router.js';
import type { PluginGroupQuotaFacts } from '../pluginGroupRoutingFacts.js';

const rootId = 'acp-plugin:example:ag';
const remoteId = 'acp-plugin:_root__example:ag';
const remoteKey = 'device:mini:' + remoteId;
const model = 'claude-test';
const engine = (ghostId: string, patch: Partial<PluginEngineView> = {}): PluginEngineView => ({
  ghostId, harnessId: 'ag', key: ghostId + ':ag', providerId: 'acp-plugin:' + ghostId + ':ag', name: 'Example',
  availability: { state: 'available' }, models: [{ id: model, displayName: 'Test' }, { id: 'other', displayName: 'Other' }],
  permissionModes: [], defaultPermissionMode: 'ask', remoteUse: { supported: true, enabled: true }, ...patch,
});
const device = (deviceId: string): DeviceLinkDeviceView => ({
  deviceId, name: deviceId, platform: 'darwin', appVersion: '1.0.0', lastSeenAt: null, online: true, busy: false,
  remoteControlEnabled: true, controlEnabled: true, isSelf: false,
});
const caps: RemoteAgentCaps = { version: 1, agents: [], maxRuns: 8, uploadChunkBytes: 1024, maxPayloadBytes: 1024,
  virtualWorkspace: true, pluginEngines: true, pluginEngineGroupAssigned: true };
const raw = { strategy: 'order', members: [{ kind: 'local', limit: 1, limitSet: true },
  { kind: 'device', agentDeviceId: 'mini', providerId: remoteId }] };
const config = normalizeLocalProviderGroupConfig(raw, rootId)!;

function setup() {
  let scope = 0, link = 0, now = 1_800_000_000_000;
  const local = vi.fn(async () => [engine('example')]);
  const remote = vi.fn(async (_device: string) => [engine('_root__example')]);
  const readCaps = vi.fn(async (_device: string): Promise<RemoteAgentCaps> => caps);
  const readQuota = vi.fn(async (_member: ProviderGroupMember, _engine: PluginEngineView): Promise<PluginGroupQuotaFacts> => null);
  const readBuiltinPool = vi.fn(async () => null);
  const directory = createProviderGroupDirectory({
    listLocalProviders: async () => [], localDeviceName: () => 'Local', listDevices: async () => [device('mini')],
    readDeviceProviders: async () => [], listReceivedShares: () => [], isMobilePlatform: () => false, now: () => now,
    pluginGroups: {
      listLocalEngines: local, readRemoteEngines: remote, readCaps, readQuota,
      captureScope: () => { const captured = scope; return () => captured === scope; },
      captureLink: () => { const captured = link; return () => captured === link; },
    },
  });
  let running = false;
  const router = createProviderGroupRouter({
    directory, readGroup: () => config, listBindings: () => ({ task: { providerId: rootId, memberKey: 'local', at: now } }),
    isTurnRunning: () => running, externalRunning: () => 100, now: () => now,
    readPoolScheduling: readBuiltinPool, readPoolModelAvailability: readBuiltinPool,
  });
  const pick = (selected = model) => router.pick({ providerId: rootId, agentKind: 'acp', model: selected, localTask: true });
  return { local, remote, readCaps, readQuota, readBuiltinPool, directory, router, pick, now: () => now,
    close: () => { link++; }, swapOwner: () => { scope++; }, advance: (ms: number) => { now += ms; },
    setRunning: () => { running = true; },
  };
}

describe('local plugin engine computer groups', () => {
  it('pairs legacy and rooted public installations but excludes other namespaces, variants and ambiguous devices', async () => {
    const f = setup();
    expect(await f.directory.listCandidates(rootId, null)).toMatchObject([{ key: remoteKey }]);
    const reject = async (views: PluginEngineView[]) => {
      f.remote.mockResolvedValue(views);
      f.directory.invalidate('mini');
      expect(await f.directory.listCandidates(rootId, null)).toEqual([]);
    };
    await reject([engine('_ns__local__example')]);
    await reject([engine('_ns__org__example')]);
    await reject([engine('arch_01234567890123456789012345678901')]);
    await reject([engine('example', { providerId: rootId + '~abc12345', key: 'example:ag~abc12345' })]);
    await reject([engine('example', { providerId: rootId + '@openai' })]);
    await reject([engine('example', { accountProviderOf: 'example:ag' })]);
    await reject([engine('example', { hostModelRouting: { protocols: ['openai-chat'] }, models: [] })]);
    await reject([engine('example'), engine('_root__example')]);
    expect(await f.directory.listCandidates(rootId, config)).toMatchObject([{
      key: remoteKey, blocked: 'mismatch', pluginGroupReason: 'ambiguous-engine',
    }]);
    f.local.mockResolvedValue([engine('_ns__org__example')]);
    f.remote.mockResolvedValue([engine('_ns__org__example')]);
    f.directory.invalidate();
    expect(await f.directory.listCandidates('acp-plugin:_ns__org__example:ag', null)).toHaveLength(1);
  });

  it('keeps ordinary wire normalization unchanged and allows only one matching base engine per computer', () => {
    expect(normalizeProviderGroupConfig(raw, rootId)).toBeNull();
    expect(config.members.map(member => member.key)).toEqual(['local', remoteKey]);
    expect(normalizeLocalProviderGroupConfig({ ...raw, members: [...raw.members,
      { kind: 'device', agentDeviceId: 'mini', providerId: rootId }] }, rootId)).toBeNull();
    expect(normalizeLocalProviderGroupConfig({ ...raw, allowFast: true, localAccountIds: ['foo'],
      members: [...raw.members, { kind: 'share', agentDeviceId: 'share:s', providerId: remoteId }] }, rootId))
      .toEqual(config);
  });

  it('reuses live capabilities for candidates and picking, but rejects missing capability after expiry or link/owner change', async () => {
    const f = setup();
    f.setRunning();
    expect(await f.directory.listCandidates(rootId, null)).toHaveLength(1);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
    expect(f.readCaps).toHaveBeenCalledTimes(1);
    f.readCaps.mockResolvedValue({ ...caps, pluginEngineGroupAssigned: undefined });
    f.advance(15_001);
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    expect(await f.directory.listCandidates(rootId, config)).toMatchObject([{ key: remoteKey, blocked: 'mismatch', pluginGroupReason: 'peer-too-old' }]);
    f.readCaps.mockResolvedValue(caps);
    f.close();
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
    f.readCaps.mockRejectedValue(new Error('offline'));
    f.swapOwner();
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    expect(f.readBuiltinPool).not.toHaveBeenCalled();
  });

  it('rejects a timed-out capability read rather than selecting an old machine', async () => {
    vi.useFakeTimers();
    try {
      const f = setup();
      f.setRunning();
      f.readCaps.mockImplementation(() => new Promise(() => {}));
      const pending = f.pick();
      await vi.advanceTimersByTimeAsync(3001);
      expect(await pending).toMatchObject({ kind: 'unavailable' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not infer arbitrary models from an empty catalog or an explicitly disabled default', async () => {
    const f = setup();
    f.local.mockResolvedValue([engine('example', { models: [], defaultModelAllowed: false })]);
    f.remote.mockResolvedValue([engine('_root__example', { models: [], defaultModelAllowed: false })]);
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    expect(await f.pick('default')).toMatchObject({ kind: 'unavailable' });
    f.local.mockResolvedValue([engine('example', { disabledModels: [{ id: model, displayName: 'Test' }] })]);
    f.remote.mockResolvedValue([engine('_root__example', { models: [] })]);
    f.directory.invalidate();
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    expect(await f.pick('default')).toMatchObject({ kind: 'member', member: { key: remoteKey } });
  });

  it('schedules each device as one member, with one usable pool account, exact model quota, cooling and local binding load', async () => {
    const f = setup();
    const account = (remainingPercent: number) => ({ eligible: true, usage: { updatedAt: f.now(),
      windows: [{ label: 'quota', remainingPercent, models: [model], resetsAt: f.now() + 10_000, windowMinutes: 60 }] } });
    f.readQuota.mockImplementation(async member => member.kind === 'local' ? [account(0), account(60)] : null);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: 'local' } });
    expect(await f.router.view(rootId, { model, agentKind: 'acp' })).toMatchObject({ members: [
      { key: 'local', state: 'available', quota: { usedPercent: 40 } }, { key: remoteKey },
    ] });
    f.readQuota.mockImplementation(async member => member.kind === 'local' ? [account(0), account(0)] : null);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
    expect(await f.pick('other')).toMatchObject({ kind: 'member', member: { key: 'local' } });
    f.router.markCooling(rootId, remoteKey, f.now() + 1000, model);
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    f.advance(1001);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
    f.readQuota.mockResolvedValue(null);
    f.setRunning();
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
  });
});

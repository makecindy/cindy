import { describe, expect, it, vi } from 'vitest';
import { recoveryFailure } from '../../handoverFailureCore.js';

const { readLastKnownDeviceNames, warn } = vi.hoisted(() => ({
  readLastKnownDeviceNames: vi.fn<() => Record<string, string>>(),
  warn: vi.fn(),
}));
const state = {
  selfDeviceId: 'self-dev',
  shares: new Map<string, { owner?: { displayName?: string } }>(),
};

vi.mock('../../device-link/index.js', () => ({
  getSelfDeviceId: () => state.selfDeviceId,
}));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  parseProviderShareAgentDeviceId: (id: string) => (id.startsWith('share:') ? id.slice(6) : null),
  findReceivedShare: (shareId: string) => state.shares.get(shareId) ?? null,
}));
vi.mock('../../device-link/settings-store.desktop.js', () => ({
  readLastKnownDeviceNames,
  isPlaceholderDeviceName: (name: string) => {
    const normalized = name.trim().toLowerCase();
    return normalized === 'unknown' || normalized === 'no';
  },
}));
vi.mock('../../i18n.desktop.js', () => ({
  getResolvedMainLocale: () => 'zh-CN',
  t: vi.fn((key: string, locale?: string) => key === 'providerShare.received.fromOwner'
    ? locale === 'en' ? 'Shared by {{name}}' : '来自 {{name}} 的分享'
    : key),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn }),
}));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: vi.fn() }));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: vi.fn() }));
vi.mock('../../localDb/schema.js', () => ({ messages: {} }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({ bindSessionPluginEngineAccount: vi.fn() }));
vi.mock('../../provider-group/bindings.desktop.js', () => ({ markProviderGroupReleased: vi.fn(), readProviderGroupBinding: vi.fn() }));
vi.mock('../../provider-group/store.js', () => ({ readProviderGroup: vi.fn() }));
vi.mock('../../subscription-accounts/runtime.js', () => ({ bindSessionSubscriptionAccount: vi.fn(), readSubscriptionSessionAccount: vi.fn() }));
vi.mock('../desktopResolver.js', () => ({
  localProviderView: vi.fn(),
  refreshAutoModelGroupRoutes: vi.fn(),
  resolveDesktopBoundScheduleModelGroup: vi.fn(),
  resolver: { resolve: vi.fn(), commit: vi.fn() },
}));
vi.mock('../sessionBindings.js', () => ({
  bindModelGroupSession: vi.fn(),
  clearModelGroupSessionState: vi.fn(),
  isModelGroupSessionBound: vi.fn(),
  readModelGroupSessionBindingRevision: vi.fn(),
}));
vi.mock('../startBridge.js', () => ({ registerModelGroupStartBridge: vi.fn() }));

import { createMainI18n } from '../../i18n.js';
import { t } from '../../i18n.desktop.js';
import { createMessage } from '../../localDb/ipc/messages.js';
import { resolver } from '../desktopResolver.js';
import { modelGroupSessionStart, resolveDesktopModelGroupLocationName } from '../sessionStart.desktop';

describe('resolveDesktopModelGroupLocationName', () => {
  it('resolves sharer display names, cached own device names, self device, and clean fallback', () => {
    readLastKnownDeviceNames.mockReturnValue({ 'dev-workstation': 'Workstation', 'dev-bad': 'unknown' });
    state.shares.set('s1', { owner: { displayName: 'Alice' } });

    expect(resolveDesktopModelGroupLocationName('share:s1')).toBe('来自 Alice 的分享');
    expect(resolveDesktopModelGroupLocationName('share:s1', 'en')).toBe('Shared by Alice');
    expect(resolveDesktopModelGroupLocationName('share:missing')).toBe('bots.cloud.unknownDevice');
    expect(resolveDesktopModelGroupLocationName('dev-workstation')).toBe('Workstation');
    expect(resolveDesktopModelGroupLocationName('dev-bad')).toBe('bots.cloud.unknownDevice');
    expect(resolveDesktopModelGroupLocationName('self-dev')).toBe('bots.cloud.thisComputer');
    expect(resolveDesktopModelGroupLocationName('dev-unknown')).toBe('bots.cloud.unknownDevice');
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the fallback and throttles controlled diagnostics when device names cannot be read', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const unavailableProfile = recoveryFailure('DIRECTORY');
    readLastKnownDeviceNames.mockImplementation(() => {
      throw unavailableProfile;
    });

    try {
      expect(resolveDesktopModelGroupLocationName('dev-unavailable')).toBe('bots.cloud.unknownDevice');
      expect(resolveDesktopModelGroupLocationName('dev-other')).toBe('bots.cloud.unknownDevice');
      expect(warn.mock.calls).toEqual([
        ['model group route device name resolution failed', { code: 'DIRECTORY' }],
      ]);

      clock.mockReturnValue(60_000);
      expect(resolveDesktopModelGroupLocationName('dev-unavailable')).toBe('bots.cloud.unknownDevice');
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('scheduled model group first dispatch', () => {
  it.each(['dev-workstation', null])('persists one source note for device %s', async (agentDeviceId) => {
    const sessionId = agentDeviceId ?? 'local';
    const main = createMainI18n(() => ['en']);
    readLastKnownDeviceNames.mockReturnValue({ 'dev-workstation': 'Studio $& {{provider}}' });
    vi.mocked(createMessage).mockClear();
    vi.mocked(resolver.resolve).mockResolvedValueOnce({
      outcome: 'routed', decisionId: 'decision', groupName: 'Daily', modelName: 'Astra', sourceName: 'Work',
      route: { agentKind: 'codex', providerId: 'work', model: 'astra', ...(agentDeviceId ? { agentDeviceId } : {}) },
      why: 'order', quota: null, trace: [],
    });
    await vi.mocked(t).withImplementation(main.t, async () => {
      const prepared = await modelGroupSessionStart.prepare('daily', { scheduled: true, keptModelName: 'saved' });
      modelGroupSessionStart.attach(sessionId, prepared!.token);
      modelGroupSessionStart.dispatched(sessionId, 'first');
      modelGroupSessionStart.attach(sessionId, prepared!.token);
      modelGroupSessionStart.dispatched(sessionId, 'again');
      await new Promise(resolve => setImmediate(resolve));
      expect(createMessage).toHaveBeenCalledOnce();
      const [target, message] = vi.mocked(createMessage).mock.calls[0]!;
      expect(target).toBe(sessionId);
      expect(JSON.parse(JSON.stringify(message))).toMatchObject({
        clientId: 'model-group-route:' + sessionId + ':decision',
        agentMeta: { pluginModelRoute: {
          pluginName: 'Daily',
          modelName: expect.stringContaining(agentDeviceId ? 'Astra · Work · Studio $& {{provider}}' : 'Astra · Work · Codex'),
        } },
      });
    });
  });
});

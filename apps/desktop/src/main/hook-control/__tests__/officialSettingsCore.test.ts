import { describe, expect, it, vi } from 'vitest';

import type { SlackHookView } from '../../../shared/hookControlIpc.js';
import {
  addOfficialBinding,
  addOfficialProject,
  removeOfficialProject,
  changeCompanionBinding,
  parseProviderCompanionChange,
  rebindOfficialTeam,
  revokeOfficialProviderBinding,
  setOfficialProviderDefaultWorkspace,
  setOfficialProviderEnabled,
  type CompanionBindingDeps,
  type OfficialSettingsManager,
  type OfficialSettingsStore,
} from '../officialSettingsCore.js';
import { HookConnectionValidationError } from '../store.js';

function managerHarness(view: Partial<SlackHookView> = {}) {
  const snapshot = vi.fn(() => ({ serverMultiTeam: true, ...view }) as SlackHookView);
  return {
    snapshot,
    armAutoBind: vi.fn(),
    revokeAndDisconnect: vi.fn(),
    setProviderEnabled: vi.fn(),
    providerBindRevoke: vi.fn(() => true),
    addBinding: vi.fn(() => true),
    rebindTeam: vi.fn(() => true),
    revokeTeam: vi.fn(async () => true),
    refreshHello: vi.fn(() => true),
    sync: vi.fn(),
  } satisfies OfficialSettingsManager;
}

function storeHarness(config: { xCompanionBotId?: string | null; companionBotIds?: Record<string, string> } = {}) {
  return {
    get: vi.fn(() => config) as unknown as OfficialSettingsStore['get'],
    setProviderDefaultWorkspace: vi.fn(),
    setCompanionBotId: vi.fn(),
    setXCompanionBotId: vi.fn(),
  } satisfies OfficialSettingsStore;
}

describe('official IM settings core', () => {
  it.each([null, {}, { provider: 'slack', enabled: true }, { provider: 'telegram', enabled: 'yes' }])(
    'refuses an invalid provider toggle %j without touching the connection',
    (payload) => {
      const m = managerHarness();
      expect(() => setOfficialProviderEnabled(m, payload)).toThrow('[INVALID_PARAMS]');
      expect(m.setProviderEnabled).not.toHaveBeenCalled();
    },
  );

  it('reports a revoked binding that is no longer connected with the provider name', () => {
    const m = managerHarness();
    m.providerBindRevoke.mockReturnValue(false);
    expect(() => revokeOfficialProviderBinding(m, { provider: 'feishu', bindingId: 'b1' }))
      .toThrow('[HOOK_NOT_CONNECTED] Feishu binding is not connected');
    expect(m.providerBindRevoke).toHaveBeenCalledWith('feishu', 'b1');
  });

  it('fails closed on a single-team server before adding or rebinding a workspace', () => {
    const m = managerHarness({ serverMultiTeam: false });
    expect(() => addOfficialBinding(m)).toThrow('[HOOK_MULTI_TEAM_UNSUPPORTED]');
    expect(() => rebindOfficialTeam(m, 'T1')).toThrow('[HOOK_MULTI_TEAM_UNSUPPORTED]');
    expect(m.addBinding).not.toHaveBeenCalled();
    expect(m.rebindTeam).not.toHaveBeenCalled();
  });

  it('turns a rejected default workspace into a parameter error and resyncs only when hello cannot refresh', () => {
    const m = managerHarness();
    const s = storeHarness();
    s.setProviderDefaultWorkspace.mockImplementationOnce(() => { throw new HookConnectionValidationError('bad alias'); });
    expect(() => setOfficialProviderDefaultWorkspace(s, m, { provider: 'telegram', alias: '??' }))
      .toThrow('[INVALID_PARAMS] bad alias');
    expect(m.sync).not.toHaveBeenCalled();

    m.refreshHello.mockReturnValue(false);
    setOfficialProviderDefaultWorkspace(s, m, { provider: 'telegram', alias: null });
    expect(s.setProviderDefaultWorkspace).toHaveBeenLastCalledWith('telegram', null);
    expect(m.sync).toHaveBeenCalledTimes(1);
  });

  it('refuses a project added while the IM owner changed during workspace sync', async () => {
    let owner = 'a';
    const view = vi.fn(() => ({}) as SlackHookView);
    await expect(addOfficialProject({
      register: async () => ({ ok: true }),
      syncWorkspaces: async () => { owner = 'b'; },
      isOwnerCurrent: () => owner === 'a',
      view,
    }, { directory: '/work/app' })).rejects.toThrow('[PERMISSION_DENIED]');
    expect(view).not.toHaveBeenCalled();

    const sync = vi.fn(async () => {});
    await expect(addOfficialProject({
      register: async () => ({ ok: false, message: 'not a folder' }),
      syncWorkspaces: sync,
      isOwnerCurrent: () => true,
      view,
    }, { directory: '/missing' })).rejects.toThrow('[INVALID_PARAMS] not a folder');
    expect(sync).not.toHaveBeenCalled();
  });

  it('reports a failed project removal and refuses one finished under another IM owner', async () => {
    const view = vi.fn(() => ({}) as SlackHookView);
    await expect(removeOfficialProject({
      removeFromIm: async () => { throw new Error('IM project list is not ready'); }, isOwnerCurrent: () => true, view,
    }, { directory: '/work/app' })).rejects.toThrow('not ready');
    await expect(removeOfficialProject({
      removeFromIm: async () => {}, isOwnerCurrent: () => false, view,
    }, { directory: '/work/app' })).rejects.toThrow('[PERMISSION_DENIED]');
    expect(view).not.toHaveBeenCalled();
  });

  describe('companion assignment', () => {
    function companionHarness(config: Parameters<typeof storeHarness>[0]) {
      const store = storeHarness(config);
      const manager = managerHarness();
      let account = 'owner-a';
      const deps = {
        requireAvailable: vi.fn(),
        captureAccount: () => {
          const captured = account;
          return () => { if (account !== captured) throw new Error('ACCOUNT_CHANGED'); };
        },
        instances: () => ({ store, manager }),
        requireCompanion: vi.fn(async () => {}),
        broadcast: vi.fn(),
      } satisfies CompanionBindingDeps;
      return { store, manager, deps, switchAccount: () => { account = 'owner-b'; } };
    }

    it('writes only the requested provider when the expected companion still matches', async () => {
      const h = companionHarness({ companionBotIds: { telegram: 'bot-old' }, xCompanionBotId: 'bot-x' });
      await changeCompanionBinding(h.deps, parseProviderCompanionChange({ provider: 'telegram', botId: 'bot-new', expectedBotId: 'bot-old' }));
      expect(h.store.setCompanionBotId).toHaveBeenCalledWith('telegram', 'bot-new');
      expect(h.store.setXCompanionBotId).not.toHaveBeenCalled();
      expect(h.deps.broadcast).toHaveBeenCalledTimes(1);
    });

    it('refuses a stale expectation for X without writing or broadcasting', async () => {
      const h = companionHarness({ xCompanionBotId: 'bot-other' });
      await expect(changeCompanionBinding(h.deps, { provider: 'x', botId: null, expectedBotId: 'bot-x' }))
        .rejects.toThrow('[PRECONDITION_FAILED] X companion assignment changed');
      expect(h.store.setXCompanionBotId).not.toHaveBeenCalled();
      expect(h.deps.broadcast).not.toHaveBeenCalled();
    });

    it('drops the write when the account switches while the teammate is being checked', async () => {
      const h = companionHarness({ companionBotIds: {} });
      h.deps.requireCompanion.mockImplementationOnce(async () => { h.switchAccount(); });
      await expect(changeCompanionBinding(h.deps, { provider: 'discord', botId: 'bot-1', expectedBotId: null }))
        .rejects.toThrow('ACCOUNT_CHANGED');
      expect(h.store.setCompanionBotId).not.toHaveBeenCalled();
    });

    it.each([{ provider: 'wechat', botId: null, expectedBotId: null }, { provider: 'slack', botId: 3, expectedBotId: null }])(
      'rejects an unknown provider or malformed bot id %j',
      (payload) => {
        expect(() => parseProviderCompanionChange(payload)).toThrow('[INVALID_PARAMS]');
      },
    );
  });
});

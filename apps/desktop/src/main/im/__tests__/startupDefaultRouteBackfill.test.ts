import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  events: [] as string[],
  started: false,
  relaunching: false,
  db: { owner: 'fake-startup-owner' },
  config: { agentKind: 'claude-code', defaultModel: 'test-model' },
  finishBackfill: (() => undefined) as () => void,
  runStartup: false,
  startup: undefined as Promise<void> | undefined,
  preload: vi.fn(),
  backfill: vi.fn(),
  stopBots: vi.fn<() => Promise<void>>(),
  stopPersonal: vi.fn<() => Promise<void>>(),
  retireBots: vi.fn<() => Promise<void>>(),
  resetBindings: vi.fn(),
  resetTelegramCursors: vi.fn(),
  resetChannelCursors: vi.fn(),
}));

vi.mock('../feishu/adapter', () => ({}));
vi.mock('../discord/index.desktop', () => ({}));
vi.mock('../telegram/index.desktop.js', () => ({}));
vi.mock('../shared/runtimePorts.desktop.js', () => ({ bindDesktopImRuntime: vi.fn() }));
vi.mock('../chatSourcesWiring', () => ({}));
vi.mock('../../cindy-brain/index.js', () => ({ getGhostManager: vi.fn(), isGhostAvailableForActiveSession: vi.fn() }));
vi.mock('../../cindy-brain/taskCapability.js', () => ({ hasPluginTargetApproval: vi.fn() }));
vi.mock('../../cindy-brain/runtime/electronSandboxAdapter.js', () => ({ sendToCurrentGhostLogic: vi.fn() }));
vi.mock('../shared/botImConnectionRuntime', () => ({
  startBotImConnections: async () => { h.events.push('companions'); },
  stopBotImConnections: h.stopBots,
  beginBotImRetirement: h.retireBots,
}));
vi.mock('../shared/pluginImLaneRuntime.js', () => ({
  bindPluginImConnection: vi.fn(), configurePluginImLanes: vi.fn(), isActivePluginImConnection: vi.fn(),
  listPluginImSettingsLanes: vi.fn(), managePluginImSettingsLane: vi.fn(), pluginImConnectionViews: vi.fn(),
  pluginImPairingCandidateViews: vi.fn(), unbindPluginImConnection: vi.fn(), unbindPluginImConnectionsForBot: vi.fn(),
}));
vi.mock('../shared/botImPersonalAdoption', () => ({}));
vi.mock('../shared/personalChannelIpc', () => ({}));
vi.mock('../shared/botImFeishuRegistrationIpc', () => ({}));
vi.mock('../shared/botImWecomRegistrationIpc', () => ({}));
vi.mock('../../localDb/client/current', () => ({ getDbClient: () => h.db }));
vi.mock('../../maker-ipc/sessionRuntimeControl.js', () => ({}));
vi.mock('../host', () => ({
  clientModeIm: { init: async () => { h.events.push('desktop-only'); } },
  im: { init: async () => { h.events.push('all-transports'); }, dispose: h.stopPersonal },
}));
vi.mock('../feishu', () => ({}));
vi.mock('../discord', () => ({}));
vi.mock('../telegram', () => ({}));
vi.mock('../dingtalk', () => ({}));
vi.mock('../wechat', () => ({}));
vi.mock('../wecom', () => ({}));
vi.mock('../telegram/groupWindow', () => ({ resetTelegramGroupContextCursors: h.resetTelegramCursors }));
vi.mock('../shared/channelGroupWindow', () => ({ resetChannelGroupContextCursors: h.resetChannelCursors }));
vi.mock('../shared/orchestrator', () => ({
  getImOrchestrator: (source: string) => source === 'feishu' ? { adapter: { config: h.config } } : undefined,
}));
vi.mock('../shared/channelDefaultRouteSync', () => ({
  backfillLegacyImDefaultRoutesAtStartup: h.backfill,
}));
vi.mock('../connectionLifecycle', () => ({
  createSerializedConnectionLifecycle: ({ startConnection, stopConnection }: import('../connectionLifecycle').SerializedConnectionLifecycleDeps) => ({
    isStarted: () => h.started,
    stop: stopConnection,
    start: () => {
      h.events.push('connect');
      h.started = true;
      if (h.runStartup) h.startup = startConnection();
    },
  }),
}));
vi.mock('../accountBoundary', () => ({
  captureImAccountGeneration: () => null,
  isImAccountGenerationCurrent: () => false,
  activateImAccountBoundary: () => { h.events.push('account-active'); },
  deactivateImAccountBoundary: vi.fn(),
}));
vi.mock('../accountScopeBridge', () => ({ configureImAccountScope: vi.fn() }));
vi.mock('../binding', () => ({ bindingStore: { preload: h.preload, resetRuntime: h.resetBindings } }));
vi.mock('../../authManager', () => ({}));
vi.mock('../../updateService', () => ({
  isUpdateRelaunchImminent: () => h.relaunching,
  getUpdateStatus: () => 'ready',
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../security/trustedAppRenderer', () => ({}));
vi.mock('../wechat/channelSettings', () => ({}));

import { setHostClientMode } from '../../host-client-mode.js';
import { startImConnection, stopImConnection } from '../index';

async function retiringIm() {
  // reset-modules: 资料交接会一次性锁存进程级退场状态，交接用例各自使用独立模块实例
  vi.resetModules();
  return import('../index');
}

beforeEach(() => {
  h.events.length = 0;
  h.started = false;
  h.runStartup = false;
  h.startup = undefined;
  h.preload.mockReset();
  h.stopBots.mockReset().mockResolvedValue(undefined);
  h.stopPersonal.mockReset().mockResolvedValue(undefined);
  h.retireBots.mockReset().mockResolvedValue(undefined);
  h.resetBindings.mockClear();
  h.resetTelegramCursors.mockClear();
  h.resetChannelCursors.mockClear();
  h.relaunching = false;
  h.backfill.mockReset().mockImplementation(() => {
    h.events.push('backfill');
    return new Promise<void>((resolve) => { h.finishBackfill = resolve; });
  });
});

it.each(['stopBots', 'stopPersonal'] as const)('keeps IM runtime until handover confirms %s', async (stop) => {
  const im = await retiringIm();
  h[stop].mockRejectedValueOnce(new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED'));
  await expect(im.stopImConnection('profile-handover')).rejects.toThrow('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  expect(h.retireBots).toHaveBeenCalledOnce();
  expect(h.stopBots).toHaveBeenCalledWith(true);
  expect(h.stopPersonal).toHaveBeenCalledWith(true);
  expect(h.resetBindings).not.toHaveBeenCalled();
  expect(h.resetTelegramCursors).not.toHaveBeenCalled();
  expect(h.resetChannelCursors).not.toHaveBeenCalled();

  await im.stopImConnection('profile-handover');
  expect(h.resetBindings).toHaveBeenCalledOnce();
  expect(h.resetTelegramCursors).toHaveBeenCalledExactlyOnceWith({ clearPersisted: false });
  expect(h.resetChannelCursors).toHaveBeenCalledExactlyOnceWith({ clearPersisted: false });
});

it('stays retired after a profile handover so a later start cannot reconnect', async () => {
  const im = await retiringIm();
  await im.stopImConnection('profile-handover');
  im.startImConnection();
  await im.stopImConnection('quit');
  expect(h.events).toEqual([]);
  expect(h.backfill).not.toHaveBeenCalled();
  expect(h.retireBots).toHaveBeenCalledTimes(2);
});

it('does not retire companion connections for an ordinary stop', async () => {
  await stopImConnection('quit');
  expect(h.retireBots).not.toHaveBeenCalled();
});

describe('IM startup legacy route backfill', () => {
  it('starts only desktop transports and existing companion connections in client mode', async () => {
    setHostClientMode(true);
    try {
      h.runStartup = true;
      const snapshot = Promise.withResolvers<void>();
      h.preload.mockReturnValue(snapshot.promise);
      startImConnection();
      expect(h.preload).toHaveBeenCalledWith(expect.any(Function));
      expect(h.events).toEqual(['connect']);
      snapshot.resolve();
      await h.startup;
      expect(h.events).toEqual(['connect', 'account-active', 'desktop-only', 'companions']);
      expect(h.backfill).not.toHaveBeenCalled();
    } finally {
      setHostClientMode(false);
    }
  });

  it('starts backfill with current channel config and DB before connecting, without waiting for it', async () => {
    startImConnection();
    expect(h.events).toEqual(['backfill', 'connect']);
    expect(h.backfill).toHaveBeenCalledWith([{ source: 'feishu', config: h.config }], h.db);
    startImConnection();
    expect(h.backfill).toHaveBeenCalledOnce();
    expect(h.events).toEqual(['backfill', 'connect']);
    h.finishBackfill();
    await h.backfill.mock.results[0].value;
  });

  it('leaves both startup operations untouched while an update relaunch is imminent', () => {
    h.relaunching = true;
    startImConnection();
    expect(h.events).toEqual([]);
    expect(h.backfill).not.toHaveBeenCalled();
  });
});

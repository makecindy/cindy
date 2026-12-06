import { beforeEach, describe, expect, it, vi } from 'vitest';

// PR #5155: an upgraded user who never saves channel settings still needs
// legacy-route backfill at startImConnection. The existing SQLite tests cover
// backfill persistence, but never call this startup entry. Use pending backfill
// and lifecycle ports to observe ordering without loading real transports/DBs.
// A separate unit file keeps the index singleton and channel mocks isolated
// from the existing pure lifecycle tests. The module is imported only once.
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
}));

vi.mock('../feishu/adapter', () => ({}));
vi.mock('../discord/index.desktop', () => ({}));
vi.mock('../telegram/index.desktop.js', () => ({}));
vi.mock('../shared/runtimePorts.desktop.js', () => ({ bindDesktopImRuntime: vi.fn() }));
vi.mock('../chatSourcesWiring', () => ({}));
vi.mock('../shared/botImConnectionRuntime', () => ({
  startBotImConnections: async () => { h.events.push('companions'); },
}));
vi.mock('../shared/botImPersonalAdoption', () => ({}));
vi.mock('../shared/personalChannelIpc', () => ({}));
vi.mock('../shared/botImFeishuRegistrationIpc', () => ({}));
vi.mock('../shared/botImWecomRegistrationIpc', () => ({}));
vi.mock('../../localDb/client/current', () => ({ getDbClient: () => h.db }));
vi.mock('../../maker-ipc/sessionRuntimeControl.js', () => ({}));
vi.mock('../host', () => ({
  clientModeIm: { init: async () => { h.events.push('desktop-only'); } },
  im: { init: async () => { h.events.push('all-transports'); } },
}));
vi.mock('../feishu', () => ({}));
vi.mock('../discord', () => ({}));
vi.mock('../telegram', () => ({}));
vi.mock('../dingtalk', () => ({}));
vi.mock('../wechat', () => ({}));
vi.mock('../wecom', () => ({}));
vi.mock('../telegram/groupWindow', () => ({}));
vi.mock('../shared/orchestrator', () => ({
  getImOrchestrator: (source: string) => source === 'feishu' ? { adapter: { config: h.config } } : undefined,
}));
vi.mock('../shared/channelDefaultRouteSync', () => ({
  backfillLegacyImDefaultRoutesAtStartup: h.backfill,
}));
vi.mock('../connectionLifecycle', () => ({
  createSerializedConnectionLifecycle: ({ startConnection }: { startConnection(): Promise<void> }) => ({
    isStarted: () => h.started,
    start: () => {
      h.events.push('connect');
      h.started = true;
      if (h.runStartup) h.startup = startConnection();
    },
  }),
}));
vi.mock('../accountBoundary', () => ({
  captureImAccountGeneration: vi.fn(),
  activateImAccountBoundary: () => { h.events.push('account-active'); },
}));
vi.mock('../accountScopeBridge', () => ({ configureImAccountScope: vi.fn() }));
vi.mock('../binding', () => ({ bindingStore: { preload: h.preload } }));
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
import { startImConnection } from '../index';

beforeEach(() => {
  h.events.length = 0;
  h.started = false;
  h.runStartup = false;
  h.startup = undefined;
  h.preload.mockReset();
  h.relaunching = false;
  h.backfill.mockReset().mockImplementation(() => {
    h.events.push('backfill');
    return new Promise<void>((resolve) => { h.finishBackfill = resolve; });
  });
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
    // A repeated ready signal must not launch another backfill or connection.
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

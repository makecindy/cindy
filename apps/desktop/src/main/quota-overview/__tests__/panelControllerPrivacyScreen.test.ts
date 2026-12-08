import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  canActivate: false,
  activateAwayGuardNow: vi.fn(async () => ({ ok: true as const })),
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '' },
  Notification: class {
    static isSupported() {
      return false;
    }
  },
}));

vi.mock('../../remote-desktop/awayGuardService.js', () => ({
  canActivateAwayGuard: () => mocks.canActivate,
  activateAwayGuardNow: mocks.activateAwayGuardNow,
}));
vi.mock('../../remote-desktop/privacyScreenPresence.js', () => ({
  isLocalPrivacyScreenActive: () => false,
}));
vi.mock('../../localDesktopNotification.js', () => ({
  dismissLocalDesktopNotification: vi.fn(),
  showLocalDesktopNotification: vi.fn(),
}));
vi.mock('../../agent-island/service.js', () => ({
  getAgentIslandService: () => null,
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ mode: 'local', dataOwnerId: null }),
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: () => () => {},
}));
vi.mock('../../authManager.js', () => ({
  onAuthStateChange: () => () => {},
}));
vi.mock('../../deepLink.js', () => ({
  focusMainWindow: vi.fn(),
  openMainWindowBillingTopUp: vi.fn(),
  openMainWindowSession: vi.fn(),
  openMainWindowDeviceManagement: vi.fn(),
  openMainWindowVoiceSettings: vi.fn(),
}));
vi.mock('../../device-link/dispatch.desktop.js', () => ({
  getActiveControllers: () => [],
}));
vi.mock('../../device-link/deviceName.js', () => ({
  deviceName: () => 'Test Mac',
}));
vi.mock('../../device-link/index.js', () => ({
  getSelfDeviceId: () => 'self',
}));
vi.mock('../../i18n.desktop.js', () => ({
  getResolvedMainLocale: () => 'en',
  mainStringKeysUnder: () => [],
  rawMainString: () => null,
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../maker-ipc/appDefaultModelControl.js', () => ({
  inspectAppDefaultModel: vi.fn(),
}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({
  listPluginEngineViews: vi.fn(async () => []),
}));
vi.mock('../../maker-ipc/register.js', () => ({
  applyNewMakerDraftRoute: vi.fn(),
}));
vi.mock('../../notificationService.js', () => ({
  getDesktopNotificationsEnabled: () => false,
}));
vi.mock('../../menubar/deviceIcons.js', () => ({
  menubarDeviceIconPrefs: () => ({}),
}));
vi.mock('../../usage/ledgerCurrency.js', () => ({
  currentLedgerCurrency: () => 'USD',
}));
vi.mock('../service.js', () => ({
  getQuotaOverviewService: vi.fn(),
}));

import { DEFAULT_MENUBAR_SETTINGS, type MenubarView } from '../../../shared/menubarQuota';
import { QuotaPanelController } from '../panelController';
import type { QuotaOverviewBuild, QuotaOverviewService } from '../service';

function makeOverview(build: QuotaOverviewBuild): QuotaOverviewService {
  let listener: ((next: QuotaOverviewBuild) => void) | null = null;
  return {
    settings: { ...DEFAULT_MENUBAR_SETTINGS },
    subscribe(fn: (next: QuotaOverviewBuild) => void) {
      listener = fn;
      return () => {
        if (listener === fn) listener = null;
      };
    },
    latest: () => build,
    acquire: () => () => {},
    setInteractive: vi.fn(),
    refresh: vi.fn(),
    updateSettings: () => ({ ...DEFAULT_MENUBAR_SETTINGS }),
  } as unknown as QuotaOverviewService;
}

function makeView(gate?: 'sign-in'): MenubarView {
  return {
    locale: 'en',
    moneySymbol: '$',
    strings: {},
    statusTextByMode: { icon: null, lowest: null, today: null, task: null },
    updatedAtMs: 0,
    headlinePrimary: '',
    headlineSecondary: null,
    headlineAlert: false,
    sources: [],
    details: {},
    taskSummary: '',
    tasks: [],
    usage: {
      days: [],
      scopes: {
        local: { daily: [], models: { '7': [], '30': [], '90': [] }, note: '' },
        all: { daily: [], models: { '7': [], '30': [], '90': [] }, note: '' },
      },
    },
    manage: [],
    settings: { ...DEFAULT_MENUBAR_SETTINGS },
    ...(gate ? { gate } : {}),
  };
}

afterEach(() => {
  mocks.canActivate = false;
  mocks.activateAwayGuardNow.mockClear();
});

describe('QuotaPanelController privacy screen integration', () => {
  it('publishes privacyScreenAvailable, refreshes gated views, and triggers persistent activation', () => {
    const published: MenubarView[] = [];
    const build = {
      ownerId: null,
      view: makeView('sign-in'),
      devices: null,
      input: {
        providers: [],
        tasks: [],
        usage: { days: [], scopes: { local: { daily: [], models: { '7': [], '30': [], '90': [] }, note: '' }, all: { daily: [], models: { '7': [], '30': [], '90': [] }, note: '' } } },
        nowMs: 0,
        locale: 'en',
        moneySymbol: '$',
        settings: { ...DEFAULT_MENUBAR_SETTINGS },
        harnessLogos: {},
        uiStrings: {},
        t: (key: string) => key,
      },
    } as unknown as QuotaOverviewBuild;
    const controller = new QuotaPanelController(
      {
        publish: (view) => published.push(view),
        open: vi.fn(),
      },
      {
        openNewTask: vi.fn(),
        overview: makeOverview(build),
      },
    );

    controller.start();
    expect(published.at(-1)?.privacyScreenAvailable).toBe(false);

    mocks.canActivate = true;
    controller.refreshControlState();
    expect(published.at(-1)?.privacyScreenAvailable).toBe(true);

    controller.handle({ type: 'activate-privacy-screen' });
    expect(mocks.activateAwayGuardNow).toHaveBeenCalledTimes(1);
    expect(mocks.activateAwayGuardNow).toHaveBeenCalledWith({ notifyOnFailure: true });

    controller.stop();
  });
});

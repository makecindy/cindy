import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenubarSettingsPatch, MenubarView } from '../../../shared/menubarQuota.js';

const mocks = vi.hoisted(() => ({
  userData: '', failWrite: false, writeError: null as unknown, warn: vi.fn(), ownerId: 'owner',
}));
vi.mock('electron', () => ({ app: { getPath: () => mocks.userData }, Notification: class {} }));
vi.mock('../../menubar/settingsStore.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../menubar/settingsStore.js')>();
  return { ...actual, writeMenubarSettings: (patch: MenubarSettingsPatch) => {
    if (mocks.failWrite) throw mocks.writeError ?? new Error('disk full');
    return actual.writeMenubarSettings(patch);
  } };
});
vi.mock('../service.js', () => ({ getQuotaOverviewService: () => { throw new Error('the test passes its own overview'); } }));
vi.mock('../../agent-island/service.js', () => ({ getAgentIslandService: () => null }));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ dataOwnerId: mocks.ownerId }), isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: () => () => {},
}));
vi.mock('../../authManager.js', () => ({ onAuthStateChange: () => () => {} }));
vi.mock('../../deepLink.js', () => ({}));
vi.mock('../../device-link/dispatch.desktop.js', () => ({ getActiveControllers: () => [] }));
vi.mock('../../device-link/deviceName.js', () => ({ deviceName: () => 'Fixture' }));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => 'self' }));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'en', mainStringKeysUnder: () => [], rawMainString: (key: string) => key }));
vi.mock('../../localDesktopNotification.js', () => ({}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: mocks.warn, info: vi.fn() }) }));
vi.mock('../../maker-ipc/appDefaultModelControl.js', () => ({}));
vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({}));
vi.mock('../../maker-ipc/register.js', () => ({}));
vi.mock('../../menubar/deviceIcons.js', () => ({ menubarDeviceIconPrefs: () => ({ icons: {} }) }));
vi.mock('../../menubar/devices.js', () => ({ buildMenubarDevices: () => ({ devices: [], deviceIcons: {} }) }));
vi.mock('../../notificationService.js', () => ({ getDesktopNotificationsEnabled: () => false }));
vi.mock('../../remote-desktop/privacyScreenPresence.js', () => ({ isLocalPrivacyScreenActive: () => false }));
vi.mock('../../usage/ledgerCurrency.js', () => ({ currentLedgerCurrency: () => 'USD' }));

import { emptyMenubarInputs } from '../../menubar/collect.js';
import { MENUBAR_HARNESS_LOGOS } from '../../menubar/logos.js';
import { parseHelperMessage } from '../../menubar/MacMenubarNativeHost.js';
import { readMenubarSettings, writeMenubarSettings } from '../../menubar/settingsStore.js';
import { buildMenubarView, type MenubarBuildInput, type MenubarSourceInput } from '../../menubar/snapshot.js';
import { OverrideSettingsError } from '../../maker-host/override-settings-file.js';
import { QuotaPanelController } from '../panelController.js';

const source = (id: string): MenubarSourceInput => ({
  kind: 'subscription', id, providerId: id, family: 'codex', logoSvg: '', brand: 'Codex', account: id, plan: 'Pro',
  windows: [], credits: null, creditsUnlimited: false, prepaidUsd: null, updatedAtMs: null,
});

function panel(sources = ['a', 'b', 'c'].map(source)) {
  const input: MenubarBuildInput = {
    ...emptyMenubarInputs(Date.UTC(2026, 0, 1), 'Fixture'), sources, nowMs: Date.UTC(2026, 0, 1), locale: 'en',
    moneySymbol: '$', settings: readMenubarSettings(), harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: {}, t: key => key,
  };
  const build = { view: buildMenubarView(input), input, ownerId: 'owner' };
  let settings = input.settings;
  let latest: typeof build | null = build;
  const overview = {
    get settings() { return settings; },
    updateSettings: (patch: MenubarSettingsPatch) => (settings = writeMenubarSettings(patch)),
    latest: () => latest,
    subscribe: () => () => {},
    acquire: () => () => {},
  };
  const views: MenubarView[] = [];
  const controller = new QuotaPanelController({ publish: view => views.push(view), open() {} },
    { openNewTask() {}, overview: overview as never });
  controller.start();
  const rows = () => views.at(-1)!.manage.map(row => `${row.id}:${row.hidden ? 'off' : 'on'}`);
  const show = (id: string, visible: boolean) => controller.handle({ type: 'source-visibility', id, visible });
  const move = (id: string, offset: -1 | 1) => controller.handle({ type: 'source-move', id, offset });
  const setLatest = (next: typeof build | null) => { latest = next; };
  return { controller, views, rows, show, move, setLatest };
}

beforeEach(() => {
  mocks.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-sources-'));
  mocks.failWrite = false;
  mocks.writeError = null;
  mocks.ownerId = 'owner';
  mocks.warn.mockClear();
  writeMenubarSettings({ hidden: [], shown: [], order: [] });
});
afterEach(() => fs.rmSync(mocks.userData, { recursive: true, force: true }));

describe('quota panel source settings before the next rebuild', () => {
  it('keeps both of two quick hides and answers each at once', () => {
    const t = panel();
    t.show('a', false);
    expect(t.rows()).toEqual(['a:off', 'b:on', 'c:on']);
    t.show('b', false);
    expect(t.rows()).toEqual(['a:off', 'b:off', 'c:on']);
    expect(readMenubarSettings().hidden).toEqual(['a', 'b']);
  });

  it('refuses to hide the last visible source of three quick clicks', () => {
    const t = panel();
    for (const id of ['a', 'b', 'c']) t.show(id, false);
    expect(readMenubarSettings().hidden).toEqual(['a', 'b']);
    expect(t.rows()).toEqual(['a:off', 'b:off', 'c:on']);
  });

  it('undoes a hide right away', () => {
    const t = panel();
    t.show('a', false);
    t.show('a', true);
    expect(readMenubarSettings()).toMatchObject({ hidden: [], shown: ['a'] });
    expect(t.rows()).toEqual(['a:on', 'b:on', 'c:on']);
  });

  it('counts a pay-as-you-go source that is off by default as hidden', () => {
    const t = panel([source('a'), { kind: 'payg', id: 'p', providerId: 'p', logoSvg: '', name: 'P', billing: 'api' }]);
    t.show('a', false);
    expect(readMenubarSettings().hidden).toEqual([]);
    t.show('p', true);
    t.show('a', false);
    expect(readMenubarSettings().hidden).toEqual(['a']);
  });

  it('logs only the save stage and error code when the write fails, then carries on', () => {
    const t = panel();
    const rawMessage = "EACCES: permission denied, open '/Users/Test Person/Library/Application Support/Demo/menubar-settings.json'";
    mocks.writeError = Object.assign(new Error(rawMessage), { code: 'EACCES' });
    mocks.failWrite = true;
    t.show('a', false);
    expect(t.rows()).toEqual(['a:on', 'b:on', 'c:on']);
    expect(readMenubarSettings().hidden).toEqual([]);
    expect(mocks.warn).toHaveBeenCalledWith('quota source setting was not saved', {
      stage: 'source-settings-save',
      code: 'EACCES',
    });
    const logged = mocks.warn.mock.calls.map(([, details]) => JSON.stringify(details)).join('\n');
    expect(logged).not.toContain('Test Person');
    expect(logged).not.toContain('permission denied');
    expect(logged).not.toContain('menubar-settings.json');
    expect(logged).not.toContain(rawMessage);
    mocks.failWrite = false;
    mocks.writeError = null;
    t.show('b', false);
    expect(readMenubarSettings().hidden).toEqual(['b']);
  });

  it('logs a controlled settings error code without its message', () => {
    const t = panel();
    mocks.writeError = new OverrideSettingsError('UNREADABLE');
    mocks.failWrite = true;
    t.show('a', false);
    expect(t.rows()).toEqual(['a:on', 'b:on', 'c:on']);
    expect(mocks.warn).toHaveBeenCalledWith('quota source setting was not saved', {
      stage: 'source-settings-save',
      code: 'UNREADABLE',
    });
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain('Settings unreadable');
  });

  it('keeps both of two quick moves', () => {
    const t = panel();
    t.move('a', 1);
    t.move('c', -1);
    expect(readMenubarSettings().order).toEqual(['b', 'c', 'a']);
    expect(t.rows()).toEqual(['b:on', 'c:on', 'a:on']);
    t.move('b', -1);
    t.move('missing', 1);
    expect(readMenubarSettings().order).toEqual(['b', 'c', 'a']);
  });

  it('accepts only a complete visibility message from the menu bar helper', () => {
    const t = panel();
    expect(parseHelperMessage({ type: 'source-visibility', id: 'a' })).toBeNull();
    expect(parseHelperMessage({ type: 'source-visibility', id: '', visible: false })).toBeNull();
    for (const id of ['a', 'b']) t.controller.handle(parseHelperMessage({ type: 'source-visibility', id, visible: false }) as never);
    expect(readMenubarSettings().hidden).toEqual(['a', 'b']);
  });

  it('keeps edits made from the cached view after the overview build is cleared', () => {
    const t = panel();
    t.setLatest(null);
    t.show('a', false);
    t.move('a', 1);
    expect(readMenubarSettings()).toMatchObject({ hidden: ['a'], order: ['b', 'a', 'c'] });
    expect(t.rows()).toEqual(['b:on', 'a:off', 'c:on']);
  });

  it('does not apply cached source edits to a different account', () => {
    const t = panel();
    t.setLatest(null);
    mocks.ownerId = 'other';
    t.show('a', false);
    t.move('a', 1);
    expect(readMenubarSettings()).toMatchObject({ hidden: [], order: [] });
  });
});

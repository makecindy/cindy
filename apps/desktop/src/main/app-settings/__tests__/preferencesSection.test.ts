import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const customWallpaper = vi.hoisted(() => ({ url: '' }));
const manageAppPreferences = vi.hoisted(() => vi.fn());
vi.mock('../preferences.js', () => ({ manageAppPreferences }));
vi.mock('../../custom-wallpaper-settings.js', () => ({ readCustomWallpaperUrl: () => customWallpaper.url }));
vi.mock('../../appearance-settings-store.js', () => ({ readAppearanceSettingsState: vi.fn() }));
vi.mock('../../appearance-settings-ipc.js', () => ({ updateAppearanceFromSettings: vi.fn(), resetAppearanceFromSettings: vi.fn() }));
vi.mock('../../maker-host/git-safety-settings-store.js', () => ({ readGitSafetySettingsState: vi.fn(), writeGitSafetyMode: vi.fn(), resetGitSafetySettings: vi.fn() }));
vi.mock('../../maker-host/goal-settings-store.js', () => ({ readGoalSettingsState: vi.fn(), writeGoalSettings: vi.fn(), resetGoalSettings: vi.fn() }));
vi.mock('../../maker-host/agent-resource-settings-store.js', () => ({ readAgentResourceSettingsState: vi.fn(), writeAgentResourceSetting: vi.fn(), resetAgentResourceSettings: vi.fn() }));
vi.mock('../changes.js', () => ({ notifyAppSettingsChanged: vi.fn() }));
vi.mock('../runtime.js', () => ({ runtimeSettingsSections: () => [] }));
vi.mock('../plugins.js', () => ({ pluginSettingsSections: () => [] }));
vi.mock('../../task-management/store.js', () => ({ taskManagementStore: { read: vi.fn() } }));
vi.mock('../../task-management/service.js', () => ({ taskArchiveEngine: { preview: vi.fn() }, updateTaskArchiveSettings: vi.fn() }));

import { APP_ICONS } from '../../../shared/appearanceSettings';
import { appSettingsSections } from '../sections';
import { createAppSettingsService } from '../service';
import { updateAppearanceFromSettings } from '../../appearance-settings-ipc.js';
import { readAppearanceSettingsState } from '../../appearance-settings-store.js';
import { writeGitSafetyMode, resetGitSafetySettings } from '../../maker-host/git-safety-settings-store.js';
import { writeAgentResourceSetting } from '../../maker-host/agent-resource-settings-store.js';

const WINDOW_AND_SIDEBAR = ['sidebarPinned', 'sidebarTasks', 'feishuNotifications', 'swallowActivationClick', 'networkDebug'];
const windowState = {
  theme: 'system', language: 'system', notifications: true,
  sidebarPinned: 'card', sidebarTasks: 'text', feishuNotifications: true, swallowActivationClick: true, networkDebug: false,
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (input: Parameters<ReturnType<typeof createAppSettingsService>>[0]) => createAppSettingsService(appSettingsSections)(input, async () => {}) as Promise<any>;
const schemaKeys = (schema: unknown) => Object.keys((schema as { properties: Record<string, unknown> }).properties);

beforeEach(() => {
  manageAppPreferences.mockReset();
  manageAppPreferences.mockImplementation(async (operation: string, patch?: Record<string, unknown>) => ({
    value: operation === 'update' ? { ...windowState, ...patch } : windowState, themeFamilies: [],
  }));
});

describe('a save checked against its read', () => {
  const service = createAppSettingsService(appSettingsSections);
  const stale = { assertUnchanged: () => { throw new Error('CONFLICT'); } };
  it('stops each built-in section before it persists', async () => {
    const onPersisted = vi.fn();
    await expect(service({ operation: 'update', section: 'git-safety', patch: { mode: 'off' } }, async () => {}, { guard: stale, onPersisted })).rejects.toThrow('CONFLICT');
    await expect(service({ operation: 'reset', section: 'git-safety' }, async () => {}, { guard: stale, onPersisted })).rejects.toThrow('CONFLICT');
    await expect(service({ operation: 'update', section: 'agent-resources', patch: { maxConcurrentCommands: 2 } }, async () => {}, { guard: stale, onPersisted })).rejects.toThrow('CONFLICT');
    expect(writeGitSafetyMode).not.toHaveBeenCalled();
    expect(resetGitSafetySettings).not.toHaveBeenCalled();
    expect(writeAgentResourceSetting).not.toHaveBeenCalled();
    expect(onPersisted).not.toHaveBeenCalled();
    vi.mocked(readAppearanceSettingsState).mockReturnValue({ value: {}, defaults: {} } as never);
    await service({ operation: 'update', section: 'appearance', patch: { uiSize: 14 } }, async () => {}, { guard: stale });
    expect(() => vi.mocked(updateAppearanceFromSettings).mock.calls[0]![1]!.assertCurrent!()).toThrow('CONFLICT');
    await service({ operation: 'update', section: 'preferences', patch: { notifications: false } }, async () => {}, { guard: { ...stale, expected: { notifications: true } }, onPersisted });
    expect(manageAppPreferences).toHaveBeenCalledWith('update', { notifications: false }, undefined, { expected: { notifications: true } });
    expect(onPersisted).toHaveBeenCalledOnce();
  });
});

describe('the preferences section', () => {
  it('reads and changes every preference that Settings shows on an ordinary computer', async () => {
    const read = await call({ operation: 'get', section: 'preferences' });
    expect(read.state.value).toMatchObject(windowState);
    expect(schemaKeys(read.schema)).toEqual(expect.arrayContaining(WINDOW_AND_SIDEBAR));
    for (const key of WINDOW_AND_SIDEBAR) {
      const patch = { [key]: windowState[key as keyof typeof windowState] };
      const saved = await call({ operation: 'update', section: 'preferences', patch });
      expect(saved.result.value, key).toMatchObject(patch);
      expect(manageAppPreferences).toHaveBeenCalledWith('update', patch);
    }
  });
});

describe('the appearance section', () => {
  const platform = process.platform;
  const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { value, configurable: true });
  beforeEach(() => {
    vi.mocked(updateAppearanceFromSettings).mockClear();
    vi.mocked(readAppearanceSettingsState).mockReturnValue({ value: {}, defaults: {} } as never);
  });
  afterEach(() => { setPlatform(platform); customWallpaper.url = ''; });

  it('does not report a custom wallpaper as applied before the user has chosen one', async () => {
    const patch = { wallpaperId: 'custom' };
    expect(await call({ operation: 'update', section: 'appearance', patch })).toMatchObject({ ok: false, errorCode: 'CUSTOM_WALLPAPER_MISSING' });
    expect(updateAppearanceFromSettings).not.toHaveBeenCalled();
    customWallpaper.url = 'cindy-media://wallpaper';
    expect(await call({ operation: 'update', section: 'appearance', patch })).not.toHaveProperty('ok', false);
    expect(updateAppearanceFromSettings).toHaveBeenCalledWith(patch, undefined);
  });

  it('does not report an app icon change on a system that cannot show it', async () => {
    const patch = { appIcon: APP_ICONS[0] };
    setPlatform('win32');
    expect(await call({ operation: 'update', section: 'appearance', patch })).toMatchObject({ ok: false, errorCode: 'NOT_SUPPORTED_ON_PLATFORM' });
    expect(updateAppearanceFromSettings).not.toHaveBeenCalled();
    setPlatform('darwin');
    expect(await call({ operation: 'update', section: 'appearance', patch })).not.toHaveProperty('ok', false);
  });
});

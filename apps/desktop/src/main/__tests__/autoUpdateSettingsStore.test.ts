import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-auto-update-settings-'));

vi.mock('electron', () => ({ app: { getPath: () => userData } }));

const store = await import('../auto-update-settings-store');

afterAll(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

describe('auto update settings store', () => {
  it('defaults the scheduled forced install to off and drops invalid schedules', () => {
    expect(store.__testing.normalize({}).scheduledRelaunch).toBeNull();
    expect(store.__testing.normalize({ scheduledRelaunch: { hour: 4, weekdays: [6, 0] } }).scheduledRelaunch)
      .toEqual({ hour: 4, weekdays: [0, 6] });
    expect(store.__testing.normalize({ scheduledRelaunch: { hour: 24, weekdays: [1] } }).scheduledRelaunch).toBeNull();
    expect(store.__testing.normalize({ scheduledRelaunch: { hour: 4, weekdays: [] } }).scheduledRelaunch).toBeNull();
  });

  it('never carries the scheduled forced install to or from another computer', async () => {
    store.writeAutoUpdateSettings({ autoRelaunchOnIdle: true, scheduledRelaunch: { hour: 3, weekdays: [1] } });
    expect(store.autoUpdatePortableSettings.readCustomized()).toEqual({ autoRelaunchOnIdle: true });

    store.writeAutoUpdateSettings({ autoRelaunchOnIdle: false, scheduledRelaunch: null });
    await store.autoUpdatePortableSettings.applyPatch(() => ({ autoRelaunchOnIdle: true, scheduledRelaunch: { hour: 5, weekdays: [2] } }));
    expect(store.readAutoUpdateSettings()).toMatchObject({ autoRelaunchOnIdle: true, scheduledRelaunch: null });
  });

  it('keeps the idle switch reset separate from the scheduled forced install', () => {
    store.writeAutoUpdateSettings({ autoRelaunchOnIdle: false, autoUpdateWindow: null, scheduledRelaunch: { hour: 3, weekdays: [1] } });
    expect(store.isIdleAutoUpdateCustomized(store.readAutoUpdateSettingsState())).toBe(false);

    store.writeAutoUpdateSettings({ autoRelaunchOnIdle: true, autoUpdateWindow: { startHour: 2, durationHours: 2 } });
    expect(store.isIdleAutoUpdateCustomized(store.readAutoUpdateSettingsState())).toBe(true);

    store.resetIdleAutoUpdateSettings();
    const state = store.readAutoUpdateSettingsState();
    expect(store.isIdleAutoUpdateCustomized(state)).toBe(false);
    expect(state.value).toEqual({ autoRelaunchOnIdle: false, autoUpdateWindow: null, scheduledRelaunch: { hour: 3, weekdays: [1] } });
  });
});

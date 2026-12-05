import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmpState = vi.hoisted(() => ({ dir: '' }));

vi.mock('../../userDataPath.js', () => ({
  getUserDataDir: () => tmpState.dir,
}));

vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  },
}));

import * as storeMod from '../automation-notification-settings-store';

describe('automation-notification-settings-store', () => {
  beforeEach(() => {
    tmpState.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-auto-notify-store-'));
    storeMod.__testing.invalidateCache();
  });

  afterEach(() => {
    fs.rmSync(tmpState.dir, { recursive: true, force: true });
  });

  it('defaults to enabled without creating a file, persists overrides, notifies listeners, and resets cleanly', () => {

    expect(storeMod.isAutomationCompletionNotificationsEnabled()).toBe(true);
    expect(storeMod.readAutomationNotificationSettingsState()).toMatchObject({
      value: { completionNotificationsEnabled: true },
      isCustomized: false,
      customizedKeys: [],
    });
    expect(fs.readdirSync(tmpState.dir)).toEqual([]);

    const observed: boolean[] = [];
    const off = storeMod.onAutomationNotificationSettingsChanged((settings) => {
      observed.push(settings.completionNotificationsEnabled);
    });

    const afterOff = storeMod.writeAutomationCompletionNotificationsEnabled(false);
    expect(afterOff.value.completionNotificationsEnabled).toBe(false);
    expect(afterOff.isCustomized).toBe(true);
    expect(observed).toEqual([false]);

    const filePath = path.join(tmpState.dir, 'automation-notification-settings.json');
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({
      completionNotificationsEnabled: false,
    });
    expect(storeMod.isAutomationCompletionNotificationsEnabled()).toBe(false);

    const afterReset = storeMod.resetAutomationNotificationSettings();
    expect(afterReset.completionNotificationsEnabled).toBe(true);
    expect(observed).toEqual([false, true]);
    off();
  });
});

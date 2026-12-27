import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect, vi } from 'vitest';
import { pluginAlertKey } from '../pluginAlertTargets.js';
import { readPluginAlert, writePluginAlert, pluginAlertPhones } from '../pluginAlertStore.js';

const scope = vi.hoisted(() => ({ root: '', owner: 'one', switching: false }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (file: string) => join(scope.root, scope.owner + '-' + file),
  activeOwnerScopeKey: () => scope.owner,
  isAppSessionBoundaryPending: () => scope.switching,
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ warn: vi.fn(), info: vi.fn() }) },
}));

it('reads the saved choice only in its owner scope and rechecks permission under the write lock', async () => {
  scope.root = mkdtempSync(join(tmpdir(), 'plugin-alert-test-'));
  const key = pluginAlertKey('sample', 'one');
  const at = Date.now() + 1000;
  try {
    expect(readPluginAlert(key, 'phone-a')).toBe(false);
    const check = vi.fn();
    expect(await writePluginAlert(key, 'phone-a', true, check)).toBe(true);
    expect(check).toHaveBeenCalled();
    expect(readPluginAlert(key, 'phone-a')).toBe(true);
    expect(readPluginAlert(key, 'phone-b')).toBe(false);
    expect(pluginAlertPhones(key, at)).toEqual([]);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      expect(pluginAlertPhones(key, at)).toEqual(['phone-a']);
      scope.owner = 'two';
      expect(pluginAlertPhones(key, at)).toEqual([]);
      expect(readPluginAlert(key, 'phone-a')).toBe(false);
      scope.owner = 'one';
      scope.switching = true;
      expect(pluginAlertPhones(key, at)).toEqual([]);
      scope.switching = false;
    } finally {
      clock.mockRestore();
    }
    await expect(
      writePluginAlert(key, 'phone-a', false, () => {
        throw Error('revoked');
      }),
    ).rejects.toThrow();
    expect(readPluginAlert(key, 'phone-a')).toBe(true);
    expect(await writePluginAlert(key, 'phone-a', false, check)).toBe(false);
    expect(readPluginAlert(key, 'phone-a')).toBe(false);
    writeFileSync(join(scope.root, 'one-plugin-alerts.json'), '{bad');
    expect(readPluginAlert(key, 'phone-a')).toBeUndefined();
    expect(pluginAlertPhones(key, Date.now())).toEqual([]);
  } finally {
    rmSync(scope.root, { recursive: true, force: true });
  }
});

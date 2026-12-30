import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => ({ dir: '' }));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => userData.dir),
  },
}));

vi.mock('../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

import { __testing } from '../window-behavior-settings-store';

describe('window behavior settings store', () => {
  it('asks for a Windows close behavior until the user chooses one', () => {
    expect(__testing.normalize(undefined).windowsCloseBehavior).toBeNull();
    expect(__testing.normalize({}).windowsCloseBehavior).toBeNull();
  });

  it('asks for a Linux close behavior until the user chooses one', () => {
    expect(__testing.normalize(undefined).linuxCloseBehavior).toBeNull();
    expect(__testing.normalize({}).linuxCloseBehavior).toBeNull();
  });

  it.each(['tray', 'quit'] as const)('accepts the %s Windows close behavior', (behavior) => {
    expect(__testing.normalize({ windowsCloseBehavior: behavior }).windowsCloseBehavior).toBe(
      behavior,
    );
  });

  it.each(['minimize', 'quit'] as const)('accepts the %s Linux close behavior', (behavior) => {
    expect(__testing.normalize({ linuxCloseBehavior: behavior }).linuxCloseBehavior).toBe(behavior);
  });

  it('rejects invalid persisted close behaviors', () => {
    expect(__testing.normalize({ windowsCloseBehavior: 'hide' }).windowsCloseBehavior).toBeNull();
    expect(__testing.normalize({ linuxCloseBehavior: 'tray' }).linuxCloseBehavior).toBeNull();
  });

  it('defaults the away guard appearance to the original screen and persists a chosen appearance', async () => {
    expect(__testing.normalize(undefined).awayGuardAppearance).toBe('default');
    expect(__testing.normalize({}).awayGuardAppearance).toBe('default');
    expect(__testing.normalize({ awayGuardAppearance: 'black' }).awayGuardAppearance).toBe('black');
    expect(__testing.normalize({ awayGuardAppearance: 'default' }).awayGuardAppearance).toBe('default');
    expect(__testing.normalize({ awayGuardAppearance: 'custom' }).awayGuardAppearance).toBe('default');
    expect(__testing.normalize({
      awayGuardAppearance: 'custom',
      awayGuardCustomImage: 'cover.webp',
    }).awayGuardAppearance).toBe('custom');
    expect(__testing.normalize({
      awayGuardAppearance: 'custom',
      awayGuardCustomImage: '../cover.webp',
    })).toMatchObject({ awayGuardAppearance: 'default', awayGuardCustomImage: null });
    userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-behavior-'));
    try {
      const store = await import('../window-behavior-settings-store');
      expect(store.readWindowBehaviorSettings().awayGuardAppearance).toBe('default');
      store.writeAwayGuardAppearance('black');
      expect(store.readWindowBehaviorSettings().awayGuardAppearance).toBe('black');
      store.writeAwayGuardAppearance('default');
      expect(store.readWindowBehaviorSettings().awayGuardAppearance).toBe('default');
    } finally {
      fs.rmSync(userData.dir, { recursive: true, force: true });
    }
  });

  it('keeps a custom appearance with its copied image after restart and clears back to default', async () => {
    userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-window-behavior-'));
    try {
      // reset-modules: simulate an app restart by reloading the settings store between write and read.
      vi.resetModules();
      let store = await import('../window-behavior-settings-store');
      store.writeAwayGuardCustomImage('cover.webp', 'custom');
      // reset-modules: read the persisted settings file through a fresh store instance.
      vi.resetModules();
      store = await import('../window-behavior-settings-store');
      expect(store.readWindowBehaviorSettings()).toMatchObject({
        awayGuardAppearance: 'custom',
        awayGuardCustomImage: 'cover.webp',
      });
      store.writeAwayGuardCustomImage(null, 'default');
      expect(store.readWindowBehaviorSettings()).toMatchObject({
        awayGuardAppearance: 'default',
        awayGuardCustomImage: null,
      });
    } finally {
      fs.rmSync(userData.dir, { recursive: true, force: true });
    }
  });
});

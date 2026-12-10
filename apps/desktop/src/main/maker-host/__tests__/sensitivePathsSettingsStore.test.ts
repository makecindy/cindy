import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { desktopMakerLogger } from '../logger-adapter';
import { createSensitivePathsSettingsStore } from '../sensitivePathsSettingsCore';

describe('sensitive paths settings store', () => {
  const roots: string[] = [];
  const root = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensitive-paths-settings-'));
    roots.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('adds, deduplicates and removes entries, and rejects invalid ones', async () => {
    const dir = root();
    const store = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
    expect(store.readSensitivePathPatterns()).toEqual([]);
    expect((await store.addSensitivePath(' **/secrets/** ')).patterns).toEqual(['**/secrets/**']);
    expect((await store.addSensitivePath('**/SECRETS/**')).patterns).toEqual(['**/secrets/**']);
    await expect(store.addSensitivePath('')).rejects.toThrow();
    await expect(store.addSensitivePath('keys/[z-a]')).rejects.toThrow();
    expect(store.readSensitivePathPatterns()).toEqual(['**/secrets/**']);
    expect((await store.removeSensitivePath('**/secrets/**')).patterns).toEqual([]);
    expect(store.readSensitivePathPatterns()).toEqual([]);
  });

  it('keeps an unreadable file and the last list it read, and reports the file as unreadable', async () => {
    const dir = root();
    const store = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
    await store.addSensitivePath('**/secrets/**');
    expect(store.readSensitivePathPatterns()).toEqual(['**/secrets/**']);
    const file = path.join(dir, 'sensitive-paths-settings.json');
    fs.writeFileSync(file, '{"patterns":');
    expect(store.readSensitivePathPatterns()).toEqual(['**/secrets/**']);
    expect(store.readSensitivePathsWire().unreadable).toBe(true);
    expect(store.readSensitivePathsWire().patterns).toEqual(['**/secrets/**']);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"patterns":');
    fs.writeFileSync(file, '{"patterns":["~/.config/my-app-secrets"]}');
    expect(store.readSensitivePathPatterns()).toEqual(['~/.config/my-app-secrets']);
    expect(store.readSensitivePathsWire().unreadable).toBe(false);
  });

  it('treats non-array patterns or invalid entries as unreadable without resetting fallback', async () => {
    const dir = root();
    const store = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
    await store.addSensitivePath('~/vault/**');
    const file = path.join(dir, 'sensitive-paths-settings.json');
    fs.writeFileSync(file, '{"patterns":"broken"}');
    expect(store.readSensitivePathsWire()).toMatchObject({
      patterns: ['~/vault/**'],
      unreadable: true,
    });
    expect(store.readSensitivePathRuntime()).toEqual({
      patterns: ['~/vault/**'],
      unreadable: false,
      protectedPatterns: [`${dir.replace(/\\/g, '/')}/sensitive-paths-settings*`],
    });
    fs.writeFileSync(file, '{"patterns":["keys/[z-a]"]}');
    expect(store.readSensitivePathPatterns()).toEqual(['~/vault/**']);
    expect(store.readSensitivePathsWire().unreadable).toBe(true);
  });

  it('recovers last known list across restart and fails closed when no snapshot exists', async () => {
    const dir = root();
    const first = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
    await first.addSensitivePath('**/secrets/**');
    const file = path.join(dir, 'sensitive-paths-settings.json');
    fs.writeFileSync(file, '{"patterns":');
    const restarted = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
    expect(restarted.readSensitivePathRuntime()).toMatchObject({
      patterns: ['**/secrets/**'],
      unreadable: false,
    });
    expect(restarted.readSensitivePathsWire()).toMatchObject({
      patterns: ['**/secrets/**'],
      unreadable: true,
    });

    const freshDir = root();
    fs.writeFileSync(path.join(freshDir, 'sensitive-paths-settings.json'), '{"patterns":');
    const freshCorrupt = createSensitivePathsSettingsStore({ getUserDataDir: () => freshDir });
    expect(freshCorrupt.readSensitivePathRuntime()).toMatchObject({
      patterns: [],
      unreadable: true,
    });
    expect(freshCorrupt.readSensitivePathsWire()).toMatchObject({
      patterns: [],
      unreadable: true,
    });
  });

  it('does not log raw pattern strings when loading or failing to read', async () => {
    const dir = root();
    const records: string[] = [];
    const base = desktopMakerLogger;
    const capture = (msg: string, meta?: Record<string, unknown>) => {
      records.push(JSON.stringify([msg, meta]));
    };
    const fakeLogger = {
      trace: capture,
      debug: capture,
      info: capture,
      warn: capture,
      error: capture,
      fatal: capture,
      child: () => fakeLogger,
    };
    const spy = vi.spyOn(base, 'child').mockReturnValue(fakeLogger as unknown as ReturnType<typeof base.child>);
    try {
      const store = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
      const secretMarker = '**/super-secret-folder-marker/**';
      await store.addSensitivePath(secretMarker);
      const reloaded = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
      expect(reloaded.readSensitivePathPatterns()).toEqual([secretMarker]);
      fs.writeFileSync(path.join(dir, 'sensitive-paths-settings.json'), `{"patterns":["${secretMarker}"`);
      const freshStore = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
      expect(freshStore.readSensitivePathPatterns()).toEqual([secretMarker]);
      expect(records.length).toBeGreaterThan(0);
      expect(records.join('\n')).not.toContain('super-secret-folder-marker');
    } finally {
      spy.mockRestore();
    }
  });

  it('reads nothing instead of throwing when the profile directory is unavailable', () => {
    const store = createSensitivePathsSettingsStore({ getUserDataDir: () => { throw new Error('not configured'); } });
    expect(store.readSensitivePathPatterns()).toEqual([]);
    expect(store.readSensitivePathRuntime()).toEqual({ patterns: [], unreadable: false });
    expect(store.readSensitivePathFilter()).toBeUndefined();
  });

  it('keeps snapshot synchronized with concurrent atomic writes and exposes filter predicate', async () => {
    const dir = root();
    const store = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
    await Promise.all([
      store.addSensitivePath('**/alpha/**'),
      store.addSensitivePath('**/beta/**'),
    ]);
    const snapshot = JSON.parse(fs.readFileSync(path.join(dir, 'sensitive-paths-settings.snapshot.json'), 'utf8')) as {
      patterns: string[];
    };
    const finalPatterns = store.readSensitivePathPatterns();
    expect(snapshot.patterns).toEqual(finalPatterns);
    const filter = store.readSensitivePathFilter();
    expect(filter?.(path.join(dir, 'alpha', 'k.txt'))).toBe(true);
    expect(filter?.(path.join(dir, 'safe.txt'))).toBe(false);
  });

  it('resolves symlinked rule prefixes and fails closed in readSensitivePathFilter', async () => {
    const dir = root();
    const realVault = path.join(dir, 'real-vault');
    const linkVault = path.join(dir, 'link-vault');
    fs.mkdirSync(realVault, { recursive: true });
    fs.symlinkSync(realVault, linkVault, process.platform === 'win32' ? 'junction' : 'dir');
    const store = createSensitivePathsSettingsStore({ getUserDataDir: () => dir });
    await store.addSensitivePath(path.join(linkVault, '**'));
    const filter = store.readSensitivePathFilter();
    expect(filter?.(path.join(fs.realpathSync.native(realVault), 'secret.txt'))).toBe(true);
    expect(filter?.(path.join(dir, 'public.txt'))).toBe(false);

    const corruptDir = root();
    fs.writeFileSync(path.join(corruptDir, 'sensitive-paths-settings.json'), '{"patterns":');
    const corruptStore = createSensitivePathsSettingsStore({ getUserDataDir: () => corruptDir });
    const closedFilter = corruptStore.readSensitivePathFilter();
    expect(closedFilter?.(path.join(corruptDir, 'anything.txt'))).toBe(true);
  });
});

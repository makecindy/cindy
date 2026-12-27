import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createOverrideSettingsFile, isPreservingUnreadableSettingsFilesByDefault, portableOverrideSettings,
} from '../override-settings-file.js';
import { createSessionRuntimeFallbackSettingsFile } from '../sessionRuntimeFallbackSettingsCore.js';

interface Settings {
  enabled: boolean;
  limit: number;
  folder: string;
  note?: string;
}

const DEFAULTS: Settings = { enabled: true, limit: 5, folder: '' };
const dirs: string[] = [];

function store(options: { maxBytes?: number; preserveUnreadableFile?: boolean | 'until-write' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-portable-settings-'));
  dirs.push(dir);
  const file = path.join(dir, 'settings.json');
  const log = { info: vi.fn(), warn: vi.fn() };
  const settings = createOverrideSettingsFile<Settings>({
    filePath: () => file,
    defaults: DEFAULTS,
    normalize: (raw) => {
      const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      return {
        enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled,
        limit: typeof r.limit === 'number' ? Math.min(20, r.limit) : DEFAULTS.limit,
        folder: typeof r.folder === 'string' ? r.folder : DEFAULTS.folder,
        ...(typeof r.note === 'string' ? { note: r.note } : {}),
      };
    },
    log,
    label: 'portable-test',
    maxBytes: options.maxBytes,
    preserveUnreadableFile: options.preserveUnreadableFile,
  });
  return { settings, file, log };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('portableOverrideSettings', () => {
  it('exports only values the user changed, minus device-bound keys', () => {
    const { settings } = store();
    settings.writePatch({ limit: 9, folder: '/Users/me/chats' });
    const portable = portableOverrideSettings(settings, { omitKeys: ['folder'] });
    expect(portable.readCustomized()).toEqual({ limit: 9 });
  });

  it('applies another computer’s choice through normalize and keeps an explicit default explicit', async () => {
    const { settings, file } = store();
    const portable = portableOverrideSettings(settings);
    expect(await portable.applyPatch(() => ({ enabled: true, limit: 50 }))).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ enabled: true, limit: 20 });
    expect(settings.readState().customizedKeys.sort()).toEqual(['enabled', 'limit']);
  });

  it('ignores omitted and unknown keys instead of marking the store customized', async () => {
    const { settings, file } = store();
    const portable = portableOverrideSettings(settings, { omitKeys: ['folder'] });
    expect(await portable.applyPatch(() => ({ folder: '/Users/other', futureKey: 1, 'bad key': true }))).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect(settings.readState().isCustomized).toBe(false);
  });

  it('accepts optional keys a store declares even though a fresh store has none of them', async () => {
    const { settings, file } = store();
    await portableOverrideSettings(settings).applyPatch(() => ({ note: 'dropped' }));
    expect(fs.existsSync(file)).toBe(false);
    await portableOverrideSettings(settings, { optionalKeys: ['note'] }).applyPatch(() => ({ note: 'kept' }));
    expect(settings.read().note).toBe('kept');
  });

  it('lets a store drop values that only mean something on the source computer', () => {
    const { settings } = store();
    settings.writePatch({ folder: 'custom', limit: 3 });
    const portable = portableOverrideSettings(settings, {
      filter: (values) => {
        const rest = { ...values };
        delete rest.folder;
        return rest;
      },
    });
    expect(portable.readCustomized()).toEqual({ limit: 3 });
  });

  it('resolves a lazily created per-account store on every call', () => {
    const first = store().settings;
    const second = store().settings;
    second.writePatch({ limit: 7 });
    let current = first;
    const portable = portableOverrideSettings(() => current);
    expect(portable.readCustomized()).toEqual({});
    current = second;
    expect(portable.readCustomized()).toEqual({ limit: 7 });
  });

  it('keeps an initially malformed file on disk under the Desktop default without poisoning cache', () => {
    expect(isPreservingUnreadableSettingsFilesByDefault()).toBe(false);
    const { settings, file, log } = store();
    const sentinel = 'private-portable-secret';
    fs.writeFileSync(file, `{"limit":${sentinel}}`, 'utf8');
    const portable = portableOverrideSettings(settings);
    expect(() => portable.readCustomized()).toThrow(/unavailable/);
    expect(() => portable.readCustomized()).toThrow(/unavailable/);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith('portable-test settings portable read failed', {
      stage: 'parse',
      reason: 'INVALID_JSON',
    });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(sentinel);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(file);
    expect(fs.readFileSync(file, 'utf8')).toBe(`{"limit":${sentinel}}`);
    fs.writeFileSync(file, JSON.stringify({ limit: 4 }), 'utf8');
    expect(portable.readCustomized()).toEqual({ limit: 4 });
    fs.writeFileSync(file, '{"limit":', 'utf8');
    expect(() => portable.readCustomized()).toThrow(/unavailable/);
    expect(log.warn).toHaveBeenCalledTimes(2);
  });

  it('keeps a file that becomes malformed after a valid read and preserves Desktop writePatch behavior', () => {
    expect(isPreservingUnreadableSettingsFilesByDefault()).toBe(false);
    const { settings, file, log } = store();
    settings.writePatch({ limit: 9 });
    const portable = portableOverrideSettings(settings);
    expect(portable.readCustomized()).toEqual({ limit: 9 });
    fs.writeFileSync(file, '{"limit":', 'utf8');
    expect(() => portable.readCustomized()).toThrow(/unavailable/);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith('portable-test settings portable read failed', {
      stage: 'parse',
      reason: 'INVALID_JSON',
    });
    expect(fs.readFileSync(file, 'utf8')).toBe('{"limit":');
    settings.writePatch({ limit: 8 });
    expect(portable.readCustomized()).toEqual({ limit: 8 });
  });

  it('records controlled diagnostics for preserved unreadable and oversized files without leaking raw content or path', () => {
    const { settings, file, log } = store({ maxBytes: 16, preserveUnreadableFile: true });
    const sentinel = 'secret-non-object-token';
    fs.writeFileSync(file, `"${sentinel.slice(0, 10)}"`, 'utf8');
    const portable = portableOverrideSettings(settings);
    expect(() => settings.readStrict()).toThrow(/unavailable/);
    expect(log.warn).not.toHaveBeenCalled();
    expect(() => portable.readCustomized()).toThrow(/unavailable/);
    expect(log.warn).toHaveBeenLastCalledWith('portable-test settings portable read failed', {
      stage: 'root',
      reason: 'INVALID_ROOT',
    });
    fs.writeFileSync(file, `{"limit":"${sentinel}"}`, 'utf8');
    expect(() => portable.readCustomized()).toThrow(/unavailable/);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenLastCalledWith('portable-test settings portable read failed', {
      stage: 'size',
      reason: 'FILE_TOO_LARGE',
    });
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(sentinel);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(file);
  });

  it('retains cached unreadable state when ordinary and portable reads alternate on a preserved malformed file', () => {
    const { settings, file, log } = store({ preserveUnreadableFile: true });
    fs.writeFileSync(file, '{"limit":', 'utf8');
    const portable = portableOverrideSettings(settings);
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(settings.read()).toEqual(DEFAULTS);
      expect(() => portable.readCustomized()).toThrow(/unavailable/);
      expect(settings.read()).toEqual(DEFAULTS);
      expect(() => portable.readCustomized()).toThrow(/unavailable/);
      expect(settings.read()).toEqual(DEFAULTS);
      expect(readSpy).toHaveBeenCalledTimes(1);
      expect(log.warn).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenNthCalledWith(
        1,
        'portable-test settings read failed; falling back to defaults',
        expect.objectContaining({ path: file }),
      );
      expect(log.warn).toHaveBeenNthCalledWith(2, 'portable-test settings portable read failed', {
        stage: 'parse',
        reason: 'INVALID_JSON',
      });
    } finally {
      readSpy.mockRestore();
    }
  });

  it('preserves strict non-destructive reads for wrapped stores like sessionRuntimeFallback', () => {
    expect(isPreservingUnreadableSettingsFilesByDefault()).toBe(false);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-portable-wrapped-'));
    dirs.push(dir);
    const file = path.join(dir, 'session-runtime-fallback-settings.json');
    fs.writeFileSync(file, '{"enabled":', 'utf8');
    const portable = portableOverrideSettings(createSessionRuntimeFallbackSettingsFile(() => dir));
    expect(() => portable.readCustomized()).toThrow(/unavailable/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{"enabled":');
    fs.writeFileSync(file, JSON.stringify({ enabled: true }), 'utf8');
    expect(portable.readCustomized()).toEqual({ enabled: true });
  });

  it('refreshes on external edits without re-reading unchanged files', () => {
    const { settings, file } = store();
    settings.writePatch({ limit: 6 });
    const portable = portableOverrideSettings(settings);
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      expect(portable.readCustomized()).toEqual({ limit: 6 });
      expect(portable.readCustomized()).toEqual({ limit: 6 });
      expect(readSpy).not.toHaveBeenCalled();
      fs.writeFileSync(file, JSON.stringify({ limit: 11 }), 'utf8');
      expect(portable.readCustomized()).toEqual({ limit: 11 });
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      readSpy.mockRestore();
    }
  });
});

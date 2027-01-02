import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createOverrideSettingsFile, setPreserveUnreadableSettingsFilesByDefault, type OverrideSettingsFile } from '../override-settings-file.js';

interface TestSettings {
  enabled: boolean;
  limit: number;
  nested: { a: number; b: number };
}

const DEFAULTS: TestSettings = {
  enabled: true,
  limit: 5,
  nested: { a: 1, b: 2 },
};

function createTempStore(
  existing?: { dir: string; file: string },
  options: {
    logLoadedValue?: boolean;
    logReadErrorDetails?: boolean;
    maxBytes?: number;
    preserveUnreadableFile?: boolean | 'until-write';
    scopeKey?: () => string;
    validateOverrides?: (raw: Record<string, unknown>) => void;
  } = {},
) {
  const dir = existing?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-override-settings-'));
  const file = existing?.file ?? path.join(dir, 'settings.json');
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
  };
  const store = createOverrideSettingsFile<TestSettings>({
    filePath: () => file,
    defaults: DEFAULTS,
    normalize: (raw) => {
      const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      return {
        enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULTS.enabled,
        limit: typeof r.limit === 'number' ? r.limit : DEFAULTS.limit,
        nested:
          r.nested && typeof r.nested === 'object' && !Array.isArray(r.nested)
            ? {
                a:
                  typeof (r.nested as Record<string, unknown>).a === 'number'
                    ? (r.nested as Record<string, number>).a
                    : DEFAULTS.nested.a,
                b:
                  typeof (r.nested as Record<string, unknown>).b === 'number'
                    ? (r.nested as Record<string, number>).b
                    : DEFAULTS.nested.b,
              }
            : DEFAULTS.nested,
      };
    },
    log,
    label: 'test',
    maxBytes: options.maxBytes,
    preserveUnreadableFile: options.preserveUnreadableFile,
    logLoadedValue: options.logLoadedValue,
    logReadErrorDetails: options.logReadErrorDetails,
    scopeKey: options.scopeKey,
    validateOverrides: options.validateOverrides,
  });

  return { dir, file, store, log };
}

describe('host settings CAS and pure inspection', () => {
  it('preserves unreadable bytes without logging or silently supplying defaults', async () => {
    const { dir, file, store, log } = createTempStore();
    try {
      fs.writeFileSync(file, '{private-invalid');
      expect(store.inspect()).toEqual({ status: 'unreadable', revision: null });
      await expect(store.commitAtomic({ set: { limit: 7 } })).rejects.toMatchObject({ code: 'UNREADABLE' });
      expect(fs.readFileSync(file, 'utf8')).toBe('{private-invalid');
      expect(log.info).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('leaves a preexisting temporary symlink and its target untouched', async () => {
    const { dir, file, store } = createTempStore();
    try {
      const target = path.join(dir, 'target');
      fs.mkdirSync(target);
      const sentinel = path.join(target, 'sentinel');
      fs.writeFileSync(sentinel, 'keep');
      fs.symlinkSync(target, file + '.tmp', 'junction');
      await store.updateAtomic(() => ({ limit: 9 }));
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ limit: 9 });
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
      expect(fs.lstatSync(file + '.tmp').isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(file + '.tmp')).toBe(fs.realpathSync(target));
      expect(fs.readdirSync(dir).sort()).toEqual(['settings.json', 'settings.json.tmp', 'target']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['commitAtomic', 'updateAtomic'] as const)('%s rolls back its reservation and leaves the previous file when replacement fails', async (entry) => {
    const { dir, file, store } = createTempStore();
    fs.writeFileSync(file, '{"limit":7}');
    const undo = vi.fn();
    const prepareWrite = vi.fn(() => undo);
    const rename = fs.renameSync;
    const fault = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === file) {
        expect(prepareWrite).toHaveBeenCalledOnce();
        throw Object.assign(new Error('replacement failed'), { code: 'EIO' });
      }
      return rename(from, to);
    });
    try {
      const publish = async (write: () => void) => { write(); };
      const pending = entry === 'commitAtomic'
        ? store.commitAtomic(() => ({ set: { limit: 9 }, prepareWrite }), { coordinatePublish: publish })
        : store.updateAtomic(() => ({ limit: 9 }), { publishLocked: publish, prepareWrite });
      await expect(pending).rejects.toThrow('replacement failed');
      expect(undo).toHaveBeenCalledOnce();
      expect(fs.readFileSync(file, 'utf8')).toBe('{"limit":7}');
      expect(fs.readdirSync(dir)).toEqual(['settings.json']);
    } finally { fault.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps explicit default values and clears individual keys with same-lock CAS', async () => {
    const first = createTempStore();
    const second = createTempStore(first);
    try {
      const initial = first.store.inspect();
      if (initial.status !== 'ready') throw new Error('test setup');
      const results = await Promise.allSettled([
        first.store.commitAtomic({ set: { enabled: true } }, { expectedRevision: initial.revision }),
        second.store.commitAtomic({ set: { limit: 9 } }, { expectedRevision: initial.revision }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      const state = await first.store.commitAtomic({ set: { enabled: true, limit: 9 } });
      expect(state.customizedKeys).toEqual(expect.arrayContaining(['enabled', 'limit']));
      const cleared = await first.store.commitAtomic({ clear: ['enabled'] }, { expectedRevision: state.revision });
      expect(cleared.customizedKeys).toEqual(['limit']);
    } finally { fs.rmSync(first.dir, { recursive: true, force: true }); }
  });

  it('rechecks the owner and caller inside the write lock and notifies only saved writes', async () => {
    let owner = 'owner-a:1';
    const { dir, file, store } = createTempStore(undefined, { scopeKey: () => owner });
    const listener = vi.fn();
    const unsubscribe = store.onChanged(listener);
    try {
      const write = store.commitAtomic({ set: { limit: 7 } });
      owner = 'owner-b:2';
      await expect(write).rejects.toMatchObject({ code: 'SCOPE_CHANGED' });
      expect(fs.existsSync(file)).toBe(false);
      expect(listener).not.toHaveBeenCalled();
      const assertCurrent = vi.fn();
      await store.commitAtomic({ set: { limit: 7 } }, { assertCurrent });
      expect(assertCurrent).toHaveBeenCalledTimes(3);
      expect(listener).toHaveBeenCalledTimes(1);
      unsubscribe();
      await store.writePatchAtomic({ limit: 8 });
      expect(listener).toHaveBeenCalledTimes(1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('shared final validation and bounded inspection', () => {
  it.each(['sync', 'atomic', 'update'] as const)('keeps the opted-in validator off ordinary %s writes; only cloud commits check it', async (kind) => {
    const validateOverrides = vi.fn((raw: Record<string, unknown>) => {
      if (raw.limit !== undefined && (typeof raw.limit !== 'number' || raw.limit > 10)) throw new Error('invalid limit');
    });
    const { dir, store } = createTempStore(undefined, { validateOverrides });
    try {
      store.writePatch({ limit: 7 });
      if (kind === 'sync') store.writePatch({ limit: 99 });
      else if (kind === 'atomic') await store.writePatchAtomic({ limit: 99 });
      else await store.updateAtomic(() => ({ limit: 99 }));
      expect(store.read()).toMatchObject({ limit: 99 });
      await expect(store.commitAtomic({ set: { limit: 100 } })).rejects.toThrow();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('does not add validation constraints to stores that did not opt in', async () => {
    const { dir, file, store } = createTempStore();
    try {
      await store.writePatchAtomic({ limit: 123.5 });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ limit: 123.5 });
      expect(store.inspect()).toMatchObject({ status: 'ready', value: { limit: 123.5 } });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it.each(['null', '[1]', '{bad-json', '{"limit":123456789}'])('rejects malformed or oversized bytes %s without repair', (raw) => {
    const { dir, file, store, log } = createTempStore(undefined, { maxBytes: 16 });
    try {
      fs.writeFileSync(file, raw);
      expect(store.inspect()).toEqual({ status: 'unreadable', revision: null });
      expect(fs.readFileSync(file, 'utf8')).toBe(raw);
      expect(fs.readdirSync(dir)).toEqual(['settings.json']);
      expect(log.info).not.toHaveBeenCalled(); expect(log.warn).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('distinguishes a missing file from a permission failure without an unbounded read', () => {
    const { dir, file, store } = createTempStore();
    try {
      expect(store.inspect()).toMatchObject({ status: 'ready', value: DEFAULTS, customizedKeys: [] });
      fs.writeFileSync(file, '{"limit":7}');
      const open = vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('private directory'), { code: 'EACCES' });
      });
      const unbounded = vi.spyOn(fs, 'readFileSync');
      try {
        expect(store.inspect()).toEqual({ status: 'unreadable', revision: null });
        expect(unbounded).not.toHaveBeenCalled();
      } finally { open.mockRestore(); unbounded.mockRestore(); }
      expect(fs.readFileSync(file, 'utf8')).toBe('{"limit":7}');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects a symbolic-link settings file without changing the link or target', ({ skip }) => {
    const { dir, file, store } = createTempStore();
    const target = path.join(dir, 'target.json');
    try {
      fs.writeFileSync(target, '{"limit":7}');
      try { fs.symlinkSync(target, file, 'file'); }
      catch (error) {
        if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) { skip(); return; }
        throw error;
      }
      expect(store.inspect()).toEqual({ status: 'unreadable', revision: null });
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(file)).toBe(target);
      expect(fs.readFileSync(target, 'utf8')).toBe('{"limit":7}');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects a directory without trying to read it as settings', () => {
    const { dir, file, store } = createTempStore();
    try {
      fs.mkdirSync(file);
      expect(store.inspect()).toEqual({ status: 'unreadable', revision: null });
      expect(fs.statSync(file).isDirectory()).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('bounds allocation and discards a file that grows after its handle stat', () => {
    const { dir, file, store } = createTempStore(undefined, { maxBytes: 32 });
    const original = '{"limit":7}'; const appended = ' '.repeat(1024);
    fs.writeFileSync(file, original);
    const actualFstat = fs.fstatSync;
    let grew = false;
    const fstat = vi.spyOn(fs, 'fstatSync').mockImplementation((...args) => {
      const stat = Reflect.apply(actualFstat, fs, args);
      if (!grew) { grew = true; fs.appendFileSync(file, appended); }
      return stat;
    });
    const read = vi.spyOn(fs, 'readSync');
    const unbounded = vi.spyOn(fs, 'readFileSync');
    try {
      expect(store.inspect()).toEqual({ status: 'unreadable', revision: null });
      expect(unbounded).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalled();
      for (const call of read.mock.calls) expect((call[1] as NodeJS.ArrayBufferView).byteLength).toBeLessThanOrEqual(32);
      fstat.mockRestore(); read.mockRestore(); unbounded.mockRestore();
      expect(fs.readFileSync(file, 'utf8')).toBe(original + appended);
    } finally {
      fstat.mockRestore(); read.mockRestore(); unbounded.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('createOverrideSettingsFile', () => {
  it('uses defaults and reports no customization when the file is missing', () => {
    const { dir, store } = createTempStore();
    try {
      expect(store.readState()).toMatchObject({
        value: DEFAULTS,
        isCustomized: false,
        defaults: DEFAULTS,
        customizedKeys: [],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges existing file keys as user overrides', () => {
    const { dir, file, store } = createTempStore();
    try {
      fs.writeFileSync(file, JSON.stringify({ enabled: false }), 'utf-8');
      expect(store.readState()).toMatchObject({
        value: { enabled: false, limit: 5 },
        isCustomized: true,
        defaults: DEFAULTS,
        customizedKeys: ['enabled'],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('can log load metadata without exposing normalized setting values', () => {
    const { dir, file, store, log } = createTempStore(undefined, {
      logLoadedValue: false,
    });
    try {
      fs.writeFileSync(file, JSON.stringify({ limit: 918_273 }), 'utf-8');
      expect(store.read().limit).toBe(918_273);
      expect(log.info).toHaveBeenCalledWith('test settings loaded', {
        path: file,
        isCustomized: true,
      });
      expect(JSON.stringify(log.info.mock.calls)).not.toContain('918273');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('can omit malformed setting contents from read failure logs', () => {
    const { dir, file, store, log } = createTempStore(undefined, {
      logReadErrorDetails: false,
    });
    const sensitiveValue = 'private-settings-sentinel';
    try {
      fs.writeFileSync(file, `{"limit":${sensitiveValue}}`, 'utf-8');
      expect(store.read()).toEqual(DEFAULTS);
      expect(log.warn).toHaveBeenCalledWith('test settings read failed; falling back to defaults', {
        path: file,
      });
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain(sensitiveValue);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves unreadable settings and rejects mutations until the file is repaired', async () => {
    const { dir, file, store } = createTempStore(undefined, {
      preserveUnreadableFile: true,
    });
    const malformed = '{"limit":private-settings-sentinel}';
    const updater = vi.fn(() => ({ limit: 9 }));
    try {
      fs.writeFileSync(file, malformed, 'utf-8');
      expect(store.read()).toEqual(DEFAULTS);

      expect(() => store.writePatch({ enabled: false })).toThrow(/unreadable/);
      await expect(store.writePatchAtomic({ limit: 8 })).rejects.toThrow(/unreadable/);
      await expect(store.updateAtomic(updater)).rejects.toThrow(/unreadable/);
      expect(updater).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf-8')).toBe(malformed);

      fs.writeFileSync(file, JSON.stringify({ enabled: false }), 'utf-8');
      await expect(store.writePatchAtomic({ limit: 8 })).resolves.toBeUndefined();
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
        enabled: false,
        limit: 8,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['a non-object root', 'null', undefined],
    ['an oversized file', '{"limit":8}', 4],
  ])('treats %s as unreadable when preservation is enabled', (_label, contents, maxBytes) => {
    const { dir, file, store } = createTempStore(undefined, {
      maxBytes,
      preserveUnreadableFile: true,
    });
    try {
      fs.writeFileSync(file, contents, 'utf-8');
      expect(store.read()).toEqual(DEFAULTS);
      expect(() => store.writePatch({ limit: 9 })).toThrow(/unreadable/);
      expect(fs.readFileSync(file, 'utf-8')).toBe(contents);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects writes over maxBytes before touching the target or temp file', () => {
    const { dir, file, store } = createTempStore(undefined, { maxBytes: 32 });
    try {
      const original = JSON.stringify({ enabled: false });
      fs.writeFileSync(file, original, 'utf-8');

      expect(() => store.writePatch({ nested: { a: 123_456_789, b: 987_654_321 } })).toThrow(
        /file exceeds 32 byte limit/,
      );
      expect(fs.readFileSync(file, 'utf-8')).toBe(original);
      expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('compacts an oversized atomic commit only when explicitly requested', async () => {
    const original = JSON.stringify({ enabled: false });
    const nested = { a: 1, b: 2 };
    const compact = JSON.stringify({ enabled: false, nested });
    const { dir, file, store } = createTempStore(undefined, { maxBytes: Buffer.byteLength(compact) });
    try {
      fs.writeFileSync(file, original);
      await expect(store.commitAtomic({ set: { nested } })).rejects.toThrow(/byte limit/);
      expect(fs.readFileSync(file, 'utf8')).toBe(original);

      await store.commitAtomic({ set: { nested } }, { compactIfOversized: true });
      expect(fs.readFileSync(file, 'utf8')).toBe(compact);

      await store.commitAtomic({ clear: ['nested'] }, { compactIfOversized: true });
      expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify({ enabled: false }, null, 2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses the initial stat snapshot when caching a readable file', () => {
    const { dir, file, store } = createTempStore();
    const statSync = vi.spyOn(fs, 'statSync');
    try {
      fs.writeFileSync(file, JSON.stringify({ enabled: false }), 'utf-8');
      store.readState();
      expect(statSync).toHaveBeenCalledTimes(1);
      expect(statSync).toHaveBeenCalledWith(file, { bigint: true });
    } finally {
      statSync.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writePatch persists only touched keys as overrides', () => {
    const { dir, file, store } = createTempStore();
    try {
      store.writePatch({ limit: 8 });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ limit: 8 });
      expect(store.readState()).toMatchObject({
        value: { enabled: true, limit: 8, nested: DEFAULTS.nested },
        isCustomized: true,
        customizedKeys: ['limit'],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writePatch clears a key override when the user changes it back to default', () => {
    const { dir, file, store } = createTempStore();
    try {
      store.writePatch({ enabled: false, limit: 8 });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
        enabled: false,
        limit: 8,
      });

      store.writePatch({ enabled: true });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ limit: 8 });
      expect(store.readState()).toMatchObject({
        value: { enabled: true, limit: 8, nested: DEFAULTS.nested },
        isCustomized: true,
        customizedKeys: ['limit'],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writePatch removes the override file when every touched key is back to default', () => {
    const { dir, file, store } = createTempStore();
    try {
      store.writePatch({ enabled: false });
      expect(fs.existsSync(file)).toBe(true);

      store.writePatch({ enabled: true });
      expect(fs.existsSync(file)).toBe(false);
      expect(store.readState()).toMatchObject({
        value: DEFAULTS,
        isCustomized: false,
        customizedKeys: [],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reset removes the override file so future defaults can flow through', () => {
    const { dir, file, store } = createTempStore();
    try {
      store.writePatch({ enabled: false });
      expect(fs.existsSync(file)).toBe(true);

      expect(store.reset()).toEqual(DEFAULTS);
      expect(fs.existsSync(file)).toBe(false);
      expect(store.readState().isCustomized).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invalidateIfChanged reloads after external file edits and is a no-op otherwise', () => {
    const { dir, file, store } = createTempStore();
    try {
      expect(store.read().limit).toBe(5);

      fs.writeFileSync(file, JSON.stringify({ limit: 9 }), 'utf-8');
      store.invalidateIfChanged();
      expect(store.read().limit).toBe(9);

      store.invalidateIfChanged();
      expect(store.read().limit).toBe(9);

      fs.writeFileSync(file, JSON.stringify({ limit: 3 }), 'utf-8');
      const future = new Date(Date.now() + 5_000);
      fs.utimesSync(file, future, future);
      store.invalidateIfChanged();
      expect(store.read().limit).toBe(3);

      fs.rmSync(file);
      store.invalidateIfChanged();
      expect(store.read().limit).toBe(5);
      expect(store.readState().isCustomized).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds opted-in file checks without delaying strict reads, local writes or owner changes', () => {
    let owner = 'owner:1';
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { dir, file, store } = createTempStore(undefined, { scopeKey: () => owner });
    const stat = vi.spyOn(fs, 'statSync');
    const replace = (limit: number) => {
      fs.writeFileSync(`${file}.replacement`, JSON.stringify({ limit }));
      fs.renameSync(`${file}.replacement`, file);
    };
    try {
      store.writePatch({ limit: 7 });
      stat.mockClear();
      for (let i = 0; i < 60; i++) { store.invalidateIfChanged(60_000); expect(store.read().limit).toBe(7); }
      expect(stat).not.toHaveBeenCalled();
      replace(9);
      now += 59_999;
      store.invalidateIfChanged(60_000);
      expect(store.read().limit).toBe(7);
      now++;
      store.invalidateIfChanged(60_000);
      expect(store.read().limit).toBe(9);
      replace(11);
      store.invalidateIfChanged();
      expect(store.read().limit).toBe(11);
      store.writePatch({ limit: 13 });
      store.invalidateIfChanged(60_000);
      expect(store.read().limit).toBe(13);
      replace(17);
      owner = 'owner:2';
      store.invalidateIfChanged(60_000);
      expect(store.read().limit).toBe(17);
      now -= 120_000;
      replace(19);
      store.invalidateIfChanged(60_000);
      expect(store.read().limit).toBe(19);
    } finally { stat.mockRestore(); clock.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('writePatch clears object overrides that match defaults with different key order', () => {
    const { dir, file, store } = createTempStore();
    try {
      store.writePatch({ nested: { a: 7, b: 2 } });
      expect(fs.existsSync(file)).toBe(true);

      store.writePatch({ nested: { b: 2, a: 1 } });
      expect(fs.existsSync(file)).toBe(false);
      expect(store.readState()).toMatchObject({
        value: DEFAULTS,
        isCustomized: false,
        customizedKeys: [],
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes atomic patches from separate instances without losing unrelated keys', async () => {
    const first = createTempStore();
    const second = createTempStore({ dir: first.dir, file: first.file });
    try {
      expect(first.store.read()).toEqual(DEFAULTS);
      expect(second.store.read()).toEqual(DEFAULTS);

      await Promise.all([
        first.store.writePatchAtomic({ enabled: false }),
        second.store.writePatchAtomic({ limit: 9 }),
      ]);

      expect(JSON.parse(fs.readFileSync(first.file, 'utf-8'))).toEqual({
        enabled: false,
        limit: 9,
      });
      expect(fs.existsSync(`${first.file}.lock`)).toBe(false);
    } finally {
      fs.rmSync(first.dir, { recursive: true, force: true });
    }
  });

  it('reuses unchanged cache inside atomic locks, skips no-op writes, and still reloads external updates', async () => {
    const first = createTempStore();
    const second = createTempStore({ dir: first.dir, file: first.file });
    const listener = vi.fn();
    const unsubscribe = first.store.onChanged(listener);
    const readFile = vi.spyOn(fs, 'readFileSync');
    const writeFile = vi.spyOn(fs, 'writeFileSync');
    try {
      await first.store.updateAtomic(() => ({ limit: 8 }));
      expect(listener).toHaveBeenCalledTimes(1);
      first.log.info.mockClear();
      listener.mockClear();
      readFile.mockClear();
      writeFile.mockClear();

      expect(await first.store.updateAtomic(() => null)).toMatchObject({ limit: 8 });
      expect(await first.store.updateAtomic(() => ({}))).toMatchObject({ limit: 8 });
      expect(await first.store.updateAtomic(() => ({ limit: 8 }))).toMatchObject({ limit: 8 });
      await first.store.writePatchAtomic({ limit: 8 });
      expect(readFile.mock.calls.filter(([target]) => target === first.file)).toEqual([]);
      expect(writeFile.mock.calls.filter(([target]) => target === `${first.file}.tmp`)).toEqual([]);
      expect(first.log.info).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();

      await second.store.writePatchAtomic({ enabled: false });
      const updated = await first.store.updateAtomic(({ value }) => ({ limit: value.limit + 1 }));
      expect(updated).toMatchObject({ enabled: false, limit: 9 });
      expect(JSON.parse(fs.readFileSync(first.file, 'utf-8'))).toEqual({ enabled: false, limit: 9 });
      expect(first.log.info).toHaveBeenCalledWith(
        'test settings loaded',
        expect.objectContaining({ path: first.file, isCustomized: true }),
      );
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      readFile.mockRestore();
      writeFile.mockRestore();
      fs.rmSync(first.dir, { recursive: true, force: true });
    }
  });

  it('invalidates cached state and refuses atomic writes when read permission is revoked', async () => {
    const { dir, file, store } = createTempStore(undefined, { preserveUnreadableFile: true });
    let chmodApplied = false;
    try {
      await store.writePatchAtomic({ limit: 8 });
      const before = fs.readFileSync(file, 'utf-8');

      let realChmodBlocksRead = false;
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(file, 0o000);
          chmodApplied = true;
          try {
            fs.readFileSync(file, 'utf-8');
          } catch {
            realChmodBlocksRead = true;
          }
        } catch {
          realChmodBlocksRead = false;
        }
      }

      if (realChmodBlocksRead) {
        await expect(store.updateAtomic(() => ({ limit: 9 }))).rejects.toThrow(/unreadable/);
        await expect(store.writePatchAtomic({ limit: 9 })).rejects.toThrow(/unreadable/);
        fs.chmodSync(file, 0o600);
        chmodApplied = false;
        expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      } else {
        if (chmodApplied) {
          fs.chmodSync(file, 0o600);
          chmodApplied = false;
        }
        const origAccess = fs.accessSync.bind(fs);
        const origRead = fs.readFileSync.bind(fs);
        const eacces = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        const accessSpy = vi.spyOn(fs, 'accessSync').mockImplementation((target, mode) => {
          if (target === file) throw eacces();
          return origAccess(target, mode);
        });
        const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, opts?: unknown) => {
          if (target === file) throw eacces();
          return origRead(target, opts as never);
        }) as typeof fs.readFileSync);
        try {
          await expect(store.updateAtomic(() => ({ limit: 9 }))).rejects.toThrow(/unreadable/);
          await expect(store.writePatchAtomic({ limit: 9 })).rejects.toThrow(/unreadable/);
        } finally {
          accessSpy.mockRestore();
          readSpy.mockRestore();
        }
        expect(fs.readFileSync(file, 'utf-8')).toBe(before);
      }
    } finally {
      if (chmodApplied) {
        try { fs.chmodSync(file, 0o600); } catch { }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['clearing the last override', { limit: DEFAULTS.limit }],
    ['keeping another override', { enabled: false }],
  ] as const)('refuses a synchronous writePatch on a warm cache after the file becomes unreadable (%s)', (_name, patch) => {
    const { dir, file, store } = createTempStore();
    let chmodApplied = false;
    try {
      store.writePatch({ limit: 8 });
      expect(store.read().limit).toBe(8);
      const before = fs.readFileSync(file, 'utf-8');

      let realChmodBlocksRead = false;
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(file, 0o000);
          chmodApplied = true;
          try {
            fs.readFileSync(file, 'utf-8');
          } catch {
            realChmodBlocksRead = true;
          }
        } catch {
          realChmodBlocksRead = false;
        }
      }

      if (realChmodBlocksRead) {
        expect(() => store.writePatch(patch)).toThrow(/unreadable/);
        fs.chmodSync(file, 0o600);
        chmodApplied = false;
      } else {
        if (chmodApplied) {
          fs.chmodSync(file, 0o600);
          chmodApplied = false;
        }
        const origAccess = fs.accessSync.bind(fs);
        const origRead = fs.readFileSync.bind(fs);
        const eacces = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        const accessSpy = vi.spyOn(fs, 'accessSync').mockImplementation((target, mode) => {
          if (target === file) throw eacces();
          return origAccess(target, mode);
        });
        const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, opts?: unknown) => {
          if (target === file) throw eacces();
          return origRead(target, opts as never);
        }) as typeof fs.readFileSync);
        try {
          expect(() => store.writePatch(patch)).toThrow(/unreadable/);
        } finally {
          accessSpy.mockRestore();
          readSpy.mockRestore();
        }
      }
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(file, 'utf-8')).toBe(before);
    } finally {
      if (chmodApplied) {
        try { fs.chmodSync(file, 0o600); } catch { }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists changes to own __proto__ keys instead of treating them as no-op writes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-override-proto-'));
    const file = path.join(dir, 'proto.json');
    const store = createOverrideSettingsFile<{ rows: Record<string, number> }>({
      filePath: () => file,
      defaults: { rows: {} },
      normalize: (raw) => {
        const rows = raw && typeof raw === 'object' ? (raw as { rows?: Record<string, number> }).rows : undefined;
        return { rows: rows && typeof rows === 'object' ? rows : {} };
      },
      log: { info: vi.fn(), warn: vi.fn() },
      label: 'proto',
    });
    try {
      await store.updateAtomic(() => ({ rows: { other: 1 } }));
      await store.updateAtomic(({ value }) => ({
        rows: { ...value.rows, ['__proto__']: 2 },
      }));
      const persisted = JSON.parse(fs.readFileSync(file, 'utf-8')) as { rows: Record<string, number> };
      expect(Object.hasOwn(persisted.rows, '__proto__')).toBe(true);
      expect(persisted.rows['__proto__']).toBe(2);
      expect(persisted.rows.other).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the process-wide default for unreadable settings files', () => {
  afterEach(() => setPreserveUnreadableSettingsFilesByDefault(false));
  const malformed = '{"limit":private-settings-sentinel}';

  it('unset, as on the desktop: an unreadable file is deleted and the next write replaces it', () => {
    const { dir, file, store } = createTempStore();
    try {
      fs.writeFileSync(file, malformed, 'utf-8');
      expect(store.read()).toEqual(DEFAULTS);
      expect(fs.existsSync(file)).toBe(false);
      store.writePatch({ limit: 9 });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ limit: 9 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unset, as on the desktop: a non-object root reads as no overrides and is kept', () => {
    const { dir, file, store } = createTempStore();
    try {
      fs.writeFileSync(file, 'null', 'utf-8');
      expect(store.readState()).toMatchObject({ value: DEFAULTS, isCustomized: false });
      expect(fs.readFileSync(file, 'utf-8')).toBe('null');
      store.writePatch({ limit: 9 });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ limit: 9 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([undefined, 'until-write'] as const)('Host preserves unreadable files and refuses ordinary writes (desktop mode: %s)', async preserveUnreadableFile => {
    setPreserveUnreadableSettingsFilesByDefault(true);
    const { dir, file, store } = createTempStore(undefined, { preserveUnreadableFile });
    try {
      fs.writeFileSync(file, malformed, 'utf-8');
      expect(store.read()).toEqual(DEFAULTS);
      expect(fs.readFileSync(file, 'utf-8')).toBe(malformed);
      expect(() => store.writePatch({ limit: 9 })).toThrow(/unreadable/);
      await expect(store.writePatchAtomic({ limit: 8 })).rejects.toThrow(/unreadable/);
      expect(fs.readFileSync(file, 'utf-8')).toBe(malformed);
      expect(store.reset()).toEqual(DEFAULTS);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('set: it applies to stores created before it was set', () => {
    const { dir, file, store } = createTempStore();
    setPreserveUnreadableSettingsFilesByDefault(true);
    try {
      fs.writeFileSync(file, malformed, 'utf-8');
      expect(store.read()).toEqual(DEFAULTS);
      expect(fs.readFileSync(file, 'utf-8')).toBe(malformed);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a store's own option wins over the process default", () => {
    setPreserveUnreadableSettingsFilesByDefault(true);
    const { dir, file, store } = createTempStore(undefined, { preserveUnreadableFile: false });
    try {
      fs.writeFileSync(file, malformed, 'utf-8');
      expect(store.read()).toEqual(DEFAULTS);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('locked settings publication', () => {
  it.each(['commitAtomic', 'updateAtomic'] as const)('%s reserves only inside publication and keeps the reservation once the file is published', async (entry) => {
    const { dir, file, store } = createTempStore();
    const undo = vi.fn();
    const prepareWrite = vi.fn(() => undo);
    const save = (patch: Partial<TestSettings>, publish: (write: () => void) => Promise<void>) =>
      entry === 'commitAtomic'
        ? store.commitAtomic(() => ({ set: patch, prepareWrite }), { coordinatePublish: publish })
        : store.updateAtomic(() => patch, { prepareWrite, publishLocked: publish });
    try {
      await save({}, async write => { write(); });
      expect(prepareWrite).not.toHaveBeenCalled();
      let late!: () => void;
      await expect(save({ limit: 9 }, async write => { late = write; })).rejects.toThrow();
      expect(late).toThrow();
      expect(prepareWrite).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(false);
      await expect(save({ limit: 9 }, async write => {
        expect(prepareWrite).not.toHaveBeenCalled();
        write();
        throw new Error('coordinator failed after publication');
      })).rejects.toThrow('coordinator failed after publication');
      expect(prepareWrite).toHaveBeenCalledOnce();
      expect(undo).not.toHaveBeenCalled();
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ limit: 9 });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('cannot run a missing, late or replayed publication outside the original lock', async () => {
    const { dir, file, store } = createTempStore();
    const edit = vi.fn(() => ({ limit: 9 }));
    try {
      let late!: () => void;
      await expect(store.updateAtomic(edit, {
        publishLocked: async write => { late = write; },
      })).rejects.toThrow('Missing settings publication');
      expect(late).toThrow('Expired settings publication');
      expect(edit).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(false);
      await store.updateAtomic(edit, {
        publishLocked: async write => {
          expect(fs.existsSync(file + '.lock')).toBe(true);
          write();
          expect(write).toThrow('Expired settings publication');
        },
      });
      expect(edit).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ limit: 9 });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('rejects a settings scope replacement during authorization before invoking the updater', async () => {
    let scope = 'a';
    const { dir, file, store } = createTempStore(undefined, { scopeKey: () => scope });
    const edit = vi.fn(() => ({ limit: 9 }));
    try {
      await expect(store.updateAtomic(edit, {
        publishLocked: async write => { scope = 'b'; write(); },
      })).rejects.toThrow('scope changed');
      expect(edit).not.toHaveBeenCalled();
      expect(fs.existsSync(file)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('a settings file that cannot be read right now', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setPreserveUnreadableSettingsFilesByDefault(false);
  });

  type FailingCall = 'readFileSync' | 'statSync' | 'unlinkSync';

  interface ListSettings { order: string[]; limit: number; enabled: boolean }

  function createListStore() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-list-settings-'));
    const file = path.join(dir, 'settings.json');
    const store = createOverrideSettingsFile<ListSettings>({
      filePath: () => file,
      defaults: { order: [], limit: 5, enabled: true },
      normalize: raw => raw as ListSettings,
      log: { info: vi.fn(), warn: vi.fn() },
      label: 'list',
    });
    return { dir, file, store };
  }

  function failCallOnFile(file: string, method: FailingCall, code: string) {
    const original = fs[method] as (...args: unknown[]) => unknown;
    let failing = true;
    const spy = vi.spyOn(fs, method as 'readFileSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
      if (failing && target === file) throw Object.assign(new Error(`${code}: simulated`), { code });
      return original(target, ...rest);
    }) as never);
    return { spy, recover: () => { failing = false; } };
  }

  const cases = (['readFileSync', 'statSync'] as const).flatMap(method =>
    (['EBUSY', 'EPERM', 'EACCES', 'EMFILE'] as const).map(code => [method, code] as const));

  it.each(cases)('keeps the file when %s fails with %s, and reports it as unreadable', (method, code) => {
    const { dir, file, store } = createTempStore();
    try {
      const content = JSON.stringify({ limit: 9, enabled: false });
      fs.writeFileSync(file, content, 'utf-8');
      failCallOnFile(file, method, code);
      expect(store.read()).toEqual(DEFAULTS);
      expect(store.isUnreadable()).toBe(true);
      vi.restoreAllMocks();
      expect(fs.readFileSync(file, 'utf-8')).toBe(content);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([undefined, false, 'until-write'] as const)('re-reads before a write and refuses it while still unreadable (preserve: %s)', async preserveUnreadableFile => {
    const { dir, file, store } = createTempStore(undefined, { preserveUnreadableFile });
    try {
      const content = JSON.stringify({ limit: 9 });
      fs.writeFileSync(file, content, 'utf-8');
      failCallOnFile(file, 'readFileSync', 'EBUSY');
      expect(store.read()).toEqual(DEFAULTS);
      expect(() => store.writePatch({ enabled: false })).toThrow(/unreadable/);
      await expect(store.writePatchAtomic({ enabled: false })).rejects.toThrow(/unreadable/);
      await expect(store.updateAtomic(() => ({ enabled: false }))).rejects.toThrow(/unreadable/);
      vi.restoreAllMocks();
      expect(fs.readFileSync(file, 'utf-8')).toBe(content);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes on top of the real content when the file is readable again at write time', () => {
    const { dir, file, store } = createTempStore();
    try {
      fs.writeFileSync(file, JSON.stringify({ limit: 9 }), 'utf-8');
      const failure = failCallOnFile(file, 'readFileSync', 'EPERM');
      expect(store.read()).toEqual(DEFAULTS);
      failure.recover();
      store.writePatch({ enabled: false });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ limit: 9, enabled: false });
      expect(store.read()).toMatchObject({ limit: 9, enabled: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe.each([
    ['writePatch', async (store: OverrideSettingsFile<ListSettings>, patch: Partial<ListSettings>) => { store.writePatch(patch); }],
    ['writePatchAtomic', (store: OverrideSettingsFile<ListSettings>, patch: Partial<ListSettings>) => store.writePatchAtomic(patch)],
  ] as const)('%s after a failed read', (_name, write) => {
    it.each(['readFileSync', 'statSync'] as const)('refuses a list built on the defaults once, then saves one built on the real content (%s failed)', async method => {
      const { dir, file, store } = createListStore();
      const changed = vi.fn();
      store.onChanged(changed);
      try {
        fs.writeFileSync(file, JSON.stringify({ order: ['a', 'b'] }), 'utf-8');
        const failure = failCallOnFile(file, method, 'EBUSY');
        const onDefaults = [...store.read().order, 'c'];
        failure.recover();
        await expect(write(store, { order: onDefaults })).rejects.toThrow(/refusing to replace/);
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ order: ['a', 'b'] });
        expect(changed).toHaveBeenCalledOnce();
        await write(store, { order: [...store.read().order, 'c'] });
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ order: ['a', 'b', 'c'] });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('refuses several values saved together, which may carry defaults the user never chose', async () => {
      const { dir, file, store } = createListStore();
      try {
        fs.writeFileSync(file, JSON.stringify({ limit: 9 }), 'utf-8');
        const failure = failCallOnFile(file, 'readFileSync', 'EPERM');
        const { limit } = store.read();
        failure.recover();
        await expect(write(store, { limit, enabled: false })).rejects.toThrow(/refusing to replace/);
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ limit: 9 });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('saves a list when the file turns out to hold nothing the user changed', async () => {
      const { dir, file, store } = createListStore();
      try {
        fs.writeFileSync(file, '{}', 'utf-8');
        const failure = failCallOnFile(file, 'readFileSync', 'EACCES');
        store.read();
        failure.recover();
        await write(store, { order: ['c'] });
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ order: ['c'] });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it.each([
    ['reset', async (store: OverrideSettingsFile<ListSettings>) => store.reset()],
    ['resetAtomic', (store: OverrideSettingsFile<ListSettings>) => store.resetAtomic()],
  ] as const)('%s reports a busy file instead of treating it as absent, and later saves keep what is in it', async (_name, reset) => {
    const { dir, file, store } = createListStore();
    const saved = { order: ['a', 'b'], limit: 9 };
    try {
      fs.writeFileSync(file, JSON.stringify(saved), 'utf-8');
      expect(store.read()).toMatchObject(saved);
      const exists = fs.existsSync;
      vi.spyOn(fs, 'existsSync').mockImplementation(target => target !== file && exists(target));
      for (const method of ['statSync', 'readFileSync', 'unlinkSync'] as const) failCallOnFile(file, method, 'EBUSY');
      await expect(reset(store)).rejects.toThrow('EBUSY');
      expect(store.read()).toMatchObject(saved);
      vi.restoreAllMocks();
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual(saved);
      store.writePatch({ enabled: false });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ ...saved, enabled: false });
      await reset(store);
      expect(fs.existsSync(file)).toBe(false);
      expect(store.read()).toEqual({ order: [], limit: 5, enabled: true });
      await expect(reset(store)).resolves.toEqual({ order: [], limit: 5, enabled: true });
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saves a list straight away once the real content has been read again', () => {
    const { dir, file, store } = createListStore();
    try {
      fs.writeFileSync(file, JSON.stringify({ order: ['a'] }), 'utf-8');
      const failure = failCallOnFile(file, 'statSync', 'EBUSY');
      store.read();
      failure.recover();
      store.invalidateIfChanged();
      store.writePatch({ order: [...store.read().order, 'b'] });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ order: ['a', 'b'] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe.each(['per file', 'per scope'] as const)('after another account signs in (%s)', (kept) => {
    function accounts() {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-account-settings-'));
      const file = (name: string) => path.join(dir, kept === 'per file' ? `${name}.json` : 'settings.json');
      let account = 'first';
      const store = createOverrideSettingsFile<ListSettings>({
        filePath: () => file(account),
        scopeKey: () => account,
        defaults: { order: [], limit: 5, enabled: true },
        normalize: raw => raw as ListSettings,
        log: { info: vi.fn(), warn: vi.fn() },
        label: 'list',
      });
      fs.writeFileSync(file('first'), JSON.stringify({ order: ['a'] }), 'utf-8');
      const failure = failCallOnFile(file('first'), 'readFileSync', 'EBUSY');
      store.read();
      failure.recover();
      fs.writeFileSync(file('second'), JSON.stringify({ order: ['x'] }), 'utf-8');
      account = 'second';
      return { dir, store, saved: () => JSON.parse(fs.readFileSync(file('second'), 'utf-8')) as unknown };
    }

    it.each([
      ['writePatchAtomic', (store: OverrideSettingsFile<ListSettings>) => store.writePatchAtomic({ order: ['x', 'y'] })],
      ['inspect, then writePatch', async (store: OverrideSettingsFile<ListSettings>) => { store.inspect(); store.writePatch({ order: ['x', 'y'] }); }],
    ] as const)('saves its first change with %s', async (_name, save) => {
      const { dir, store, saved } = accounts();
      try {
        await save(store);
        expect(saved()).toEqual({ order: ['x', 'y'] });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('lets an update that just read the real content save more while it runs', async () => {
    const { dir, file, store } = createListStore();
    try {
      fs.writeFileSync(file, JSON.stringify({ order: ['a', 'b'] }), 'utf-8');
      const failure = failCallOnFile(file, 'readFileSync', 'EBUSY');
      store.read();
      failure.recover();
      await store.updateAtomic((current) => {
        store.writePatch({ order: current.value.order.filter(item => item !== 'a') });
        return null;
      });
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ order: ['b'] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the file again on the next write instead of trusting the earlier failure', async () => {
    const { dir, file, store } = createTempStore();
    try {
      fs.writeFileSync(file, JSON.stringify({ limit: 9 }), 'utf-8');
      const failure = failCallOnFile(file, 'statSync', 'EACCES');
      expect(store.read()).toEqual(DEFAULTS);
      failure.recover();
      await store.updateAtomic(() => ({ enabled: false }));
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ limit: 9, enabled: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still deletes a file whose content is broken or too large', () => {
    const broken = createTempStore();
    const oversized = createTempStore(undefined, { maxBytes: 16 });
    try {
      fs.writeFileSync(broken.file, '{broken', 'utf-8');
      expect(broken.store.read()).toEqual(DEFAULTS);
      expect(fs.existsSync(broken.file)).toBe(false);
      fs.writeFileSync(oversized.file, JSON.stringify({ limit: 9, padding: 'x'.repeat(64) }), 'utf-8');
      expect(oversized.store.read()).toEqual(DEFAULTS);
      expect(fs.existsSync(oversized.file)).toBe(false);
    } finally {
      fs.rmSync(broken.dir, { recursive: true, force: true });
      fs.rmSync(oversized.dir, { recursive: true, force: true });
    }
  });

  it('still deletes a file that fails with an error that is not a temporary one', () => {
    const { dir, file, store } = createTempStore();
    try {
      fs.writeFileSync(file, JSON.stringify({ limit: 9 }), 'utf-8');
      failCallOnFile(file, 'readFileSync', 'EINVAL');
      expect(store.read()).toEqual(DEFAULTS);
      vi.restoreAllMocks();
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs that the read failed and the file was kept', () => {
    const { dir, file, store, log } = createTempStore();
    try {
      fs.writeFileSync(file, JSON.stringify({ limit: 9 }), 'utf-8');
      failCallOnFile(file, 'readFileSync', 'EBUSY');
      store.read();
      expect(log.warn).toHaveBeenCalledWith('test settings read failed; falling back to defaults', expect.objectContaining({ path: file, transient: true }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

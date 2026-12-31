import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MarketSourceConfig } from '../../../shared/pluginMarket';
import { marketSourceKey } from '../../../shared/pluginMarket';
import { MarketSourceStore, sourcesEqual } from '../sources/store';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-market-store-'));
  roots.push(root);
  return new MarketSourceStore(path.join(root, 'sources.v1.json'));
}

function config(overrides: Partial<MarketSourceConfig> = {}): MarketSourceConfig {
  return {
    name: 'openai/plugins',
    addedAt: '2026-07-31T00:00:00.000Z',
    lastSyncedAt: null,
    lastRevision: null,
    source: { type: 'git', url: 'https://github.com/openai/plugins.git', sparsePaths: [] },
    ...overrides,
  };
}

describe('MarketSourceStore', () => {
  it('returns an empty list when the file does not exist', () => {
    expect(makeStore().list()).toEqual([]);
  });

  it('persists configs across instances (atomic write + read back)', () => {
    const store = makeStore();
    store.add(config());
    store.add(config({ name: 'local-lib', source: { type: 'local', path: '/x' } }));

    const reread = new MarketSourceStore(
      (store as unknown as { filePathSource: string }).filePathSource,
    );
    expect(reread.list().map((source) => source.name)).toEqual([
      'openai/plugins',
      'local-lib',
    ]);
  });

  it('add replaces a same-name config instead of duplicating it', () => {
    const store = makeStore();
    store.add(config());
    store.add(config({ lastSyncedAt: '2026-07-31T01:00:00.000Z' }));
    expect(store.list()).toHaveLength(1);
    expect(store.get('openai/plugins')?.lastSyncedAt).toBe('2026-07-31T01:00:00.000Z');
  });

  it('updates sync metadata without touching identity fields', () => {
    const store = makeStore();
    store.add(config());
    store.update('openai/plugins', {
      lastSyncedAt: '2026-07-31T02:00:00.000Z',
      lastRevision: 'abc123',
    });
    const updated = store.get('openai/plugins');
    expect(updated?.lastRevision).toBe('abc123');
    expect(updated?.source).toEqual(config().source);
    expect(store.update('missing', { lastRevision: 'x' })).toBeUndefined();
  });

  it('removes configs and reports what was removed', () => {
    const store = makeStore();
    store.add(config());
    expect(store.remove('openai/plugins')?.name).toBe('openai/plugins');
    expect(store.remove('openai/plugins')).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it('drops malformed entries instead of failing the whole file', () => {
    const store = makeStore();
    store.add(config());
    const file = (store as unknown as { filePathSource: string }).filePathSource;
    fs.writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        sources: [config(), { name: '' }, { name: 'bad', source: { type: 'other' } }],
      }),
    );
    expect(store.list().map((source) => source.name)).toEqual(['openai/plugins']);
  });

  it('detects equivalent sources by type + location + ref + sparse paths', () => {
    const store = makeStore();
    store.add(config({ source: { type: 'git', url: 'https://x.test/r.git', ref: 'v1', sparsePaths: ['a'] } }));
    expect(
      store.hasEquivalent({ type: 'git', url: 'https://x.test/r.git', ref: 'v1', sparsePaths: ['a'] }),
    ).toBe(true);
    expect(
      store.hasEquivalent({ type: 'git', url: 'https://x.test/r.git', sparsePaths: ['a'] }),
    ).toBe(false);
    expect(store.hasEquivalent({ type: 'local', path: 'https://x.test/r.git' })).toBe(false);
  });

  it('recovers sources from .bak instead of reading a missing file as empty', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-market-store-'));
    roots.push(root);
    const filePath = path.join(root, 'sources.v1.json');
    const store = new MarketSourceStore(filePath);
    store.add(config());
    fs.renameSync(filePath, `${filePath}.bak`);

    expect(store.list().map((item) => item.name)).toEqual(['openai/plugins']);
    store.add(config({ name: 'other/hub' }));
    expect(store.list().map((item) => item.name).sort()).toEqual(['openai/plugins', 'other/hub']);
  });

  it('backs up a truncated sources file and restores the other sources from a valid .bak on add', () => {
    const store = makeStore();
    store.add(config());
    const file = (store as unknown as { filePathSource: string }).filePathSource;
    const dir = path.dirname(file);
    const backup = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(`${file}.bak`, backup);
    const truncated = backup.slice(0, Math.floor(backup.length / 2));
    fs.writeFileSync(file, truncated);

    store.add(config({ name: 'other/hub' }));

    expect(store.list().map((item) => item.name)).toEqual(['openai/plugins', 'other/hub']);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
    const corruptFiles = fs
      .readdirSync(dir)
      .filter((name) => /^sources\.v1\.json\.corrupt-\d+-[0-9a-f]{8}$/.test(name));
    expect(corruptFiles).toHaveLength(1);
    const corruptName = corruptFiles[0]!;
    expect(fs.readFileSync(path.join(dir, corruptName), 'utf8')).toBe(truncated);
    expect(fs.readFileSync(path.join(dir, `${corruptName}.bak`), 'utf8')).toBe(backup);
  });

  it.each([
    ['wrong schema version', JSON.stringify({ schemaVersion: 2, sources: [] })],
    ['missing sources array', JSON.stringify({ schemaVersion: 1, sources: {} })],
  ])('backs up a corrupt file and an unusable .bak aside and writes the new source on add: %s', (_label, contents) => {
    const store = makeStore();
    const file = (store as unknown as { filePathSource: string }).filePathSource;
    const dir = path.dirname(file);
    fs.writeFileSync(file, contents);
    fs.writeFileSync(`${file}.bak`, '{invalid');

    store.add(config());

    expect(store.list().map((item) => item.name)).toEqual(['openai/plugins']);
    const corruptFiles = fs
      .readdirSync(dir)
      .filter((name) => /^sources\.v1\.json\.corrupt-\d+-[0-9a-f]{8}$/.test(name));
    expect(corruptFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, corruptFiles[0]!), 'utf8')).toBe(contents);
    expect(fs.readFileSync(path.join(dir, `${corruptFiles[0]!}.bak`), 'utf8')).toBe('{invalid');
  });

  it('preserves corrupt .bak content in a backup file when main sources file is missing on add', () => {
    const store = makeStore();
    const file = (store as unknown as { filePathSource: string }).filePathSource;
    const dir = path.dirname(file);
    const corruptBak = '{"schemaVersion":1,"sources":[{"name":"lost"';
    fs.writeFileSync(`${file}.bak`, corruptBak);

    store.add(config());

    expect(store.list().map((item) => item.name)).toEqual(['openai/plugins']);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
    const corruptFiles = fs
      .readdirSync(dir)
      .filter((name) => /^sources\.v1\.json\.corrupt-\d+-[0-9a-f]{8}$/.test(name));
    expect(corruptFiles).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, corruptFiles[0]!), 'utf8')).toBe(corruptBak);
  });

  it('refuses to write and leaves corrupt file and .bak intact when corrupt backup write fails', () => {
    const store = makeStore();
    store.add(config());
    const file = (store as unknown as { filePathSource: string }).filePathSource;
    const dir = path.dirname(file);
    const backup = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(`${file}.bak`, backup);
    const truncated = backup.slice(0, Math.floor(backup.length / 2));
    fs.writeFileSync(file, truncated);

    const open = fs.openSync.bind(fs);
    const failure = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      const targetStr = String(target);
      if (targetStr.includes('.corrupt-') && !targetStr.endsWith('.bak')) throw failure;
      return open(target, flags, mode);
    });
    try {
      expect(() => store.add(config({ name: 'other/hub' }))).toThrow(/EPERM/);
    } finally {
      spy.mockRestore();
    }

    expect(fs.readFileSync(file, 'utf8')).toBe(truncated);
    expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
    expect(fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'))).toEqual([]);
  });

  it('keeps corrupt main file intact when write fails after backup and avoids duplicate backups on retry', () => {
    const store = makeStore();
    store.add(config());
    const file = (store as unknown as { filePathSource: string }).filePathSource;
    const dir = path.dirname(file);
    const backup = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(`${file}.bak`, backup);
    const truncated = backup.slice(0, Math.floor(backup.length / 2));
    fs.writeFileSync(file, truncated);

    const open = fs.openSync.bind(fs);
    const failure = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    const spy = vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (String(target).startsWith(file) && String(target).endsWith('.tmp')) throw failure;
      return open(target, flags, mode);
    });
    try {
      expect(() => store.add(config({ name: 'other/hub' }))).toThrow(/ENOSPC/);
      expect(fs.readFileSync(file, 'utf8')).toBe(truncated);
      expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
      expect(() => store.add(config({ name: 'other/hub' }))).toThrow(/ENOSPC/);
    } finally {
      spy.mockRestore();
    }

    const corruptBeforeRetry = fs
      .readdirSync(dir)
      .filter((name) => /^sources\.v1\.json\.corrupt-\d+-[0-9a-f]{8}$/.test(name));
    expect(corruptBeforeRetry).toHaveLength(1);
    const corruptName = corruptBeforeRetry[0]!;
    expect(fs.readFileSync(path.join(dir, corruptName), 'utf8')).toBe(truncated);
    expect(fs.readFileSync(path.join(dir, `${corruptName}.bak`), 'utf8')).toBe(backup);

    store.add(config({ name: 'other/hub' }));
    expect(store.list().map((item) => item.name)).toEqual(['openai/plugins', 'other/hub']);
    const corruptAfterRetry = fs
      .readdirSync(dir)
      .filter((name) => /^sources\.v1\.json\.corrupt-\d+-[0-9a-f]{8}$/.test(name));
    expect(corruptAfterRetry).toEqual([corruptName]);
  });

  it('leaves a corrupt sources file and its .bak untouched without throwing on update and remove', () => {
    const store = makeStore();
    store.add(config());
    const file = (store as unknown as { filePathSource: string }).filePathSource;
    const dir = path.dirname(file);
    const backup = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(`${file}.bak`, backup);
    const truncated = backup.slice(0, Math.floor(backup.length / 2));
    fs.writeFileSync(file, truncated);

    expect(store.update('openai/plugins', { lastRevision: 'x' })).toBeUndefined();
    expect(store.remove('openai/plugins')).toBeNull();
    expect(fs.readFileSync(file, 'utf8')).toBe(truncated);
    expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
    expect(fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'))).toEqual([]);
  });

  it('rejects writes without creating corrupt backups while the file is unreadable and recovers', () => {
    const store = makeStore();
    store.add(config());
    const file = (store as unknown as { filePathSource: string }).filePathSource;
    const dir = path.dirname(file);
    const original = fs.readFileSync(file, 'utf8');
    const read = fs.readFileSync.bind(fs);
    const failure = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const interrupted = vi.spyOn(fs, 'readFileSync').mockImplementation((target, options) => {
      if (target === file) throw failure;
      return read(target, options);
    });
    try {
      expect(() => store.add(config({ name: 'other/hub' }))).toThrow(/EBUSY/);
      expect(() => store.update('openai/plugins', { lastRevision: 'x' })).toThrow(/EBUSY/);
      expect(() => store.remove('openai/plugins')).toThrow(/EBUSY/);
      expect(read(file, 'utf8')).toBe(original);
      expect(fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'))).toEqual([]);
    } finally {
      interrupted.mockRestore();
    }

    store.add(config({ name: 'other/hub' }));
    store.update('other/hub', { lastRevision: 'recovered' });
    expect(store.get('other/hub')?.lastRevision).toBe('recovered');
    expect(store.list().map((item) => item.name).sort()).toEqual(['openai/plugins', 'other/hub']);
    expect(store.remove('openai/plugins')?.name).toBe('openai/plugins');
    expect(store.list().map((item) => item.name)).toEqual(['other/hub']);
  });

  it('listStrict throws on corrupt file, returns entries when valid, and respects repair: false', () => {
    const store = makeStore();
    store.add(config());
    expect(store.listStrict().map((item) => item.name)).toEqual(['openai/plugins']);

    const file = (store as unknown as { filePathSource: string }).filePathSource;
    fs.renameSync(file, `${file}.bak`);
    expect(store.listStrict({ repair: false }).map((item) => item.name)).toEqual(['openai/plugins']);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.bak`)).toBe(true);

    fs.writeFileSync(file, '{invalid');
    expect(() => store.listStrict({ repair: false })).toThrow(/corrupt/);
  });

  it('marketSourceKey never collides across distinct sources', () => {
    const keys = [
      marketSourceKey({ type: 'git', url: 'u', sparsePaths: ['a,b', 'c'] }),
      marketSourceKey({ type: 'git', url: 'u', sparsePaths: ['a', 'b,c'] }),
      marketSourceKey({ type: 'git', url: 'u', ref: 'x', sparsePaths: ['p'] }),
      marketSourceKey({ type: 'git', url: 'u', ref: 'x:p', sparsePaths: [] }),
      marketSourceKey({ type: 'git', url: 'u#x', sparsePaths: ['p'] }),
      marketSourceKey({ type: 'local', path: 'u' }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('sourcesEqual treats undefined and empty ref as identical', () => {
    expect(
      sourcesEqual(
        { type: 'git', url: 'u', sparsePaths: [] },
        { type: 'git', url: 'u', ref: undefined, sparsePaths: [] },
      ),
    ).toBe(true);
  });

  it('sourcesEqual 不被 sparsePaths 的分隔符碰撞骗过', () => {
    expect(
      sourcesEqual(
        { type: 'git', url: 'u', sparsePaths: ['a\nb'] },
        { type: 'git', url: 'u', sparsePaths: ['a', 'b'] },
      ),
    ).toBe(false);
    expect(
      sourcesEqual(
        { type: 'git', url: 'u', sparsePaths: ['a', 'b'] },
        { type: 'git', url: 'u', sparsePaths: ['b', 'a'] },
      ),
    ).toBe(false);
    expect(
      sourcesEqual(
        { type: 'git', url: 'u', sparsePaths: ['a', 'b'] },
        { type: 'git', url: 'u', sparsePaths: ['a', 'b'] },
      ),
    ).toBe(true);
  });

  it('sourcesEqual 与 marketSourceKey 是同一判据(不允许两套逻辑漂移)', () => {
    const samples: Array<[Parameters<typeof sourcesEqual>[0], Parameters<typeof sourcesEqual>[1]]> = [
      [
        { type: 'local', path: '/a' },
        { type: 'local', path: '/a' },
      ],
      [
        { type: 'local', path: '/a' },
        { type: 'local', path: '/b' },
      ],
      [
        { type: 'git', url: 'u', ref: 'v1', sparsePaths: ['x'] },
        { type: 'git', url: 'u', ref: 'v1', sparsePaths: ['x'] },
      ],
      [
        { type: 'git', url: 'u', ref: 'v1', sparsePaths: ['x'] },
        { type: 'git', url: 'u', ref: 'v2', sparsePaths: ['x'] },
      ],
      [
        { type: 'local', path: '/a' },
        { type: 'git', url: 'u', sparsePaths: [] },
      ],
    ];
    for (const [a, b] of samples) {
      expect(sourcesEqual(a, b)).toBe(marketSourceKey(a) === marketSourceKey(b));
    }
  });
});

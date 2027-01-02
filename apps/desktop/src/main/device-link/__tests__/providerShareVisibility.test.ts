import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: vi.fn(),
  ownerScopedUserDataPath: vi.fn(),
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
import * as locks from '../crossProcessLock';
import { createProviderShareVisibilityStore } from '../providerShareVisibility';
let root: string;
let owner: string;
const file = () => path.join(root, owner, 'visibility.json');
const make = () => createProviderShareVisibilityStore({ filePath: file, scopeKey: () => owner });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-visibility-'));
  owner = 'a';
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});
describe('share visibility persistence', () => {
  it('defaults quota on and usage off, independently updates both permissions and preserves other providers across restarts', async () => {
    const store = make();
    expect(store.read('p')).toEqual({ quota: true, usage: false, revision: 0 });
    await store.set('p', { quota: false }, () => {});
    await store.set('q', { usage: true }, () => {});
    await store.set('p', { usage: true }, () => {});
    expect(make().read('p')).toEqual({ quota: false, usage: true, revision: 2 });
    expect(make().read('q')).toEqual({ quota: true, usage: true, revision: 1 });
    await store.set('p', { quota: true }, () => {});
    expect(make().read('p')).toEqual({ quota: true, usage: true, revision: 3 });
  });
  it('keeps legacy entries without a persisted quota flag closed, as the old version stored them', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ providers: { p: { usage: true, revision: 1 } } }));
    expect(make().read('p')).toEqual({ quota: false, usage: true, revision: 1 });
    await make().set('p', { usage: false }, () => {});
    expect(make().read('p')).toEqual({ quota: false, usage: false, revision: 2 });
  });
  it('isolates matching provider ids and cache across owners', async () => {
    const store = make();
    await store.set('p', { quota: false }, () => {});
    owner = 'b';
    expect(store.read('p')).toEqual({ quota: true, usage: false, revision: 0 });
    await store.set('p', { usage: true }, () => {});
    owner = 'a';
    expect(store.read('p')).toMatchObject({ quota: false, usage: false });
  });
  it('refuses writes crossing an owner boundary while waiting for a lock', async () => {
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(
      async (_file, _options, task) => {
        owner = 'b';
        return task({ held: true });
      },
    );
    await expect(make().set('p', { quota: false }, () => {})).rejects.toThrow();
    expect(fs.existsSync(file())).toBe(false);
  });
  it('keeps unreadable permission files intact and defaults to no access', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), '{broken');
    const store = make();
    expect(store.read('p')).toMatchObject({ quota: false, usage: false });
    await expect(store.set('p', { quota: true }, () => {})).rejects.toThrow();
    expect(fs.readFileSync(file(), 'utf8')).toBe('{broken');
  });
  it('fails closed and preserves files whose providers section is malformed', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    const malformed = JSON.stringify({ providers: 'bad' });
    fs.writeFileSync(file(), malformed);
    const store = make();
    expect(store.read('p')).toEqual({ quota: false, usage: false, revision: 0 });
    await expect(store.set('p', { quota: true }, () => {})).rejects.toThrow();
    expect(fs.readFileSync(file(), 'utf8')).toBe(malformed);
  });
  it('fails closed for corrupted individual provider entries without leaking quota visibility', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(
      file(),
      JSON.stringify({
        providers: {
          nullEntry: null,
          primitiveEntry: 'corrupted',
          arrayEntry: [true],
          validEntry: { quota: true, usage: true, revision: 4 },
        },
      }),
    );
    const store = make();
    expect(store.read('nullEntry')).toEqual({ quota: false, usage: false, revision: -1 });
    expect(store.read('primitiveEntry')).toEqual({ quota: false, usage: false, revision: -1 });
    expect(store.read('arrayEntry')).toEqual({ quota: false, usage: false, revision: -1 });
    expect(store.read('validEntry')).toEqual({ quota: true, usage: true, revision: 4 });
    expect(store.read('untouched')).toEqual({ quota: true, usage: false, revision: 0 });
    expect(store.read('nullEntry').revision).not.toBe(store.read('untouched').revision);
    await store.set('nullEntry', { quota: true }, () => {});
    expect(store.read('nullEntry')).toEqual({ quota: true, usage: false, revision: 1 });
  });
});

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
import { createProviderShareMemberNotesStore } from '../providerShareMemberNotes';

let root: string;
let owner: string;
const file = () => path.join(root, owner, 'provider-share-member-notes.json');
const makeStore = () =>
  createProviderShareMemberNotesStore({ filePath: file, scopeKey: () => owner });
const assertCurrent = () => undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-member-notes-'));
  owner = 'owner-a';
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('provider share member notes', () => {
  it('persists notes across store recreation, preserves other members and removes cleared overrides', async () => {
    const first = makeStore();
    const second = makeStore();
    await expect(second.readStrict()).resolves.toEqual({});
    await first.set('m1', 'Alice', assertCurrent);
    await second.set('m2', 'Bob', assertCurrent);
    await expect(makeStore().readStrict()).resolves.toEqual({ m1: 'Alice', m2: 'Bob' });
    await first.set('m1', '', assertCurrent);
    expect(makeStore().read()).toEqual({ m2: 'Bob' });
  });

  it('isolates the same member id by account, including a cached store', async () => {
    const store = makeStore();
    await store.set('m1', 'Alice', assertCurrent);
    owner = 'owner-b';
    expect(store.read()).toEqual({});
    await store.set('m1', 'Bob', assertCurrent);
    owner = 'owner-a';
    expect(store.read()).toEqual({ m1: 'Alice' });
  });

  it('refuses a write that crosses accounts while waiting for the file lock', async () => {
    const store = makeStore();
    await store.set('m1', 'Alice', assertCurrent);
    const originalFile = file();
    vi.spyOn(locks, 'withCrossProcessLock').mockImplementationOnce(
      async (_file, _options, task) => {
        owner = 'owner-b';
        return task({ held: true });
      },
    );
    await expect(store.set('m1', 'wrong account', assertCurrent)).rejects.toThrow(
      'PRECONDITION_FAILED',
    );
    expect(fs.existsSync(file())).toBe(false);
    expect(JSON.parse(fs.readFileSync(originalFile, 'utf8')).notes.m1).toBe('Alice');
  });

  it('rejects a strict read that finishes after the account changes', async () => {
    const store = makeStore();
    await store.set('m1', 'Alice', assertCurrent);
    const pending = store.readStrict();
    owner = 'owner-b';
    await expect(pending).rejects.toThrow('[PRECONDITION_FAILED] Could not read provider share member notes');
  });

  it('keeps an unreadable file intact and reports a save failure without exposing its contents', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), '{private broken content');
    const store = makeStore();
    expect(store.read()).toEqual({});
    await expect(store.readStrict()).rejects.toThrow('[PRECONDITION_FAILED] Could not read provider share member notes');
    await expect(store.set('m1', 'Alice', assertCurrent)).rejects.toThrow(
      '[PRECONDITION_FAILED] Could not save provider share member note',
    );
    expect(fs.readFileSync(file(), 'utf8')).toBe('{private broken content');
  });
});

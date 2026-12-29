import { describe, expect, it, vi } from 'vitest';
import { createGhostSecretStore } from '../ghostSecretStoreCore.js';

const GHOST = 'demo';
const ACCOUNT_ID = '5f0c2d3e-8a41-4c57-9b1e-2f6d7a8b9c0d';
const TOKEN_KEY = `google_oauth-rt-${ACCOUNT_ID}`;
const AVATAR_KEY = `google_oauth-avatar-${ACCOUNT_ID}`;
const CONNECTION_ID = '7b9e4f10-3c62-4d8a-a5f7-1e0d9c8b7a65';
const CONNECTION_KEY = `gitlab-token-${CONNECTION_ID}`;
const TOKEN = 'refresh-token-sensitive-value';
const FILE = `/fake/home/safe-storage/ghost_secret_${GHOST}_${TOKEN_KEY}.enc`;

function failure(code?: string): Error {
  return Object.assign(new Error(`${code}: operation failed, open '${FILE}' ${TOKEN}`), code ? { code } : {});
}

function unreadableFailure(field: 'code' | 'message'): Error {
  return Object.defineProperty(new Error(), field, { get() { throw failure('EACCES'); } });
}

function setup() {
  const data = new Map<string, string>();
  const log = { warn: vi.fn() };
  const io = {
    ownerScoped: true,
    isAvailable: () => true,
    read: vi.fn((key: string) => data.get(key) ?? null),
    readStrict: (key: string) => data.get(key) ?? null,
    write: vi.fn((key: string, value: string) => { data.set(key, value); return true; }),
    remove: vi.fn((key: string) => { data.delete(key); return { success: true }; }),
    saved: (key: string) => data.has(key),
    list: vi.fn(() => [...data.keys()]),
  };
  return { data, io, log, store: createGhostSecretStore(io, log) };
}

type Setup = ReturnType<typeof setup>;

describe('ghost secret store failure logs', () => {
  it.each<[string, (h: Setup, error: Error) => void, (h: Setup) => unknown, unknown, string, Record<string, unknown>]>([
    ['read', (h, error) => h.io.read.mockImplementation(() => { throw error; }),
      h => h.store.readGhostSecret(GHOST, TOKEN_KEY), null,
      'read ghost secret failed', { secretKey: 'google_oauth-rt', stage: 'read' }],
    ['write', (h, error) => h.io.write.mockImplementation(() => { throw error; }),
      h => h.store.storeGhostSecret(GHOST, TOKEN_KEY, TOKEN), false,
      'store ghost secret failed', { secretKey: 'google_oauth-rt', stage: 'write' }],
    ['connection write', (h, error) => h.io.write.mockImplementation(() => { throw error; }),
      h => h.store.storeGhostSecret(GHOST, CONNECTION_KEY, TOKEN), false,
      'store ghost secret failed', { secretKey: 'gitlab-token', stage: 'write' }],
    ['connection read', (h, error) => h.io.read.mockImplementation(() => { throw error; }),
      h => h.store.readGhostSecret(GHOST, CONNECTION_KEY), null,
      'read ghost secret failed', { secretKey: 'gitlab-token', stage: 'read' }],
    ['tail write', (h, error) => h.io.write.mockReturnValueOnce(true).mockImplementation(() => { throw error; }),
      h => h.store.storeGhostSecret(GHOST, TOKEN_KEY, TOKEN), true,
      'store ghost secret tail failed', { secretKey: 'google_oauth-rt', stage: 'write-tail' }],
    ['tail read', (h, error) => h.io.read.mockImplementation(() => { throw error; }),
      h => h.store.readGhostSecretTail(GHOST, 'google_oauth-client-secret'), null,
      'read ghost secret tail failed', { secretKey: 'google_oauth-client-secret', stage: 'read-tail' }],
    ['remove', (h, error) => h.io.remove.mockImplementation(() => { throw error; }),
      h => h.store.removeGhostSecret(GHOST, AVATAR_KEY), undefined,
      'remove ghost secret failed', { secretKey: 'google_oauth-avatar', stage: 'remove' }],
    ['remove all', (h, error) => h.io.list.mockImplementation(() => { throw error; }),
      h => h.store.removeGhostSecrets(GHOST), undefined,
      'remove ghost secrets failed', { stage: 'remove-all' }],
  ])('%s keeps the plugin, credential kind and stage without account ids, connection ids or raw errors', (_name, fail, run, result, message, details) => {
    for (const [error, code] of [
      [failure('ENOSPC'), 'ENOSPC'],
      [failure('CREDENTIAL_STORE_UNAVAILABLE'), 'CREDENTIAL_STORE_UNAVAILABLE'],
      [failure(TOKEN), 'UNKNOWN'],
      [failure(), 'UNKNOWN'],
    ] as const) {
      const h = setup();
      fail(h, error);
      expect(run(h)).toEqual(result);
      expect(h.log.warn.mock.calls).toEqual([[{ ghostId: GHOST, ...details, code }, message]]);
    }
  });

  describe.each(['code', 'message'] as const)('when the error %s cannot be read', (field) => {
    it.each<[string, (h: Setup, error: Error) => void, (h: Setup) => unknown, unknown, string, string]>([
      ['reading returns null', (h, error) => h.io.read.mockImplementation(() => { throw error; }),
        h => h.store.readGhostSecret(GHOST, TOKEN_KEY), null, 'read ghost secret failed', 'read'],
      ['storing returns false', (h, error) => h.io.write.mockImplementation(() => { throw error; }),
        h => h.store.storeGhostSecret(GHOST, TOKEN_KEY, TOKEN), false, 'store ghost secret failed', 'write'],
      ['storing returns true once the secret itself is saved',
        (h, error) => h.io.write.mockReturnValueOnce(true).mockImplementation(() => { throw error; }),
        h => h.store.storeGhostSecret(GHOST, TOKEN_KEY, TOKEN), true, 'store ghost secret tail failed', 'write-tail'],
    ])('%s and logs UNKNOWN', (_name, fail, run, result, message, stage) => {
      const h = setup();
      fail(h, unreadableFailure(field));
      expect(run(h)).toBe(result);
      expect(h.log.warn.mock.calls).toEqual([[{ ghostId: GHOST, secretKey: 'google_oauth-rt', stage, code: 'UNKNOWN' }, message]]);
    });
  });
});

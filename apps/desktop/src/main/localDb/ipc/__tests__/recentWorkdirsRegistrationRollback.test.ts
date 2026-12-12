import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbTransport } from '../../client/DbTransport.js';
import type { DbClient } from '../../client/DbClient.js';

const h = vi.hoisted(() => ({
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  client: null as { drizzle: unknown; tx: (name: string, args: unknown) => Promise<unknown> } | null,
  failWrite: false,
  snapshot: null as { client: unknown; userId: string } | null,
  recorded: true,
  recordProjectRoot: vi.fn(),
  forgetProjectRootIdentity: vi.fn(),
  forgetProjectRoot: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../logger', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../client/current', () => ({ getDbClient: () => h.client, getCurrentDbClientSnapshot: () => h.snapshot }));
vi.mock('../../../appSessionState', () => ({
  peekCommittedAppSession: () => ({ dataOwnerId: 'owner' }),
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../../projectDirectoryStore.js', () => ({
  withProjectRootLock: async (_check: () => void, operation: () => Promise<unknown>) => operation(),
  recordProjectRoot: h.recordProjectRoot,
  forgetProjectRootIdentity: h.forgetProjectRootIdentity,
  forgetProjectRoot: h.forgetProjectRoot,
}));
vi.mock('@cindy/maker-core/at-resources', () => ({
  captureProjectRoot: async (dir: string) => ({ path: dir, canonical: dir, ancestors: [] }),
}));

import { createDrizzleProxy } from '../../client/drizzleProxy';
import { tx as runDbTx } from '../../worker/opHandlers/tx';
import { upsertRecentWorkdir } from '../recentWorkdirs';

function createTransport(): DbTransport {
  return {
    send: async (op: string, args?: unknown) => {
      if (h.failWrite && op === 'run') throw new Error('sqlite busy');
      const { sql: text, params = [] } = (args ?? {}) as { sql: string; params?: unknown[] };
      const stmt = h.sqlite!.prepare(text);
      if (op === 'query') return stmt.all(...(params as never[]));
      if (op === 'queryOne') return stmt.get(...(params as never[]));
      if (op === 'rawAll') return stmt.raw().all(...(params as never[]));
      if (op === 'rawGet') return stmt.raw().get(...(params as never[]));
      if (op === 'run' || op === 'exec') return stmt.run(...(params as never[]));
      throw new Error('unexpected op: ' + op);
    },
    on: () => {},
    onTerminated: () => {},
    close: async () => {},
  } as unknown as DbTransport;
}

beforeEach(() => {
  h.sqlite?.close();
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY NOT NULL, last_used_at INTEGER NOT NULL)');
  h.sqlite = sqlite;
  h.failWrite = false;
  h.recorded = true;
  h.recordProjectRoot.mockReset();
  h.recordProjectRoot.mockImplementation(async () => h.recorded);
  h.forgetProjectRootIdentity.mockReset();
  h.forgetProjectRoot.mockReset();
  h.snapshot = null;
  h.client = {
    drizzle: createDrizzleProxy(() => createTransport()),
    tx: async (name: string, args: unknown) => runDbTx(h.sqlite!, { name, args }),
  };
  h.snapshot = { client: h.client, userId: 'owner' };
});

describe('upsertRecentWorkdir registration rollback', () => {
  it('removes only the root identity recorded by this attempt when the insert fails', async () => {
    h.failWrite = true;
    await expect(upsertRecentWorkdir('/workspace/fresh-project', 100)).resolves.toBe(false);
    expect(h.recordProjectRoot).toHaveBeenCalledTimes(1);
    expect(h.forgetProjectRootIdentity).toHaveBeenCalledWith('/workspace/fresh-project', expect.any(Function));
    expect(h.forgetProjectRoot).not.toHaveBeenCalled();
  });

  it('leaves pre-existing registration untouched when this attempt recorded nothing', async () => {
    h.recorded = false;
    h.failWrite = true;
    await expect(upsertRecentWorkdir('/workspace/known-project', 100)).resolves.toBe(false);
    expect(h.recordProjectRoot).toHaveBeenCalledTimes(1);
    expect(h.forgetProjectRootIdentity).not.toHaveBeenCalled();
    expect(h.forgetProjectRoot).not.toHaveBeenCalled();
  });

  it('does not roll back anything after a successful insert', async () => {
    await expect(upsertRecentWorkdir('/workspace/ok-project', 100)).resolves.toBe(true);
    expect(h.forgetProjectRootIdentity).not.toHaveBeenCalled();
    expect(h.forgetProjectRoot).not.toHaveBeenCalled();
  });
});

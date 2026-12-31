import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  userDataRoot: '',
  warn: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    trace() {},
    debug() {},
    info() {},
    warn: mocks.warn,
    error() {},
    fatal() {},
  }),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ query: mocks.query }),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: 'owner-a', ownerStamp: undefined }),
  isDataOwnerBroadcastScopeCurrent: () => true,
  tapWindowBroadcast: vi.fn(),
}));

import { configureUserDataDir } from '../../userDataPath';
import { beginTurnChangeSetAtDispatch } from '../dispatchBoundary';
import {
  beginTurnChangeSet,
  clearPendingTurnChangeSets,
  finalizeTurnChangeSet,
  listTurnChangeSets,
  noteTurnDiffEvent,
  setTurnChangeSetWindowBroadcast,
} from '../store';

const SESSION_ID = 'session-1';

function sessionDirectory(): string {
  return path.join(mocks.userDataRoot, 'turn-change-sets', SESSION_ID);
}

function indexPath(): string {
  return path.join(sessionDirectory(), 'index.json');
}

async function writeIndex(content: string): Promise<void> {
  await fs.mkdir(sessionDirectory(), { recursive: true });
  await fs.writeFile(indexPath(), content);
}

async function startAndFinalizeTurn(): Promise<void> {
  await beginTurnChangeSet({
    sessionId: SESSION_ID,
    anchorClientId: 'user-1',
    provider: 'codex',
    cwd: path.join(path.dirname(mocks.userDataRoot), 'workspace'),
  });
  noteTurnDiffEvent(SESSION_ID, {
    type: 'turn_diff',
    source: 'codex',
    data: {
      turnId: 'turn-1',
      cwd: path.join(path.dirname(mocks.userDataRoot), 'workspace'),
      diff: [
        'diff --git a/a.ts b/a.ts',
        'index 1111111..2222222 100644',
        '--- a/a.ts',
        '+++ b/a.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        '',
      ].join('\n'),
    },
  });
  await finalizeTurnChangeSet(SESSION_ID, 'turn-1', 'complete');
}

function warningMessages(): string[] {
  return mocks.warn.mock.calls.map((call) => String(call[0]));
}

function warningsFor(message: string): unknown[][] {
  return mocks.warn.mock.calls.filter((call) => call[0] === message);
}

function errorWithThrowingCode(errorMessage: string, codeMarker: string): { error: Error; marker: string } {
  const error = new Error(errorMessage);
  Object.defineProperty(error, 'code', {
    get() {
      throw new Error(codeMarker);
    },
  });
  return { error, marker: codeMarker };
}

describe('turn change-set index read failure logging', () => {
  let root = '';
  let workdir = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-turn-change-index-'));
    workdir = path.join(root, 'workspace');
    await fs.mkdir(workdir);
    mocks.userDataRoot = path.join(root, 'user-data');
    configureUserDataDir(mocks.userDataRoot);
    setTurnChangeSetWindowBroadcast(null);
    mocks.warn.mockClear();
    mocks.query.mockReset();
    mocks.query.mockResolvedValue([]);
    clearPendingTurnChangeSets(SESSION_ID);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearPendingTurnChangeSets(SESSION_ID);
    setTurnChangeSetWindowBroadcast(null);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('leaves a replacement capture open when cancelled preparation resumes', async () => {
    await beginTurnChangeSet({
      sessionId: SESSION_ID, anchorClientId: 'user-1', provider: 'codex', cwd: workdir,
    });
    const controller = new AbortController();
    const preparation = beginTurnChangeSetAtDispatch({
      id: SESSION_ID, agentKind: 'codex', workDir: workdir, remoteHostId: null,
    }, 'stale-user', controller.signal);
    const close = new Error('synthetic close while waiting for the seal');
    controller.abort(close);
    await expect(preparation).rejects.toBe(close);

    await startAndFinalizeTurn();
    expect(warningMessages()).toEqual([]);
    const saved = JSON.parse(await fs.readFile(indexPath(), 'utf8')) as { entries: Array<{ anchorClientId: string }> };
    expect(saved.entries.map(entry => entry.anchorClientId)).toEqual(['user-1']);
  });

  it('logs once when a strict index read fails and leaves the index unchanged', async () => {
    const original = '{"version":3,';
    await writeIndex(original);

    await startAndFinalizeTurn();

    expect(warningMessages()).toEqual(['turn change-set persist failed']);
    const persistCalls = warningsFor('turn change-set persist failed');
    expect(persistCalls).toHaveLength(1);
    const context = persistCalls[0][1] as { sessionId: string; error: unknown };
    expect(context.sessionId).toBe(SESSION_ID);
    expect(context.error).toBeInstanceOf(SyntaxError);
    expect(await fs.readFile(indexPath(), 'utf8')).toBe(original);
    expect(await fs.readdir(sessionDirectory())).toEqual(['index.json']);
  });

  it('logs once and rethrows the original error when reading its code throws during strict save', async () => {
    const original = '{"version":3,"entries":["keep"],"detailBytes":{}}';
    await writeIndex(original);
    const { error, marker } = errorWithThrowingCode('index read failed', 'code getter failed');
    const realReadFile = fs.readFile;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (target: unknown, ...args: unknown[]) => {
      if (typeof target === 'string' && path.basename(target) === 'index.json') throw error;
      return realReadFile.call(fs, target as Parameters<typeof fs.readFile>[0], ...args as []);
    }) as typeof fs.readFile);

    await startAndFinalizeTurn();
    readSpy.mockRestore();

    expect(warningMessages()).toEqual(['turn change-set persist failed']);
    const persistCalls = warningsFor('turn change-set persist failed');
    expect(persistCalls).toHaveLength(1);
    const context = persistCalls[0][1] as { sessionId: string; error: unknown };
    expect(context.error).toBe(error);
    expect(warningMessages().some((message) => message.includes(marker))).toBe(false);
    expect(await fs.readFile(indexPath(), 'utf8')).toBe(original);
    expect(await fs.readdir(sessionDirectory())).toEqual(['index.json']);
  });

  it('saves without warnings when a strict index is missing', async () => {
    await startAndFinalizeTurn();

    expect(warningMessages()).toEqual([]);
    const saved = JSON.parse(await fs.readFile(indexPath(), 'utf8')) as { entries: unknown[] };
    expect(saved.entries).toHaveLength(1);
  });

  it('logs once when a lenient index read fails and leaves the index unchanged', async () => {
    const original = '{"version":3,';
    await writeIndex(original);

    const entries = await listTurnChangeSets(SESSION_ID);

    expect(entries).toEqual([]);
    expect(warningMessages()).toEqual(['turn change-set index read failed']);
    const indexCalls = warningsFor('turn change-set index read failed');
    expect(indexCalls).toHaveLength(1);
    const context = indexCalls[0][1] as { sessionId: string; error: unknown };
    expect(context.sessionId).toBe(SESSION_ID);
    expect(context.error).toBeInstanceOf(SyntaxError);
    expect(await fs.readFile(indexPath(), 'utf8')).toBe(original);
    expect(await fs.readdir(sessionDirectory())).toEqual(['index.json']);
  });

  it('logs once when reading the code of a lenient index error throws', async () => {
    const original = '{"version":3,"entries":[],"detailBytes":{}}';
    await writeIndex(original);
    const { error, marker } = errorWithThrowingCode('index read failed', 'code getter failed');
    const realReadFile = fs.readFile;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (target: unknown, ...args: unknown[]) => {
      if (typeof target === 'string' && path.basename(target) === 'index.json') throw error;
      return realReadFile.call(fs, target as Parameters<typeof fs.readFile>[0], ...args as []);
    }) as typeof fs.readFile);

    const entries = await listTurnChangeSets(SESSION_ID);
    readSpy.mockRestore();

    expect(entries).toEqual([]);
    expect(warningMessages()).toEqual(['turn change-set index read failed']);
    const indexCalls = warningsFor('turn change-set index read failed');
    expect(indexCalls).toHaveLength(1);
    const context = indexCalls[0][1] as { sessionId: string; error: unknown };
    expect(context.error).toBe(error);
    expect(warningMessages().some((message) => message.includes(marker))).toBe(false);
    expect(await fs.readFile(indexPath(), 'utf8')).toBe(original);
    expect(await fs.readdir(sessionDirectory())).toEqual(['index.json']);
  });

  it('returns no entries and logs nothing when a lenient index is missing', async () => {
    const entries = await listTurnChangeSets(SESSION_ID);

    expect(entries).toEqual([]);
    expect(warningMessages()).toEqual([]);
    await expect(fs.readdir(sessionDirectory())).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

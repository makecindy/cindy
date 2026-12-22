import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';

const h = vi.hoisted(() => ({
  relocate: vi.fn(),
  queryOne: vi.fn(),
  query: vi.fn(),
  exec: vi.fn(),
  warn: vi.fn(),
  boundDir: vi.fn<(_sdkSessionId: string) => string | undefined>(),
}));
vi.mock('../../subscription-accounts/store.js', () => ({
  readBoundClaudeConfigDir: h.boundDir,
}));

vi.mock('@cindy/maker-core', () => ({
  relocateClaudeSessionTranscripts: h.relocate,
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ queryOne: h.queryOne, query: h.query, exec: h.exec }),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() }),
}));

import {
  relocateClaudeTranscriptsForSessionMove,
  setLiveCcSessionBridge,
} from '../claude-transcript-relocation.js';

const LIVE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DB_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const META_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

beforeEach(() => {
  vi.clearAllMocks();
  h.boundDir.mockReset();
  setLiveCcSessionBridge(null);
  h.relocate.mockResolvedValue({
    copied: ['x'],
    replaced: [],
    skipped: [],
    missing: [],
    targetKeyInexact: false,
  });
  h.exec.mockResolvedValue({ changes: 1 });
});

describe('relocateClaudeTranscriptsForSessionMove', () => {
  it('uses the captured database throughout a scoped move', async () => {
    const client = { queryOne: vi.fn(async () => ({ sdkSessionId: DB_ID })), query: vi.fn(async () => [{ sid: META_ID }]), exec: vi.fn(async () => ({ changes: 1 })) };
    setLiveCcSessionBridge({ resolveSdkSessionId: () => LIVE_ID, closeSession: vi.fn(async () => undefined) });
    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir', { client: client as unknown as DbClient, assertCurrent: () => undefined });
    expect(client.exec).toHaveBeenCalledOnce();
    expect(client.query).toHaveBeenCalledOnce();
    expect(h.queryOne).not.toHaveBeenCalled();
    expect(h.exec).not.toHaveBeenCalled();
    expect(h.query).not.toHaveBeenCalled();
    expect(h.relocate).toHaveBeenCalledOnce();
  });

  it('stops before persistence and runtime close if the account changes during the read', async () => {
    let current = true;
    const closeSession = vi.fn(async () => undefined);
    const client = { queryOne: vi.fn(async () => { current = false; return { sdkSessionId: DB_ID }; }), query: vi.fn(), exec: vi.fn() };
    setLiveCcSessionBridge({ resolveSdkSessionId: () => LIVE_ID, closeSession });
    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir', {
      client: client as unknown as DbClient,
      assertCurrent: () => { if (!current) throw new Error('account changed'); },
    });
    expect(client.exec).not.toHaveBeenCalled();
    expect(h.exec).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
    expect(h.relocate).not.toHaveBeenCalled();
  });

  it('retains the old resume ID when a queued plugin move is revoked', async () => {
    const queued = Promise.withResolvers<void>();
    const dispatch = Promise.withResolvers<void>();
    const closeSession = vi.fn(async () => {});
    let enabled = true;
    let sdkSessionId = DB_ID;
    const assertCurrent = () => { if (!enabled) throw new Error('Plugin disabled'); };
    h.queryOne.mockImplementationOnce(async () => ({ sdkSessionId }));
    h.exec.mockImplementation(async (_sql, [id], preSend) => {
      queued.resolve();
      await dispatch.promise;
      preSend?.();
      sdkSessionId = id;
      return { changes: 1 };
    });
    setLiveCcSessionBridge({ resolveSdkSessionId: () => LIVE_ID, closeSession });
    const client = { queryOne: h.queryOne, exec: h.exec } as unknown as DbClient;
    const result = relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir', {
      client, assertCurrent, preSend: assertCurrent,
    });
    await queued.promise;
    enabled = false;
    dispatch.resolve();
    expect(await result).toEqual({ persistedSdkSessionId: null });
    expect(sdkSessionId).toBe(DB_ID);
    expect(closeSession).not.toHaveBeenCalled();
    expect(h.relocate).not.toHaveBeenCalled();
  });
  it.each([false, true])('unions DB sdk_session_id, message agent_meta ids and the live in-memory id (secondary=%s)', async (secondary) => {
    h.queryOne.mockResolvedValue({ sdkSessionId: DB_ID });
    h.query.mockResolvedValue([{ sid: META_ID }, { sid: DB_ID }, { sid: null }]);
    setLiveCcSessionBridge({
      resolveSdkSessionId: (sessionId) => (sessionId === 's1' ? LIVE_ID : null),
      closeSession: vi.fn(async () => undefined),
    });
    const secondDir = path.join(os.tmpdir(), 'fixture-secondary-claude-profile');
    if (secondary) h.boundDir.mockImplementation((id) => id === LIVE_ID ? secondDir : undefined);

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(h.relocate).toHaveBeenCalledTimes(secondary ? 2 : 1);
    const calls = h.relocate.mock.calls.map(([args]) => args);
    expect(calls.flatMap((args) => args.sdkSessionIds).sort()).toEqual([LIVE_ID, DB_ID, META_ID].sort());
    for (const args of calls) {
      expect(args.oldWorkingDir).toBe('/old/dir');
      expect(args.newWorkingDir).toBe('/new/dir');
      if (secondary && args.sdkSessionIds.includes(LIVE_ID)) {
        expect(args.sdkSessionIds).toEqual([LIVE_ID]);
        expect(args.projectsRoot).toBe(path.join(secondDir, 'projects'));
      }
    }
  });

  it('reads the old DB id BEFORE overwriting it, then closes the handle BEFORE copying', async () => {
    const order: string[] = [];
    h.queryOne.mockImplementation(async () => {
      order.push('read-db-id');
      return { sdkSessionId: DB_ID };
    });
    h.query.mockResolvedValue([]);
    h.exec.mockImplementation(async () => {
      order.push('persist-live-id');
      return { changes: 1 };
    });
    const closeSession = vi.fn(async () => {
      order.push('close');
    });
    h.relocate.mockImplementation(async () => {
      order.push('relocate');
      return { copied: [], replaced: [], skipped: [], missing: [], targetKeyInexact: false };
    });
    setLiveCcSessionBridge({ resolveSdkSessionId: () => LIVE_ID, closeSession });

    const out = await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(order).toEqual(['read-db-id', 'persist-live-id', 'close', 'relocate']);
    expect(closeSession).toHaveBeenCalledWith('s1');
    expect(h.exec).toHaveBeenCalledWith(expect.stringContaining('UPDATE sessions SET sdk_session_id'), [
      LIVE_ID,
      's1',
    ]);
    const args = h.relocate.mock.calls[0][0];
    expect([...args.sdkSessionIds].sort()).toEqual([LIVE_ID, DB_ID].sort());
    expect(out).toEqual({ persistedSdkSessionId: LIVE_ID });
  });

  it('uses the CLI default ~/.claude projects root in dev multi-instance runs too', async () => {
    const prevUserData = process.env.XDT_USER_DATA_DIR;
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.XDT_USER_DATA_DIR = '/tmp/xdt-instance-b';
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      h.queryOne.mockResolvedValue({ sdkSessionId: DB_ID });
      h.query.mockResolvedValue([]);

      await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

      const args = h.relocate.mock.calls[0][0];
      expect(args.projectsRoot).toBe(path.join(os.homedir(), '.claude', 'projects'));
    } finally {
      if (prevUserData === undefined) delete process.env.XDT_USER_DATA_DIR;
      else process.env.XDT_USER_DATA_DIR = prevUserData;
      if (prevConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    }
  });

  it('does not persist the live id when it already equals the DB id', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: LIVE_ID });
    h.query.mockResolvedValue([]);
    setLiveCcSessionBridge({
      resolveSdkSessionId: () => LIVE_ID,
      closeSession: vi.fn(async () => undefined),
    });

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(h.exec).not.toHaveBeenCalled();
  });

  it('ignores a <pending> placeholder live id but still closes the handle', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: DB_ID });
    h.query.mockResolvedValue([]);
    const closeSession = vi.fn(async () => undefined);
    setLiveCcSessionBridge({ resolveSdkSessionId: () => '<pending>', closeSession });

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(h.exec).not.toHaveBeenCalled();
    expect(closeSession).toHaveBeenCalledWith('s1');
    const args = h.relocate.mock.calls[0][0];
    expect(args.sdkSessionIds).toEqual([DB_ID]);
  });

  it('still closes the idle handle even when it has no live sdk id yet', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: DB_ID });
    h.query.mockResolvedValue([]);
    const closeSession = vi.fn(async () => undefined);
    setLiveCcSessionBridge({ resolveSdkSessionId: () => null, closeSession });

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(closeSession).toHaveBeenCalledWith('s1');
    expect(h.exec).not.toHaveBeenCalled();
  });

  it('skips relocation entirely when no sdk session id is known', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: null });
    h.query.mockResolvedValue([]);

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(h.relocate).not.toHaveBeenCalled();
  });

  it('proceeds with DB/live ids when the agent_meta query fails (malformed rows)', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: DB_ID });
    h.query.mockRejectedValue(new Error('malformed JSON'));

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(h.relocate).toHaveBeenCalledTimes(1);
    expect(h.relocate.mock.calls[0][0].sdkSessionIds).toEqual([DB_ID]);
    expect(h.warn).toHaveBeenCalled();
  });

  it('drops non-string sdkSessionId values from agent_meta rows', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: DB_ID });
    h.query.mockResolvedValue([{ sid: 42 as unknown as string }, { sid: META_ID }]);

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(h.relocate).toHaveBeenCalledTimes(1);
    expect([...h.relocate.mock.calls[0][0].sdkSessionIds].sort()).toEqual(
      [DB_ID, META_ID].sort(),
    );
  });

  it('guards the agent_meta query with json_valid', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: DB_ID });
    h.query.mockResolvedValue([]);

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    expect(h.query).toHaveBeenCalledWith(expect.stringContaining('json_valid(agent_meta)'), ['s1']);
  });

  it('swallows maker-core failures with a warning (move flow must proceed)', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: 'sdk-db' });
    h.query.mockResolvedValue([]);
    h.relocate.mockRejectedValue(new Error('disk full'));

    await expect(
      relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir'),
    ).resolves.toEqual({ persistedSdkSessionId: null });
    expect(h.warn).toHaveBeenCalled();
  });

  it('works without a live bridge registered (DB + meta sources only)', async () => {
    h.queryOne.mockResolvedValue({ sdkSessionId: 'sdk-db' });
    h.query.mockResolvedValue([{ sid: 'sdk-meta-1' }]);

    await relocateClaudeTranscriptsForSessionMove('s1', '/old/dir', '/new/dir');

    const args = h.relocate.mock.calls[0][0];
    expect([...args.sdkSessionIds].sort()).toEqual(['sdk-db', 'sdk-meta-1']);
  });
});

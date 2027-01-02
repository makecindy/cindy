// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __testing,
  classifyRemoteWorktreeDiscardFailure,
  createRemoteSessionWithPrecreatedWorktree,
  getRemoteWorktreeCleanupPendingMessage,
  isRemotePrecreatedWorktreeCleanupPendingError,
  isRemotePrecreatedWorktreeOwnerChangedError,
  listPendingRemotePrecreatedWorktrees,
  parseRemoteDiscardPrecreatedAck,
  parseRemoteWorktreeCreateResult,
  precreateRemoteDraftWorktree,
  recoverPendingRemotePrecreatedWorktrees,
  recoverSinglePendingRemotePrecreatedWorktree,
  registerPendingRemotePrecreatedWorktree,
} from '../features/cc-agent/remotePrecreatedWorktree';
import {
  formatPrecreatedWorktreePreservedMessage,
  normalizePendingRemotePrecreatedWorktrees,
  remotePrecreatedWorktreeRecordKey,
  type PendingRemotePrecreatedWorktree,
  type PendingRemotePrecreatedWorktreeTarget,
} from '../../shared/remotePrecreatedWorktreeLedger';
import { parseReleasedRemoteWorktreeCreateResult } from '../features/cc-agent/__tests__/releasedRemoteWorktreeCreateParser';

const DEVICE_ID = 'device-1';
const SESSION_ID = 'session-1';
const WORKTREE_PATH = '/repo/.cindy-worktrees/session-1';
const RECOVERY_KEY = 'recovery-key-123456';
const CREATE_ARGS = { id: SESSION_ID, workingDir: WORKTREE_PATH };
const KEPT_RECEIPT = {
  sessionId: SESSION_ID, name: 'quiet-otter', path: WORKTREE_PATH, baseRepo: '/repo', branch: 'cindy/quiet-otter',
  sourceBranch: 'HEAD', createdAt: '2026-11-25T00:00:00.000Z', generation: 'kept-generation', recoveryKey: RECOVERY_KEY,
  backgroundCheckoutPending: true, ownerStamp: { dataOwnerId: 'owner-1' },
};
const RECOVERABLE_HOST_REPLIES = [
  ['a failed checkout', { ok: false, error: { kind: 'unknown', message: 'checkout failed' }, recoverable: true, meta: KEPT_RECEIPT }],
  ['a repeated delivery', { ok: false, error: { kind: 'unknown', message: 'Worktree creation already has a receipt for this task' },
    recoverable: true, meta: KEPT_RECEIPT }],
  ['a replay whose source branch was removed', { ok: false,
    error: { kind: 'unknown', message: '源分支 "topic" 不存在', hint: '请刷新分支列表或选择其他源分支' },
    recoverable: true, meta: KEPT_RECEIPT }],
] as const;
let ledgerRecords: PendingRemotePrecreatedWorktree[] = [];
let ledgerReadable = true;
let ledgerWritable = true;

function targetMatches(
  item: PendingRemotePrecreatedWorktree,
  target: PendingRemotePrecreatedWorktreeTarget,
): boolean {
  if (
    item.deviceId !== target.deviceId
    || item.sessionId !== target.sessionId
  ) return false;
  const locatorMatches = target.recoveryKey !== undefined
    ? item.recoveryKey === target.recoveryKey
    : target.path !== undefined && item.path === target.path;
  return locatorMatches
    && (target.createdAt === undefined || target.createdAt === item.createdAt);
}

function callWith(
  invoke: ReturnType<typeof vi.fn>,
  patch: Partial<Parameters<typeof createRemoteSessionWithPrecreatedWorktree>[0]> = {},
) {
  return createRemoteSessionWithPrecreatedWorktree({
    deviceId: DEVICE_ID,
    sessionId: SESSION_ID,
    path: WORKTREE_PATH,
    recoveryKey: RECOVERY_KEY,
    createArgs: CREATE_ARGS,
    invoke,
    ...patch,
  });
}

describe('remote precreated worktree response parsers', () => {
  const request = {
    sessionId: SESSION_ID,
    baseRepo: '/repo',
    name: 'quiet-otter',
    sourceBranch: 'feature/source',
    recoveryKey: RECOVERY_KEY,
  };
  const meta = {
    sessionId: SESSION_ID,
    name: 'quiet-otter',
    path: WORKTREE_PATH,
    baseRepo: '/repo',
    branch: 'cindy/quiet-otter',
    sourceBranch: 'feature/source',
    createdAt: '2026-08-05T00:00:00.000Z',
    recoveryKey: RECOVERY_KEY,
  };

  it('accepts only a complete unambiguous create result', () => {
    expect(parseRemoteWorktreeCreateResult({ ok: true, meta }, request)).toEqual({
      ok: true,
      meta,
    });
    expect(parseRemoteWorktreeCreateResult({
      ok: false,
      error: { kind: 'unknown', message: 'failed' },
    }, request)).toEqual({
      ok: false,
      error: { kind: 'unknown', message: 'failed' },
    });

    expect(parseRemoteWorktreeCreateResult({
      ok: false,
      error: { kind: 'unknown', message: 'failed' },
      recoverable: true,
      meta: KEPT_RECEIPT,
    }, request)).toEqual({
      ok: false,
      error: { kind: 'unknown', message: 'failed' },
      recoverable: true,
    });

    for (const value of [
      null,
      {},
      { ok: true },
      { ok: false },
      { ok: true, meta, error: { kind: 'unknown', message: 'also failed' } },
      { ok: false, meta, error: { kind: 'unknown', message: 'failed' } },
      { ok: false, error: { kind: 'unknown', message: 'failed' }, recoverable: true },
      { ok: false, error: { kind: 'unknown', message: 'failed' }, recoverable: true, meta: { ...KEPT_RECEIPT, sessionId: 'other' } },
      { ok: false, error: { kind: 'unknown', message: 'failed' }, recoverable: true,
        meta: { ...KEPT_RECEIPT, recoveryKey: 'other-recovery-key-123456' } },
      { ok: false, error: { kind: 'unknown', message: 'failed' }, recoverable: false, meta: KEPT_RECEIPT },
      { ok: false, error: { kind: 'unknown', message: 'failed' }, recoverable: 'yes', meta: KEPT_RECEIPT },
    ]) {
      expect(parseRemoteWorktreeCreateResult(value, request)).toBeNull();
    }
  });

  it.each(RECOVERABLE_HOST_REPLIES)('lets a released Desktop read %s that kept a receipt as an unknown result', (_case, reply) => {
    expect(parseReleasedRemoteWorktreeCreateResult(reply, request)).toBeNull();
    expect(parseRemoteWorktreeCreateResult(reply, request)).toEqual({ ok: false, error: reply.error, recoverable: true });
    const { recoverable: _recoverable, meta: _meta, ...terminal } = reply;
    expect(parseReleasedRemoteWorktreeCreateResult(terminal, request)).toEqual(parseRemoteWorktreeCreateResult(terminal, request));
  });

  it.each([
    ['sessionId', 'wrong-session'],
    ['baseRepo', '/wrong-repo'],
    ['sourceBranch', 'wrong-branch'],
    ['recoveryKey', 'wrong-recovery-key-123456'],
  ] as const)('rejects a create result with the wrong %s', (field, value) => {
    expect(parseRemoteWorktreeCreateResult({
      ok: true,
      meta: { ...meta, [field]: value },
    }, request)).toBeNull();
  });

  it('rejects a create result without its recovery key', () => {
    const { recoveryKey: _recoveryKey, ...withoutRecoveryKey } = meta;
    expect(parseRemoteWorktreeCreateResult({
      ok: true,
      meta: withoutRecoveryKey,
    }, request)).toBeNull();
    expect(parseRemoteWorktreeCreateResult({
      ok: true,
      meta: { ...meta, baseRepo: '/srv/project' },
    }, { ...request, baseRepo: '/srv/project ' })).toBeNull();
    expect(parseRemoteWorktreeCreateResult({
      ok: true,
      meta: { ...meta, baseRepo: '/srv/project ' },
    }, { ...request, baseRepo: '/srv/project ' })).toEqual({
      ok: true,
      meta: { ...meta, baseRepo: '/srv/project ' },
    });
  });

  it('accepts only the strict discard acknowledgement shape', () => {
    expect(parseRemoteDiscardPrecreatedAck({ discarded: true })).toEqual({
      discarded: true,
    });
    expect(parseRemoteDiscardPrecreatedAck({
      discarded: true,
      branchDeleted: false,
    })).toEqual({ discarded: true, branchDeleted: false });
    for (const value of [
      null,
      {},
      { discarded: false },
      { discarded: true, branchDeleted: 'yes' },
      { discarded: true, error: { code: 'FAILED' } },
      { discarded: true, ok: false },
    ]) {
      expect(parseRemoteDiscardPrecreatedAck(value)).toBeNull();
    }
  });
});

describe('createRemoteSessionWithPrecreatedWorktree', () => {
  beforeEach(() => {
    localStorage.clear();
    ledgerRecords = [];
    ledgerReadable = true;
    ledgerWritable = true;
    __testing.resetAbandonedSessionCreates();
    __testing.resetActiveWorktreeCreations();
    __testing.setLedgerApi({
      list: async () => ({
        records: ledgerRecords,
        storageReadable: ledgerReadable,
      }),
      register: async (record) => {
        ledgerRecords = normalizePendingRemotePrecreatedWorktrees([
          record,
          ...ledgerRecords.filter(
            (item) =>
              remotePrecreatedWorktreeRecordKey(item)
              !== remotePrecreatedWorktreeRecordKey(record),
          ),
        ]);
        return { persisted: ledgerReadable && ledgerWritable };
      },
      forget: async (target) => {
        if (!ledgerReadable || !ledgerWritable) return { persisted: false };
        ledgerRecords = ledgerRecords.filter((item) => !targetMatches(item, target));
        return { persisted: true };
      },
    });
  });

  describe('precreateRemoteDraftWorktree', () => {
    const precreate = (invoke: ReturnType<typeof vi.fn>, sourceBranch = '') => precreateRemoteDraftWorktree({
      deviceId: DEVICE_ID, sessionId: SESSION_ID, dataOwnerId: 'owner-1', baseRepo: '/repo', name: '',
      sourceBranch, resolveName: async () => 'quiet-otter', makeRecoveryKey: () => RECOVERY_KEY,
      invoke, isCurrent: () => true, progress: { start: vi.fn(), named: vi.fn(), end: vi.fn() },
    });

    it('records the obligation first and checks out the current checkout when no source was chosen', async () => {
      const invoke = vi.fn(async (_channel: string, [request]: unknown[]) => {
        expect(ledgerRecords).toEqual([expect.objectContaining({ sessionId: SESSION_ID, phase: 'reserved' })]);
        return { ok: true, meta: { ...(request as object), path: WORKTREE_PATH, branch: 'cindy/quiet-otter',
          createdAt: '2026-11-25T00:00:00.000Z' } };
      });
      await expect(precreate(invoke)).resolves.toMatchObject({ ok: true, path: WORKTREE_PATH, recoveryKey: RECOVERY_KEY });
      expect(invoke).toHaveBeenCalledExactlyOnceWith('worktree:create', [{
        sessionId: SESSION_ID, baseRepo: '/repo', name: 'quiet-otter', sourceBranch: 'HEAD', recoveryKey: RECOVERY_KEY,
      }]);
      expect(ledgerRecords).toEqual([expect.objectContaining({ path: WORKTREE_PATH, phase: 'precreated' })]);
    });

    it('includes the initiating project directory for on-demand worktrees', async () => {
      const invoke = vi.fn(async (_channel: string, [request]: unknown[]) => ({
        ok: true,
        meta: { ...(request as object), path: WORKTREE_PATH, branch: 'cindy/quiet-otter',
          createdAt: '2026-11-25T00:00:00.000Z' },
      }));
      await expect(precreateRemoteDraftWorktree({
        deviceId: DEVICE_ID, sessionId: SESSION_ID, dataOwnerId: 'owner-1', baseRepo: '/repo', name: '',
        sourceBranch: 'main', onDemand: true, agentKind: 'codex', projectDir: '/repo/group-a/project-a',
        resolveName: async () => 'quiet-otter', makeRecoveryKey: () => RECOVERY_KEY,
        invoke, isCurrent: () => true, progress: { start: vi.fn(), named: vi.fn(), end: vi.fn() },
      })).resolves.toMatchObject({ ok: true, path: WORKTREE_PATH });
      expect(invoke).toHaveBeenCalledWith('worktree:create', [expect.objectContaining({
        onDemand: true, agentKind: 'codex', projectDir: '/repo/group-a/project-a',
      })]);
    });

    it('drops the obligation and reports the error when the computer refuses the checkout', async () => {
      const invoke = vi.fn(async () => ({ ok: false, error: { kind: 'not-a-git-repo', message: 'not a repo' } }));
      await expect(precreate(invoke, 'feature/x')).resolves.toEqual({
        ok: false, error: { kind: 'not-a-git-repo', message: 'not a repo' },
      });
      expect(ledgerRecords).toEqual([]);
    });

    afterEach(() => __testing.setCreateResultParser(null));

    describe.each([
      ['a released Desktop', parseReleasedRemoteWorktreeCreateResult, 'unknown'],
      ['this Desktop', parseRemoteWorktreeCreateResult, 'preserved'],
    ] as const)('%s', (_client, parse, lastFailureKind) => {
      it.each(RECOVERABLE_HOST_REPLIES)('keeps the reservation after %s that kept a receipt', async (_case, reply) => {
        __testing.setCreateResultParser(parse);
        const outcome = precreate(vi.fn(async () => reply));
        if (lastFailureKind === 'unknown') await expect(outcome).rejects.toMatchObject({ failureKind: 'unknown' });
        else await expect(outcome).resolves.toEqual({ ok: false, error: reply.error });
        expect(ledgerRecords).toEqual([expect.objectContaining({
          sessionId: SESSION_ID, recoveryKey: RECOVERY_KEY, phase: 'reserved', lastFailureKind,
        })]);
      });
    });

    it('keeps the obligation for a cancel by recovery key when the computer kept a recoverable receipt', async () => {
      const failed = vi.fn(async () => RECOVERABLE_HOST_REPLIES[0][1]);
      await expect(precreate(failed)).resolves.toEqual({
        ok: false, error: { kind: 'unknown', message: 'checkout failed' },
      });
      expect(ledgerRecords).toEqual([expect.objectContaining({
        sessionId: SESSION_ID, recoveryKey: RECOVERY_KEY, phase: 'reserved', lastFailureKind: 'preserved',
      })]);

      const retried = vi.fn(async (channel: string, [request]: unknown[]) => {
        if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] Session 不存在');
        if (channel === 'worktree:discard-precreated') return { discarded: true, branchDeleted: true };
        if (channel === 'worktree:create') {
          return { ok: true, meta: { ...(request as object), path: WORKTREE_PATH, branch: 'cindy/quiet-otter',
            createdAt: '2026-11-25T00:00:00.000Z' } };
        }
        throw new Error(`unexpected ${channel}`);
      });
      await expect(precreate(retried)).resolves.toMatchObject({ ok: true, path: WORKTREE_PATH });
      expect(retried).toHaveBeenCalledWith('worktree:discard-precreated', [{ sessionId: SESSION_ID, recoveryKey: RECOVERY_KEY }]);
      expect(ledgerRecords).toEqual([expect.objectContaining({ path: WORKTREE_PATH, phase: 'precreated' })]);
    });
  });

  it('returns immediately when create adopts the preset id', async () => {
    const invoke = vi.fn(async () => {
      await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([
        expect.objectContaining({
          deviceId: DEVICE_ID,
          sessionId: SESSION_ID,
          path: WORKTREE_PATH,
          recoveryKey: RECOVERY_KEY,
        }),
      ]);
      return { sessionId: SESSION_ID };
    });

    await expect(callWith(invoke)).resolves.toBe(SESSION_ID);
    expect(invoke).toHaveBeenCalledTimes(1);
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
  });

  it('stops after an owner switch without probing, discarding, or removing the old ledger', async () => {
    let currentOwner = 'owner-a';
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'maker:create-session') {
        currentOwner = 'owner-b';
        return { sessionId: SESSION_ID };
      }
      throw new Error(`unexpected ${channel}`);
    });

    const failure = await callWith(invoke, {
      dataOwnerId: 'owner-a',
      isCurrent: () => currentOwner === 'owner-a',
    }).catch((error: unknown) => error);

    expect(isRemotePrecreatedWorktreeOwnerChangedError(failure)).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(ledgerRecords).toEqual([
      expect.objectContaining({
        dataOwnerId: 'owner-a',
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
      }),
    ]);
  });

  it('recovers a successful create whose response was lost', async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'maker:create-session') throw new Error('[DEVICE_LINK_TIMEOUT] timed out');
      if (channel === 'local-db:sessions:get') return { id: SESSION_ID };
      throw new Error(`unexpected ${channel}`);
    });

    await expect(callWith(invoke)).resolves.toBe(SESSION_ID);
    expect(invoke).not.toHaveBeenCalledWith('worktree:discard-precreated', expect.anything());
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
  });

  it('retains the obligation after createSession starts even when the error looks deterministic', async () => {
    const createError = new Error('[INVALID_PARAMS] bad create');
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'maker:create-session') throw createError;
      if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] Session 不存在');
      if (channel === 'worktree:discard-precreated') return { discarded: true };
      throw new Error(`unexpected ${channel}`);
    });

    const failure = await callWith(invoke).catch((error: unknown) => error);
    expect(isRemotePrecreatedWorktreeCleanupPendingError(failure)).toBe(true);
    expect(invoke).not.toHaveBeenCalledWith('worktree:discard-precreated', expect.anything());
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([
      expect.objectContaining({
        sessionId: SESSION_ID,
        phase: 'session-create-started',
      }),
    ]);
  });

  it('does not discard or probe twice after an exact NOT_FOUND once createSession started', async () => {
    let probes = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'maker:create-session') throw new Error('[DEVICE_LINK_TIMEOUT] timed out');
      if (channel === 'local-db:sessions:get') {
        probes += 1;
        if (probes === 1) throw new Error('[NOT_FOUND] Session 不存在');
        return { id: SESSION_ID };
      }
      if (channel === 'worktree:discard-precreated') {
        throw new Error('[PRECONDITION_FAILED] 会话已认领该 worktree');
      }
      throw new Error(`unexpected ${channel}`);
    });

    const failure = await callWith(invoke).catch((error: unknown) => error);
    expect(isRemotePrecreatedWorktreeCleanupPendingError(failure)).toBe(true);
    expect(probes).toBe(1);
    expect(invoke).not.toHaveBeenCalledWith('worktree:discard-precreated', expect.anything());
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([
      expect.objectContaining({ phase: 'session-create-started' }),
    ]);
  });

  it('retains the cleanup obligation when discard and ownership probes cannot settle it', async () => {
    const createError = new Error('[INVALID_PARAMS] bad create');
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'maker:create-session') throw createError;
      if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] Session 不存在');
      if (channel === 'worktree:discard-precreated') {
        throw new Error('[PRECONDITION_FAILED] worktree 已有改动');
      }
      throw new Error(`unexpected ${channel}`);
    });

    const failure = await callWith(invoke).catch((error: unknown) => error);
    expect(isRemotePrecreatedWorktreeCleanupPendingError(failure)).toBe(true);
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([
      expect.objectContaining({
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
      }),
    ]);
  });

  it('keeps the cleanup obligation fail-closed when the old desktop has no discard channel', async () => {
    const createError = new Error('[INVALID_PARAMS] bad create');
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'maker:create-session') throw createError;
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      if (channel === 'worktree:discard-precreated') {
        throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
      }
      throw new Error(`unexpected ${channel}`);
    });

    const failure = await callWith(invoke).catch((error: unknown) => error);
    expect(isRemotePrecreatedWorktreeCleanupPendingError(failure)).toBe(true);
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([
      expect.objectContaining({
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
      }),
    ]);
  });

  it.each([
    { label: 'deletes an untouched late session', messages: 0, deleted: true, missing: '', unsupported: false },
    ...['userSendAt', 'activeTurnStartedAt', 'pinnedAt'].map(missing => ({ label: `keeps a session missing ${missing}`, messages: 0, deleted: false, missing, unsupported: false })),
    { label: 'keeps a session on an old host', messages: 0, deleted: true, missing: '', unsupported: true },
    { label: 'keeps a late session that already has messages', messages: 1, deleted: false, missing: '', unsupported: false },
  ])('$label when a timed-out create arrives later', async ({ messages, deleted, missing, unsupported }) => {
    let created = false;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'maker:create-session') {
        created = true;
        throw new Error('[DEVICE_LINK_TIMEOUT] timed out');
      }
      if (channel === 'local-db:sessions:get') {
        if (invoke.mock.calls.filter(([c]) => c === channel).length === 1) {
          throw new Error('[NOT_FOUND] Session 不存在');
        }
        return {
          id: SESSION_ID,
          status: 'active',
          ...(missing === 'userSendAt' ? {} : { userSendAt: null }),
          ...(missing === 'activeTurnStartedAt' ? {} : { activeTurnStartedAt: null }),
          ...(missing === 'pinnedAt' ? {} : { pinnedAt: null }),
          _count: { messages },
        };
      }
      if (channel === 'local-db:sessions:discard-unused') {
        if (unsupported) throw new Error('[NOT_FOUND] Unknown channel');
        return { id: SESSION_ID, status: 'deleted' };
      }
      throw new Error(`unexpected ${channel}`);
    });

    const failure = await callWith(invoke).catch((error: unknown) => error);
    expect(created).toBe(true);
    expect(isRemotePrecreatedWorktreeCleanupPendingError(failure)).toBe(true);

    await expect(
      recoverPendingRemotePrecreatedWorktrees({ deviceId: DEVICE_ID, invoke }),
    ).resolves.toEqual({ attempted: 1, recovered: 1, retained: 0, storageReadable: true });
    const deleteCalls = invoke.mock.calls.filter(([c]) => c === 'local-db:sessions:discard-unused');
    expect(deleteCalls).toEqual(
      deleted ? [['local-db:sessions:discard-unused', [SESSION_ID]]] : [],
    );
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
  });

  it('recovers a retained obligation before another worktree is created', async () => {
    await registerPendingRemotePrecreatedWorktree({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      path: WORKTREE_PATH,
      createdAt: Date.now(),
      phase: 'precreated',
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      if (channel === 'worktree:discard-precreated') return { discarded: true };
      throw new Error(`unexpected ${channel}`);
    });

    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        invoke,
      }),
    ).resolves.toEqual({
      attempted: 1,
      recovered: 1,
      retained: 0,
      storageReadable: true,
    });
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
  });

  it('recovers a pre-response reservation by recovery key after restart', async () => {
    await registerPendingRemotePrecreatedWorktree({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      recoveryKey: RECOVERY_KEY,
      createdAt: Date.now(),
      phase: 'reserved',
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      if (channel === 'worktree:discard-precreated') return { discarded: true };
      throw new Error(`unexpected ${channel}`);
    });

    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        invoke,
      }),
    ).resolves.toMatchObject({
      attempted: 1,
      recovered: 1,
      retained: 0,
      storageReadable: true,
    });
    expect(invoke).toHaveBeenCalledWith('worktree:discard-precreated', [{
      sessionId: SESSION_ID,
      recoveryKey: RECOVERY_KEY,
    }]);
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
  });

  it('prefers the recovery key when a record also has a legacy path', async () => {
    await registerPendingRemotePrecreatedWorktree({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      path: WORKTREE_PATH,
      recoveryKey: RECOVERY_KEY,
      createdAt: Date.now(),
      phase: 'precreated',
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      if (channel === 'worktree:discard-precreated') return { discarded: true };
      throw new Error(`unexpected ${channel}`);
    });

    await expect(recoverPendingRemotePrecreatedWorktrees({
      deviceId: DEVICE_ID,
      invoke,
    })).resolves.toMatchObject({ recovered: 1, retained: 0 });
    expect(invoke).toHaveBeenCalledWith('worktree:discard-precreated', [{
      sessionId: SESSION_ID,
      recoveryKey: RECOVERY_KEY,
    }]);
  });

  it.each([null, {}, { id: 'wrong-session' }])(
    'retains without discard when ownership returns %j',
    async (ownershipResult) => {
      await registerPendingRemotePrecreatedWorktree({
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        recoveryKey: RECOVERY_KEY,
        createdAt: Date.now(),
        phase: 'reserved',
      });
      const invoke = vi.fn(async (channel: string) => {
        if (channel === 'local-db:sessions:get') return ownershipResult;
        if (channel === 'worktree:discard-precreated') return { discarded: true };
        throw new Error(`unexpected ${channel}`);
      });

      await expect(recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        invoke,
      })).resolves.toMatchObject({ recovered: 0, retained: 1 });
      expect(invoke).not.toHaveBeenCalledWith(
        'worktree:discard-precreated',
        expect.anything(),
      );
    },
  );

  it('does not treat incidental nested NOT_FOUND text as proof of absence', async () => {
    await registerPendingRemotePrecreatedWorktree({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      recoveryKey: RECOVERY_KEY,
      createdAt: Date.now(),
      phase: 'reserved',
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        throw new Error('transport failed: Error: [NOT_FOUND] incidental text');
      }
      if (channel === 'worktree:discard-precreated') return { discarded: true };
      throw new Error(`unexpected ${channel}`);
    });

    await expect(recoverPendingRemotePrecreatedWorktrees({
      deviceId: DEVICE_ID,
      invoke,
    })).resolves.toMatchObject({ recovered: 0, retained: 1 });
    expect(invoke).not.toHaveBeenCalledWith(
      'worktree:discard-precreated',
      expect.anything(),
    );
  });

  it.each([
    null,
    {},
    { discarded: false },
    { discarded: true, error: { code: 'FAILED' } },
  ])('retains when discard returns malformed acknowledgement %j', async (ack) => {
    await registerPendingRemotePrecreatedWorktree({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      recoveryKey: RECOVERY_KEY,
      createdAt: Date.now(),
      phase: 'precreated',
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      if (channel === 'worktree:discard-precreated') return ack;
      throw new Error(`unexpected ${channel}`);
    });

    await expect(recoverPendingRemotePrecreatedWorktrees({
      deviceId: DEVICE_ID,
      invoke,
    })).resolves.toMatchObject({ recovered: 0, retained: 1 });
  });

  it.each([
    { phase: 'session-create-started' as const },
    {},
  ])('never discards a started or legacy phase record %#', async (phasePatch) => {
    ledgerRecords = [{
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      recoveryKey: RECOVERY_KEY,
      createdAt: Date.now(),
      ...phasePatch,
    } as PendingRemotePrecreatedWorktree];
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      if (channel === 'worktree:discard-precreated') return { discarded: true };
      throw new Error(`unexpected ${channel}`);
    });

    await expect(recoverPendingRemotePrecreatedWorktrees({
      deviceId: DEVICE_ID,
      invoke,
    })).resolves.toMatchObject({ recovered: 0, retained: 1 });
    expect(invoke).not.toHaveBeenCalledWith(
      'worktree:discard-precreated',
      expect.anything(),
    );
  });

  it('keeps the obligation when next-send recovery is still offline', async () => {
    await registerPendingRemotePrecreatedWorktree({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      path: WORKTREE_PATH,
      createdAt: Date.now(),
      phase: 'precreated',
    });
    const invoke = vi.fn(async () => {
      throw new Error('[DEVICE_LINK_TIMEOUT] timed out');
    });

    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        invoke,
      }),
    ).resolves.toEqual({
      attempted: 1,
      recovered: 0,
      retained: 1,
      storageReadable: true,
      failureKind: 'offline',
    });
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toHaveLength(1);
  });

  it('keeps the obligation when next-send recovery reaches an old desktop', async () => {
    await registerPendingRemotePrecreatedWorktree({
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      path: WORKTREE_PATH,
      createdAt: Date.now(),
      phase: 'precreated',
    });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      if (channel === 'worktree:discard-precreated') {
        throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
      }
      throw new Error(`unexpected ${channel}`);
    });

    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        invoke,
      }),
    ).resolves.toEqual({
      attempted: 1,
      recovered: 0,
      retained: 1,
      storageReadable: true,
      failureKind: 'unsupported',
    });
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toHaveLength(1);
  });

  it('does not recover another owner’s obligation after an account switch', async () => {
    ledgerRecords = [{
      dataOwnerId: 'owner-a',
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      path: WORKTREE_PATH,
      createdAt: Date.now(),
      phase: 'precreated',
    }];
    const invoke = vi.fn();

    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        dataOwnerId: 'owner-b',
        invoke,
      }),
    ).resolves.toEqual({
      attempted: 0,
      recovered: 0,
      retained: 0,
      storageReadable: true,
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(ledgerRecords).toHaveLength(1);
  });

  it('stops in-flight recovery after an owner switch and preserves the old ledger', async () => {
    ledgerRecords = [{
      dataOwnerId: 'owner-a',
      deviceId: DEVICE_ID,
      sessionId: SESSION_ID,
      path: WORKTREE_PATH,
      createdAt: Date.now(),
      phase: 'precreated',
    }];
    let currentOwner = 'owner-a';
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        currentOwner = 'owner-b';
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      throw new Error(`unexpected ${channel}`);
    });

    const failure = await recoverPendingRemotePrecreatedWorktrees({
      deviceId: DEVICE_ID,
      dataOwnerId: 'owner-a',
      invoke,
      isCurrent: () => currentOwner === 'owner-a',
    }).catch((error: unknown) => error);

    expect(isRemotePrecreatedWorktreeOwnerChangedError(failure)).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(ledgerRecords).toHaveLength(1);
  });

  it('migrates a path-only legacy record under an explicit owner binding', async () => {
    localStorage.setItem(__testing.storageKey, JSON.stringify({
      version: 1,
      records: [{
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
        phase: 'precreated',
      }],
    }));

    await expect(
      registerPendingRemotePrecreatedWorktree({
        dataOwnerId: 'owner-b',
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
        phase: 'precreated',
      }),
    ).resolves.toBe(true);
    expect(localStorage.getItem(__testing.storageKey)).toBeNull();
    expect(localStorage.getItem(__testing.storageOwnerKey)).toBeNull();
    expect(ledgerRecords).toEqual([
      expect.objectContaining({ dataOwnerId: 'owner-b' }),
    ]);
  });

  it('does not let another owner claim a legacy key already bound to the first owner', async () => {
    localStorage.setItem(__testing.storageKey, JSON.stringify({
      version: 1,
      records: [{
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
        phase: 'precreated',
      }],
    }));
    localStorage.setItem(__testing.storageOwnerKey, 'owner-a');

    await expect(
      registerPendingRemotePrecreatedWorktree({
        dataOwnerId: 'owner-b',
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
        phase: 'precreated',
      }),
    ).resolves.toBe(false);
    expect(localStorage.getItem(__testing.storageKey)).not.toBeNull();
    expect(localStorage.getItem(__testing.storageOwnerKey)).toBe('owner-a');
    expect(ledgerRecords).toEqual([]);
  });

  it('uses the Main memory mirror when its persistent write fails', async () => {
    ledgerWritable = false;
    await expect(
      registerPendingRemotePrecreatedWorktree({
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
        phase: 'precreated',
      }),
    ).resolves.toBe(false);
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toHaveLength(1);
    ledgerWritable = true;

    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') return { id: SESSION_ID };
      throw new Error(`unexpected ${channel}`);
    });
    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        invoke,
      }),
    ).resolves.toMatchObject({ recovered: 1, retained: 0 });
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
  });

  it('does not overwrite an unknown legacy ledger when localStorage reads fail', async () => {
    localStorage.setItem(__testing.storageKey, JSON.stringify({
      version: 1,
      records: [{
        dataOwnerId: 'owner-a',
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
      }],
    }));
    const persisted = localStorage.getItem(__testing.storageKey);

    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(
      () => {
        throw new Error('read unavailable');
      },
    );
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();

    getItem.mockRestore();
    setItem.mockRestore();
    removeItem.mockRestore();
    expect(localStorage.getItem(__testing.storageKey)).toBe(persisted);
    await expect(listPendingRemotePrecreatedWorktrees('owner-a')).resolves.toHaveLength(1);
    expect(localStorage.getItem(__testing.storageKey)).toBeNull();
  });

  it('fails closed before recovery when the persisted ledger cannot be read', async () => {
    localStorage.setItem(__testing.storageKey, JSON.stringify({
      version: 1,
      records: [{
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
      }],
    }));
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(
      () => {
        throw new Error('read unavailable');
      },
    );
    const invoke = vi.fn();

    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        invoke,
      }),
    ).resolves.toEqual({
      attempted: 0,
      recovered: 0,
      retained: 0,
      storageReadable: false,
    });
    expect(invoke).not.toHaveBeenCalled();
    getItem.mockRestore();
  });

  it.each([
    { version: 2, records: [] },
    {
      version: 1,
      records: [{
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
        phase: 'future-phase',
      }],
    },
    {
      version: 1,
      records: [
        {
          deviceId: DEVICE_ID,
          sessionId: SESSION_ID,
          path: WORKTREE_PATH,
          createdAt: Date.now(),
          phase: 'session-create-started',
        },
        {
          deviceId: DEVICE_ID,
          sessionId: SESSION_ID,
          path: WORKTREE_PATH,
          createdAt: Date.now(),
          phase: 'precreated',
        },
      ],
    },
    {
      version: 1,
      records: Array.from({ length: 33 }, (_, index) => ({
        deviceId: `device-${index}`,
        sessionId: `session-${index}`,
        path: `/repo/.cindy-worktrees/${index}`,
        createdAt: Date.now(),
        phase: 'precreated',
      })),
    },
  ])('preserves an unknown or malformed legacy ledger: %j', async (payload) => {
    const raw = JSON.stringify(payload);
    localStorage.setItem(__testing.storageKey, raw);
    const invoke = vi.fn();

    await expect(recoverPendingRemotePrecreatedWorktrees({
      deviceId: DEVICE_ID,
      invoke,
    })).resolves.toMatchObject({
      attempted: 0,
      storageReadable: false,
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(localStorage.getItem(__testing.storageKey)).toBe(raw);
  });

  it('preserves malformed persisted JSON and fails closed before another worktree', async () => {
    localStorage.setItem(__testing.storageKey, '{{{');
    const invoke = vi.fn();

    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        invoke,
      }),
    ).resolves.toEqual({
      attempted: 0,
      recovered: 0,
      retained: 0,
      storageReadable: false,
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(localStorage.getItem(__testing.storageKey)).toBe('{{{');

    await expect(
      registerPendingRemotePrecreatedWorktree({
        deviceId: DEVICE_ID,
        sessionId: SESSION_ID,
        path: WORKTREE_PATH,
        createdAt: Date.now(),
        phase: 'precreated',
      }),
    ).resolves.toBe(false);
    expect(localStorage.getItem(__testing.storageKey)).toBe('{{{');
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
  });

  it('classifies deterministic remote refusals, persists diagnostics on retained records, and selects specific messages', async () => {
    await registerPendingRemotePrecreatedWorktree({
      dataOwnerId: 'owner-1',
      deviceId: DEVICE_ID,
      deviceName: 'MacBook Pro',
      sessionId: SESSION_ID,
      recoveryKey: RECOVERY_KEY,
      createdAt: Date.now(),
      phase: 'reserved',
    });

    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') {
        throw new Error('[NOT_FOUND] Session 不存在');
      }
      if (channel === 'worktree:discard-precreated') {
        throw new Error(`[PRECONDITION_FAILED] ${formatPrecreatedWorktreePreservedMessage('dirty')}`);
      }
      throw new Error(`unexpected ${channel}`);
    });

    const failure = await precreateRemoteDraftWorktree({
      deviceId: DEVICE_ID,
      deviceName: 'MacBook Pro',
      sessionId: 'session-next',
      dataOwnerId: 'owner-1',
      baseRepo: '/repo',
      name: '',
      sourceBranch: '',
      resolveName: async () => 'quiet-otter',
      makeRecoveryKey: () => 'next-recovery-key-123456',
      invoke,
      isCurrent: () => true,
      progress: { start: vi.fn(), named: vi.fn(), end: vi.fn() },
    }).catch((err: unknown) => err);

    expect(isRemotePrecreatedWorktreeCleanupPendingError(failure)).toBe(true);
    if (!isRemotePrecreatedWorktreeCleanupPendingError(failure)) throw new Error('expected cleanup pending error');
    expect(failure.failureKind).toBe('preserved');
    expect(failure.preserveReason).toBe('dirty');
    expect(getRemoteWorktreeCleanupPendingMessage(failure, (key) => key)).toBe(
      'ccAgent.draft.remoteWorktreeCleanup.preservedDirty',
    );
    expect(ledgerRecords[0]).toMatchObject({
      deviceName: 'MacBook Pro',
      lastFailureKind: 'preserved',
      lastFailureReason: 'dirty',
    });

    expect(classifyRemoteWorktreeDiscardFailure(new Error('[PRECONDITION_FAILED] worktree 已有改动、保留标记或仍被使用'))).toEqual({
      kind: 'preserved',
    });
    expect(classifyRemoteWorktreeDiscardFailure(new Error(`[PRECONDITION_FAILED] ${formatPrecreatedWorktreePreservedMessage('in-progress')}`))).toEqual({
      kind: 'in-progress',
      preserveReason: 'in-progress',
    });
    expect(classifyRemoteWorktreeDiscardFailure(new Error('[PERMISSION_DENIED] mismatch'))).toEqual({
      kind: 'mismatch',
    });
    expect(getRemoteWorktreeCleanupPendingMessage({ failureKind: 'preserved' }, (key) => key)).toBe(
      'ccAgent.draft.remoteWorktreeCleanup.preserved',
    );
    expect(getRemoteWorktreeCleanupPendingMessage({ failureKind: 'in-progress', preserveReason: 'in-progress' }, (key) => key)).toBe(
      'ccAgent.draft.remoteWorktreeCleanup.inProgress',
    );
    expect(getRemoteWorktreeCleanupPendingMessage({ failureKind: 'mismatch' }, (key) => key)).toBe(
      'ccAgent.draft.remoteWorktreeCleanup.mismatch',
    );

    const retryInvoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] Session 不存在');
      if (channel === 'worktree:discard-precreated') return { discarded: true };
      throw new Error(`unexpected ${channel}`);
    });
    await expect(
      recoverSinglePendingRemotePrecreatedWorktree({
        record: ledgerRecords[0],
        invoke: retryInvoke,
      }),
    ).resolves.toEqual({ recovered: true });
    await expect(listPendingRemotePrecreatedWorktrees()).resolves.toEqual([]);
  });

  it('skips active in-progress creations during recovery and releases the marker after takeover, failure, or restart', async () => {
    const firstKey = 'recovery-first-0001';
    const secondKey = 'recovery-second-0002';
    const firstPath = '/remote/repo/.cindy-worktrees/first';
    const secondPath = '/remote/repo/.cindy-worktrees/second';
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const discardedIds: string[] = [];

    const makeInvoke = () =>
      vi.fn(async (channel: string, [arg]: unknown[]) => {
        if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] Session 不存在');
        if (channel === 'worktree:discard-precreated') {
          discardedIds.push((arg as { sessionId: string }).sessionId);
          return { discarded: true, branchDeleted: true };
        }
        if (channel === 'worktree:create') {
          const req = arg as { sessionId: string; baseRepo: string; name: string; sourceBranch: string; recoveryKey: string };
          if (req.sessionId === 'session-first') {
            firstStarted.resolve();
            await releaseFirst.promise;
          }
          return {
            ok: true,
            meta: {
              ...req,
              path: req.sessionId === 'session-first' ? firstPath : secondPath,
              branch: `cindy/${req.name}`,
              createdAt: '2026-12-26T00:00:00.000Z',
            },
          };
        }
        if (channel === 'maker:create-session') {
          return { sessionId: (arg as { id: string }).id };
        }
        throw new Error(`unexpected ${channel}`);
      });

    const firstInvoke = makeInvoke();
    const firstPromise = precreateRemoteDraftWorktree({
      deviceId: DEVICE_ID,
      sessionId: 'session-first',
      dataOwnerId: 'owner-1',
      baseRepo: '/remote/repo',
      name: 'first',
      sourceBranch: 'main',
      resolveName: async (name) => name,
      makeRecoveryKey: () => firstKey,
      invoke: firstInvoke,
      isCurrent: () => true,
      progress: { start: vi.fn(), named: vi.fn(), end: vi.fn() },
    });
    await firstStarted.promise;

    const singleInvoke = makeInvoke();
    await expect(
      recoverSinglePendingRemotePrecreatedWorktree({
        record: ledgerRecords.find((record) => record.sessionId === 'session-first')!,
        invoke: singleInvoke,
      }),
    ).resolves.toEqual({
      recovered: false,
      failureKind: 'in-progress',
      preserveReason: 'in-progress',
    });
    expect(singleInvoke).not.toHaveBeenCalled();

    const secondInvoke = makeInvoke();
    await expect(
      precreateRemoteDraftWorktree({
        deviceId: DEVICE_ID,
        sessionId: 'session-second',
        dataOwnerId: 'owner-1',
        baseRepo: '/remote/repo',
        name: 'second',
        sourceBranch: 'main',
        resolveName: async (name) => name,
        makeRecoveryKey: () => secondKey,
        invoke: secondInvoke,
        isCurrent: () => true,
        progress: { start: vi.fn(), named: vi.fn(), end: vi.fn() },
      }),
    ).resolves.toMatchObject({ ok: true, path: secondPath, recoveryKey: secondKey });
    expect(discardedIds).toEqual([]);

    releaseFirst.resolve();
    const firstResult = await firstPromise;
    expect(firstResult).toMatchObject({ ok: true, path: firstPath, recoveryKey: firstKey });

    const midRecovery = await recoverPendingRemotePrecreatedWorktrees({
      deviceId: DEVICE_ID,
      dataOwnerId: 'owner-1',
      invoke: makeInvoke(),
    });
    expect(midRecovery).toMatchObject({ attempted: 0, recovered: 0, retained: 0, storageReadable: true });
    expect(discardedIds).toEqual([]);

    await expect(
      createRemoteSessionWithPrecreatedWorktree({
        deviceId: DEVICE_ID,
        sessionId: 'session-first',
        dataOwnerId: 'owner-1',
        path: firstPath,
        recoveryKey: firstKey,
        createArgs: { id: 'session-first' },
        invoke: makeInvoke(),
      }),
    ).resolves.toBe('session-first');
    expect(ledgerRecords.some((record) => record.sessionId === 'session-first')).toBe(false);

    __testing.resetActiveWorktreeCreations();
    const afterRestart = await recoverPendingRemotePrecreatedWorktrees({
      deviceId: DEVICE_ID,
      dataOwnerId: 'owner-1',
      invoke: makeInvoke(),
    });
    expect(afterRestart).toMatchObject({ attempted: 1, recovered: 1, retained: 0, storageReadable: true });
    expect(discardedIds).toEqual(['session-second']);
    await expect(listPendingRemotePrecreatedWorktrees('owner-1')).resolves.toEqual([]);
  });

  it('releases the in-progress marker when precreate fails so subsequent recovery can clean up', async () => {
    const failedInvoke = vi.fn(async (channel: string) => {
      if (channel === 'worktree:create') throw new Error('[DEVICE_LINK_TIMEOUT] timed out');
      throw new Error(`unexpected ${channel}`);
    });
    await expect(
      precreateRemoteDraftWorktree({
        deviceId: DEVICE_ID,
        sessionId: 'session-failed',
        dataOwnerId: 'owner-1',
        baseRepo: '/remote/repo',
        name: 'failed',
        sourceBranch: 'main',
        resolveName: async (name) => name,
        makeRecoveryKey: () => 'recovery-failed-0001',
        invoke: failedInvoke,
        isCurrent: () => true,
        progress: { start: vi.fn(), named: vi.fn(), end: vi.fn() },
      }),
    ).rejects.toMatchObject({ failureKind: 'offline' });

    const cleanupInvoke = vi.fn(async (channel: string) => {
      if (channel === 'local-db:sessions:get') throw new Error('[NOT_FOUND] Session 不存在');
      if (channel === 'worktree:discard-precreated') return { discarded: true, branchDeleted: true };
      throw new Error(`unexpected ${channel}`);
    });
    await expect(
      recoverPendingRemotePrecreatedWorktrees({
        deviceId: DEVICE_ID,
        dataOwnerId: 'owner-1',
        invoke: cleanupInvoke,
      }),
    ).resolves.toMatchObject({ attempted: 1, recovered: 1, retained: 0, storageReadable: true });
    expect(cleanupInvoke).toHaveBeenCalledWith('worktree:discard-precreated', [
      { sessionId: 'session-failed', recoveryKey: 'recovery-failed-0001' },
    ]);
    await expect(listPendingRemotePrecreatedWorktrees('owner-1')).resolves.toEqual([]);
  });
});

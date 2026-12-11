import { describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import { createRemoteSessionsCompleter, createRemoteSessionsPatcher, createRemoteSessionsSnoozeSetter, createRemoteSessionsStatusSetter, remoteSessionMutationFailure } from '../sessionStatusRemote.js';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '../../localDb/archiveBusyGuard.js';
import { createDeviceUnresponsiveError } from '../../device-link/responsivenessTracker.js';
import { admitTaskAction } from '../../maker-ipc/taskActionAuthorization.js';

const request = { deviceId: 'studio', sessionIds: ['s1', 's2', 's3'], status: 'active' as const };
const row = (id: string) => ({ ok: true as const, result: { id, status: 'active', title: 'remote title', workingDir: null } });
function setup(outcome: InvokeResultPayload | Error) {
  const invoke = vi.fn(async () => {
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  return { invoke, setStatus: createRemoteSessionsStatusSetter({ invoke, captureAccess: () => () => {} }) };
}

describe('remote session archive status', () => {
  it.each(['active', 'archived', 'deleted'] as const)('rechecks %s action at the final transport send', async status => {
    let current = true;
    const check = () => { if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); };
    const decision = await admitTaskAction(
      { server: 'cindy_helper', tool: status === 'active' ? 'unarchive_sessions' : status === 'deleted' ? 'delete_session' : 'archive_sessions', sessionId: 'caller', args: {} },
      { key: 'input', ownerInput: true, delegated: false, assertCurrent: async () => check(), assertCurrentSync: check },
    );
    if (!decision.ok || !decision.run) throw new Error('Expected admission');
    const send = vi.fn();
    const setStatus = createRemoteSessionsStatusSetter({
      captureAccess: () => () => {},
      invoke: async (_device, channel, args, options) => {
        if (channel === 'local-db:sessions:get') return { ok: true, result: { id: args[0] } };
        if (args[0] === 's2') current = false;
        options?.preSend?.();
        send(args[0]);
        return { ok: true, result: { id: args[0], status, title: 'private title' } };
      },
    });
    expect(await decision.run(() => setStatus({ ...request, status }))).toMatchObject({
      ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
      changed: [{ sessionId: 's1', status, title: null }],
      failedSessionId: 's2', remainingSessionIds: ['s3'],
    });
    expect(send.mock.calls).toEqual([['s1']]);
  });

  it('stops a batch when input authorization expires after the first receipt', async () => {
    let current = true;
    const decision = await admitTaskAction(
      { server: 'cindy_helper', tool: 'unarchive_sessions', sessionId: 'caller', args: {} },
      { key: 'input', ownerInput: true, delegated: false, assertCurrent: async () => {
        if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      } },
    );
    if (!decision.ok || !decision.run) throw new Error('Expected admission');
    const s = setup(row('s2'));
    s.invoke.mockImplementationOnce(async () => { current = false; return row('s1'); });
    expect(await decision.run(() => s.setStatus(request))).toMatchObject({
      ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
      changed: [{ sessionId: 's1', status: 'active' }],
      failedSessionId: 's2', remainingSessionIds: ['s3'],
    });
    expect(s.invoke).toHaveBeenCalledOnce();
  });

  it.each([true, undefined])('deletes the inspected remote task (promotion=%s)', async promoted => {
    const s = setup({ ok: true, result: { id: 's1', status: 'deleted' } });
    s.invoke.mockResolvedValueOnce({ ok: true, result: { id: 's1', sideChatPromoted: promoted } });
    expect(await s.setStatus({ ...request, sessionIds: ['s1'], status: 'deleted' })).toMatchObject({ ok: true });
    expect(s.invoke).toHaveBeenLastCalledWith('studio', 'local-db:sessions:patch-meta',
      ['s1', promoted ? { status: 'deleted', deleteTarget: 'task' } : { status: 'deleted' }],
      { preSend: expect.any(Function) });
  });

  it('uses only the existing patch-meta channel with the stripped id and status', async () => {
    const s = setup(row('s1'));
    expect(await s.setStatus({ ...request, sessionIds: ['s1'] })).toEqual({ ok: true, changed: [
      { sessionId: 's1', status: 'active', title: 'remote title', workingDir: null },
    ] });
    expect(s.invoke).toHaveBeenCalledExactlyOnceWith('studio', 'local-db:sessions:patch-meta', ['s1', { status: 'active' }], { preSend: expect.any(Function) });
  });

  it.each([
    ['DEVICE_OFFLINE', '', 'REMOTE_DEVICE_OFFLINE'],
    ['REMOTE_DISABLED', '', 'REMOTE_DISABLED'],
    ['ACCESS_REVOKED', '', 'REMOTE_ACCESS_REVOKED'],
    ['CHANNEL_NOT_ALLOWED', '', 'REMOTE_UNSUPPORTED'],
    ['VERSION_MISMATCH', '', 'REMOTE_UNSUPPORTED'],
    ['NOT_CONNECTED', '', 'REMOTE_UNAVAILABLE'],
    ['BACKPRESSURE', 'db worker RPC queue overloaded', 'REMOTE_RESULT_UNKNOWN'],
    ['IPC_ERROR', '[BACKPRESSURE] db worker RPC queue overloaded', 'REMOTE_RESULT_UNKNOWN'],
    ['IPC_ERROR', '[DEVICE_LINK_CONTROL_DISABLED] off', 'REMOTE_DISABLED'],
    ['IPC_ERROR', '[PRECONDITION_FAILED] 已删除的任务不能恢复或归档', 'PRECONDITION_FAILED'],
    ['IPC_ERROR', `[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`, 'PRECONDITION_FAILED'],
    ['IPC_ERROR', `Error invoking remote method 'local-db:sessions:patch-meta': Error: [PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`, 'PRECONDITION_FAILED'],
    ['IPC_ERROR', "[PRECONDITION_FAILED] Bot task lifecycle is managed by teammate recovery and history controls", 'PRECONDITION_FAILED'],
    ['IPC_ERROR', '[PRECONDITION_FAILED] Worktree is busy or its recovery record could not be saved', 'REMOTE_RESULT_UNKNOWN'],
    ['IPC_ERROR', '[NOT_FOUND] Session 不存在', 'NOT_FOUND'],
    ['IPC_ERROR', '[NOT_FOUND] Session does not exist', 'REMOTE_RESULT_UNKNOWN'],
    ['IPC_ERROR', '[INTERNAL] failure after write', 'REMOTE_RESULT_UNKNOWN'],
    ['INVOKE_TIMEOUT', '', 'REMOTE_RESULT_UNKNOWN'],
  ] as const)('classifies %s / %s without retry or local fallback', async (code, message, expected) => {
    const s = setup({ ok: false, error: { code, message } });
    expect(await s.setStatus(request)).toMatchObject({ ok: false, errorCode: expected, changed: [], failedSessionId: 's1', remainingSessionIds: ['s2', 's3'] });
    expect(s.invoke).toHaveBeenCalledOnce();
  });

  it('classifies bare PRECONDITION_FAILED busy archive refusals without returning REMOTE_RESULT_UNKNOWN', () => {
    expect(remoteSessionMutationFailure('PRECONDITION_FAILED', TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE)).toEqual({
      errorCode: 'PRECONDITION_FAILED',
      message: '目标任务仍在运行或准备运行，无法归档。',
    });
  });

  it('classifies the local responsiveness breaker rejection without sending another item', async () => {
    const s = setup(createDeviceUnresponsiveError('studio'));
    expect(await s.setStatus(request)).toMatchObject({
      ok: false, errorCode: 'REMOTE_UNAVAILABLE', changed: [],
      failedSessionId: 's1', remainingSessionIds: ['s2', 's3'],
    });
    expect(s.invoke).toHaveBeenCalledOnce();
  });

  it.each([false, true])('distinguishes local backpressure with inFlight=%s', async (inFlight) => {
    const s = setup(Object.assign(new DeviceLinkError('BACKPRESSURE', 'queue full'), { inFlight }));
    expect(await s.setStatus(request)).toMatchObject({
      ok: false, errorCode: inFlight ? 'REMOTE_RESULT_UNKNOWN' : 'REMOTE_UNAVAILABLE',
      changed: [], failedSessionId: 's1', remainingSessionIds: ['s2', 's3'],
    });
    expect(s.invoke).toHaveBeenCalledOnce();
  });

  it('keeps a timeout/disconnect after sending uncertain even when its code looks like a rejection', async () => {
    const s = setup(Object.assign(new DeviceLinkError('NOT_CONNECTED', ''), { inFlight: true }));
    expect(await s.setStatus(request)).toMatchObject({ errorCode: 'REMOTE_RESULT_UNKNOWN' });
    expect(s.invoke).toHaveBeenCalledOnce();
  });

  it('stops at the first failure, retains successful receipts, and never rolls them back', async () => {
    const s = setup({ ok: false, error: { code: 'DEVICE_OFFLINE', message: '' } });
    s.invoke.mockResolvedValueOnce(row('s1'));
    expect(await s.setStatus(request)).toMatchObject({ ok: false, errorCode: 'REMOTE_DEVICE_OFFLINE',
      changed: [{ sessionId: 's1', status: 'active' }], failedSessionId: 's2', remainingSessionIds: ['s3'],
    });
    expect(s.invoke).toHaveBeenCalledTimes(2);
  });

  it.each([null, {}, { id: 's1', status: 'archived' }, { id: 'other', status: 'active' }])('rejects an untrusted success receipt %j', async (result) => {
    const s = setup({ ok: true, result });
    expect(await s.setStatus(request)).toMatchObject({ errorCode: 'REMOTE_RESULT_UNKNOWN', changed: [] });
  });

  it('checks the same account snapshot before every send and after every receipt', async () => {
    let current = true;
    const check = vi.fn(() => { if (!current) throw new Error('owner changed'); });
    const captureAccess = vi.fn(() => check);
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[], options?: { preSend?: () => void }) => {
      options?.preSend?.();
      if (args[0] === 's2') current = false;
      return row(String(args[0]));
    });
    const setStatus = createRemoteSessionsStatusSetter({ invoke, captureAccess });
    const result = await setStatus(request);
    expect(result).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', failedSessionId: 's2', remainingSessionIds: ['s3'],
      changed: [{ sessionId: 's1', title: null, workingDir: null }],
    });
    expect(captureAccess).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toContain('remote title');
  });

  it('does not send while the account boundary is unavailable', async () => {
    const invoke = vi.fn();
    const setStatus = createRemoteSessionsStatusSetter({ invoke, captureAccess: () => { throw new Error('switching'); } });
    expect(await setStatus(request)).toMatchObject({ errorCode: 'HOST_NOT_READY', changed: [] });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('remote task snooze', () => {
  const until = '2026-12-01T01:00:00.000Z';
  it('patches only snoozedUntil and treats a mismatched receipt as unknown', async () => {
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]) => ({
      ok: true as const,
      result: { id: args[0], status: 'active', title: 't', workingDir: null, snoozedUntil: args[0] === 's1' ? until : null },
    }));
    const snooze = createRemoteSessionsSnoozeSetter({ invoke, captureAccess: () => () => {} });
    expect(await snooze({ deviceId: 'studio', sessionIds: ['s1', 's2', 's3'], snoozedUntil: until })).toMatchObject({
      ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN',
      changed: [{ sessionId: 's1', snoozedUntil: until, title: 't' }],
      failedSessionId: 's2', remainingSessionIds: ['s3'],
    });
    expect(invoke.mock.calls.map((call) => call.slice(1, 3))).toEqual([
      ['local-db:sessions:patch-meta', ['s1', { snoozedUntil: until }]],
      ['local-db:sessions:patch-meta', ['s2', { snoozedUntil: until }]],
    ]);
  });
});

it('preserves a remote pin and reports a missing mutation receipt', async () => {
  const pinnedAt = '2026-11-24T00:00:00.000Z';
  const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]) => ({
    ok: true as const,
    result: { id: args[0], pinnedAt: args[0] === 's1' ? pinnedAt : null, status: 'active' },
  }));
  const patch = createRemoteSessionsPatcher({ invoke, captureAccess: () => () => {} });
  expect(await patch('studio', ['s1', 's2', 's3'], { pinnedAt })).toMatchObject({
    ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', changed: [{ sessionId: 's1' }],
    failedSessionId: 's2', remainingSessionIds: ['s3'],
  });
  expect(invoke.mock.calls.map(([, channel, args]) => [channel, args])).toEqual([
    ['local-db:sessions:get', ['s1']], ['local-db:sessions:get', ['s2']],
    ['local-db:sessions:patch-meta', ['s2', { pinnedAt }]],
  ]);
});

it.each(['exact', 'foreign', 'owner changed'] as const)('handles an uncertain delete with %s evidence', async outcome => {
  let current = true;
  const invoke = vi.fn(async (_device: string, channel: string, _args: unknown[]) => {
    if (channel === 'local-db:sessions:get') return row('s1');
    if (channel === 'local-db:sessions:patch-meta') {
      throw Object.assign(new DeviceLinkError('INVOKE_TIMEOUT', 'lost reply'), { inFlight: true });
    }
    if (outcome === 'owner changed') current = false;
    return { ok: true as const, result: { id: outcome === 'foreign' ? 's2' : 's1', status: 'deleted' } };
  });
  const setStatus = createRemoteSessionsStatusSetter({ invoke, captureAccess: () => () => {
    if (!current) throw new Error('Account changed');
  } });
  const answer = await setStatus({ ...request, sessionIds: ['s1'], status: 'deleted' });
  if (outcome === 'exact') expect(answer).toMatchObject({ ok: true, changed: [{ sessionId: 's1', status: 'deleted' }] });
  else expect(answer).toMatchObject({ ok: false, errorCode: 'REMOTE_RESULT_UNKNOWN', changed: [] });
  expect(invoke.mock.calls).toEqual([
    ['studio', 'local-db:sessions:get', ['s1'], { preSend: expect.any(Function) }],
    ['studio', 'local-db:sessions:patch-meta', ['s1', { status: 'deleted' }], { preSend: expect.any(Function) }],
    ['studio', 'local-db:sessions:delete-status:v1', ['s1'], { preSend: expect.any(Function) }],
  ]);
});

it.each(['', '[PRECONDITION_FAILED] '])('reports a pending follow-up close as a definite refusal (%j)', async prefix => {
  const reason = 'Finish closing the follow-up before deleting it.';
  const s = setup({ ok: false, error: { code: 'IPC_ERROR', message: prefix + reason } });
  s.invoke.mockResolvedValueOnce({ ok: true, result: { id: 's1', sideChatPromoted: true } });
  expect(await s.setStatus({ ...request, sessionIds: ['s1'], status: 'deleted' })).toMatchObject({
    ok: false, errorCode: 'PRECONDITION_FAILED', message: reason, changed: [],
  });
  expect(s.invoke).toHaveBeenCalledTimes(2);
});

describe('createRemoteSessionsCompleter', () => {
  it('marks pinned and followed tasks handled in place (including Orca worker schedule) and archives ordinary tasks', async () => {
    const handledAt = '2026-12-11T04:00:00.000Z';
    const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:get') {
        const id = args[0] as string;
        if (id === 'pinned-1') {
          return {
            ok: true as const,
            result: {
              id,
              title: 'Pinned task',
              workingDir: '/repo',
              status: 'active',
              pinnedAt: '2026-12-10T00:00:00.000Z',
              lastActivityAt: '2026-12-11T03:00:00.000Z',
              inboxHandledAt: null,
            },
          };
        }
        if (id === 'lead-followed') {
          return {
            ok: true as const,
            result: {
              id,
              title: 'Orca Lead',
              workingDir: '/repo',
              status: 'active',
              pinnedAt: null,
              orcaRole: 'lead',
              lastActivityAt: '2026-12-11T03:30:00.000Z',
              inboxHandledAt: null,
            },
          };
        }
        if (id === 'ordinary-1') {
          return {
            ok: true as const,
            result: {
              id,
              title: 'Ordinary',
              workingDir: '/repo',
              status: 'active',
              pinnedAt: null,
              lastActivityAt: '2026-12-11T03:40:00.000Z',
              inboxHandledAt: null,
            },
          };
        }
        if (id === 'archived-1') {
          return {
            ok: true as const,
            result: { id, title: 'Old', workingDir: null, status: 'archived', pinnedAt: null, inboxHandledAt: null },
          };
        }
      }
      if (channel === 'maker:schedule:list') {
        return { ok: true as const, result: [{ status: 'active', targetSessionId: 'worker-local-1' }] };
      }
      if (channel === 'local-db:orca-workflows:list-workers-by-lead') {
        return { ok: true as const, result: [{ sessionId: 'worker-local-1', executionDevice: null }] };
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') {
        return {
          ok: true as const,
          result: {
            runs: [{ runId: 'run-unread-1', sessionId: 'pinned-1', readAt: null, status: 'success' }],
          },
        };
      }
      if (channel === 'maker:schedule:mark-run-read') {
        return { ok: true as const, result: null };
      }
      if (channel === 'local-db:sessions:patch-meta') {
        const [id, patch] = args as [string, Record<string, unknown>];
        if ('inboxHandled' in patch) {
          return { ok: true as const, result: { id, title: id, workingDir: '/repo', status: 'active', inboxHandledAt: handledAt } };
        }
        return { ok: true as const, result: { id, title: id, workingDir: '/repo', status: 'archived' } };
      }
      return { ok: false as const, error: { code: 'IPC_ERROR' as const, message: channel } };
    });

    const complete = createRemoteSessionsCompleter({ invoke, captureAccess: () => () => {} });
    const res = await complete('studio', ['pinned-1', 'lead-followed', 'ordinary-1', 'archived-1']);
    expect(res).toEqual({
      ok: true,
      changed: [
        { sessionId: 'pinned-1', title: 'pinned-1', workingDir: '/repo', mode: 'handled', inboxHandledAt: handledAt },
        { sessionId: 'lead-followed', title: 'lead-followed', workingDir: '/repo', mode: 'handled', inboxHandledAt: handledAt },
        { sessionId: 'ordinary-1', title: 'ordinary-1', workingDir: '/repo', mode: 'archived' },
        { sessionId: 'archived-1', title: 'Old', workingDir: null, mode: 'archived' },
      ],
    });
    expect(invoke.mock.calls.filter(([, ch]) => ch === 'maker:schedule:list')).toHaveLength(1);
    expect(invoke.mock.calls.filter(([, ch]) => ch === 'maker:schedule:list-sidebar-index-runs')).toHaveLength(1);
    expect(invoke.mock.calls.filter(([, ch]) => ch === 'maker:schedule:mark-run-read')).toEqual([
      ['studio', 'maker:schedule:mark-run-read', ['run-unread-1'], { preSend: expect.any(Function) }],
    ]);
  });

  it('returns REMOTE_UNSUPPORTED on older remote hosts missing inboxHandledAt and classifies CAS conflict as PRECONDITION_FAILED', async () => {
    const invokeOld = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:get') {
        return { ok: true as const, result: { id: args[0], status: 'active', pinnedAt: '2026-12-10T00:00:00.000Z' } };
      }
      return { ok: true as const, result: null };
    });
    const completeOld = createRemoteSessionsCompleter({ invoke: invokeOld, captureAccess: () => () => {} });
    expect(await completeOld('studio', ['pinned-old'])).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_UNSUPPORTED',
      failedSessionId: 'pinned-old',
    });

    const invokeCas = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:get') {
        return {
          ok: true as const,
          result: {
            id: args[0],
            status: 'active',
            pinnedAt: '2026-12-10T00:00:00.000Z',
            lastActivityAt: '2026-12-11T03:00:00.000Z',
            inboxHandledAt: null,
          },
        };
      }
      return {
        ok: false as const,
        error: { code: 'IPC_ERROR' as const, message: '[PRECONDITION_FAILED] Inbox activity changed before completion' },
      };
    });
    const completeCas = createRemoteSessionsCompleter({ invoke: invokeCas, captureAccess: () => () => {} });
    expect(await completeCas('studio', ['pinned-cas'])).toMatchObject({
      ok: false,
      errorCode: 'PRECONDITION_FAILED',
      failedSessionId: 'pinned-cas',
    });
  });
});

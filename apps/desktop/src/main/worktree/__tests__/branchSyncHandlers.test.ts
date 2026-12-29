import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createBranchSyncHandlers } from '../branchSyncHandlers';
import { GitExecError } from '../gitExec';
const calls = vi.hoisted(() => ({ status: vi.fn(), sync: vi.fn() }));
vi.mock('../branchSync', () => ({ readBranchSyncStatus: calls.status, syncBranch: calls.sync }));
const assertSender = vi.fn();
const remote = vi.fn();
const scope = vi.fn(() => 'owner:1:device-a');
const handlers = createBranchSyncHandlers({
  assertTrustedAppRendererEvent: assertSender,
  isDeviceLinkInvoke: remote,
  getCallerScope: scope,
});
const req = { baseRepo: path.resolve('/repo'), branch: 'main' };
beforeEach(() => {
  vi.resetAllMocks();
  remote.mockReturnValue(false);
  scope.mockReturnValue('owner:1:device-a');
});
afterEach(() => vi.useRealTimers());
it('rejects an untrusted frame before reading or mutating any repository', () => {
  assertSender.mockImplementation(() => {
    throw new Error('[PERMISSION_DENIED] Untrusted frame');
  });
  for (const handler of [handlers.status, handlers.sync])
    expect(() => handler({}, req)).toThrow('PERMISSION_DENIED');
  expect(calls.status).not.toHaveBeenCalled();
  expect(calls.sync).not.toHaveBeenCalled();
});
it.each([
  { baseRepo: 'relative', branch: 'main' },
  { ...req, branch: '--help' },
  { ...req, branch: 'main:other' },
  null,
])('rejects malformed payloads without side effects: %j', (body) => {
  expect(() => handlers.sync({}, body)).toThrow('INVALID_PARAMS');
  expect(calls.sync).not.toHaveBeenCalled();
});
it('accepts the authenticated device-link context without treating its synthetic event as a local frame', async () => {
  remote.mockReturnValue(true);
  calls.sync.mockResolvedValue({ updated: 2 });
  expect(await handlers.sync({}, req)).toEqual({ updated: 2 });
  expect(assertSender).not.toHaveBeenCalled();
  expect(calls.sync).toHaveBeenCalledWith(req);
});
it('shares overlapping previews within a caller scope and rechecks after an update', async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  calls.status.mockReturnValue(gate);
  calls.sync.mockResolvedValue({ updated: 1 });
  const first = handlers.status({}, req);
  const second = handlers.status({}, req);
  expect(calls.status).toHaveBeenCalledOnce();
  expect(assertSender).toHaveBeenCalledTimes(2);
  scope.mockReturnValue('owner:1:device-b');
  const other = handlers.status({}, req);
  expect(calls.status).toHaveBeenCalledTimes(2);
  await handlers.sync({}, req);
  const next = handlers.status({}, req);
  expect(calls.status).toHaveBeenCalledTimes(3);
  finish();
  await Promise.all([first, second, other, next]);
  await handlers.status({}, req);
  expect(calls.status).toHaveBeenCalledTimes(4);
});

it('returns a readable reason without leaking Git credentials or output', async () => {
  calls.sync.mockRejectedValue(
    new GitExecError({
      args: ['fetch'],
      exitCode: 128,
      stdout: '',
      stderr: 'Authentication failed for https://name:secret@example.com/repo',
    }),
  );
  await expect(handlers.sync({}, req)).rejects.toThrow('branch-sync:auth');
  await expect(handlers.sync({}, req)).rejects.not.toThrow('secret');
});

it('waits across multiple bounded replies without rerunning Git, scoped to owner, device and repository', async () => {
  vi.useFakeTimers();
  let finish!: (value: { updated: number }) => void;
  calls.sync.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const initial = handlers.sync({}, { ...req, waitForResult: true });
  await vi.advanceTimersByTimeAsync(10_000);
  const pending = await initial;
  expect(pending).toMatchObject({ pending: true });
  if (!('operationId' in pending)) throw new Error('expected continuation');
  const continuation = { ...req, waitForResult: true, operationId: pending.operationId };
  for (const other of ['owner:1:device-b', 'owner:2:device-a']) {
    scope.mockReturnValue(other);
    expect(() => handlers.sync({}, continuation)).toThrow('branch-sync:changed');
  }
  scope.mockReturnValue('owner:1:device-a');
  expect(() => handlers.sync({}, { ...continuation, branch: 'other' })).toThrow(
    'branch-sync:changed',
  );
  for (let i = 0; i < 10; i++) {
    const next = handlers.sync({}, continuation);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await next).toEqual(pending);
  }
  finish({ updated: 2 });
  expect(await handlers.sync({}, continuation)).toEqual({ updated: 2 });
  expect(calls.sync).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(() => handlers.sync({}, continuation)).toThrow('branch-sync:changed');
  expect(calls.sync).toHaveBeenCalledTimes(1);
});

it('retains a sanitized failure for continuations without unhandled rejections or a second fetch', async () => {
  vi.useFakeTimers();
  let fail!: (error: Error) => void;
  calls.sync.mockReturnValue(
    new Promise((_, reject) => {
      fail = reject;
    }),
  );
  const initial = handlers.sync({}, { ...req, waitForResult: true });
  await vi.advanceTimersByTimeAsync(10_000);
  const pending = await initial;
  if (!('operationId' in pending)) throw new Error('expected continuation');
  fail(
    new GitExecError({
      args: ['fetch'],
      exitCode: null,
      stdout: '',
      stderr: 'secret',
      timedOut: true,
    }),
  );
  await expect(
    handlers.sync({}, { ...req, waitForResult: true, operationId: pending.operationId }),
  ).rejects.toThrow('branch-sync:timeout');
  expect(calls.sync).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
});

it('does not let retained terminal results block new work or evict an active operation', async () => {
  vi.useFakeTimers();
  let finish!: (value: { updated: number }) => void;
  calls.sync.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const waiting = handlers.sync({}, { ...req, waitForResult: true });
  await vi.advanceTimersByTimeAsync(10_000);
  const pending = await waiting;
  if (!('operationId' in pending)) throw new Error('expected continuation');
  for (let i = 0; i < 65; i++) {
    if (i % 2) {
      calls.sync.mockRejectedValueOnce(new Error('failed'));
      await expect(handlers.sync({}, { ...req, waitForResult: true })).rejects.toThrow('branch-sync:git');
    } else {
      calls.sync.mockResolvedValueOnce({ updated: 1 });
      expect(await handlers.sync({}, { ...req, waitForResult: true })).toEqual({ updated: 1 });
    }
  }
  finish({ updated: 3 });
  expect(await handlers.sync({}, { ...req, waitForResult: true, operationId: pending.operationId })).toEqual({ updated: 3 });
  expect(calls.sync).toHaveBeenCalledTimes(66);
  expect(vi.getTimerCount()).toBe(64);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(vi.getTimerCount()).toBe(0);
});

it('still bounds active work and releases its quota when the operations finish', async () => {
  vi.useFakeTimers();
  let finish!: (value: { updated: number }) => void;
  calls.sync.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const requests = Array.from({ length: 64 }, () => handlers.sync({}, { ...req, waitForResult: true }));
  expect(() => handlers.sync({}, { ...req, waitForResult: true })).toThrow('branch-sync:busy');
  finish({ updated: 1 });
  await Promise.all(requests);
  expect(await handlers.sync({}, { ...req, waitForResult: true })).toEqual({ updated: 1 });
  expect(calls.sync).toHaveBeenCalledTimes(65);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(vi.getTimerCount()).toBe(0);
});

it('validates and forwards explicit rebase strategy on sync requests', async () => {
  expect(() => handlers.sync({}, { ...req, strategy: 'hard-reset' })).toThrow('INVALID_PARAMS');
  expect(calls.sync).not.toHaveBeenCalled();

  calls.sync.mockResolvedValue({ updated: 2, syncedMode: 'rebase' });
  expect(await handlers.sync({}, { ...req, strategy: 'rebase' })).toEqual({
    updated: 2,
    syncedMode: 'rebase',
  });
  expect(calls.sync).toHaveBeenCalledWith({ ...req, strategy: 'rebase' });
});

it('holds a polled error until resultReady settles while preserving timeout and error category', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  const waited = createBranchSyncHandlers({
    assertTrustedAppRendererEvent: assertSender,
    isDeviceLinkInvoke: remote,
    getCallerScope: scope,
    resultReady: () => ready,
  });
  calls.sync.mockRejectedValueOnce(new GitExecError({
    args: ['fetch'],
    exitCode: 128,
    stdout: '',
    stderr: 'could not resolve host',
  }));
  const first = waited.sync({}, { ...req, waitForResult: true });
  await vi.advanceTimersByTimeAsync(10_000);
  const pending = await first;
  if (!('operationId' in pending)) throw new Error('expected continuation');

  const second = waited.sync({}, { ...req, waitForResult: true, operationId: pending.operationId });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await second).toEqual(pending);

  release();
  await expect(waited.sync({}, { ...req, waitForResult: true, operationId: pending.operationId }))
    .rejects.toThrow('branch-sync:network');
  await vi.advanceTimersByTimeAsync(5 * 60_000);
});

it.each(['retention', 'capacity'])('does not evict a sync waiting for project release under %s pressure', async pressure => {
  vi.useFakeTimers();
  const release = Promise.withResolvers<void>();
  let blockedId: string | undefined;
  const tracked = createBranchSyncHandlers({
    assertTrustedAppRendererEvent: assertSender,
    isDeviceLinkInvoke: remote,
    getCallerScope: scope,
    resultReady: id => {
      blockedId ??= id;
      return id === blockedId ? release.promise : undefined;
    },
  });
  const request = { ...req, waitForResult: true };
  calls.sync.mockResolvedValueOnce({ updated: 3 }).mockResolvedValue({ updated: 1 });
  const first = tracked.sync({}, request);
  await vi.advanceTimersByTimeAsync(10_000);
  const pending = await first;
  if (!('operationId' in pending)) throw new Error('expected continuation');
  const poll = () => tracked.sync({}, { ...request, operationId: pending.operationId });
  if (pressure === 'retention') {
    await vi.advanceTimersByTimeAsync(5 * 60_000);
  } else {
    for (let i = 0; i < 64; i++) expect(await tracked.sync({}, request)).toEqual({ updated: 1 });
  }
  const waiting = poll();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await waiting).toEqual(pending);
  release.resolve();
  expect(await poll()).toEqual({ updated: 3 });
  await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
  expect(await poll()).toEqual({ updated: 3 });
  expect(calls.sync).toHaveBeenCalledTimes(pressure === 'capacity' ? 65 : 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(poll).toThrow('branch-sync:changed');
  expect(vi.getTimerCount()).toBe(0);
});

it('counts unreleased results against the active operation limit', async () => {
  vi.useFakeTimers();
  const release = Promise.withResolvers<void>();
  const tracked = createBranchSyncHandlers({
    assertTrustedAppRendererEvent: assertSender,
    isDeviceLinkInvoke: remote,
    getCallerScope: scope,
    resultReady: () => release.promise,
  });
  const request = { ...req, waitForResult: true };
  calls.sync.mockResolvedValue({ updated: 1 });
  const replies = Array.from({ length: 64 }, () => tracked.sync({}, request));
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await Promise.all(replies)).every(reply => 'operationId' in reply)).toBe(true);
  expect(() => tracked.sync({}, request)).toThrow('branch-sync:busy');
  expect(calls.sync).toHaveBeenCalledTimes(64);
  release.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(await tracked.sync({}, request)).toEqual({ updated: 1 });
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  expect(vi.getTimerCount()).toBe(0);
});

import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ASYNC_QUESTION_ANSWER, AgentNotAuthenticatedError, AgentStartupCleanupPendingError, AgentStartupResourcesReleasedError, AgentStartupStoppedError, type AgentEvent, type AgentSessionHandle, type SendOptions } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMcpPrewarmReplay } from '../mcpStartupPrewarm';
import { RemoteAgentPoller } from '../controller/poller';
import { RemoteAgentRunClient } from '../controller/runClient';
import { createRemoteAgentHost, hostSessionIdFor, type HostedStartInput } from '../host/runHost';
import { isRecoveryArchiveRunId } from '../archiveIdentity';
import { parseOrcaArchiveTarget, parseRemoteAgentRequest } from '@cindy/device-link';
import { encodeSendOptions } from '../wire';
import {
  DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY,
  defaultIdleResidentWatermarks,
  memoryDangerThresholds,
  parseDarwinMemoryPressureLevel,
  parseDarwinVmStatSnapshot,
  parseLinuxMemInfoAvailableBytes,
  resolveIdleResidentReclaimPolicy,
  type HostMemoryReader,
  type HostMemorySnapshot,
  type IdleResidentReclaimPolicy,
} from '../host/idleReclaimPolicy';
import { createOrcaRemoteWorkerHost } from '../../maker-ipc/orcaRemoteWorkerHost';
import * as runTunnel from '../host/tunnel';

const RUN_1 = '11111111-1111-4111-8111-111111111111';
const RUN_2 = '22222222-2222-4222-8222-222222222222';
const UPLOAD_1 = 'aaaa1111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UPLOAD_2 = 'bbbb2222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

let root: string;
let runsRoot: string;
let clock = 0;

function idleHandle(input: HostedStartInput): AgentSessionHandle {
  return {
    id: `sdk-${input.hostSessionId}`,
    agentKind: input.kind,
    model: input.options.model,
    async send() {},
    async steer() {},
    async abort() {},
    async close() {},
    events: () => ({
      async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
      },
    }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  };
}

function makeHost(started: Array<() => void>) {
  return createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true,
    startHosted: async (input) => {
      started.shift()?.();
      return idleHandle(input);
    },
    isControllerAuthorized: () => true,
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot,
    now: () => clock,
  });
}

function openPayload(sessionId: string, projectFiles: Array<{ path: string; data: string }> = []) {
  return {
    sessionId,
    options: { model: 'claude-opus' },
    workspace: { workingDir: '/Users/me/proj', platform: 'darwin', shell: 'bash' },
    projectFiles,
    ancestorFiles: [],
    personal: { files: [] },
    mcpServers: [],
  };
}

async function stageUpload(
  host: ReturnType<typeof createRemoteAgentHost>,
  uploadId: string,
  value: unknown,
): Promise<{ uploadId: string; chunks: number; bytes: number }> {
  const gz = gzipSync(Buffer.from(JSON.stringify(value ?? null), 'utf8'));
  await host.handle('controller-1', {
    op: 'upload',
    uploadId,
    index: 0,
    data: gz.toString('base64'),
  });
  return { uploadId, chunks: 1, bytes: gz.length };
}

function whenStarted(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ra-host-')));
  runsRoot = path.join(root, 'host');
  clock = 1_000;
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

function sessionRoot(controller: string, sessionId: string): string {
  const controllerDir = createHash('sha256').update(controller).digest('hex').slice(0, 16);
  return path.join(runsRoot, 'workspaces', controllerDir, hostSessionIdFor(controller, sessionId));
}

describe('hosted shadow workspace cleanup', () => {
  it('closes a tunnel created after its run was already closed', async () => {
    const created = whenStarted();
    const releaseTunnel = whenStarted();
    const create = runTunnel.createRunTunnel;
    let tunnel: runTunnel.RunTunnel | undefined;
    const creation = vi.spyOn(runTunnel, 'createRunTunnel').mockImplementation(async handlers => {
      tunnel = await create(handlers);
      created.resolve();
      await releaseTunnel.promise;
      return tunnel;
    });
    const startHosted = vi.fn(async (input: HostedStartInput) => idleHandle(input));
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true, startHosted,
      isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot,
    });
    try {
      await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: { json: openPayload('task-1') } });
      await created.promise;
      expect((await fetch(tunnel!.url)).status).toBe(401);
      await host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });
      releaseTunnel.resolve();
      await host.dispose();
      expect(startHosted).not.toHaveBeenCalled();
      await expect(fetch(tunnel!.url)).rejects.toThrow();
    } finally {
      releaseTunnel.resolve();
      await host.dispose();
      await tunnel?.close();
      creation.mockRestore();
    }
  });

  it('authorizes policy updates before persistence and waits for native confirmation', async () => {
    let allowed = false;
    let confirm!: () => void;
    const fastPolicy = vi.fn(async (_origin: string, command: { revision: number; allowFast: boolean }) => {
      await new Promise<void>(resolve => { confirm = resolve; });
      return { revision: command.revision, allowFast: command.allowFast };
    });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const,  isAgentAvailable: () => true, startHosted: async input => idleHandle(input),
      isControllerAuthorized: () => allowed, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot, fastPolicy,
      groupContinuity: () => allowed });
    try {
      const command = { op: 'fast-policy', group: 'openai', revision: 2, allowFast: false };
      await expect(host.handle('controller-1', command)).rejects.toThrow();
      expect(fastPolicy).not.toHaveBeenCalled();
      allowed = true;
      expect(await host.handle('controller-1', { op: 'caps' })).toHaveProperty('subscriptionFastPolicy', true);
      expect(await host.handle('controller-1', { op: 'caps' })).toHaveProperty('groupContinuity', true);
      let acknowledged = false;
      const pending = host.handle('controller-1', command).then(value => { acknowledged = true; return value; });
      await vi.waitFor(() => expect(fastPolicy).toHaveBeenCalledOnce());
      expect(acknowledged).toBe(false);
      confirm();
      await expect(pending).resolves.toEqual({ revision: 2, allowFast: false });
      expect(fastPolicy).toHaveBeenCalledWith('controller-1', expect.objectContaining({ group: 'openai', revision: 2, allowFast: false }));
    } finally { host.dispose(); }
  });
  it.each(['dispose', 'sweep'] as const)('waits for %s shadow deletion and shares disposal completion', async entry => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const starts: Array<() => void> = [];
    const first = whenStarted();
    starts.push(first.resolve);
    const host = makeHost(starts);
    await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: await stageUpload(host, UPLOAD_1, openPayload('task-1')) });
    await first.promise;
    expect(fs.existsSync(sessionRoot('controller-1', 'task-1'))).toBe(true);

    const deleting = whenStarted();
    const releaseDelete = whenStarted();
    const deleted = whenStarted();
    const realRm = fs.promises.rm.bind(fs.promises);
    const workspace = sessionRoot('controller-1', 'task-1');
    const rm = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (String(target) === workspace) {
        deleting.resolve();
        await releaseDelete.promise;
      }
      try { return await realRm(target, options); }
      finally { if (String(target) === workspace) deleted.resolve(); }
    });
    if (entry === 'sweep') {
      await settle();
      clock += 61_000;
      await vi.advanceTimersByTimeAsync(5_000);
      await deleting.promise;
    }
    let completed = false;
    const disposal = host.dispose();
    const completion = Promise.resolve(disposal).then(() => { completed = true; });
    try {
      expect(host.dispose()).toBe(disposal);
      await deleting.promise;
      expect(completed).toBe(false);
      releaseDelete.resolve();
      await completion;
      expect(fs.existsSync(workspace)).toBe(false);
    } finally {
      releaseDelete.resolve();
      await completion;
      await deleted.promise;
      rm.mockRestore();
    }
  });

  it.each(['close', 'detach'] as const)('waits for an in-flight %s before deleting the workspace', async mode => {
    const ready = whenStarted();
    const closing = whenStarted();
    const releaseClose = whenStarted();
    const endEvents = whenStarted();
    const eventsEnded = whenStarted();
    let reentrant: Promise<void> | undefined;
    const stop = vi.fn(async () => {
      reentrant = host.abortControllers(() => true);
      endEvents.resolve();
      await eventsEnded.promise;
      closing.resolve();
      await releaseClose.promise;
    });
    const close = vi.fn(stop);
    const detach = vi.fn(stop);
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async input => ({
        ...idleHandle(input), close, detach,
        events: () => ({ async *[Symbol.asyncIterator]() {
          ready.resolve();
          try {
            await endEvents.promise;
            yield { type: 'done' as const, data: {}, source: 'claude-code' as const };
          } finally { eventsEnded.resolve(); }
        } }),
      }),
      isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot,
    });
    let request: Promise<unknown> | undefined;
    let duplicate: Promise<unknown> | undefined;
    let disposal: Promise<void> | undefined;
    try {
      await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: { json: openPayload('task-1') } });
      await ready.promise;
      const initial = await host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 0 }) as { runs: Array<{ cursor: number }> };
      const boundary = host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: initial.runs[0].cursor }], waitMs: 10_000 });
      request = host.handle('controller-1', { op: 'close', runId: RUN_1, mode, reason: 'navigation' });
      await closing.promise;
      let duplicateFinished = false;
      duplicate = host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'app-quit' }).then(() => { duplicateFinished = true; });
      let disposed = false;
      disposal = host.dispose().then(() => { disposed = true; });
      await settle();
      expect(disposed).toBe(false);
      expect(duplicateFinished).toBe(false);
      expect(fs.existsSync(sessionRoot('controller-1', 'task-1'))).toBe(true);
      releaseClose.resolve();
      await Promise.all([request, duplicate, reentrant, disposal]);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(mode === 'detach' ? detach : close).toHaveBeenCalledWith({ reason: 'navigation' });
      expect(mode === 'detach' ? close : detach).not.toHaveBeenCalled();
      const result = await boundary as { runs: Array<{ data?: string }> };
      const rows = result.runs.flatMap(run => run.data ? Buffer.from(run.data, 'base64').toString().trim().split('\n').map(line => JSON.parse(line)) : []);
      expect(rows.at(-1)).toEqual({ t: 'closed', reason: mode === 'detach' ? 'detached' : 'closed' });
      expect(fs.existsSync(sessionRoot('controller-1', 'task-1'))).toBe(false);
    } finally {
      endEvents.resolve();
      releaseClose.resolve();
      await Promise.all([request, duplicate, reentrant, disposal, host.dispose()]);
    }
  });

  it('keeps the workspace of a replacement run and removes it when that run ends', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const starts: Array<() => void> = [];
    const first = whenStarted();
    const second = whenStarted();
    starts.push(first.resolve, second.resolve);
    const host = makeHost(starts);
    await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: await stageUpload(host, UPLOAD_1, openPayload('task-1', [{ path: 'CLAUDE.md', data: Buffer.from('v1').toString('base64') }])) });
    await first.promise;
    await host.handle('controller-1', { op: 'open', runId: RUN_2, agentKind: 'claude-code', payload: await stageUpload(host, UPLOAD_2, openPayload('task-1', [{ path: 'CLAUDE.md', data: Buffer.from('v2').toString('base64') }])) });
    await second.promise;
    const sessionRootPath = sessionRoot('controller-1', 'task-1');
    expect(fs.readFileSync(path.join(sessionRootPath, 'fs', 'Users', 'me', 'proj', 'CLAUDE.md'), 'utf8')).toBe('v2');

    clock += 61_000;
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(fs.existsSync(sessionRootPath)).toBe(true);
    expect(fs.readFileSync(path.join(sessionRootPath, 'fs', 'Users', 'me', 'proj', 'CLAUDE.md'), 'utf8')).toBe('v2');

    await host.handle('controller-1', { op: 'close', runId: RUN_2, mode: 'close', reason: 'navigation' });
    clock += 61_000;
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    await vi.waitFor(() => expect(fs.existsSync(sessionRootPath)).toBe(false));
    host.dispose();
  });
});

describe('duplicate op payloads', () => {
  it('discards the staged upload of a duplicate open instead of leaving it until expiry', async () => {
    const starts: Array<() => void> = [];
    const first = whenStarted();
    starts.push(first.resolve);
    const host = makeHost(starts);
    const payload = openPayload('task-1');
    await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: await stageUpload(host, UPLOAD_1, payload) });
    await first.promise;

    const ref2 = await stageUpload(host, UPLOAD_2, payload);
    await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: ref2 });
    await expect(host.handle('controller-1', { op: 'open', runId: RUN_2, agentKind: 'claude-code', payload: ref2 }))
      .rejects.toThrow(/upload is missing or expired/);
    host.dispose();
  });
});

describe('poll size', () => {
  it('returns no more than the controller asks for, and the full budget without the field', async () => {
    const emitted = whenStarted();
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async input => ({
        ...idleHandle(input),
        events: () => ({ async *[Symbol.asyncIterator]() {
          for (let i = 0; i < 8; i++) yield { type: 'text', source: 'claude-code', data: { text: 'x'.repeat(100 * 1024) } } as AgentEvent;
          emitted.resolve();
        } }),
      }),
      isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot, now: () => clock,
    });
    type Poll = { runs: Array<{ cursor: number; data?: string }> };
    const bytes = (result: Poll) => Buffer.from(result.runs[0]?.data ?? '', 'base64').length;
    try {
      await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: { json: openPayload('task-1') } });
      await emitted.promise;
      await settle();
      const small = await host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 0, maxBytes: 64 * 1024 }) as Poll;
      expect(bytes(small)).toBeGreaterThan(0);
      expect(bytes(small)).toBeLessThanOrEqual(64 * 1024);
      const full = await host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: small.runs[0].cursor }], waitMs: 0 }) as Poll;
      expect(bytes(full)).toBeGreaterThan(256 * 1024);
    } finally {
      await host.dispose();
    }
  });
});

describe('idle reclaim by the provider', () => {
  interface Busy { turn: boolean; background: number; wake: number }

  function busyHandle(input: HostedStartInput, busy: Busy) {
    const queued: AgentEvent[] = [];
    let wake: (() => void) | null = null;
    const handle: AgentSessionHandle & { emit(event: AgentEvent): void } = {
      ...idleHandle(input),
      isTurnRunning: () => busy.turn,
      listBackgroundTasks: () => Array.from({ length: busy.background }, (_, index) => ({ taskId: `bg-${index}` }) as never),
      countPendingWakeContinuations: () => busy.wake,
      commitRewindFiles: async () => ({ ok: true }) as never,
      events: () => ({
        async *[Symbol.asyncIterator]() {
          for (;;) {
            if (queued.length) { yield queued.shift()!; continue; }
            await new Promise<void>((resolve) => { wake = resolve; });
          }
        },
      }),
      emit(event) { queued.push(event); wake?.(); wake = null; },
    };
    return handle;
  }

  async function openBusy(minutes: number, busy: Busy, kind: 'claude-code' | 'codex' | 'pi' = 'claude-code',
    isOwnerCurrent = () => true, firstRunId = RUN_1, options: { archiveStartupId?: string; archiveGenerationLimit?: number } = {}) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let handle!: ReturnType<typeof busyHandle>;
    const started = whenStarted();
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => ({ perDevice: 16, total: 64, idleMinutes: minutes }),
      isAgentAvailable: () => true,
      startHosted: async (input) => { handle = busyHandle(input, busy); started.resolve(); return handle; },
      isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent, runsRoot,
      now: () => clock, ...options,
    });
    await host.handle('controller-1', { op: 'open', runId: firstRunId, agentKind: kind, payload: { json: openPayload('task-1') } });
    await started.promise;
    await settle();
    let cursor = 0;
    const rows: Array<Record<string, unknown>> = [];
    const pass = async (ms: number, hold = false) => {
      clock += ms;
      const result = await host.handle('controller-1', {
        op: 'poll', runs: [{ runId: firstRunId, cursor, ...(hold ? { hold: true } : {}) }], waitMs: 0,
      }) as { runs: Array<{ cursor: number; data?: string }> };
      const entry = result.runs[0];
      if (entry) {
        cursor = entry.cursor;
        if (entry.data) rows.push(...Buffer.from(entry.data, 'base64').toString().trim().split('\n').map((line) => JSON.parse(line)));
      }
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
    };
    return { host, handle: () => handle, pass, rows, cursor: () => cursor };
  }

  it.each(['closed', 'rejected', 'timed out'] as const)('resumes a reclaimed native conversation only after its handle stops (%s)', async outcome => {
    const { host, handle } = await openBusy(0, { turn: true, background: 0, wake: 0 });
    const original = handle();
    let nativeExited = outcome === 'closed';
    const pendingClose = Promise.withResolvers<void>();
    let retrying = false;
    const close = vi.spyOn(original, 'close').mockImplementation(async () => {
      if (nativeExited) return;
      if (retrying && outcome === 'timed out') return pendingClose.promise;
      throw new Error('native process still running');
    });
    const controller = 'controller-1';
    try {
      clock += 181_000;
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      clock += 65_000;
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      await expect(host.handle(controller, { op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 0 }))
        .resolves.toMatchObject({ runs: [{ missing: true }] });

      const payload = { ...openPayload('task-1'), options: { model: 'claude-opus', resumeSessionId: original.id } };
      const openRunClient = (id: string) => new RemoteAgentRunClient(id, new RemoteAgentPoller(async requests => {
        return await host.handle(controller, requests[0]);
      }), { onEvent() {}, onState() {}, onClosed() {}, onWs() {}, async onRequest() { throw Error('unexpected request'); } }, randomUUID);
      const client = openRunClient(RUN_2);
      if (outcome !== 'closed') {
        retrying = true;
        await expect(client.open('claude-code', payload)).rejects.toThrow('could not be confirmed stopped');
        expect(handle()).toBe(original);
        client.abandon('test-finished');
        await host.handle(controller, { op: 'close', runId: RUN_2, mode: 'close', reason: 'navigation' });
        clock += 65_000;
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(async () => {
          await expect(host.handle(controller, { op: 'poll', runs: [{ runId: RUN_2, cursor: 0 }], waitMs: 0 }))
            .resolves.toMatchObject({ runs: [{ missing: true }] });
        });
        nativeExited = true;
        if (outcome === 'timed out') pendingClose.resolve();
        await settle();
      }
      const replacement = outcome === 'closed' ? client : openRunClient(randomUUID());
      await expect(replacement.open('claude-code', payload)).resolves.toMatchObject({ id: original.id });
      expect(handle()).not.toBe(original);
      expect(close).toHaveBeenCalledTimes(outcome === 'closed' ? 1 : outcome === 'timed out' ? 2 : 3);
      replacement.abandon('test-finished');
    } finally {
      pendingClose.resolve();
      await host.dispose();
    }
  });

  it.each([true, false])('returns a Worker stop receipt only after native close (failure=%s)', async failure => {
    const busy = { turn: true, background: 0, wake: 0 };
    const { host, handle, pass } = await openBusy(0, busy);
    const target = { op: 'worker-archive', sessionId: 'task-1' };
    const stop = { ...target, runId: RUN_1 };
    const close = vi.spyOn(handle(), 'close');
    try {
      await expect(host.handle('foreign', stop)).rejects.toThrow(/cannot be confirmed/);
      const foreign = await host.handle('foreign', target) as { runId: string };
      expect(isRecoveryArchiveRunId(foreign.runId)).toBe(true);
      await expect(host.handle('controller-1', { ...target, runId: foreign.runId })).rejects.toThrow(/cannot be confirmed/);
      expect(close).not.toHaveBeenCalled();
      await expect(host.handle('controller-1', target)).rejects.toThrow(/busy/);
      await expect(host.handle('controller-1', stop)).rejects.toThrow(/busy/);
      busy.turn = false;
      await expect(host.handle('controller-1', target)).resolves.toEqual({ sessionId: 'task-1', runId: RUN_1 });
      await expect(host.handle('controller-1', { ...stop, runId: RUN_2 })).rejects.toThrow();
      expect(close).not.toHaveBeenCalled();
      if (failure) close.mockRejectedValueOnce(new Error('process still running'));
      if (failure) {
        await expect(host.handle('controller-1', stop)).rejects.toThrow(/unconfirmed/);
        await expect(host.handle('controller-1', stop)).rejects.toThrow(/unconfirmed/);
      } else {
        const receipt = { sessionId: 'task-1', runId: RUN_1, runtimeClosed: true };
        await expect(host.handle('controller-1', stop)).resolves.toEqual(receipt);
        await pass(65_000);
        await expect(host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 0 }))
          .resolves.toMatchObject({ runs: [{ missing: true }] });
        await expect(host.handle('controller-1', stop)).resolves.toEqual(receipt);
      }
      expect(close).toHaveBeenCalledTimes(1);
    } finally { await host.dispose(); }
  });

  it.each([false, true])('retains a same-epoch unconfirmed Worker after sweep and reopen (reinstall=%s)', async restart => {
    const busy = { turn: false, background: 0, wake: 0 };
    let fixture = await openBusy(0, busy);
    const controller = 'controller-1';
    const target = { op: 'worker-archive', sessionId: 'task-1' };
    try {
      vi.spyOn(fixture.handle(), 'close').mockRejectedValueOnce(new Error('process still running'));
      await expect(fixture.host.handle(controller, { ...target, runId: RUN_1 })).rejects.toThrow(/unconfirmed/);
      await fixture.pass(65_000);
      await expect(fixture.host.handle(controller, { op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 0 }))
        .resolves.toMatchObject({ runs: [{ missing: true }] });

      if (restart) {
        await fixture.host.dispose();
        fixture = await openBusy(0, busy, 'claude-code', () => true, RUN_2);
      } else {
        const first = fixture.handle();
        await fixture.host.handle(controller, { op: 'open', runId: RUN_2, agentKind: 'claude-code',
          payload: { json: openPayload('task-1') } });
        await vi.waitFor(() => expect(fixture.handle()).not.toBe(first));
        await settle();
      }
      const close = vi.spyOn(fixture.handle(), 'close');
      await expect(fixture.host.handle(controller, { ...target, runId: RUN_2 })).rejects.toThrow(/unconfirmed/);
      expect(close).not.toHaveBeenCalled();
      await fixture.host.handle(controller, { op: 'close', runId: RUN_2, mode: 'close', reason: 'navigation' });
      expect(close).toHaveBeenCalledTimes(1);
      await expect(fixture.host.handle(controller, target)).rejects.toThrow(/unconfirmed/);
      await expect(fixture.host.handle(controller, { ...target, runId: RUN_2 })).rejects.toThrow(/unconfirmed/);
    } finally { await fixture.host.dispose(); }
  });

  it.each(['none', 'legacy', 'previous epoch'] as const)('recovers a stopped Worker after process restart (%s marker)', async marker => {
    const controller = 'controller-1';
    const target = { op: 'worker-archive', sessionId: 'task-1' };
    const scopeDir = path.join(runsRoot, 'worker-archive', createHash('sha256').update(`${controller}\0${target.sessionId}`).digest('hex'));
    const original = await openBusy(0, { turn: false, background: 0, wake: 0 });
    try {
      if (marker !== 'none') vi.spyOn(original.handle(), 'close').mockRejectedValueOnce(new Error('unconfirmed close'));
      if (marker === 'none') await original.host.handle(controller, { ...target, runId: RUN_1 });
      else await expect(original.host.handle(controller, { ...target, runId: RUN_1 })).rejects.toThrow(/unconfirmed/);
    } finally { await original.host.dispose(); }
    if (marker === 'legacy') {
      const names = fs.readdirSync(scopeDir);
      expect(names).toHaveLength(1);
      fs.renameSync(path.join(scopeDir, names[0]!), path.join(scopeDir, randomUUID()));
    }
    const oldNames = fs.existsSync(scopeDir) ? fs.readdirSync(scopeDir) : [];
    expect(oldNames).toHaveLength(marker === 'none' ? 0 : 1);
    const makeRestarted = () => createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, archiveStartupId: randomUUID(), isAgentAvailable: () => true,
      isControllerAuthorized: () => true, captureOwner: () => 'owner', isOwnerCurrent: () => true,
      startHosted: vi.fn(async input => idleHandle(input)),
    });
    let restarted = makeRestarted();
    try {
      const receipt = await restarted.handle(controller, target) as { sessionId: string; runId: string; runtimeClosed: boolean };
      expect(receipt).toEqual({ sessionId: target.sessionId, runId: expect.any(String), runtimeClosed: true });
      expect(isRecoveryArchiveRunId(receipt.runId)).toBe(true);
      expect(parseOrcaArchiveTarget({ deviceId: 'provider', runId: receipt.runId }).runId).toBe(receipt.runId);
      const confirm = parseRemoteAgentRequest({ ...target, runId: receipt.runId });
      expect(fs.existsSync(scopeDir) ? fs.readdirSync(scopeDir) : []).toEqual(oldNames);
      await expect(restarted.handle(controller, confirm)).resolves.toEqual(receipt);
      expect(fs.existsSync(scopeDir) ? fs.readdirSync(scopeDir) : []).toEqual([]);
      await expect(restarted.handle(controller, confirm)).resolves.toEqual(receipt);
      await expect(restarted.handle(controller, { op: 'open', agentKind: 'claude-code', runId: receipt.runId,
        payload: { json: openPayload(target.sessionId) } })).rejects.toThrow(/recovery ID/);
      await restarted.dispose();
      restarted = makeRestarted();
      await expect(restarted.handle(controller, confirm)).rejects.toThrow(/cannot be confirmed/);
      const next = await restarted.handle(controller, target) as { runId: string };
      expect(next.runId).not.toBe(receipt.runId);
      await expect(restarted.handle(controller, confirm)).rejects.toThrow(/cannot be confirmed/);
    } finally { await restarted.dispose(); }
  });

  it('uses the existing executor archive handler with restarted current and historical providers', async () => {
    const controller = 'execution', sessionId = 'task-1';
    const probe = { op: 'worker-archive', sessionId };
    const markerOn = (root: string) => path.join(root, 'worker-archive',
      createHash('sha256').update(`${controller}\0${sessionId}`).digest('hex'), randomUUID());
    const currentRoot = path.join(runsRoot, 'current'), previousRoot = path.join(runsRoot, 'previous');
    const currentMarker = markerOn(currentRoot), previousMarker = markerOn(previousRoot);
    fs.mkdirSync(currentMarker, { recursive: true });
    fs.mkdirSync(previousMarker, { recursive: true });
    const startHosted = vi.fn(async (input: HostedStartInput) => idleHandle(input));
    const makeProvider = (root: string) => createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot: root, archiveStartupId: randomUUID(), isAgentAvailable: () => true,
      isControllerAuthorized: id => id === controller, captureOwner: () => 'owner', isOwnerCurrent: () => true, startHosted,
    });
    const current = makeProvider(currentRoot), previous = makeProvider(previousRoot);
    const save = vi.fn(async () => {}), closeRuntime = vi.fn(async () => {});
    const execution = createOrcaRemoteWorkerHost({
      getCaller: () => ({ controllerDeviceId: 'lead' }),
      readSession: async () => ({ status: 'active', workingDir: '/', model: 'm', agentKind: 'claude-code', agentDeviceId: 'current',
        orcaRemoteLead: { leadDeviceId: 'lead', leadDeviceName: '', leadSessionId: 'lead-1', leadTitle: '', workerLabel: 'w', previousProviderDevices: ['previous'] } }),
      openSession: async () => { throw new Error('unused'); }, writeRemoteLead: save,
      withSessionLock: (_id, task) => task(), now: () => clock, closeRuntime,
      previousProviderReceipt: () => previous.handle(controller, probe),
      providerArchive: (_device, id, runId) => current.handle(controller, { op: 'worker-archive', sessionId: id, runId }),
    });
    try {
      const prepared = await execution.archive({ sessionId, prepare: true });
      expect(prepared).toEqual({ sessionId, target: { deviceId: 'current', runId: expect.any(String) } });
      expect(fs.existsSync(currentMarker)).toBe(true);
      await expect(execution.archive(prepared)).resolves.toEqual({ runtimeClosed: true });
      expect(fs.existsSync(currentMarker)).toBe(false);
      expect(fs.existsSync(previousMarker)).toBe(true);
      expect(closeRuntime).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledWith(sessionId, expect.objectContaining({ runtimeClosed: true, releasedAt: clock }), undefined);
      expect(startHosted).not.toHaveBeenCalled();
    } finally { await current.dispose(); await previous.dispose(); }
  });

  it('closes a new native generation despite a marker from an earlier process epoch', async () => {
    const target = { op: 'worker-archive', sessionId: 'task-1' };
    const controller = 'controller-1';
    const original = await openBusy(0, { turn: false, background: 0, wake: 0 });
    try {
      vi.spyOn(original.handle(), 'close').mockRejectedValueOnce(new Error('unconfirmed close'));
      await expect(original.host.handle(controller, { ...target, runId: RUN_1 })).rejects.toThrow(/unconfirmed/);
    } finally { await original.host.dispose(); }
    const replacement = await openBusy(0, { turn: false, background: 0, wake: 0 }, 'claude-code', () => true, RUN_2, { archiveStartupId: randomUUID() });
    try {
      const close = vi.spyOn(replacement.handle(), 'close');
      await expect(replacement.host.handle(controller, target)).resolves.toEqual({ sessionId: target.sessionId, runId: RUN_2 });
      await expect(replacement.host.handle(controller, { ...target, runId: RUN_1 })).rejects.toThrow(/cannot be confirmed/);
      expect(close).not.toHaveBeenCalled();
      await expect(replacement.host.handle(controller, { ...target, runId: RUN_2 }))
        .resolves.toEqual({ sessionId: target.sessionId, runId: RUN_2, runtimeClosed: true });
      expect(close).toHaveBeenCalledOnce();
    } finally { await replacement.host.dispose(); }
  });

  it('recovers an evicted live generation, preserves busy and same-epoch marker checks', async () => {
    const busy = { turn: true, background: 0, wake: 0 };
    const { host, handle } = await openBusy(0, busy, 'claude-code', () => true, RUN_1, { archiveGenerationLimit: 1 });
    const controller = 'controller-1', target = { op: 'worker-archive', sessionId: 'task-1' };
    try {
      await host.handle(controller, { ...target, sessionId: 'another-task' });
      await expect(host.handle(controller, target)).rejects.toThrow(/busy/);
      busy.turn = false;
      await expect(host.handle(controller, target)).resolves.toEqual({ sessionId: target.sessionId, runId: RUN_1 });
      const close = vi.spyOn(handle(), 'close').mockRejectedValueOnce(new Error('process still running'));
      await expect(host.handle(controller, { ...target, runId: RUN_1 })).rejects.toThrow(/unconfirmed/);
      await host.handle(controller, { ...target, sessionId: 'another-task' });
      await expect(host.handle(controller, target)).rejects.toThrow(/unconfirmed/);
      expect(close).toHaveBeenCalledOnce();
    } finally { await host.dispose(); }
  });

  it('rejects a recovery confirmation if a new open is admitting or was admitted', async () => {
    const entered = whenStarted(), resume = whenStarted(), started = whenStarted();
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, isAgentAvailable: () => true, isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      providerAccess: { resolve: async () => { entered.resolve(); await resume.promise; return 'provider'; }, isAllowed: () => true },
      startHosted: async input => { started.resolve(); return busyHandle(input, { turn: true, wake: 0, background: 0 }); },
    });
    const controller = 'controller-1', target = { op: 'worker-archive', sessionId: 'task-1' };
    const receipt = await host.handle(controller, target) as { runId: string };
    const confirm = { ...target, runId: receipt.runId };
    const opening = host.handle(controller, { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: { json: openPayload(target.sessionId) } });
    try {
      await entered.promise;
      await expect(host.handle(controller, confirm)).rejects.toThrow(/starting/);
      resume.resolve();
      await opening;
      await started.promise;
      await expect(host.handle(controller, confirm)).rejects.toThrow(/cannot be confirmed/);
      await expect(host.handle(controller, target)).rejects.toThrow(/busy/);
    } finally { resume.resolve(); await opening.catch(() => undefined); await host.dispose(); }
  });

  it('does not confirm recovery across an open racing with old-marker cleanup', async () => {
    const controller = 'controller-1', target = { op: 'worker-archive', sessionId: 'task-1' };
    const scopeDir = path.join(runsRoot, 'worker-archive', createHash('sha256').update(`${controller}\0${target.sessionId}`).digest('hex'));
    const oldMarker = path.join(scopeDir, randomUUID());
    fs.mkdirSync(oldMarker, { recursive: true });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, isAgentAvailable: () => true, isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      startHosted: async input => busyHandle(input, { turn: true, wake: 0, background: 0 }),
    });
    const receipt = await host.handle(controller, target) as { runId: string };
    const entered = whenStarted(), resume = whenStarted();
    const remove = fsp.rmdir.bind(fsp);
    const gate = vi.spyOn(fsp, 'rmdir').mockImplementation(async targetPath => {
      if (targetPath === oldMarker) { entered.resolve(); await resume.promise; }
      return remove(targetPath);
    });
    const confirming = expect(host.handle(controller, { ...target, runId: receipt.runId })).rejects.toThrow();
    try {
      await entered.promise;
      await host.handle(controller, { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: { json: openPayload(target.sessionId) } });
      resume.resolve();
      await confirming;
      expect(fs.readdirSync(scopeDir)).toHaveLength(1);
      expect(fs.existsSync(oldMarker)).toBe(false);
      await vi.waitFor(async () => { await expect(host.handle(controller, target)).rejects.toThrow(/busy/); });
    } finally { resume.resolve(); await confirming; gate.mockRestore(); await host.dispose(); }
  });

  it('names an unconfirmed instance only to executors that accept archive reasons', async () => {
    const { host, handle } = await openBusy(0, { turn: false, background: 0, wake: 0 });
    const controller = 'controller-1', sessionId = 'task-1';
    const probe = { op: 'worker-archive', sessionId };
    const reasons = { ...probe, acceptsArchiveReasons: true };
    try {
      vi.spyOn(handle(), 'close').mockRejectedValue(new Error('process still running'));
      await expect(host.handle(controller, { ...reasons, runId: RUN_1 })).rejects.toThrow(/^\[REMOTE_AGENT_WORKER_UNCLOSED\] Worker provider stop is unconfirmed/);
      await expect(host.handle(controller, { ...probe, runId: RUN_1 })).rejects.toThrow(/^\[REMOTE_AGENT_UNAVAILABLE\] Worker provider stop is unconfirmed/);
      const save = vi.fn(async () => {}), closeRuntime = vi.fn(async () => {});
      const execution = createOrcaRemoteWorkerHost({
        getCaller: () => ({ controllerDeviceId: 'lead' }),
        readSession: async () => ({ status: 'active', workingDir: '/', model: 'm', agentKind: 'claude-code', agentDeviceId: 'P',
          orcaRemoteLead: { leadDeviceId: 'lead', leadDeviceName: '', leadSessionId: 'lead-1', leadTitle: '', workerLabel: 'w' } }),
        openSession: async () => { throw new Error('unused'); }, writeRemoteLead: save,
        withSessionLock: (_id, task) => task(), now: () => clock, closeRuntime,
        providerArchive: (_device, id, runId) => host.handle(controller, { ...reasons, sessionId: id, ...(runId ? { runId } : {}) }),
      });
      const pinned = await execution.archive({ sessionId, prepare: true });
      expect(pinned).toEqual({ sessionId, target: { deviceId: 'P', runId: RUN_1 } });
      await expect(execution.archive(pinned)).rejects.toThrow(/^\[UNSUPPORTED_CAPABILITY\] 供应电脑上这个 Worker 还有未确认关闭的运行实例/);
      expect(save).not.toHaveBeenCalled();
      expect(closeRuntime).not.toHaveBeenCalled();
    } finally { await host.dispose(); }
  });

  it.each(['startup', 'startup-unprobed', 'provider', 'capacity'])('archives on B only after provider A settles its new startup (%s)', async refusal => {
    const sessionId = 'task-1';
    const controller = 'execution-device';
    const probe = { op: 'worker-archive', sessionId };
    const entered = whenStarted(), resume = whenStarted();
    let blockAdmission = false;
    let owner = 'owner';
    const startA = vi.fn(async (input: HostedStartInput) => {
      if (blockAdmission) throw new AgentNotAuthenticatedError('claude-code');
      return busyHandle(input, { turn: false, background: 0, wake: 0 });
    });
    const a = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot: path.join(runsRoot, 'a'), isAgentAvailable: () => true, isControllerAuthorized: id => id === controller,
      captureOwner: () => owner, isOwnerCurrent: value => value === owner, startHosted: startA,
      providerAccess: { resolve: async () => {
        if (blockAdmission) { entered.resolve(); await resume.promise; }
        return blockAdmission && refusal === 'provider' ? null : 'provider';
      }, isAllowed: () => true },
      readLimits: () => ({ total: blockAdmission && refusal === 'capacity' ? 0 : 16, perDevice: 16 }),
    });
    const b = await openBusy(0, { turn: false, background: 0, wake: 0 });
    const save = vi.fn(async () => {});
    const execution = createOrcaRemoteWorkerHost({
      getCaller: () => ({ controllerDeviceId: 'lead' }),
      readSession: async () => ({ status: 'active', workingDir: '/', model: 'm', agentKind: 'claude-code', agentDeviceId: 'B',
        orcaRemoteLead: { leadDeviceId: 'lead', leadDeviceName: '', leadSessionId: 'lead-1', leadTitle: '', workerLabel: 'w', previousProviderDevices: ['A'] } }),
      openSession: async () => { throw new Error('unused'); }, writeRemoteLead: save,
      withSessionLock: (_id, task) => task(), now: () => clock, closeRuntime: async () => {},
      previousProviderReceipt: () => a.handle(controller, probe),
      providerArchive: (_device, id, runId) => b.host.handle('controller-1', { op: 'worker-archive', sessionId: id, runId }),
    });
    const open = (id: string) => a.handle(controller, { op: 'open', runId: id, agentKind: 'claude-code', payload: { json: openPayload(sessionId) } });
    let admission: Promise<unknown> | undefined;
    try {
      await open(RUN_1);
      await vi.waitFor(async () => { await expect(a.handle(controller, { ...probe, runId: RUN_1 })).resolves.toMatchObject({ runtimeClosed: true }); });
      await open(RUN_1);
      expect(startA).toHaveBeenCalledTimes(1);
      await expect(a.handle('foreign', { op: 'open', runId: RUN_2, agentKind: 'claude-code', payload: { json: openPayload(sessionId) } })).rejects.toThrow();
      await expect(a.handle(controller, { op: 'open', runId: RUN_2, agentKind: 'claude-code', payload: { json: {} } })).rejects.toThrow();
      await expect(a.handle(controller, probe)).resolves.toMatchObject({ runtimeClosed: true, runId: RUN_1 });
      const pinned = await execution.archive({ sessionId, prepare: true });
      blockAdmission = true;
      admission = open(RUN_2);
      await entered.promise;
      if (refusal !== 'startup-unprobed') {
        await expect(execution.archive(pinned)).rejects.toThrow(/^\[WORKER_STATE_CHANGED\] 先前的供应电脑上的 Worker 仍在执行任务或正在启动/);
        expect(save).not.toHaveBeenCalled();
      }
      resume.resolve();
      if (refusal.startsWith('startup')) await admission;
      else await expect(admission).rejects.toThrow();
      await vi.waitFor(async () => { await expect(a.handle(controller, probe)).resolves.toEqual({ sessionId, runId: RUN_2, startupEnded: true }); });
      await expect(execution.archive(pinned)).resolves.toEqual({ runtimeClosed: true });
      expect(save).toHaveBeenCalledOnce();
      expect(startA).toHaveBeenCalledTimes(refusal.startsWith('startup') ? 2 : 1);
      owner = 'another-owner';
      await expect(a.handle(controller, probe)).rejects.toThrow(/cannot be confirmed/);
    } finally { resume.resolve(); await admission?.catch(() => undefined); await a.dispose(); await b.host.dispose(); }
  });

  it.each([false, true])('records an initial denied open without replacing an overlapping admission (replacement=%s)', async replace => {
    const entered = whenStarted(), resume = whenStarted(), started = whenStarted();
    let first = true;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, isAgentAvailable: () => true, isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      providerAccess: { resolve: async () => {
        if (!first) return 'provider';
        first = false;
        entered.resolve();
        await resume.promise;
        return null;
      }, isAllowed: () => true },
      startHosted: async input => { started.resolve(); return busyHandle(input, { turn: true, wake: 0, background: 0 }); },
    });
    const probe = { op: 'worker-archive', sessionId: 'task-1' };
    const open = (id: string) => host.handle('controller', { op: 'open', agentKind: 'claude-code', runId: id, payload: { json: openPayload(probe.sessionId) } });
    const rejected = expect(open(RUN_1)).rejects.toThrow(/provider/);
    try {
      await entered.promise;
      if (replace) { await open(RUN_2); await started.promise; }
      resume.resolve();
      await rejected;
      if (replace) {
        await expect(host.handle('controller', { ...probe, runId: RUN_1 })).rejects.toThrow(/cannot be confirmed/);
        await vi.waitFor(async () => { await expect(host.handle('controller', probe)).rejects.toThrow(/busy/); });
      } else {
        await expect(host.handle('controller', probe)).resolves.toEqual({ sessionId: probe.sessionId, runId: RUN_1, startupEnded: true });
        await open(RUN_1);
        await started.promise;
        await vi.waitFor(async () => { await expect(host.handle('controller', probe)).rejects.toThrow(/busy/); });
      }
    } finally { resume.resolve(); await host.dispose(); }
  });

  it('confirms the archive of a denied open and seals it against a replayed open', async () => {
    let first = true, starts = 0;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, isAgentAvailable: () => true, isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      providerAccess: { resolve: async () => {
        if (!first) return 'provider';
        first = false;
        return null;
      }, isAllowed: () => true },
      startHosted: async input => { starts++; return busyHandle(input, { turn: true, wake: 0, background: 0 }); },
    });
    const probe = { op: 'worker-archive', sessionId: 'task-1' };
    const open = () => host.handle('controller', { op: 'open', agentKind: 'claude-code', runId: RUN_1, payload: { json: openPayload(probe.sessionId) } });
    try {
      await expect(open()).rejects.toThrow(/provider/);
      await expect(host.handle('controller', { ...probe, runId: RUN_1 })).resolves.toEqual({ sessionId: probe.sessionId, runId: RUN_1, startupEnded: true });
      await expect(open()).resolves.toEqual({});
      await expect(host.handle('controller', probe)).resolves.toEqual({ sessionId: probe.sessionId, runId: RUN_1, startupEnded: true });
      expect(starts).toBe(0);
    } finally { await host.dispose(); }
  });

  it.each(['success', 'failure', 'active', 'race'])('settles native EOF through the instance close (%s)', async outcome => {
    const consuming = whenStarted(), eof = whenStarted(), closing = whenStarted(), release = whenStarted();
    const close = vi.fn(async () => {
      closing.resolve();
      await release.promise;
      if (outcome === 'failure') throw new Error('still alive');
    });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, isControllerAuthorized: () => true, isAgentAvailable: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      startHosted: async input => ({
        ...idleHandle(input), close, isTurnRunning: () => outcome === 'active',
        events: async function* () { consuming.resolve(); await eof.promise; },
      }),
    });
    const target = { op: 'worker-archive', sessionId: 'task-1', runId: RUN_1 };
    try {
      await host.handle('controller', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: { json: openPayload(target.sessionId) } });
      await consuming.promise;
      const explicit = outcome === 'race' ? host.handle('controller', target) : undefined;
      if (explicit) await closing.promise;
      eof.resolve();
      release.resolve();
      if (explicit) await explicit;
      if (outcome === 'active') {
        await vi.waitFor(async () => { await expect(host.handle('controller', target)).rejects.toThrow(/unconfirmed/); });
        expect(close).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        if (outcome === 'failure') await expect(host.handle('controller', target)).rejects.toThrow(/unconfirmed/);
        else await vi.waitFor(async () => { await expect(host.handle('controller', target)).resolves.toMatchObject({ runtimeClosed: true }); });
      }
    } finally { eof.resolve(); release.resolve(); await host.dispose(); }
  });

  it('keeps a live successor current when cleanup of the previous startup arrives late', async () => {
    const cleanup = whenStarted(), failed = whenStarted(), ready = whenStarted();
    let first = true;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, isAgentAvailable: () => true, isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      startHosted: async input => {
        if (first) {
          first = false;
          failed.resolve();
          throw new AgentStartupCleanupPendingError('retiring', { cause: new Error(), whenStopped: cleanup.promise });
        }
        ready.resolve();
        return busyHandle(input, { turn: false, background: 0, wake: 0 });
      },
    });
    const target = { op: 'worker-archive', sessionId: 'task-1' };
    const open = (id: string) => host.handle('controller', { op: 'open', runId: id, agentKind: 'claude-code', payload: { json: openPayload(target.sessionId) } });
    try {
      await open(RUN_1);
      await failed.promise;
      await open(RUN_2);
      await ready.promise;
      await expect(host.handle('controller', target)).rejects.toThrow(/unconfirmed/);
      cleanup.resolve();
      await vi.waitFor(async () => {
        await expect(host.handle('controller', target)).resolves.toEqual({ sessionId: target.sessionId, runId: RUN_2 });
      });
      await expect(host.handle('controller', { ...target, runId: RUN_1 })).rejects.toThrow(/cannot be confirmed/);
    } finally { cleanup.resolve(); await host.dispose(); }
  });

  it.each(['auth', 'stopped', 'released', 'pending', 'unknown'])('reopens after %s startup failure with adapter evidence', async kind => {
    const entered = whenStarted();
    const cleanup = whenStarted();
    const cause = new Error('synthetic startup failure');
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, isAgentAvailable: () => true, isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      startHosted: async () => {
        entered.resolve();
        switch (kind) {
          case 'auth': throw new AgentNotAuthenticatedError('claude-code');
          case 'stopped': throw new AgentStartupStoppedError(cause);
          case 'released': throw new AgentStartupResourcesReleasedError(cause);
          case 'pending': throw new AgentStartupCleanupPendingError(cause.message, { cause, whenStopped: cleanup.promise });
          default: throw cause;
        }
      },
    });
    const stop = { op: 'worker-archive', sessionId: 'task-1', runId: RUN_1 };
    try {
      await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: { json: openPayload(stop.sessionId) } });
      await entered.promise;
      await expect(host.handle('controller-1', stop)).rejects.toThrow();
    } finally { await host.dispose(); }
    const replacement = await openBusy(0, { turn: false, background: 0, wake: 0 }, 'claude-code', () => true, RUN_2);
    const confirm = () => replacement.host.handle('controller-1', { ...stop, runId: RUN_2 });
    try {
      await expect(replacement.host.handle('controller-1', stop)).rejects.toThrow(/cannot be confirmed/);
      if (kind === 'pending' || kind === 'unknown') await expect(confirm()).rejects.toThrow(/unconfirmed/);
      if (kind === 'pending') cleanup.resolve();
      if (kind !== 'unknown') await vi.waitFor(async () => {
        await expect(confirm()).resolves.toMatchObject({ runtimeClosed: true, runId: RUN_2 });
      });
    } finally { cleanup.resolve(); await replacement.host.dispose(); }
  });

  it.each([false, true])('reconciles a cancelled native startup before restart (late close fails=%s)', async fails => {
    const entered = whenStarted();
    const release = whenStarted();
    const lateClose = vi.fn(async () => { if (fails) throw new Error('still running'); });
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      runsRoot, isAgentAvailable: () => true, isControllerAuthorized: () => true,
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      startHosted: async input => {
        entered.resolve();
        await release.promise;
        return { ...idleHandle(input), close: lateClose };
      },
    });
    try {
      await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: { json: openPayload('task-1') } });
      await entered.promise;
      await host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });
    } finally { release.resolve(); await host.dispose(); }
    expect(lateClose).toHaveBeenCalledOnce();
    const replacement = await openBusy(0, { turn: false, background: 0, wake: 0 }, 'claude-code', () => true, RUN_2);
    try {
      const stop = replacement.host.handle('controller-1', { op: 'worker-archive', sessionId: 'task-1', runId: RUN_2 });
      if (fails) await expect(stop).rejects.toThrow(/unconfirmed/);
      else await expect(stop).resolves.toMatchObject({ runtimeClosed: true, runId: RUN_2 });
    } finally { await replacement.host.dispose(); }
  });

  it('keeps the native Worker running when ownership changes during the idle probe', async () => {
    let current = true;
    const { host, handle } = await openBusy(0, { turn: false, background: 0, wake: 0 }, 'codex', () => current);
    const close = vi.spyOn(handle(), 'close');
    handle().hasLiveBackgroundWork = async () => { current = false; return false; };
    try {
      await expect(host.handle('controller-1', { op: 'worker-archive', sessionId: 'task-1', runId: RUN_1 }))
        .rejects.toThrow(/cannot be confirmed/);
      expect(close).not.toHaveBeenCalled();
    } finally { await host.dispose(); }
  });

  it.each([
    ['dispose', false], ['dispose', true], ['shutdown', false], ['shutdown', true],
    ['shutdown-then-dispose', false], ['shutdown-then-dispose', true],
  ] as const)('publishes a compatible shutdown boundary through %s; running=%s', async (entry, running) => {
    const { host, pass, cursor } = await openBusy(0, { turn: running, background: 0, wake: 0 });
    await pass(0);
    const pending = host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: cursor() }], waitMs: 10_000 });
    const closing = entry === 'dispose' ? undefined : host.abortAll('app-quit');
    if (entry !== 'shutdown') host.dispose();
    await closing;
    const result = await pending as { runs: Array<{ data?: string }> };
    const rows = result.runs.flatMap(run => run.data ? Buffer.from(run.data, 'base64').toString().trim().split('\n').map(line => JSON.parse(line)) : []);
    expect(rows.at(-1)).toEqual(running
      ? { t: 'closed', reason: 'provider-restarting' }
      : { t: 'closed', reason: 'ended', idleReclaimed: true });
    host.dispose();
    await settle();
  });

  it.each([false, true])('keeps intentional disconnect terminal across disposal; running=%s', async running => {
    const { host, pass, cursor } = await openBusy(0, { turn: running, background: 0, wake: 0 });
    await pass(0);
    const pending = host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: cursor() }], waitMs: 10_000 });
    const closing = host.abortAll('navigation');
    host.dispose();
    await closing;
    const result = await pending as { runs: Array<{ data?: string }> };
    const rows = result.runs.flatMap(run => run.data ? Buffer.from(run.data, 'base64').toString().trim().split('\n').map(line => JSON.parse(line)) : []);
    expect(rows.at(-1)).toEqual({ t: 'closed', reason: 'controller-disconnected' });
    await settle();
  });

  it.each(['turn', 'background', 'wake', 'hold', 'rewind'] as const)('keeps a run while it is busy (%s) and reclaims it after a full idle period', async (reason) => {
    const busy: Busy = { turn: reason === 'turn', background: reason === 'background' ? 1 : 0, wake: reason === 'wake' ? 1 : 0 };
    const { host, handle, pass, rows } = await openBusy(1, busy);
    try {
      if (reason === 'rewind') {
        await host.handle('controller-1', { op: 'call', runId: RUN_1, callId: RUN_2, method: 'commitRewindFiles', payload: { json: ['user-1', 'assistant-1'] } });
        await settle();
      }
      for (let i = 0; i < 3; i += 1) await pass(50_000, reason === 'hold');
      expect(host.runCount()).toBe(1);
      busy.turn = false; busy.background = 0; busy.wake = 0;
      if (reason === 'rewind') {
        handle().emit({ type: 'done', data: {}, source: 'claude-code' } as AgentEvent);
        await settle();
      }
      await pass(50_000);
      expect(host.runCount()).toBe(1);
      await pass(20_000);
      await pass(0);
      expect(host.runCount()).toBe(0);
      expect(rows.at(-1)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
    } finally { host.dispose(); }
  });

  it('keeps a held run between poll batches and starts its idle period after the hold is cleared', async () => {
    const { host, pass, rows } = await openBusy(1, { turn: false, background: 0, wake: 0 });
    try {
      await pass(0, true);
      clock += 70_000;
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      expect(host.runCount()).toBe(1);
      await pass(0);
      await pass(50_000);
      expect(host.runCount()).toBe(1);
      await pass(20_000);
      await pass(0);
      expect(host.runCount()).toBe(0);
      expect(rows.at(-1)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
    } finally { host.dispose(); }
  });

  it.each([false, true])('keeps new local work before its first held poll (older poll waiting: %s)', async (waiting) => {
    const { host, handle, pass, rows, cursor } = await openBusy(1, { turn: false, background: 0, wake: 0 }, 'codex');
    let localBusy = true;
    const client = new RemoteAgentRunClient(RUN_1, new RemoteAgentPoller(args => host.handle('controller-1', args[0])), {
      onEvent() {}, onState() {}, onWs() {}, onClosed() {},
      onRequest: async () => ({ type: 'callback', value: undefined }),
      holdsRemote: () => localBusy,
    }, () => RUN_2);
    const abort = new AbortController();
    let previousPoll: Promise<unknown> | undefined;
    try {
      await pass(0);
      if (waiting) {
        let returned = false;
        previousPoll = host.handle('controller-1', {
          op: 'poll', runs: [{ runId: RUN_1, cursor: cursor() }], waitMs: 10_000,
        }, abort.signal).then(result => { returned = true; return result; });
        await settle();
        expect(returned).toBe(false);
      }
      await client.push([{ connId: 'exec-1', kind: 'message', data: '{"id":1,"result":{}}' }]);
      handle().emit({ type: 'done', data: {}, source: 'codex' } as AgentEvent);
      await previousPoll;
      await settle();
      clock += 70_000;
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      expect(host.runCount()).toBe(1);
      localBusy = false;
      await pass(0);
      await pass(50_000);
      expect(host.runCount()).toBe(1);
      await pass(20_000);
      await pass(0);
      expect(host.runCount()).toBe(0);
      expect(rows.at(-1)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
    } finally {
      abort.abort();
      await previousPoll?.catch(() => undefined);
      client.abandon('test-finished');
      host.dispose();
    }
  });

  it.each(['codex', 'pi'] as const)('reclaims an idle %s run after its rewind has already completed', async kind => {
    const { host, pass } = await openBusy(1, { turn: false, background: 0, wake: 0 }, kind);
    try {
      await host.handle('controller-1', { op: 'call', runId: RUN_1, callId: RUN_2, method: 'commitRewindFiles', payload: { json: ['user-1', 'assistant-1'] } });
      await settle();
      await pass(50_000);
      expect(host.runCount()).toBe(1);
      await pass(20_000);
      await pass(0);
      expect(host.runCount()).toBe(0);
    } finally { host.dispose(); }
  });

  it('retains the idle reclaim notification across a recoverable disconnect and eventually removes it', async () => {
    const { host, pass, rows } = await openBusy(1, { turn: false, background: 0, wake: 0 });
    try {
      await pass(70_000);
      expect(host.runCount()).toBe(0);
      clock += 90_000;
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      await pass(0);
      expect(rows.at(-1)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      clock += 200_000;
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      const result = await host.handle('controller-1', {
        op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 0,
      });
      expect(result).toMatchObject({ runs: [{ runId: RUN_1, missing: true }] });
    } finally { host.dispose(); }
  });

  it('never reclaims with 0 minutes and declares the setting in caps', async () => {
    const { host, pass } = await openBusy(0, { turn: false, background: 0, wake: 0 });
    try {
      for (let i = 0; i < 4; i += 1) await pass(50_000);
      expect(host.runCount()).toBe(1);
      expect(await host.handle('controller-1', { op: 'caps' })).toMatchObject({ idleReclaimMinutes: 0 });
    } finally { host.dispose(); }
  });
});

it.each([false, true])('drains image preparation and forwards the controller receipt capability (%s)', async (receipts) => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const entered = whenStarted();
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true, isControllerAuthorized: () => true,
    captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot,
    startHosted: async (input) => ({ ...idleHandle(input), events: () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'image', source: 'codex', data: { kind: 'generation', blockId: 'native', path: '/linux/image.png' } } as AgentEvent;
        yield { type: 'done', source: 'codex', data: {} } as AgentEvent;
      },
    }) }),
    prepareImageEvent: async (_id, event, _upstream, retainForRecovery) => { expect(retainForRecovery).toBe(receipts); expect(event.data).toMatchObject({ deliveryEpoch: 321 }); entered.resolve(); await waiting; return { ...event, data: { kind: 'generation', blockId: 'native', url: 'data:image/png;base64,bytes' } }; },
  });
  try {
    await host.handle('controller', { op: 'open', runId: RUN_1, agentKind: 'codex', payload: { json: { ...openPayload('task-1'), imageDeliveryEpoch: 321, ...(receipts ? { acceptsImageDeliveryReceipts: true } : {}) } } });
    await entered.promise;
    await settle();
    let closeFinished = false;
    const closing = host.handle('controller', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' }).then(() => { closeFinished = true; });
    await settle();
    expect(closeFinished).toBe(false);
    release();
    await closing;
    await settle();
    const result = await host.handle('controller', { op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 0 }) as { runs: Array<{ data?: string; done?: boolean }> };
    const rows = Buffer.from(result.runs[0].data!, 'base64').toString().trim().split('\n').map((line) => JSON.parse(line));
    expect(rows.filter((row) => row.t === 'event').map((row) => row.event.type)).toEqual(['image', 'done']);
    expect(rows.find((row) => row.t === 'event').event.data).not.toHaveProperty('path');
    expect(rows.at(-1)).toMatchObject({ t: 'closed' });
    expect(result.runs[0].done).toBe(true);
  } finally { release(); host.dispose(); }
});

it('strips local path and marks pathOrigin on codex generated image events when prepareImageEvent is absent', async () => {
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true, isControllerAuthorized: () => true,
    captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot,
    startHosted: async (input) => ({ ...idleHandle(input), events: () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'image',
          source: 'codex',
          data: { kind: 'generation', blockId: 'native', path: '/owner/private/generated.png' },
        } as AgentEvent;
        yield { type: 'done', source: 'codex', data: {} } as AgentEvent;
      },
    }) }),
  });
  try {
    await host.handle('controller', {
      op: 'open',
      runId: RUN_1,
      agentKind: 'codex',
      payload: { json: { ...openPayload('task-1'), imageDeliveryEpoch: 321 } },
    });
    const rows = await vi.waitFor(async () => {
      const result = await host.handle('controller', {
        op: 'poll',
        runs: [{ runId: RUN_1, cursor: 0 }],
        waitMs: 0,
      }) as { runs: Array<{ data?: string }> };
      const parsed = (result.runs[0].data ? Buffer.from(result.runs[0].data, 'base64').toString().trim().split('\n') : [])
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(parsed.some((row) => row.t === 'event' && row.event.type === 'done')).toBe(true);
      return parsed;
    });
    const image = rows.find((row) => row.t === 'event' && row.event.type === 'image');
    expect(image).toBeDefined();
    expect(image.event.data).not.toHaveProperty('path');
    expect(image.event.data).toMatchObject({
      kind: 'generation',
      blockId: 'native',
      deliveryEpoch: 321,
      pathOrigin: 'remote-agent',
    });
  } finally { host.dispose(); }
});

it('preserves inline image data and external url while stripping local path when prepareImageEvent is absent', async () => {
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true, isControllerAuthorized: () => true,
    captureOwner: () => 'owner', isOwnerCurrent: () => true, runsRoot,
    startHosted: async (input) => ({ ...idleHandle(input), events: () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'image',
          source: 'codex',
          data: {
            kind: 'generation',
            blockId: 'inline-img',
            path: '/owner/private/inline.png',
            data: 'iVBORw0KGgo=',
          },
        } as AgentEvent;
        yield {
          type: 'image',
          source: 'codex',
          data: {
            kind: 'generation',
            blockId: 'external-img',
            path: '/owner/private/external.png',
            url: 'https://cdn.example.test/generated.png',
          },
        } as AgentEvent;
        yield { type: 'done', source: 'codex', data: {} } as AgentEvent;
      },
    }) }),
  });
  try {
    await host.handle('controller', {
      op: 'open',
      runId: RUN_1,
      agentKind: 'codex',
      payload: { json: { ...openPayload('task-1'), imageDeliveryEpoch: 654 } },
    });
    const rows = await vi.waitFor(async () => {
      const result = await host.handle('controller', {
        op: 'poll',
        runs: [{ runId: RUN_1, cursor: 0 }],
        waitMs: 0,
      }) as { runs: Array<{ data?: string }> };
      const parsed = (result.runs[0].data ? Buffer.from(result.runs[0].data, 'base64').toString().trim().split('\n') : [])
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(parsed.some((row) => row.t === 'event' && row.event.type === 'done')).toBe(true);
      return parsed;
    });
    const images = rows.filter((row) => row.t === 'event' && row.event.type === 'image');
    expect(images).toHaveLength(2);
    expect(images[0].event.data).not.toHaveProperty('path');
    expect(images[0].event.data).toMatchObject({
      kind: 'generation',
      blockId: 'inline-img',
      data: 'iVBORw0KGgo=',
      deliveryEpoch: 654,
      pathOrigin: 'remote-agent',
    });
    expect(images[1].event.data).not.toHaveProperty('path');
    expect(images[1].event.data).toMatchObject({
      kind: 'generation',
      blockId: 'external-img',
      url: 'https://cdn.example.test/generated.png',
      deliveryEpoch: 654,
      pathOrigin: 'remote-agent',
    });
  } finally { host.dispose(); }
});

it.each(['authorization', 'owner'])('scopes image recovery to the caller and rejects %s changes during a read', async (boundary) => {
  let allowed = true;
  let ownerCurrent = true;
  const imageArtifacts = vi.fn(async () => { if (boundary === 'owner') ownerCurrent = false; else allowed = false; return { images: [] }; });
  const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true, startHosted: async (input) => idleHandle(input),
    isControllerAuthorized: () => allowed, captureOwner: () => 'owner', isOwnerCurrent: () => ownerCurrent,
    runsRoot, imageArtifacts,
  });
  try {
    await expect(host.handle('caller', { op: 'images', sessionId: RUN_1, action: 'list' })).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(imageArtifacts.mock.calls[0]).toEqual([hostSessionIdFor('caller', RUN_1), { op: 'images', sessionId: RUN_1, action: 'list', offset: 0 }]);
    allowed = false;
    await expect(host.handle('other', { op: 'images', sessionId: RUN_1, action: 'list' })).rejects.toThrow('REMOTE_AGENT_UNAVAILABLE');
    expect(imageArtifacts).toHaveBeenCalledTimes(1);
  } finally { host.dispose(); }
});

describe('gentle idle-resident LRU and low-memory early reclaim', () => {
  const GIB = 1024 * 1024 * 1024;
  const runUuid = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`;

  interface ControlledHandle {
    handle: AgentSessionHandle;
    emit(event: AgentEvent): void;
    askInteraction(request: Parameters<Parameters<AgentSessionHandle['setInteractionResolver']>[0]>[0]): Promise<unknown>;
    setBusy(patch: {
      turn?: boolean;
      pendingHostOp?: boolean;
      activeBackground?: boolean;
      liveBackground?: () => Promise<boolean>;
      canResume?: boolean;
    }): void;
  }

  function createControlledHandle(input: HostedStartInput): ControlledHandle {
    const queued: AgentEvent[] = [];
    let wake: (() => void) | null = null;
    let resolver: Parameters<AgentSessionHandle['setInteractionResolver']>[0] | null = null;
    let turn = false;
    let pendingHostOp = false;
    let activeBackground = false;
    let liveBackground: (() => Promise<boolean>) | undefined;
    let canResume = true;
    const handle: AgentSessionHandle = {
      ...idleHandle(input),
      isTurnRunning: () => turn,
      hasPendingHostOperation: () => pendingHostOp,
      hasActiveBackgroundWork: () => activeBackground,
      canResumeAfterClose: () => canResume,
      events: () => ({
        async *[Symbol.asyncIterator]() {
          for (;;) {
            if (queued.length) { yield queued.shift()!; continue; }
            await new Promise<void>((resolve) => { wake = resolve; });
          }
        },
      }),
      setInteractionResolver(next) { resolver = next; },
    };
    return {
      handle,
      emit(event) { queued.push(event); wake?.(); wake = null; },
      askInteraction(request) {
        if (!resolver) throw new Error('resolver not installed');
        return resolver(request);
      },
      setBusy(patch) {
        if (patch.turn !== undefined) turn = patch.turn;
        if (patch.pendingHostOp !== undefined) pendingHostOp = patch.pendingHostOp;
        if (patch.activeBackground !== undefined) activeBackground = patch.activeBackground;
        if (patch.canResume !== undefined) canResume = patch.canResume;
        if ('liveBackground' in patch) {
          liveBackground = patch.liveBackground;
          if (liveBackground) handle.hasLiveBackgroundWork = liveBackground;
          else delete handle.hasLiveBackgroundWork;
        }
      },
    };
  }

  async function createHarness(options: {
    idleMinutes?: number;
    perDevice?: number;
    total?: number;
    readMemory?: HostMemoryReader;
    policy?: Partial<IdleResidentReclaimPolicy> | false;
  } = {}) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const handlesBySession = new Map<string, ControlledHandle>();
    const pendingStarts = new Map<string, () => void>();
    const cursors = new Map<string, number>();
    const rowsByRun = new Map<string, Array<Record<string, unknown>>>();
    const runIds: string[] = [];
    const info = vi.fn();
    let idleMinutes = options.idleMinutes ?? 30;
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      log: { info, warn: vi.fn() },
      readLimits: () => ({ perDevice: options.perDevice ?? 64, total: options.total ?? 256, idleMinutes }),
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        const controlled = createControlledHandle(input);
        handlesBySession.set(input.hostSessionId, controlled);
        pendingStarts.get(input.hostSessionId)?.();
        pendingStarts.delete(input.hostSessionId);
        return controlled.handle;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
      now: () => clock,
      readMemory: options.readMemory ?? (() => ({ totalBytes: 32 * GIB, availableBytes: 20 * GIB })),
      idleResidentReclaim: options.policy,
    });

    const openRun = async (n: number, controller = 'controller-1', sessionId = `task-${n}`) => {
      const id = runUuid(n);
      const hostSessionId = hostSessionIdFor(controller, sessionId);
      const started = whenStarted();
      pendingStarts.set(hostSessionId, started.resolve);
      await host.handle(controller, {
        op: 'open',
        runId: id,
        agentKind: 'codex',
        payload: { json: openPayload(sessionId) },
      });
      await started.promise;
      await settle();
      if (controller === 'controller-1') runIds.push(id);
      cursors.set(id, 0);
      rowsByRun.set(id, []);
      return { id, sessionId, controlled: handlesBySession.get(hostSessionId)! };
    };

    const pollAll = async (holdIds: ReadonlySet<string> = new Set()) => {
      const result = await host.handle('controller-1', {
        op: 'poll',
        runs: runIds.map(id => ({
          runId: id,
          cursor: cursors.get(id) ?? 0,
          ...(holdIds.has(id) ? { hold: true as const } : {}),
        })),
        waitMs: 0,
      }) as { runs: Array<{ runId: string; cursor: number; data?: string; missing?: boolean }> };
      for (const entry of result.runs) {
        if (entry.missing) continue;
        cursors.set(entry.runId, entry.cursor);
        if (entry.data) {
          const parsed = Buffer.from(entry.data, 'base64').toString().trim().split('\n').map(line => JSON.parse(line));
          rowsByRun.get(entry.runId)?.push(...parsed);
          if (parsed.some(row => row.t === 'closed')) {
            await host.handle('controller-1', { op: 'close', runId: entry.runId, mode: 'close', reason: 'navigation' });
          }
        }
      }
    };

    const advanceAndSweep = async (ms: number, holdIds: ReadonlySet<string> = new Set()) => {
      let remaining = ms;
      const STEP = 2 * 60_000;
      while (remaining > STEP) {
        clock += STEP;
        await pollAll(holdIds);
        remaining -= STEP;
      }
      if (remaining > 0) clock += remaining;
      await pollAll(holdIds);
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      await pollAll(holdIds);
    };

    const closedRowOf = (id: string) => rowsByRun.get(id)?.find(row => row.t === 'closed');

    return {
      host,
      info,
      openRun,
      pollAll,
      advanceAndSweep,
      closedRowOf,
      setIdleMinutes(minutes: number) { idleMinutes = minutes; },
    };
  }

  it('at 5/5 makes room for one open using the oldest safely resumable completed turn', async () => {
    const h = await createHarness({ perDevice: 5, total: 20 });
    try {
      const recent = await h.openRun(1);
      const busy = await h.openRun(2);
      const unsupported = await h.openRun(3);
      const oldest = await h.openRun(4);
      const fresh = await h.openRun(5);
      for (const run of [busy, unsupported, oldest, recent]) {
        run.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
        await settle();
        clock += 1_000;
      }
      busy.controlled.setBusy({ liveBackground: async () => true });
      unsupported.controlled.setBusy({ canResume: false });
      await h.pollAll();
      expect(h.host.limitUsage().total).toBe(5);
      await h.openRun(6);
      await h.pollAll();
      expect(h.closedRowOf(oldest.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      for (const run of [busy, unsupported, recent, fresh]) expect(h.closedRowOf(run.id)).toBeUndefined();
      expect(h.host.limitUsage().total).toBe(5);
    } finally {
      await h.host.dispose();
    }
  });

  it('never borrows another controller’s slot at the total limit or bypasses disabled reclaim', async () => {
    const h = await createHarness({ perDevice: 2, total: 2 });
    try {
      const first = await h.openRun(1);
      first.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      await h.openRun(2, 'controller-2');
      await expect(h.openRun(3, 'controller-2')).rejects.toThrow('[TOTAL_LIMIT]');
      h.setIdleMinutes(0);
      await expect(h.openRun(4)).rejects.toThrow('[TOTAL_LIMIT]');
      h.setIdleMinutes(30);
      await h.openRun(5);
      await h.pollAll();
      expect(h.closedRowOf(first.id)).toMatchObject({ idleReclaimed: true });
      expect(h.host.limitUsage().total).toBe(2);
    } finally {
      await h.host.dispose();
    }
  });

  it('rechecks activity after a live work probe and preserves the run on probe failure', async () => {
    const h = await createHarness({ perDevice: 1 });
    try {
      const first = await h.openRun(1);
      first.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      await settle();
      first.controlled.setBusy({ liveBackground: async () => { throw new Error('probe failed'); } });
      await expect(h.openRun(2)).rejects.toThrow('[DEVICE_LIMIT]');
      first.controlled.setBusy({ liveBackground: async () => {
        h.setIdleMinutes(0);
        return false;
      } });
      await expect(h.openRun(3)).rejects.toThrow('[DEVICE_LIMIT]');
      h.setIdleMinutes(30);
      first.controlled.setBusy({ liveBackground: async () => {
        first.controlled.setBusy({ turn: true });
        return false;
      } });
      await expect(h.openRun(4)).rejects.toThrow('[DEVICE_LIMIT]');
      await h.pollAll();
      expect(h.closedRowOf(first.id)).toBeUndefined();
    } finally {
      await h.host.dispose();
    }
  });

  it('does not reclaim an unrelated task to supersede a busy session or exceed capacity during close', async () => {
    const h = await createHarness({ perDevice: 2 });
    const closing = whenStarted();
    const release = whenStarted();
    try {
      const idle = await h.openRun(1);
      const busy = await h.openRun(2);
      busy.controlled.setBusy({ turn: true });
      idle.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      await settle();
      await expect(h.openRun(3, 'controller-1', busy.sessionId)).rejects.toThrow('[DEVICE_LIMIT]');
      idle.controlled.handle.close = async () => {
        closing.resolve();
        await release.promise;
      };
      const opening = h.openRun(4);
      await closing.promise;
      expect(h.host.limitUsage().total).toBe(2);
      await expect(h.openRun(5)).rejects.toThrow('[DEVICE_LIMIT]');
      release.resolve();
      await opening;
      expect(h.host.limitUsage().total).toBe(2);
    } finally {
      release.resolve();
      await h.host.dispose();
    }
  });

  it('gently evicts coldest idle runs down to the hysteresis target with idleReclaimed, preserving recent runs', async () => {
    const h = await createHarness({
      idleMinutes: 30,
      policy: {
        maxIdleResident: 4,
        targetIdleResident: 2,
        lruMinIdleMs: 10 * 60_000,
        lruMaxEvictPerSweep: 2,
        memoryPressureEnabled: false,
      },
    });
    try {
      const r1 = await h.openRun(1); clock += 1_000;
      const r2 = await h.openRun(2); clock += 1_000;
      const r3 = await h.openRun(3); clock += 1_000;
      const r4 = await h.openRun(4);
      await h.advanceAndSweep(6 * 60_000);
      const r5 = await h.openRun(5); clock += 1_000;
      const r6 = await h.openRun(6);

      await h.advanceAndSweep(30_000);
      expect(h.host.runCount()).toBe(6);

      await h.advanceAndSweep(4 * 60_000);
      expect(h.host.runCount()).toBe(4);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r2.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r3.id)).toBeUndefined();
      expect(h.closedRowOf(r4.id)).toBeUndefined();

      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(2);
      expect(h.closedRowOf(r3.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r4.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r5.id)).toBeUndefined();
      expect(h.closedRowOf(r6.id)).toBeUndefined();

      await h.openRun(7); clock += 1_000;
      await h.openRun(8);
      await h.advanceAndSweep(11 * 60_000);
      expect(h.host.runCount()).toBe(4);
    } finally {
      await h.host.dispose();
    }
  });

  it('never evicts active, pending-approval, async-question, held, background-work, non-resumable, or recent runs', async () => {
    let mem: HostMemorySnapshot = { totalBytes: 16 * GIB, availableBytes: 1 * GIB };
    const h = await createHarness({
      idleMinutes: 30,
      readMemory: () => mem,
      policy: {
        maxIdleResident: 1,
        targetIdleResident: 0,
        lruMinIdleMs: 5 * 60_000,
        lruMaxEvictPerSweep: 10,
        memoryPressureEnabled: true,
        memoryPressureMinIdleMs: 5 * 60_000,
        memoryPressureEvictBatch: 10,
        memoryPressureCooldownMs: 0,
      },
    });
    try {
      const activeTurn = await h.openRun(1);
      const pendingApproval = await h.openRun(2);
      const asyncQuestion = await h.openRun(3);
      const held = await h.openRun(4);
      const pendingHostOp = await h.openRun(5);
      const activeBg = await h.openRun(6);
      const liveBg = await h.openRun(7);
      const probeError = await h.openRun(8);
      const nonResumable = await h.openRun(9);
      const coldVictim = await h.openRun(10);

      activeTurn.controlled.setBusy({ turn: true });
      pendingHostOp.controlled.setBusy({ pendingHostOp: true });
      activeBg.controlled.setBusy({ activeBackground: true });
      liveBg.controlled.setBusy({ liveBackground: async () => true });
      probeError.controlled.setBusy({ liveBackground: async () => { throw new Error('probe timeout'); } });
      nonResumable.controlled.setBusy({ canResume: false });

      const pendingInteraction = pendingApproval.controlled.askInteraction({
        kind: 'permission',
        requestId: 'perm-1',
        toolName: 'Bash',
        input: { command: 'ls' },
      }).catch(() => undefined);

      const asyncInteraction = asyncQuestion.controlled.askInteraction({
        kind: 'ask_user_question',
        requestId: 'ask-async-1',
        delivery: 'async',
        questions: [{ question: 'Proceed?' }, { question: 'Target env?' }],
      });
      await settle();
      await h.pollAll();
      const asyncReqRow = await h.host.handle('controller-1', {
        op: 'poll',
        runs: [{ runId: asyncQuestion.id, cursor: 0 }],
        waitMs: 0,
      }) as { runs: Array<{ data?: string }> };
      const asyncReq = Buffer.from(asyncReqRow.runs[0].data!, 'base64')
        .toString().trim().split('\n').map(line => JSON.parse(line))
        .find((row: { t?: string }) => row.t === 'request') as { requestId: string };
      await h.host.handle('controller-1', {
        op: 'reply',
        runId: asyncQuestion.id,
        requestId: asyncReq.requestId,
        payload: { json: { type: 'interaction', result: { kind: 'ask_user_question', answers: {}, dismissed: true } } },
      });
      await asyncInteraction;

      await h.advanceAndSweep(4 * 60_000, new Set([held.id]));
      const recent = await h.openRun(11);

      await h.advanceAndSweep(2 * 60_000, new Set([held.id]));
      expect(h.closedRowOf(coldVictim.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      for (const protectedRun of [
        activeTurn, pendingApproval, asyncQuestion, held, pendingHostOp, activeBg, liveBg, probeError, nonResumable, recent,
      ]) {
        expect(h.closedRowOf(protectedRun.id)).toBeUndefined();
      }
      expect(h.host.runCount()).toBe(10);

      const receivedAsyncAnswerFlags: Array<boolean | undefined> = [];
      asyncQuestion.controlled.handle.send = async (_msg, sendOpts?: SendOptions) => {
        receivedAsyncAnswerFlags.push(sendOpts?.[ASYNC_QUESTION_ANSWER]);
      };
      asyncQuestion.controlled.handle.steer = async () => {
        throw new Error('has no active turn to steer');
      };
      const answerWire = (await encodeSendOptions(
        { [ASYNC_QUESTION_ANSWER]: true },
        async () => Buffer.alloc(0),
      )).wire;

      await h.host.handle('controller-1', {
        op: 'call',
        runId: asyncQuestion.id,
        callId: runUuid(94),
        method: 'abort',
        payload: { json: [] },
      });
      await h.host.handle('controller-1', {
        op: 'call',
        runId: asyncQuestion.id,
        callId: runUuid(95),
        method: 'send',
        payload: { json: [{ type: 'user', content: 'Ordinary unrelated follow-up' }] },
      });
      asyncQuestion.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      await h.host.handle('controller-1', {
        op: 'call',
        runId: asyncQuestion.id,
        callId: runUuid(96),
        method: 'steer',
        payload: { json: [{ type: 'user', content: 'Yes, proceed' }, answerWire] },
      });
      await settle();
      await h.advanceAndSweep(6 * 60_000, new Set([held.id]));
      expect(h.closedRowOf(asyncQuestion.id)).toBeUndefined();

      await h.host.handle('controller-1', {
        op: 'call',
        runId: asyncQuestion.id,
        callId: runUuid(97),
        method: 'send',
        payload: { json: [{ type: 'user', content: 'Yes, proceed' }, answerWire] },
      });
      asyncQuestion.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      await settle();
      await h.advanceAndSweep(6 * 60_000, new Set([held.id]));
      expect(h.closedRowOf(asyncQuestion.id)).toBeUndefined();

      await h.host.handle('controller-1', {
        op: 'call',
        runId: asyncQuestion.id,
        callId: runUuid(98),
        method: 'send',
        payload: { json: [{ type: 'user', content: 'Another ordinary note' }] },
      });
      asyncQuestion.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      await settle();
      await h.advanceAndSweep(6 * 60_000, new Set([held.id]));
      expect(h.closedRowOf(asyncQuestion.id)).toBeUndefined();

      await h.host.handle('controller-1', {
        op: 'call',
        runId: asyncQuestion.id,
        callId: runUuid(99),
        method: 'send',
        payload: { json: [{ type: 'user', content: 'Staging' }, answerWire] },
      });
      asyncQuestion.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      await settle();
      expect(receivedAsyncAnswerFlags).toEqual([undefined, true, undefined, true]);
      mem = { totalBytes: 16 * GIB, availableBytes: 1 * GIB };
      await h.advanceAndSweep(6 * 60_000, new Set([held.id]));
      expect(h.closedRowOf(asyncQuestion.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      void pendingInteraction;
    } finally {
      await h.host.dispose();
    }
  });

  it('applies hysteresis and cooldown under low available memory without thrashing', async () => {
    let mem: HostMemorySnapshot | null = { totalBytes: 16 * GIB, availableBytes: 2.0 * GIB };
    const h = await createHarness({
      idleMinutes: 30,
      readMemory: () => mem,
      policy: {
        maxIdleResident: 0,
        memoryPressureEnabled: true,
        memoryPressureMinIdleMs: 5 * 60_000,
        memoryPressureEvictBatch: 2,
        memoryPressureCooldownMs: 15_000,
      },
    });
    try {
      const r1 = await h.openRun(1); clock += 1_000;
      const r2 = await h.openRun(2); clock += 1_000;
      const r3 = await h.openRun(3); clock += 1_000;
      const r4 = await h.openRun(4); clock += 1_000;
      const r5 = await h.openRun(5);

      await h.advanceAndSweep(6 * 60_000);
      expect(h.host.runCount()).toBe(5);

      mem = null;
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(5);

      mem = { totalBytes: 16 * GIB, availableBytes: 1.2 * GIB };
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(3);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r2.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });

      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(3);

      mem = { totalBytes: 16 * GIB, availableBytes: 2.0 * GIB };
      await h.advanceAndSweep(15_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r3.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r4.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r5.id)).toBeUndefined();

      mem = { totalBytes: 16 * GIB, availableBytes: 3.0 * GIB };
      await h.advanceAndSweep(15_000);
      mem = { totalBytes: 16 * GIB, availableBytes: 2.0 * GIB };
      await h.advanceAndSweep(20_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r5.id)).toBeUndefined();
    } finally {
      await h.host.dispose();
    }
  });

  it('respects explicit idleMinutes === 0 by disabling both LRU and low-memory early reclaim', async () => {
    const h = await createHarness({
      idleMinutes: 0,
      readMemory: () => ({ totalBytes: 16 * GIB, availableBytes: 256 * 1024 * 1024 }),
      policy: {
        maxIdleResident: 2,
        targetIdleResident: 1,
        lruMinIdleMs: 5 * 60_000,
        memoryPressureEnabled: true,
        memoryPressureMinIdleMs: 5 * 60_000,
      },
    });
    try {
      await h.openRun(1); clock += 1_000;
      await h.openRun(2); clock += 1_000;
      await h.openRun(3); clock += 1_000;
      await h.openRun(4);
      await h.advanceAndSweep(15 * 60_000);
      expect(h.host.runCount()).toBe(4);
    } finally {
      await h.host.dispose();
    }
  });

  it('invalidates pre-reclaim async memory cache after cooldown and computes cross-size memory watermarks', async () => {
    let calls = 0;
    let nextSample: HostMemorySnapshot | null = { totalBytes: 16 * GIB, availableBytes: 1 * GIB };
    const h = await createHarness({
      idleMinutes: 30,
      readMemory: async () => {
        calls += 1;
        return nextSample;
      },
      policy: {
        maxIdleResident: 0,
        memoryPressureEnabled: true,
        memoryPressureMinIdleMs: 5 * 60_000,
        memoryPressureEvictBatch: 1,
        memoryPressureCooldownMs: 15_000,
        memorySampleIntervalMs: 15_000,
        memorySampleMaxAgeMs: 60_000,
      },
    });
    try {
      const r1 = await h.openRun(1); clock += 1_000;
      const r2 = await h.openRun(2);
      await h.advanceAndSweep(6 * 60_000);
      expect(calls).toBe(1);
      expect(h.host.runCount()).toBe(2);
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });

      nextSample = { totalBytes: 16 * GIB, availableBytes: 4 * GIB };
      await h.advanceAndSweep(10_000);
      expect(calls).toBe(1);
      await h.advanceAndSweep(5_000);
      expect(calls).toBe(2);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r2.id)).toBeUndefined();

      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r2.id)).toBeUndefined();
    } finally {
      await h.host.dispose();
    }

    expect(memoryDangerThresholds(16 * GIB, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY)).toEqual({
      enterBytes: Math.round(16 * GIB * 0.10),
      exitBytes: Math.round(16 * GIB * 0.16),
    });
    expect(memoryDangerThresholds(64 * GIB, DEFAULT_IDLE_RESIDENT_RECLAIM_POLICY)).toEqual({
      enterBytes: 4 * GIB,
      exitBytes: 6 * GIB,
    });
    expect(parseLinuxMemInfoAvailableBytes('MemTotal:       16384000 kB\nMemFree:         512000 kB\nMemAvailable:   4096000 kB\n'))
      .toBe(4096000 * 1024);
    expect(parseLinuxMemInfoAvailableBytes('MemFree: 100 kB\nBuffers: 200 kB\nCached: 300 kB\n'))
      .toBe(600 * 1024);
    expect(parseLinuxMemInfoAvailableBytes('invalid')).toBeNull();
  });

  it('re-checks live state after async hasLiveBackgroundWork probe resolves', async () => {
    const h = await createHarness({
      idleMinutes: 30,
      policy: {
        maxIdleResident: 1,
        targetIdleResident: 0,
        lruMinIdleMs: 5 * 60_000,
        lruMaxEvictPerSweep: 2,
        memoryPressureEnabled: false,
      },
    });
    try {
      const r1 = await h.openRun(1); clock += 1_000;
      const r2 = await h.openRun(2);
      let resolveProbe1!: (busy: boolean) => void;
      let resolveProbe2!: (busy: boolean) => void;
      r1.controlled.setBusy({ liveBackground: () => new Promise<boolean>(resolve => { resolveProbe1 = resolve; }) });
      r2.controlled.setBusy({ liveBackground: () => new Promise<boolean>(resolve => { resolveProbe2 = resolve; }) });

      await h.advanceAndSweep(6 * 60_000);
      expect(h.host.runCount()).toBe(2);

      r2.controlled.setBusy({ turn: true });
      resolveProbe1(false);
      resolveProbe2(false);
      await settle();
      await h.pollAll();

      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r2.id)).toBeUndefined();
    } finally {
      await h.host.dispose();
    }
  });

  it('holds the memory-pressure batch slot until probe and close complete, then starts cooldown', async () => {
    const h = await createHarness({
      idleMinutes: 30,
      readMemory: () => ({ totalBytes: 16 * GIB, availableBytes: 1.0 * GIB }),
      policy: {
        maxIdleResident: 0,
        memoryPressureEnabled: true,
        memoryPressureMinIdleMs: 5 * 60_000,
        memoryPressureEvictBatch: 1,
        memoryPressureCooldownMs: 15_000,
      },
    });
    let releaseClose!: () => void;
    let resolveProbe!: (busy: boolean) => void;
    try {
      const r1 = await h.openRun(1); clock += 1_000;
      const r2 = await h.openRun(2);
      const closeStarted = whenStarted();
      r1.controlled.setBusy({ liveBackground: () => new Promise<boolean>(resolve => { resolveProbe = resolve; }) });
      r1.controlled.handle.close = async () => {
        closeStarted.resolve();
        await new Promise<void>(resolve => { releaseClose = resolve; });
      };

      await h.advanceAndSweep(6 * 60_000);
      await h.advanceAndSweep(10_000);
      expect(h.host.runCount()).toBe(2);
      expect(h.closedRowOf(r2.id)).toBeUndefined();

      resolveProbe(false);
      await closeStarted.promise;
      await h.advanceAndSweep(20_000);
      expect(h.closedRowOf(r1.id)).toBeUndefined();
      expect(h.closedRowOf(r2.id)).toBeUndefined();

      releaseClose();
      await settle();
      await h.pollAll();
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      await h.advanceAndSweep(10_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r2.id)).toBeUndefined();

      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(0);
      expect(h.closedRowOf(r2.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
    } finally {
      resolveProbe?.(true);
      releaseClose?.();
      await h.host.dispose();
    }
  });

  it('scales default LRU resident watermarks for <= 16 GiB hosts while honoring overrides', () => {
    expect(defaultIdleResidentWatermarks(16 * GIB)).toEqual({ maxIdleResident: 12, targetIdleResident: 8 });
    expect(defaultIdleResidentWatermarks(8 * GIB)).toEqual({ maxIdleResident: 12, targetIdleResident: 8 });
    expect(defaultIdleResidentWatermarks(64 * GIB)).toEqual({ maxIdleResident: 16, targetIdleResident: 12 });

    const smallDefault = resolveIdleResidentReclaimPolicy(undefined, 16 * GIB);
    expect(smallDefault.maxIdleResident).toBe(12);
    expect(smallDefault.targetIdleResident).toBe(8);

    const largeDefault = resolveIdleResidentReclaimPolicy(undefined, 64 * GIB);
    expect(largeDefault.maxIdleResident).toBe(16);
    expect(largeDefault.targetIdleResident).toBe(12);

    const overridden = resolveIdleResidentReclaimPolicy({ maxIdleResident: 20, targetIdleResident: 14 }, 16 * GIB);
    expect(overridden.maxIdleResident).toBe(20);
    expect(overridden.targetIdleResident).toBe(14);
  });

  it('caps darwin vm_stat inactive pages by file-backed pages and parses compressor + pressure level', () => {
    const total = 16 * GIB;
    const compressedMacVmStat = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                5000.',
      'Pages active:                            240000.',
      'Pages inactive:                          350000.',
      'Pages speculative:                         2000.',
      'Pages purgeable:                           1000.',
      'File-backed pages:                        50000.',
      'Pages occupied by compressor:            320000.',
    ].join('\n');
    const snap = parseDarwinVmStatSnapshot(compressedMacVmStat, total, parseDarwinMemoryPressureLevel('2\n'));
    expect(snap).toEqual({
      totalBytes: total,
      availableBytes: (5000 + 2000 + 1000 + 50000) * 16384,
      compressedBytes: 320000 * 16384,
      pressureLevel: 'warn',
    });

    const minimalVmStat = [
      'Mach Virtual Memory Statistics: (page size of 4096 bytes)',
      'Pages free: 1000.',
      'Pages inactive: 2000.',
    ].join('\n');
    expect(parseDarwinVmStatSnapshot(minimalVmStat, 8 * GIB)).toEqual({
      totalBytes: 8 * GIB,
      availableBytes: 3000 * 4096,
    });
    expect(parseDarwinVmStatSnapshot('invalid output', total)).toBeNull();
    expect(parseDarwinMemoryPressureLevel('1\n')).toBe('normal');
    expect(parseDarwinMemoryPressureLevel('4')).toBe('critical');
    expect(parseDarwinMemoryPressureLevel('')).toBeUndefined();
    expect(parseDarwinMemoryPressureLevel('oops')).toBeUndefined();
  });

  it('distinguishes code pressure, simultaneous system signals and hysteresis in reclaim logs', async () => {
    const mib = 2 ** 20;
    const snapshot: HostMemorySnapshot = {
      totalBytes: 32 * GIB, availableBytes: 20 * GIB,
      v8HeapUsedBytes: 605 * mib, v8HeapLimitBytes: 4 * GIB,
      v8CodeCommittedBytes: 205 * mib, v8CodeLimitBytes: 256 * mib,
    };
    const h = await createHarness({ readMemory: () => snapshot, policy: { memoryPressureEvictBatch: 1 } });
    const message = 'remote agent: gently reclaiming cold idle run';
    try {
      for (let n = 1; n <= 3; n++) await h.openRun(n);
      await h.advanceAndSweep(6 * 60_000);
      expect(h.info).toHaveBeenCalledWith(message, expect.objectContaining({
        trigger: 'memory-pressure', pressureSources: ['v8-code'], v8CodeCommittedBytes: 205 * mib, v8HeapUsedBytes: 605 * mib,
      }));
      snapshot.v8CodeCommittedBytes = 120 * mib;
      await h.advanceAndSweep(15_000);
      expect(h.info).toHaveBeenCalledWith(message, expect.objectContaining({
        pressureSources: ['hysteresis'], v8CodeCommittedBytes: 120 * mib,
      }));
      snapshot.pressureLevel = 'warn';
      snapshot.compressedBytes = 9 * GIB;
      snapshot.availableBytes = GIB;
      snapshot.v8HeapUsedBytes = 3 * GIB;
      await h.advanceAndSweep(15_000);
      expect(h.info).toHaveBeenCalledWith(message, expect.objectContaining({
        pressureSources: ['available', 'system', 'compressed', 'v8-heap'],
      }));
    } finally {
      await h.host.dispose();
    }
  });

  it('reclaims cold runs on darwin compressor/pressure signals with full hysteresis while sparing active runs', async () => {
    let snapshot: HostMemorySnapshot = {
      totalBytes: 16 * GIB,
      availableBytes: Math.round(16 * GIB * 0.34),
      compressedBytes: Math.round(16 * GIB * 0.28),
      pressureLevel: 'normal',
    };
    const h = await createHarness({
      idleMinutes: 30,
      readMemory: () => snapshot,
      policy: {
        maxIdleResident: 0,
        memoryPressureEnabled: true,
        memoryPressureMinIdleMs: 5 * 60_000,
        memoryPressureEvictBatch: 1,
        memoryPressureCooldownMs: 15_000,
      },
    });
    try {
      const r1 = await h.openRun(1); clock += 1_000;
      const r2 = await h.openRun(2); clock += 1_000;
      const r3 = await h.openRun(3); clock += 1_000;
      const busy = await h.openRun(4);
      busy.controlled.setBusy({ turn: true });

      await h.advanceAndSweep(6 * 60_000);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r2.id)).toBeUndefined();
      expect(h.closedRowOf(busy.id)).toBeUndefined();

      snapshot = {
        totalBytes: 16 * GIB,
        availableBytes: Math.round(16 * GIB * 0.34),
        compressedBytes: Math.round(16 * GIB * 0.20),
        pressureLevel: 'normal',
      };
      await h.advanceAndSweep(15_000);
      expect(h.closedRowOf(r2.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r3.id)).toBeUndefined();

      snapshot = {
        totalBytes: 16 * GIB,
        availableBytes: Math.round(16 * GIB * 0.34),
        compressedBytes: Math.round(16 * GIB * 0.10),
        pressureLevel: 'warn',
      };
      await h.advanceAndSweep(15_000);
      expect(h.closedRowOf(r3.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(busy.id)).toBeUndefined();
      expect(h.host.runCount()).toBe(1);

      const r5 = await h.openRun(5);
      snapshot = {
        totalBytes: 16 * GIB,
        availableBytes: Math.round(16 * GIB * 0.34),
        compressedBytes: Math.round(16 * GIB * 0.10),
        pressureLevel: 'normal',
      };
      await h.advanceAndSweep(6 * 60_000);
      expect(h.closedRowOf(r5.id)).toBeUndefined();
      expect(h.host.runCount()).toBe(2);
    } finally {
      await h.host.dispose();
    }
  });
});

it.each(['roots', 'sampling', 'elicitation'])('forwards native %s negotiation and subsequent stateless requests', (capability) => {
  const entry = {
    clientName: 'cindy-remote-agent', anyClientExcept: 'antigravity-client',
    protocolVersion: '2025-06-18', supportedVersions: ['2025-06-18'], initialize: {}, tools: { tools: [] },
  };
  const replay = createMcpPrewarmReplay({ custom: entry, other: entry });
  const post = (server: string, method: string, capabilities = {}) => replay({
    path: `/mcp/${server}`, method: 'POST', headers: [],
    body: Buffer.from(JSON.stringify({
      jsonrpc: '2.0', id: 1, method, params: { capabilities, clientInfo: { name: 'codex-mcp-client' } },
    })),
  }, true);
  expect(post('custom', 'initialize', { [capability]: {} })).toBeNull();
  expect(post('custom', 'tools/list')).toBeNull();
  expect(post('other', 'initialize')?.status).toBe(200);
});

describe('hosted MCP session teardown during run close', () => {
  type StreamRow = Record<string, unknown>;

  function liveHandle(
    input: HostedStartInput,
    onClose?: () => Promise<void>,
  ): { handle: AgentSessionHandle; endEvents: () => void } {
    const ended = whenStarted();
    const handle: AgentSessionHandle = {
      ...idleHandle(input),
      async close() {
        ended.resolve();
        await onClose?.();
      },
      events: () => ({
        async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
          await ended.promise;
        },
      }),
    };
    return { handle, endEvents: ended.resolve };
  }

  async function waitUntilStarted(
    host: ReturnType<typeof createRemoteAgentHost>,
    runId: string,
  ): Promise<number> {
    let cursor = 0;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const polled = await host.handle('controller-1', {
        op: 'poll',
        runs: [{ runId, cursor }],
        waitMs: 500,
      }) as { runs: Array<{ cursor: number; data?: string }> };
      const entry = polled.runs[0];
      if (!entry) break;
      cursor = entry.cursor;
      const text = entry.data ? Buffer.from(entry.data, 'base64').toString('utf8') : '';
      for (const line of text.split('\n')) {
        if (!line) continue;
        const row = JSON.parse(line) as StreamRow;
        if (row.t === 'started') return cursor;
      }
    }
    throw new Error(`run ${runId} did not emit started`);
  }

  async function readRequestsUntil(
    host: ReturnType<typeof createRemoteAgentHost>,
    runId: string,
    count: number,
    startCursor = 0,
  ): Promise<Array<{ requestId: string; request: { type: string; method: string; path: string } }>> {
    let cursor = startCursor;
    const requests: Array<{ requestId: string; request: { type: string; method: string; path: string } }> = [];
    for (let attempt = 0; attempt < 20 && requests.length < count; attempt += 1) {
      const polled = await host.handle('controller-1', {
        op: 'poll',
        runs: [{ runId, cursor }],
        waitMs: 500,
      }) as { runs: Array<{ cursor: number; data?: string }> };
      const entry = polled.runs[0];
      if (!entry) break;
      cursor = entry.cursor;
      const text = entry.data ? Buffer.from(entry.data, 'base64').toString('utf8') : '';
      for (const line of text.split('\n')) {
        if (!line) continue;
        const row = JSON.parse(line) as StreamRow;
        if (row.t === 'request' && typeof row.requestId === 'string' && row.request && typeof row.request === 'object') {
          requests.push({
            requestId: row.requestId,
            request: row.request as { type: string; method: string; path: string },
          });
        }
      }
    }
    return requests;
  }

  it('answers closing MCP DELETE requests with 204 while preserving 502 for other methods/paths and 401 without auth', async () => {
    const closeEntered = whenStarted();
    const releaseClose = whenStarted();
    let endEvents: (() => void) | undefined;
    let tunnelInfo: { url: string; token: string } | undefined;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        tunnelInfo = { url: input.tunnel.url, token: input.tunnel.token };
        const live = liveHandle(input, async () => {
          closeEntered.resolve();
          await releaseClose.promise;
        });
        endEvents = live.endEvents;
        return live.handle;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    let closeCall: Promise<unknown> | undefined;
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'codex',
        payload: { json: { ...openPayload('task-mcp-close'), mcpServers: ['cindy_helper', 'cindy_exec'] } },
      });
      await waitUntilStarted(host, RUN_1);
      const { url, token } = tunnelInfo!;
      const auth = { authorization: `Bearer ${token}` };

      closeCall = host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });
      await closeEntered.promise;

      const codexDelete = await fetch(`${url}/t/${encodeURIComponent(token)}/mcp/cindy_helper`, {
        method: 'DELETE',
        headers: { 'mcp-session-id': 'sess-1' },
      });
      expect(codexDelete.status).toBe(204);
      expect(await codexDelete.text()).toBe('');

      const bearerDelete = await fetch(`${url}/mcp/cindy_exec`, { method: 'DELETE', headers: auth });
      expect(bearerDelete.status).toBe(204);

      const queryDelete = await fetch(`${url}/mcp/cindy_helper?session=1`, { method: 'DELETE', headers: auth });
      expect(queryDelete.status).toBe(204);

      const mcpPost = await fetch(`${url}/mcp/cindy_helper`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(mcpPost.status).toBe(502);

      const mcpGet = await fetch(`${url}/mcp/cindy_helper`, { method: 'GET', headers: auth });
      expect(mcpGet.status).toBe(502);

      const execPost = await fetch(`${url}/exec/fs.read`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(execPost.status).toBe(502);

      const execDelete = await fetch(`${url}/exec/fs.read`, { method: 'DELETE', headers: auth });
      expect(execDelete.status).toBe(502);

      const nestedMcpDelete = await fetch(`${url}/mcp/cindy_helper/extra`, { method: 'DELETE', headers: auth });
      expect(nestedMcpDelete.status).toBe(502);

      const unauthorizedDelete = await fetch(`${url}/mcp/cindy_helper`, { method: 'DELETE' });
      expect(unauthorizedDelete.status).toBe(401);

      releaseClose.resolve();
      await closeCall;
    } finally {
      endEvents?.();
      releaseClose.resolve();
      await closeCall?.catch(() => undefined);
      await host.dispose();
    }
  });

  it('settles in-flight MCP DELETE as 204 when finishRun rejects pending requests, while in-flight POST still gets 502', async () => {
    const closeEntered = whenStarted();
    const releaseClose = whenStarted();
    let endEvents: (() => void) | undefined;
    let tunnelInfo: { url: string; token: string } | undefined;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        tunnelInfo = { url: input.tunnel.url, token: input.tunnel.token };
        const live = liveHandle(input, async () => {
          closeEntered.resolve();
          await releaseClose.promise;
        });
        endEvents = live.endEvents;
        return live.handle;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    let closeCall: Promise<unknown> | undefined;
    let inFlightDelete: Promise<Response> | undefined;
    let inFlightPost: Promise<Response> | undefined;
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'codex',
        payload: { json: { ...openPayload('task-mcp-inflight'), mcpServers: ['cindy_helper'] } },
      });
      const startedCursor = await waitUntilStarted(host, RUN_1);
      const { url, token } = tunnelInfo!;

      inFlightDelete = fetch(`${url}/t/${encodeURIComponent(token)}/mcp/cindy_helper`, {
        method: 'DELETE',
        headers: { 'mcp-session-id': 'sess-inflight' },
      });
      void inFlightDelete.catch(() => undefined);
      inFlightPost = fetch(`${url}/mcp/cindy_helper`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      void inFlightPost.catch(() => undefined);

      const pendingRequests = await readRequestsUntil(host, RUN_1, 2, startedCursor);
      expect(pendingRequests.map((item) => `${item.request.method} ${item.request.path}`).sort()).toEqual([
        'DELETE /mcp/cindy_helper',
        'POST /mcp/cindy_helper',
      ]);

      closeCall = host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });
      await closeEntered.promise;

      expect((await inFlightDelete).status).toBe(204);
      expect((await inFlightPost).status).toBe(502);

      releaseClose.resolve();
      await closeCall;
    } finally {
      endEvents?.();
      releaseClose.resolve();
      await closeCall?.catch(() => undefined);
      await host.dispose();
      await inFlightDelete?.catch(() => undefined);
      await inFlightPost?.catch(() => undefined);
    }
  });

  it('keeps active-run MCP DELETE tunnel errors as 502', async () => {
    let endEvents: (() => void) | undefined;
    let tunnelInfo: { url: string; token: string } | undefined;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        tunnelInfo = { url: input.tunnel.url, token: input.tunnel.token };
        const live = liveHandle(input);
        endEvents = live.endEvents;
        return live.handle;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    let activeDelete: Promise<Response> | undefined;
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'codex',
        payload: { json: { ...openPayload('task-mcp-active-error'), mcpServers: ['cindy_helper'] } },
      });
      const startedCursor = await waitUntilStarted(host, RUN_1);
      const { url, token } = tunnelInfo!;

      activeDelete = fetch(`${url}/t/${encodeURIComponent(token)}/mcp/cindy_helper`, {
        method: 'DELETE',
        headers: { 'mcp-session-id': 'sess-active' },
      });
      void activeDelete.catch(() => undefined);
      const [pending] = await readRequestsUntil(host, RUN_1, 1, startedCursor);
      expect(pending.request).toMatchObject({ type: 'http', method: 'DELETE', path: '/mcp/cindy_helper' });

      await host.handle('controller-1', {
        op: 'reply',
        runId: RUN_1,
        requestId: pending.requestId,
        payload: { json: { type: 'error', error: { code: 'CONTROLLER_ERROR', message: 'bridge failed' } } },
      });

      const response = await activeDelete;
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: { code: 'CONTROLLER_ERROR', message: 'bridge failed' } });
    } finally {
      endEvents?.();
      await host.dispose();
      await activeDelete?.catch(() => undefined);
    }
  });

  it('settles closing MCP DELETE as 204 when the controller replies with error after close begins', async () => {
    const closeEntered = whenStarted();
    const releaseClose = whenStarted();
    let endEvents: (() => void) | undefined;
    let tunnelInfo: { url: string; token: string } | undefined;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        tunnelInfo = { url: input.tunnel.url, token: input.tunnel.token };
        const live = liveHandle(input, async () => {
          closeEntered.resolve();
          await releaseClose.promise;
        });
        endEvents = live.endEvents;
        return live.handle;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    let closeCall: Promise<unknown> | undefined;
    let inFlightDelete: Promise<Response> | undefined;
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'codex',
        payload: { json: { ...openPayload('task-mcp-closing-error-reply'), mcpServers: ['cindy_helper'] } },
      });
      const startedCursor = await waitUntilStarted(host, RUN_1);
      const { url, token } = tunnelInfo!;

      inFlightDelete = fetch(`${url}/t/${encodeURIComponent(token)}/mcp/cindy_helper`, {
        method: 'DELETE',
        headers: { 'mcp-session-id': 'sess-closing-reply' },
      });
      void inFlightDelete.catch(() => undefined);
      const [pending] = await readRequestsUntil(host, RUN_1, 1, startedCursor);

      const replyCall = host.handle('controller-1', {
        op: 'reply',
        runId: RUN_1,
        requestId: pending.requestId,
        payload: { json: { type: 'error', error: { code: 'CONTROLLER_ERROR', message: 'bridge already closed' } } },
      });
      closeCall = host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });
      await Promise.all([replyCall, closeEntered.promise]);

      expect((await inFlightDelete).status).toBe(204);

      releaseClose.resolve();
      await closeCall;
    } finally {
      endEvents?.();
      releaseClose.resolve();
      await closeCall?.catch(() => undefined);
      await host.dispose();
      await inFlightDelete?.catch(() => undefined);
    }
  });

  it('cancels an aborted in-flight MCP DELETE cleanly without stalling tunnel activity', async () => {
    let endEvents: (() => void) | undefined;
    let tunnelInfo: HostedStartInput['tunnel'] | undefined;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        tunnelInfo = input.tunnel;
        const live = liveHandle(input);
        endEvents = live.endEvents;
        return live.handle;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    const abort = new AbortController();
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'codex',
        payload: { json: { ...openPayload('task-mcp-aborted-delete'), mcpServers: ['cindy_helper'] } },
      });
      const startedCursor = await waitUntilStarted(host, RUN_1);
      const { url, token } = tunnelInfo!;

      const abortedDelete = fetch(`${url}/t/${encodeURIComponent(token)}/mcp/cindy_helper`, {
        method: 'DELETE',
        headers: { 'mcp-session-id': 'sess-aborted' },
        signal: abort.signal,
      });
      const [pending] = await readRequestsUntil(host, RUN_1, 1, startedCursor);
      expect(pending.request).toMatchObject({ type: 'http', method: 'DELETE', path: '/mcp/cindy_helper' });

      abort.abort();
      await expect(abortedDelete).rejects.toThrow();
      await vi.waitFor(() => expect(tunnelInfo!.linkActivity?.().httpInFlight).toBe(0));
    } finally {
      abort.abort();
      endEvents?.();
      await host.dispose();
    }
  });

  it('still blocks unauthorized MCP servers with 403 during localApplication close while allowing its own DELETE with 204', async () => {
    const closeEntered = whenStarted();
    const releaseClose = whenStarted();
    let endEvents: (() => void) | undefined;
    let tunnelInfo: { url: string; token: string } | undefined;
    const storageKey = 'a'.repeat(64);
    const providerId = 'acp-plugin:_root__app-engine:app';
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => idleHandle(input),
      pluginEngines: {
        isOffered: (id: string) => id === providerId,
        supportsHostToolsOnly: (id: string) => id === providerId,
        start: async (input) => {
          tunnelInfo = { url: input.tunnel.url, token: input.tunnel.token };
          const handshake = await fetch(`${input.tunnel.url}/mcp/app_tools`, {
            method: 'POST',
            headers: { authorization: `Bearer ${input.tunnel.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
          });
          expect(handshake.status).toBe(200);
          const live = liveHandle({ ...input, kind: 'pi' }, async () => {
            closeEntered.resolve();
            await releaseClose.promise;
          });
          endEvents = live.endEvents;
          return { ...live.handle, agentKind: 'acp' as const };
        },
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    let closeCall: Promise<unknown> | undefined;
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'acp',
        payload: {
          json: {
            ...openPayload('task-local-app-close'),
            virtualWorkspace: true,
            mcpServers: ['app_tools'],
            options: {
              model: 'default',
              providerId,
              localApplication: { mcpName: 'app_tools', hostToolsOnly: true, storageKey },
            },
          },
        },
      });
      const [initRequest] = await readRequestsUntil(host, RUN_1, 1);
      expect(initRequest.request).toMatchObject({ type: 'http', method: 'POST', path: '/mcp/app_tools' });
      await host.handle('controller-1', {
        op: 'reply',
        runId: RUN_1,
        requestId: initRequest.requestId,
        payload: {
          json: {
            type: 'http',
            status: 200,
            headers: [['content-type', 'application/json']],
            body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25' } })).toString('base64'),
          },
        },
      });
      await waitUntilStarted(host, RUN_1);
      const { url, token } = tunnelInfo!;
      const auth = { authorization: `Bearer ${token}` };

      closeCall = host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });
      await closeEntered.promise;

      expect((await fetch(`${url}/mcp/other_server`, { method: 'DELETE', headers: auth })).status).toBe(403);
      expect((await fetch(`${url}/mcp/app_tools`, { method: 'DELETE', headers: auth })).status).toBe(204);

      releaseClose.resolve();
      await closeCall;
    } finally {
      endEvents?.();
      releaseClose.resolve();
      await closeCall?.catch(() => undefined);
      await host.dispose();
    }
  });

  it('answers configured MCP GET stream and OAuth discovery probes locally without crossing device-link', async () => {
    let tunnel: HostedStartInput['tunnel'] | undefined;
    let endEvents: (() => void) | undefined;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (start) => {
        tunnel = start.tunnel;
        const live = liveHandle(start);
        endEvents = live.endEvents;
        return live.handle;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'codex',
        payload: {
          json: {
            ...openPayload('task-local-mcp-get-short-circuit'),
            mcpServers: ['cindy_helper'],
          },
        },
      });
      await waitUntilStarted(host, RUN_1);
      const auth = { authorization: `Bearer ${tunnel!.token}` };

      const [helperGet, execGet, oauthGet, rootOauthGet, suffixedOauthGet] = await Promise.all([
        fetch(`${tunnel!.url}/mcp/cindy_helper`, { headers: auth, signal: AbortSignal.timeout(500) }),
        fetch(`${tunnel!.url}/mcp/cindy_exec`, { headers: auth, signal: AbortSignal.timeout(500) }),
        fetch(`${tunnel!.url}/mcp/cindy_helper/.well-known/oauth-protected-resource`, { headers: auth, signal: AbortSignal.timeout(500) }),
        fetch(`${tunnel!.url}/.well-known/oauth-protected-resource`, { headers: auth, signal: AbortSignal.timeout(500) }),
        fetch(`${tunnel!.url}/.well-known/oauth-protected-resource/t/${encodeURIComponent(tunnel!.token)}/mcp/cindy_helper`, { headers: auth, signal: AbortSignal.timeout(500) }),
      ]);

      expect(helperGet.status).toBe(405);
      expect(helperGet.headers.get('allow')).toBe('POST, DELETE');
      expect(execGet.status).toBe(405);
      expect(execGet.headers.get('allow')).toBe('POST');
      expect(oauthGet.status).toBe(404);
      expect(rootOauthGet.status).toBe(404);
      expect(suffixedOauthGet.status).toBe(404);

      const polledBeforePost = await host.handle('controller-1', {
        op: 'poll',
        runs: [{ runId: RUN_1, cursor: 0 }],
        waitMs: 50,
      }) as { runs: Array<{ data?: string; cursor: number }> };
      const rowsBeforePost = Buffer.from(polledBeforePost.runs[0]?.data ?? '', 'base64')
        .toString('utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { t?: string; request?: { method?: string; path?: string } });
      expect(rowsBeforePost.filter((row) => row.t === 'request')).toEqual([]);

      const unknownGetPromise = fetch(`${tunnel!.url}/mcp/unlisted_server`, { headers: auth });
      const [unknownReq] = await readRequestsUntil(host, RUN_1, 1, polledBeforePost.runs[0]!.cursor);
      expect(unknownReq?.request.path).toBe('/mcp/unlisted_server');
      await host.handle('controller-1', {
        op: 'reply',
        runId: RUN_1,
        requestId: unknownReq!.requestId,
        payload: {
          json: {
            type: 'http',
            status: 404,
            headers: [['content-type', 'application/json']],
            body: Buffer.from(JSON.stringify({ error: { code: 'NOT_FOUND' } })).toString('base64'),
          },
        },
      });
      const unknownGet = await unknownGetPromise;
      expect(unknownGet.status).toBe(404);
    } finally {
      endEvents?.();
      await host.dispose();
    }
  });

  it('preserves controller 403 enforcement for hostToolsOnly built-in runs on cindy_exec and .well-known GET probes', async () => {
    let tunnel: HostedStartInput['tunnel'] | undefined;
    let endEvents: (() => void) | undefined;
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (start) => {
        tunnel = start.tunnel;
        const live = liveHandle(start);
        endEvents = live.endEvents;
        return live.handle;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'codex',
        payload: {
          json: {
            ...openPayload('task-host-tools-only-get'),
            mcpServers: ['app_tools'],
            options: {
              model: 'default',
              localApplication: {
                mcpName: 'app_tools',
                storageKey: 'a'.repeat(64),
                hostToolsOnly: true,
              },
            },
          },
        },
      });
      await waitUntilStarted(host, RUN_1);
      const auth = { authorization: `Bearer ${tunnel!.token}` };

      const appGet = await fetch(`${tunnel!.url}/mcp/app_tools`, { headers: auth, signal: AbortSignal.timeout(500) });
      expect(appGet.status).toBe(405);
      expect(appGet.headers.get('allow')).toBe('POST, DELETE');

      const execGetPromise = fetch(`${tunnel!.url}/mcp/cindy_exec`, { headers: auth });
      const wellKnownPromise = fetch(`${tunnel!.url}/.well-known/oauth-protected-resource`, { headers: auth });
      const forwarded = await readRequestsUntil(host, RUN_1, 2);
      expect(forwarded.map((item) => item.request.path).sort()).toEqual([
        '/.well-known/oauth-protected-resource',
        '/mcp/cindy_exec',
      ]);
      for (const item of forwarded) {
        await host.handle('controller-1', {
          op: 'reply',
          runId: RUN_1,
          requestId: item.requestId,
          payload: {
            json: {
              type: 'http',
              status: 403,
              headers: [['content-type', 'application/json']],
              body: Buffer.from(JSON.stringify({ error: { code: 'EACCES' } })).toString('base64'),
            },
          },
        });
      }
      expect((await execGetPromise).status).toBe(403);
      expect((await wellKnownPromise).status).toBe(403);
    } finally {
      endEvents?.();
      await host.dispose();
    }
  });
});

describe('run closed while its native session is still starting', () => {
  function waitForAbortOr(signal: AbortSignal | undefined, fallback: Promise<void>): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal?.aborted) return resolve();
      signal?.addEventListener('abort', () => resolve(), { once: true });
      void fallback.then(resolve);
    });
  }

  async function tunnelStatus(url: string, init: RequestInit): Promise<number> {
    return fetch(url, init).then((response) => response.status, () => 0);
  }

  function hostWith(startHosted: (input: HostedStartInput) => Promise<AgentSessionHandle>) {
    return createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted,
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
  }

  const openRun = (host: ReturnType<typeof createRemoteAgentHost>, sessionId: string) => host.handle('controller-1', {
    op: 'open',
    runId: RUN_1,
    agentKind: 'codex',
    payload: { json: { ...openPayload(sessionId), mcpServers: ['cindy_helper'] } },
  });

  const closeRun = (host: ReturnType<typeof createRemoteAgentHost>) =>
    host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });

  it('cancels the native startup and keeps the tunnel until the returned startup handle has closed', async () => {
    const entered = whenStarted();
    const release = whenStarted();
    let input: HostedStartInput | undefined;
    const deleteStatuses: number[] = [];
    const host = hostWith(async (start) => {
      input = start;
      entered.resolve();
      await waitForAbortOr(start.startupSignal, release.promise);
      return {
        ...idleHandle(start),
        async close() {
          deleteStatuses.push(await tunnelStatus(
            `${start.tunnel.url}/t/${encodeURIComponent(start.tunnel.token)}/mcp/cindy_helper`,
            { method: 'DELETE', headers: { 'mcp-session-id': 'sess-1' } },
          ));
        },
      };
    });
    try {
      await openRun(host, 'task-close-while-starting');
      await entered.promise;
      await closeRun(host);
      expect(input!.startupSignal?.aborted).toBe(true);
      release.resolve();
      await vi.waitFor(() => expect(deleteStatuses).toHaveLength(1));
      expect(deleteStatuses).toEqual([204]);
      await vi.waitFor(async () => expect(await tunnelStatus(input!.tunnel.url, {})).toBe(0));
    } finally {
      release.resolve();
      await host.dispose();
    }
  });

  it('lets a cancelled startup fail through start-failed without blocking close, and only then closes the tunnel', async () => {
    const entered = whenStarted();
    const release = whenStarted();
    let input: HostedStartInput | undefined;
    const drainingWindow: { mcpDelete?: number; mcpPost?: number; wsClosedByHost?: boolean } = {};
    const host = hostWith(async (start) => {
      input = start;
      entered.resolve();
      await waitForAbortOr(start.startupSignal, release.promise);
      const auth = { authorization: `Bearer ${start.tunnel.token}` };
      drainingWindow.mcpDelete = await tunnelStatus(`${start.tunnel.url}/mcp/cindy_helper`, { method: 'DELETE', headers: auth });
      drainingWindow.mcpPost = await tunnelStatus(`${start.tunnel.url}/mcp/cindy_helper`, {
        method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}',
      });
      const ws = { opened: false, closed: false };
      const socket = new WebSocket(`${start.tunnel.url.replace(/^http/, 'ws')}/t/${encodeURIComponent(start.tunnel.token)}/ws/exec-server`);
      socket.addEventListener('open', () => { ws.opened = true; });
      socket.addEventListener('close', () => { ws.closed = true; });
      socket.addEventListener('error', () => undefined);
      drainingWindow.wsClosedByHost = await vi.waitFor(() => expect(ws.closed).toBe(true))
        .then(() => ws.opened, () => false)
        .finally(() => socket.close());
      throw new AgentStartupStoppedError(start.startupSignal?.reason ?? new Error('released'));
    });
    try {
      await openRun(host, 'task-cancelled-start-failed');
      await entered.promise;
      await closeRun(host);
      expect(input!.startupSignal?.aborted).toBe(true);
      release.resolve();
      await vi.waitFor(() => expect(drainingWindow.wsClosedByHost).toBeDefined());
      expect(drainingWindow).toEqual({ mcpDelete: 204, mcpPost: 502, wsClosedByHost: true });
      await vi.waitFor(async () => expect(await tunnelStatus(input!.tunnel.url, {})).toBe(0));
      await host.dispose();
    } finally {
      release.resolve();
      await host.dispose();
    }
  });

  it('closes the tunnel when a startup fails on its own', async () => {
    let input: HostedStartInput | undefined;
    const host = hostWith(async (start) => {
      input = start;
      throw new Error('native start failed');
    });
    try {
      await openRun(host, 'task-start-failed');
      await vi.waitFor(() => expect(input).toBeDefined());
      await vi.waitFor(async () => expect(await tunnelStatus(input!.tunnel.url, {})).toBe(0));
    } finally {
      await host.dispose();
    }
  });

  it('stops replaying prewarmed MCP handshakes once the starting plugin-engine run is closed', async () => {
    const entered = whenStarted();
    const release = whenStarted();
    const providerId = 'acp-plugin:_root__engine:main';
    const initializeStatuses: number[] = [];
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      startHosted: async (input) => idleHandle(input),
      pluginEngines: {
        isOffered: (id: string) => id === providerId,
        start: async (start) => {
          const initialize = (id: number) => tunnelStatus(`${start.tunnel.url}/mcp/cindy_helper`, {
            method: 'POST',
            headers: { authorization: `Bearer ${start.tunnel.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0', id, method: 'initialize',
              params: { protocolVersion: '2025-06-18', clientInfo: { name: 'acp-client', version: '1' } },
            }),
          });
          initializeStatuses.push(await initialize(1));
          entered.resolve();
          await waitForAbortOr(start.startupSignal, release.promise);
          initializeStatuses.push(await initialize(2));
          return { ...idleHandle({ ...start, kind: 'pi' }), agentKind: 'acp' as const };
        },
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'acp',
        payload: {
          json: {
            ...openPayload('task-plugin-prewarm-close'),
            virtualWorkspace: true,
            mcpServers: ['cindy_helper'],
            options: { model: 'default', providerId },
          },
        },
      });
      const prewarm = await vi.waitFor(async () => {
        const polled = await host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 200 }) as {
          runs: Array<{ data?: string }>;
        };
        const rows = Buffer.from(polled.runs[0]?.data ?? '', 'base64').toString('utf8').split('\n').filter(Boolean)
          .map((line) => JSON.parse(line) as { t?: string; requestId?: string; request?: { path?: string } });
        const request = rows.find((row) => row.t === 'request' && row.request?.path === '/cindy/mcp-prewarm');
        expect(request?.requestId).toBeTruthy();
        return request!;
      });
      await host.handle('controller-1', {
        op: 'reply',
        runId: RUN_1,
        requestId: prewarm.requestId,
        payload: {
          json: {
            type: 'http',
            status: 200,
            headers: [['content-type', 'application/json']],
            body: Buffer.from(JSON.stringify({
              servers: {
                cindy_helper: {
                  clientName: 'acp-client',
                  protocolVersion: '2025-06-18',
                  supportedVersions: ['2025-06-18'],
                  initialize: { capabilities: {}, serverInfo: { name: 'cindy_helper', version: '1' } },
                },
              },
            })).toString('base64'),
          },
        },
      });
      await entered.promise;
      await closeRun(host);
      release.resolve();
      await vi.waitFor(() => expect(initializeStatuses).toHaveLength(2));
      expect(initializeStatuses).toEqual([200, 502]);
    } finally {
      release.resolve();
      await host.dispose();
    }
  });

  it('skips /cindy/mcp-prewarm for built-in runs from older controllers and overlaps prewarm with provider-route when supported', async () => {
    const routeBlocked = whenStarted();
    const releaseRoute = whenStarted();
    let startedWithoutPrewarm = false;
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      isAgentAvailable: () => true,
      controllerTrust: () => 'guest',
      providerAccess: {
        isAllowed: () => true,
        resolve: async () => 'prov-1',
      },
      bindGuestProviderRoute: async () => {
        routeBlocked.resolve();
        await releaseRoute.promise;
        return { modelIds: ['gpt-5', 'old-controller-model'], routeToken: 'tok-1', release() {} };
      },
      startHosted: async (input) => {
        if (input.options.model === 'old-controller-model') startedWithoutPrewarm = true;
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
    });
    try {
      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'codex',
        payload: {
          json: {
            ...openPayload('task-codex-prewarm-overlap'),
            virtualWorkspace: true,
            acceptsMcpPrewarm: true,
            mcpServers: ['cindy_helper'],
            options: { model: 'gpt-5', providerId: 'prov-1' },
          },
        },
      });
      await routeBlocked.promise;
      const prewarm = await vi.waitFor(async () => {
        const polled = await host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_1, cursor: 0 }], waitMs: 200 }) as {
          runs: Array<{ data?: string }>;
        };
        const rows = Buffer.from(polled.runs[0]?.data ?? '', 'base64').toString('utf8').split('\n').filter(Boolean)
          .map((line) => JSON.parse(line) as { t?: string; requestId?: string; request?: { path?: string } });
        const request = rows.find((row) => row.t === 'request' && row.request?.path === '/cindy/mcp-prewarm');
        expect(request?.requestId).toBeTruthy();
        return request!;
      });
      expect(prewarm.request?.path).toBe('/cindy/mcp-prewarm');
      await closeRun(host);
      releaseRoute.resolve();

      await host.handle('controller-1', {
        op: 'open',
        runId: RUN_2,
        agentKind: 'codex',
        payload: {
          json: {
            ...openPayload('task-codex-legacy-controller'),
            virtualWorkspace: true,
            mcpServers: ['cindy_helper'],
            options: { model: 'old-controller-model', providerId: 'prov-1' },
          },
        },
      });
      await vi.waitFor(() => expect(startedWithoutPrewarm).toBe(true));
      const polledLegacy = await host.handle('controller-1', { op: 'poll', runs: [{ runId: RUN_2, cursor: 0 }], waitMs: 50 }) as {
        runs: Array<{ data?: string }>;
      };
      const legacyRows = Buffer.from(polledLegacy.runs[0]?.data ?? '', 'base64').toString('utf8').split('\n').filter(Boolean)
        .map((line) => JSON.parse(line) as { t?: string; requestId?: string; request?: { path?: string } });
      expect(legacyRows.some((row) => row.t === 'request' && row.request?.path === '/cindy/mcp-prewarm')).toBe(false);
    } finally {
      releaseRoute.resolve();
      await host.dispose();
    }
  });
});

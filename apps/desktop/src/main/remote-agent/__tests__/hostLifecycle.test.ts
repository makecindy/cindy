/**
 * 被控端任务生命周期收尾：
 *  - 影子工作目录(同步过去的项目与个人说明副本)在任务收尾后删除，替换实例还在用时保留；
 *  - 去重 / 丢弃路径上的上传载荷显式取走，不留着占暂存配额到过期。
 */
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ASYNC_QUESTION_ANSWER, AgentNotAuthenticatedError, AgentStartupCleanupPendingError, AgentStartupResourcesReleasedError, AgentStartupStoppedError, type AgentEvent, type AgentSessionHandle, type SendOptions } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

/** 协议层 id 是 36 位 UUID 形态。 */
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
        // 不产生事件。
      },
    }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  };
}

function makeHost(started: Array<() => void>) {
  return createRemoteAgentHost({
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

/** 把载荷 gzip 后经 upload op 暂存，返回引用(uploadId 分段上传的形态)。 */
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
  // Unit regression: a cancelled open can finish before createRunTunnel returns.
  // Existing disposal tests wait for startHosted, after the tunnel is installed.
  // The real loopback endpoint must stop listening even when it arrives late.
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
    const host = createRemoteAgentHost({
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
    const host = createRemoteAgentHost({ isAgentAvailable: () => true, startHosted: async input => idleHandle(input),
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

    // #7976: disposal returned before recursive deletion finished. Waiting for
    // the native deletion boundary must work even when the filesystem is slow.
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

  // #7991 review: close/revocation can already be finishing when dispose starts.
  // Unit: real close dispatch must retain the workspace until native teardown,
  // preserve the first mode/reason, and coalesce a reentrant revocation request.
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
    const host = createRemoteAgentHost({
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
    // 同一任务重新打开：旧实例让位给新实例，目录按新内容重建。
    await host.handle('controller-1', { op: 'open', runId: RUN_2, agentKind: 'claude-code', payload: await stageUpload(host, UPLOAD_2, openPayload('task-1', [{ path: 'CLAUDE.md', data: Buffer.from('v2').toString('base64') }])) });
    await second.promise;
    const sessionRootPath = sessionRoot('controller-1', 'task-1');
    expect(fs.readFileSync(path.join(sessionRootPath, 'fs', 'Users', 'me', 'proj', 'CLAUDE.md'), 'utf8')).toBe('v2');

    // 旧实例收尾保留期到点后被清理：替换实例还在用，目录必须保留。
    clock += 61_000;
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(fs.existsSync(sessionRootPath)).toBe(true);
    expect(fs.readFileSync(path.join(sessionRootPath, 'fs', 'Users', 'me', 'proj', 'CLAUDE.md'), 'utf8')).toBe('v2');

    // 替换实例也结束后，目录随之删除。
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

    // 同一 runId 重发 open(歧义交付后的重试)：按 id 去重，但载荷要取走。
    const ref2 = await stageUpload(host, UPLOAD_2, payload);
    await host.handle('controller-1', { op: 'open', runId: RUN_1, agentKind: 'claude-code', payload: ref2 });
    await expect(host.handle('controller-1', { op: 'open', runId: RUN_2, agentKind: 'claude-code', payload: ref2 }))
      .rejects.toThrow(/upload is missing or expired/);
    host.dispose();
  });
});

// Unit regression (2026-11-19): a slow controller asks for smaller polls (`maxBytes`). A fixed
// 1.5MB reply could miss the request deadline and be re-read at the same size until the task ended.
describe('poll size', () => {
  it('returns no more than the controller asks for, and the full budget without the field', async () => {
    const emitted = whenStarted();
    const host = createRemoteAgentHost({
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

/*
 * 测试价值
 * - 生产入口与可观察结果：createRemoteAgentHost 的 handle(open / call / poll / caps)与巡检；控制端读到的事件流收尾行与
 *   caps 声明的闲置收回时长。
 * - Bug／规则依据：provider-sharing.md §3「闲置收回由提供方决定」；闲着的任务一直被拉取，原来的「控制端离开」回收永远不触发。
 * - 现有覆盖缺口：上面只覆盖收尾清理；没有用例证明忙的任务不被收回、闲置满时长才收回、收尾行让旧控制端静默收起。
 * - 最小失败输入：设置 1 分钟；回合在跑 / 后台任务 / 待唤醒续跑 / 控制端报 hold / 回退后下一轮没跑完时各推进 2 分钟。
 * - tier：unit，假时钟 + 假 setInterval，Agent 是内存假句柄。
 */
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
    const host = createRemoteAgentHost({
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
    /** 控制端照常拉取(闲着的任务也一直在拉)，推进时钟并跑一轮巡检。 */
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

  // #16159: only the same-account controller can close the pinned idle native run.
  it.each([true, false])('returns a Worker stop receipt only after native close (failure=%s)', async failure => {
    const busy = { turn: true, background: 0, wake: 0 };
    const { host, handle, pass } = await openBusy(0, busy);
    const target = { op: 'worker-archive', sessionId: 'task-1' };
    const stop = { ...target, runId: RUN_1 };
    const close = vi.spyOn(handle(), 'close');
    try {
      // A missing scope can now return a recovery receipt, but never the
      // other controller's actual run or authorization to stop it.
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

  // #16159: exercise stream expiry and a new, successfully closed generation.
  // Reinstalling a host in the same process drops the receipt cache, not its epoch.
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
    const makeRestarted = () => createRemoteAgentHost({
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
      // Previous-provider receipt is a read-only probe, including disk markers.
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
    const makeProvider = (root: string) => createRemoteAgentHost({
      runsRoot: root, archiveStartupId: randomUUID(), isAgentAvailable: () => true,
      isControllerAuthorized: id => id === controller, captureOwner: () => 'owner', isOwnerCurrent: () => true, startHosted,
    });
    const current = makeProvider(currentRoot), previous = makeProvider(previousRoot);
    const save = vi.fn(async () => {}), closeRuntime = vi.fn(async () => {});
    // This handler's protocol and implementation are unchanged: B has no live
    // proxy after its own restart, so even an older executor can use the receipt.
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
      expect(fs.existsSync(previousMarker)).toBe(true); // Probe never mutates historical provider.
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
      // Store a receipt for a missing scope to evict the live generation.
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
    const host = createRemoteAgentHost({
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
    const host = createRemoteAgentHost({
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

  // After failover to B the execution host still needs a read-only answer
  // from A. Use the real provider dispatcher on both sides of that check.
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
    const a = createRemoteAgentHost({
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
        await expect(execution.archive(pinned)).rejects.toThrow(/starting/);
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
    const host = createRemoteAgentHost({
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

  // The executor archives with the prepared runId; a delayed open replay must not restart that Worker afterwards.
  it('confirms the archive of a denied open and seals it against a replayed open', async () => {
    let first = true, starts = 0;
    const host = createRemoteAgentHost({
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
    const host = createRemoteAgentHost({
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
    const host = createRemoteAgentHost({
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

  // A factory rejection can precede spawn, follow a confirmed teardown, or
  // leave cleanup in flight. Reinstall within the same process epoch.
  it.each(['auth', 'stopped', 'released', 'pending', 'unknown'])('reopens after %s startup failure with adapter evidence', async kind => {
    const entered = whenStarted();
    const cleanup = whenStarted();
    const cause = new Error('synthetic startup failure');
    const host = createRemoteAgentHost({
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
    const host = createRemoteAgentHost({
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

  // Unit regression: app shutdown used to mark even idle runs aborted. Read the
  // real shutdown stream, including the reason an older controller will see.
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

  // An explicit disconnect can race the later host dispose; it must never acquire
  // idleReclaimed, otherwise the controller would reconnect despite user intent.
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
      // 忙完之后从这一刻重新计时：再闲置不满 1 分钟不收回。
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
      // 旧控制端按 `ended` 静默收起；新控制端看 idleReclaimed。
      expect(rows.at(-1)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
    } finally { host.dispose(); }
  });

  // 1000 个任务按批轮询时，同一任务可能超过 1 分钟才再次被拉取。hold 必须在控制端存活窗口内持续保护，
  // 后续 poll 明确不带 hold 时解除，不能把仍在本机执行的进程误当闲置收回。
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

  // Unit regression: a Codex process starts just after this run's poll batch. Its push must protect the
  // first 70-second gap before another poll can report hold; a previously waiting poll must not clear it.
  // Real RunClient.push -> Host.handle entry points; the existing held-run test begins after the first hold.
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

  // Codex / Pi 在 commitRewindFiles 返回前已经完成原生回退，不需要等待下一次发送保存。
  // 只有 Claude Code 的 pendingRewindTo 要保留进程；否则这两个引擎回退后再也不会被闲置收回。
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

  // poller 允许断链后重试 2 分钟：收回通知不能在普通收尾的 60 秒后被删掉，否则连回只读到 missing，
  // 使用方会关闭本应保留的本机部分。用 90 秒无 poll 复现，再确认恢复窗口结束后仍能清理。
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

// #6412: asynchronous source reads used to lose the final image when the native stream ended.
it.each([false, true])('drains image preparation and forwards the controller receipt capability (%s)', async (receipts) => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const entered = whenStarted();
  const host = createRemoteAgentHost({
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

it.each(['authorization', 'owner'])('scopes image recovery to the caller and rejects %s changes during a read', async (boundary) => {
  let allowed = true;
  let ownerCurrent = true;
  const imageArtifacts = vi.fn(async () => { if (boundary === 'owner') ownerCurrent = false; else allowed = false; return { images: [] }; });
  const host = createRemoteAgentHost({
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

/*
 * 测试价值
 * - 生产入口与可观察结果：createRemoteAgentHost 的 handle(open / call / poll / reply)与巡检；
 *   超过本机空闲驻留 LRU 上限或可用内存低于危险水位时，仅温和回收最冷空闲进程并写入带
 *   `idleReclaimed: true` 的 `ended` 收尾行；忙/待审批/未答异步提问卡/近期会话/hold/idleMinutes=0 绝不被误杀。
 * - Bug／规则依据：cooker02 实测高 total 额度下 65 个空闲 codex 进程堆积占 13+ GB 内存与 127 端口；
 *   既有 runHost 仅有固定 idleMinutes 回收，缺乏驻留 LRU 与内存危险水位保护。
 * - 现有覆盖缺口：上方 `idle reclaim by the provider` 只覆盖单一固定时长，没有多进程 LRU 排序/迟滞、
 *   最小空闲保底门槛、低可用内存危险水位迟滞/冷却、未答异步提问卡及 hasLiveBackgroundWork 保护。
 * - 最小失败输入：6 个空闲本机 run（maxIdleResident=4, target=2）或 5 个冷 run 叠加可用内存跌破 10% 危险水位。
 * - tier：unit，假时钟 + 假 setInterval + 注入内存采样桩，纯内存假句柄。
 */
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
    readMemory?: HostMemoryReader;
    policy?: Partial<IdleResidentReclaimPolicy> | false;
  } = {}) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const handlesBySession = new Map<string, ControlledHandle>();
    const pendingStarts = new Map<string, () => void>();
    const cursors = new Map<string, number>();
    const rowsByRun = new Map<string, Array<Record<string, unknown>>>();
    const runIds: string[] = [];
    let idleMinutes = options.idleMinutes ?? 30;
    const host = createRemoteAgentHost({
      readLimits: () => ({ perDevice: 64, total: 256, idleMinutes }),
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

    const openRun = async (n: number) => {
      const id = runUuid(n);
      const sessionId = `task-${n}`;
      const hostSessionId = hostSessionIdFor('controller-1', sessionId);
      const started = whenStarted();
      pendingStarts.set(hostSessionId, started.resolve);
      await host.handle('controller-1', {
        op: 'open',
        runId: id,
        agentKind: 'codex',
        payload: { json: openPayload(sessionId) },
      });
      await started.promise;
      await settle();
      runIds.push(id);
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
          // The stream ends before durable stop bookkeeping settles. Join this
          // already-closed run before advancing the cooldown's synthetic clock.
          if (parsed.some(row => row.t === 'closed')) {
            await host.handle('controller-1', { op: 'close', runId: entry.runId, mode: 'close', reason: 'navigation' });
          }
        }
      }
    };

    /** 按不超过 2 分钟的步进推进假时钟并保持 poll 活跃，避免触发 3 分钟 controller-gone。 */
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
      openRun,
      pollAll,
      advanceAndSweep,
      closedRowOf,
      setIdleMinutes(minutes: number) { idleMinutes = minutes; },
    };
  }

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
      // 依次打开 4 个冷 run（activeAt 严格递增），再推进 6 分钟后打开 2 个近期 run。
      const r1 = await h.openRun(1); clock += 1_000;
      const r2 = await h.openRun(2); clock += 1_000;
      const r3 = await h.openRun(3); clock += 1_000;
      const r4 = await h.openRun(4);
      await h.advanceAndSweep(6 * 60_000);
      const r5 = await h.openRun(5); clock += 1_000;
      const r6 = await h.openRun(6);

      // 共 6 个空闲 run > 4，但最老的仅空闲 6 分钟（< 10 分钟保底门槛）：一个都不收回。
      await h.advanceAndSweep(30_000);
      expect(h.host.runCount()).toBe(6);

      // 推进 4 分钟后：r1..r4 超过 10 分钟，r5..r6 仅 4.5 分钟。
      // 第一轮巡检受 lruMaxEvictPerSweep=2 限制，只温和收回最冷的 r1、r2（6 -> 4）。
      await h.advanceAndSweep(4 * 60_000);
      expect(h.host.runCount()).toBe(4);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r2.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r3.id)).toBeUndefined();
      expect(h.closedRowOf(r4.id)).toBeUndefined();

      // 下一轮巡检继续按迟滞回落至 targetIdleResident=2（收回 r3、r4；近期 r5、r6 完好保留）。
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(2);
      expect(h.closedRowOf(r3.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r4.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r5.id)).toBeUndefined();
      expect(h.closedRowOf(r6.id)).toBeUndefined();

      // 迟滞防抖：再新增 2 个 run 回到 4（等于 maxIdleResident 但未超出），即使老过 10 分钟也不再触发 LRU 回收。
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

      // 同步权限确认（停留在 run.pending，未回包）。
      const pendingInteraction = pendingApproval.controlled.askInteraction({
        kind: 'permission',
        requestId: 'perm-1',
        toolName: 'Bash',
        input: { command: 'ls' },
      }).catch(() => undefined);

      // 异步提问卡（含 2 道独立问题，控制端立即回 dismissed 后挂卡待用户逐卡回答）。
      const asyncInteraction = asyncQuestion.controlled.askInteraction({
        kind: 'ask_user_question',
        requestId: 'ask-async-1',
        delivery: 'async',
        questions: [{ question: 'Proceed?' }, { question: 'Target env?' }],
      });
      await settle();
      await h.pollAll();
      // 提取反向请求 requestId 并模拟控制端立即 ACK 异步提问卡。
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

      // 推进 4 分钟后再开一个近期 run，确保它总空闲 < 5 分钟。
      await h.advanceAndSweep(4 * 60_000, new Set([held.id]));
      const recent = await h.openRun(11);

      // 再推进 2 分钟：前 10 个已满 6 分钟，近期 run 仅 2 分钟。
      // 只有真正冷且无保护的 coldVictim 被温和收回，其余 10 个全部存活。
      await h.advanceAndSweep(2 * 60_000, new Set([held.id]));
      expect(h.closedRowOf(coldVictim.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      for (const protectedRun of [
        activeTurn, pendingApproval, asyncQuestion, held, pendingHostOp, activeBg, liveBg, probeError, nonResumable, recent,
      ]) {
        expect(h.closedRowOf(protectedRun.id)).toBeUndefined();
      }
      expect(h.host.runCount()).toBe(10);

      // abort、普通 send/steer、以及被拒绝后回退 send 的 steer 均不得减少未答异步提问卡保护；
      // 只有携带 ASYNC_QUESTION_ANSWER（经 wire.cindy.asyncQuestionAnswer 透传）且被底层句柄接受的回答才会逐卡递减。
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
      // 普通用户输入（不带 ASYNC_QUESTION_ANSWER）不减少未答卡计数。
      await h.host.handle('controller-1', {
        op: 'call',
        runId: asyncQuestion.id,
        callId: runUuid(95),
        method: 'send',
        payload: { json: [{ type: 'user', content: 'Ordinary unrelated follow-up' }] },
      });
      asyncQuestion.controlled.emit({ type: 'done', source: 'codex', data: {} } as AgentEvent);
      // 回答第 1 题先尝试 steer 但被拒绝（无活跃回合），绝不误减未答卡计数。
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

      // 回退 send 并被句柄接受后，未答卡从 2 减至 1：第 2 张卡仍未答，继续保护。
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

      // 又来一条普通输入仍不减少剩余的第 2 张卡。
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

      // 第 2 张卡的正式回答被句柄接受后，未答卡归零，推进 6 分钟后按无感通道温和收回。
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
    // 16 GiB 宿主机：进入危险水位 < 1.6 GiB（10%），退出危险水位 >= 2.56 GiB（16%）。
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

      // 推进 6 分钟，此时可用内存 2.0 GiB 处于迟滞带 [1.6, 2.56) 且未进入压力态：不触发回收。
      await h.advanceAndSweep(6 * 60_000);
      expect(h.host.runCount()).toBe(5);

      // 内存采样不可用 / 异常值时 fail-safe，绝不误杀。
      mem = null;
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(5);

      // 可用内存跌破 1.6 GiB（1.2 GiB）：进入压力态，单轮温和回收最冷 2 个（r1、r2）。
      mem = { totalBytes: 16 * GIB, availableBytes: 1.2 * GIB };
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(3);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r2.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });

      // 5 秒后仍在 15 秒冷却窗口内：不再继续杀进程，留给 OS 归还 RSS。
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(3);

      // 冷却期满且内存仅回升到 2.0 GiB（仍 < 2.56 GiB 退出水位）：维持压力态，继续温和回收最冷 2 个（r3、r4）。
      mem = { totalBytes: 16 * GIB, availableBytes: 2.0 * GIB };
      await h.advanceAndSweep(15_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r3.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r4.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r5.id)).toBeUndefined();

      // 可用内存恢复至 3.0 GiB（>= 2.56 GiB）：退出压力态；之后即使再落回 2.0 GiB 迟滞带也不抖动回收 r5。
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
      // 首次异步采样尚未落缓存时不误杀；落缓存后下一轮巡检温和回收最冷的 r1。
      expect(calls).toBe(1);
      expect(h.host.runCount()).toBe(2);
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });

      // 冷却期内不提前采样；冷却期满后首轮巡检因旧低内存缓存已作废，先发新采样且不凭旧缓存误杀 r2。
      nextSample = { totalBytes: 16 * GIB, availableBytes: 4 * GIB };
      await h.advanceAndSweep(10_000);
      expect(calls).toBe(1);
      await h.advanceAndSweep(5_000);
      expect(calls).toBe(2);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r2.id)).toBeUndefined();

      // 新鲜样本已回报内存恢复到退出水位以上：退出压力态，后续巡检不再回收 r2。
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r2.id)).toBeUndefined();
    } finally {
      await h.host.dispose();
    }

    // 校验 16 GiB / 64 GiB 宿主机危险水位与 Linux /proc/meminfo 解析。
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

      // r2 在异步探测未返回前收到新的交互（变为忙），探测返回 false 后绝不能被误关；
      // r1 仍完全空闲，探测返回 false 后按无感通道收回。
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

  // 回归：内存危险水位回收在异步探测与进程关闭完成前必须保留批次占位，且冷却从关闭完成起算，
  // 防止慢探测或慢关闭导致两批重叠或缩短留给 OS 回收 RSS 的冷却窗口。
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

      // 触发第一批（r1 开始异步探测）；10 秒内探测尚未返回，第二批（r2）不得重叠启动。
      await h.advanceAndSweep(6 * 60_000);
      await h.advanceAndSweep(10_000);
      expect(h.host.runCount()).toBe(2);
      expect(h.closedRowOf(r2.id)).toBeUndefined();

      // 探测返回空闲后进入慢 close；再过 20 秒（已超 15 秒冷却）仍在关闭中，第二批仍被占位阻挡。
      resolveProbe(false);
      await closeStarted.promise;
      await h.advanceAndSweep(20_000);
      expect(h.closedRowOf(r1.id)).toBeUndefined();
      expect(h.closedRowOf(r2.id)).toBeUndefined();

      // r1 实际关闭完成，此时才开始计算 15 秒冷却；10 秒后仍处于冷却期内，r2 不被收回。
      releaseClose();
      await settle();
      await h.pollAll();
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      await h.advanceAndSweep(10_000);
      expect(h.host.runCount()).toBe(1);
      expect(h.closedRowOf(r2.id)).toBeUndefined();

      // 距 r1 关闭完成满 15 秒冷却后，才温和收回第二批 r2。
      await h.advanceAndSweep(5_000);
      expect(h.host.runCount()).toBe(0);
      expect(h.closedRowOf(r2.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
    } finally {
      resolveProbe?.(true);
      releaseClose?.();
      await h.host.dispose();
    }
  });

  // 回归：16 GiB 及以下宿主机默认使用更温和的 12/8 空闲驻留水位，大内存宿主机保持 16/12，显式覆盖优先。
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

  // 回归：macOS 16 GiB 内存压缩场景下 Pages inactive 包含大量脏匿名页，必须按 File-backed pages 封顶并提取压缩器占用与内核压力等级。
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

  // 回归：16 GiB macOS 压缩抖动时即使表面可用内存仍为 34%，高压缩器占比或内核 warn/critical 也能触发温和回收，
  // 且仅当可用内存、压缩占比与内核压力全部回到安全水位后才退出迟滞，不误伤活跃或近期会话。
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

      // 压缩器占 28%（>= 25%）触发进入内存压力态：温和收回最冷的 r1，保留活跃 busy。
      await h.advanceAndSweep(6 * 60_000);
      expect(h.closedRowOf(r1.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r2.id)).toBeUndefined();
      expect(h.closedRowOf(busy.id)).toBeUndefined();

      // 压缩器回落到 20%（仍在 15% 退出水位之上），迟滞保持激活，满 15 秒冷却后温和收回 r2。
      snapshot = {
        totalBytes: 16 * GIB,
        availableBytes: Math.round(16 * GIB * 0.34),
        compressedBytes: Math.round(16 * GIB * 0.20),
        pressureLevel: 'normal',
      };
      await h.advanceAndSweep(15_000);
      expect(h.closedRowOf(r2.id)).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      expect(h.closedRowOf(r3.id)).toBeUndefined();

      // 压缩器已降到 10%（<= 15%），但 OS 内核仍报 warn，迟滞继续生效；再过 15 秒收回 r3，仍绝不碰 busy。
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

      // 全部信号恢复安全水位（available 34%、compressed 10%、pressure normal）后退出压力态：新冷会话不再被提前收回。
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AgentEvent, AgentSessionHandle } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => ({
  execFile: vi.fn(), codeSpace: vi.fn(), retainedHeap: vi.fn((): number | undefined => undefined),
}));
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, execFile: probe.execFile, default: { ...actual, execFile: probe.execFile } };
});
vi.mock('../../process-monitor/v8-code-space.js', () => ({
  V8_CODE_RANGE_LIMIT_BYTES: 256 * 2 ** 20,
  readV8CodeSpace: probe.codeSpace,
}));
vi.mock('../../process-monitor/v8-retained-heap.js', () => ({ readV8RetainedHeapBytes: probe.retainedHeap }));

import v8 from 'node:v8';
import { createRemoteAgentHost, type HostedStartInput } from '../host/runHost';

const RUN_1 = '11111111-1111-4111-8111-111111111111';
const GIB = 1024 ** 3;
const HEAP_LIMIT = 4 * GIB;
const CODE_LIMIT = 256 * 1024 ** 2;

let root: string;
let runsRoot: string;
let clock = 0;
const originalPlatform = process.platform;

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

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
        await new Promise<void>(() => {});
      },
    }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  };
}

function openPayload(sessionId: string) {
  return {
    sessionId,
    options: { model: 'claude-opus' },
    workspace: { workingDir: '/workspace/project', platform: 'darwin', shell: 'bash' },
    projectFiles: [],
    ancestorFiles: [],
    personal: { files: [] },
    mcpServers: [],
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 100; i += 1) await new Promise(resolve => setImmediate(resolve));
}

function whenStarted(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  setPlatform('darwin');
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ra-v8-')));
  runsRoot = path.join(root, 'host');
  clock = 1_000;
  probe.execFile.mockReset();
  probe.codeSpace.mockReset();
  probe.retainedHeap.mockReset();
  vi.spyOn(v8, 'getHeapStatistics').mockImplementation(() => ({
    used_heap_size: HEAP_LIMIT * 0.1,
    heap_size_limit: HEAP_LIMIT,
  }) as ReturnType<typeof v8.getHeapStatistics>);
  probe.codeSpace.mockReturnValue({ usedBytes: Math.round(CODE_LIMIT * 0.59), committedBytes: Math.round(CODE_LIMIT * 0.59) });
  probe.execFile.mockImplementation((file: string, ...rest: unknown[]) => {
    const done = rest.at(-1) as (error: Error | null, value?: { stdout: string }) => void;
    if (file.endsWith('sysctl')) return done(null, { stdout: '1' });
    done(Error('unavailable'));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setPlatform(originalPlatform);
  vi.useRealTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('remote agent host pressure fallback when macOS system memory sampling fails', () => {
  it.each([
    { reading: 'V8 code space pressure', used: 0.1, retained: undefined, code: 0.59, sources: ['v8-code'] },
    { reading: 'retained V8 heap pressure', used: 0.6, retained: 0.56, code: 0.1, sources: ['v8-heap'] },
    { reading: 'a heap filled by uncollected garbage', used: 0.6, retained: 0.27, code: 0.1, sources: null },
  ])('reclaims an idle remote agent run only for real pressure: $reading', async ({ used, retained, code, sources }) => {
    vi.mocked(v8.getHeapStatistics).mockImplementation(() => ({
      used_heap_size: HEAP_LIMIT * used, heap_size_limit: HEAP_LIMIT,
    }) as ReturnType<typeof v8.getHeapStatistics>);
    probe.retainedHeap.mockReturnValue(retained === undefined ? undefined : HEAP_LIMIT * retained);
    const codeBytes = Math.round(CODE_LIMIT * code);
    probe.codeSpace.mockReturnValue({ usedBytes: codeBytes, committedBytes: codeBytes });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const started = whenStarted();
    const info = vi.fn();
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      log: { info, warn: vi.fn() },
      readLimits: () => ({ perDevice: 64, total: 256, idleMinutes: 30 }),
      isAgentAvailable: () => true,
      startHosted: async (input) => {
        started.resolve();
        return idleHandle(input);
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot,
      now: () => clock,
      idleResidentReclaim: {
        maxIdleResident: 0,
        memoryPressureEnabled: true,
        memoryPressureMinIdleMs: 5 * 60_000,
        memoryPressureEvictBatch: 1,
        memoryPressureCooldownMs: 0,
      },
    });
    try {
      const open = host.handle('controller-1', {
        op: 'open',
        runId: RUN_1,
        agentKind: 'claude-code',
        payload: { json: openPayload('task-1') },
      });
      await started.promise;
      await open;
      await settle();

      const pollRows = async () => {
        const poll = await host.handle('controller-1', {
          op: 'poll',
          runs: [{ runId: RUN_1, cursor: 0 }],
          waitMs: 0,
        }) as { runs: Array<{ data?: string; missing?: boolean }> };
        return poll.runs[0].data
          ? Buffer.from(poll.runs[0].data, 'base64').toString().trim().split('\n').map(line => JSON.parse(line))
          : [];
      };
      for (let i = 0; i < 3; i += 1) {
        clock += 2 * 60_000;
        await pollRows();
        await settle();
      }
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
      const rows = await pollRows();
      if (!sources) {
        expect(rows.find((row: { t?: string }) => row.t === 'closed')).toBeUndefined();
        expect(host.limitUsage().total).toBe(1);
        return;
      }
      expect(rows.find((row: { t?: string }) => row.t === 'closed')).toEqual({ t: 'closed', reason: 'ended', idleReclaimed: true });
      await host.handle('controller-1', { op: 'close', runId: RUN_1, mode: 'close', reason: 'navigation' });
      expect(host.limitUsage().total).toBe(0);
      expect(info).toHaveBeenCalledWith('remote agent: gently reclaiming cold idle run', expect.objectContaining({
        trigger: 'memory-pressure', pressureSources: sources,
        v8CodeCommittedBytes: codeBytes, v8CodeLimitBytes: CODE_LIMIT,
      }));
    } finally {
      await host.dispose();
    }
  });
});

/**
 * PiAgent.startSession 失败清理 —— 纯控制流单测(mock PiRpcProcess,不 spawn 真 pi)。
 *
 * 契约:MCP 桥身份 ctx 在 preparePiExtraSpawnConfig 阶段注册后,若 startSession 在
 * 交出 handle 之前失败,必须注销该 ctx(否则 `?session=` 路由永久残留),并关掉可能
 * 已 spawn 的子进程(否则僵尸 pi 仍持有 MCP 路由)。两条失败路径:
 *   1. proc 构造(spawn)同步抛 —— 此刻尚无 proc 可关,只注销 ctx。
 *   2. 启动期 RPC(get_state 等)拒绝 —— 注销 ctx + 关 proc。
 * 成功路径不得误注销。
 *
 * 用 mock 是因为真 pi 无法确定性地触发"构造同步抛 / 启动 RPC 拒绝"(pi 接受不存在的
 * resume 路径、启动 RPC 也不会即时拒),控制流本身才是被测对象。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as childProcess from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoReviewRequest } from '../../shared/auto-review-decision.js';
import { estimateSpawnArgvLength, PI_WINDOWS_SPAWN_ARGV_BUDGET } from '../project-resource-cli.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

const runTmpScanTracker = vi.hoisted(() => ({
  isWindows: process.platform === 'win32',
  pending: new Map<string, Set<Promise<void>>>(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { default: nodePath } = await import('node:path');
  const originalOpendir = actual.promises.opendir.bind(actual.promises);
  const trackedOpendir: typeof actual.promises.opendir = (target, options) => {
    const targetPath = typeof target === 'string'
      ? target
      : Buffer.isBuffer(target)
        ? target.toString('utf8')
        : null;
    if (!targetPath) return originalOpendir(target, options);
    const resolved = nodePath.resolve(targetPath);
    if (nodePath.basename(resolved) !== 'run-tmp') {
      return originalOpendir(target, options);
    }
    const key = runTmpScanTracker.isWindows ? resolved.toLowerCase() : resolved;
    let settled = false;
    let finish!: () => void;
    const scanDone = new Promise<void>((resolve) => { finish = resolve; });
    const release = () => {
      if (settled) return;
      settled = true;
      const bucket = runTmpScanTracker.pending.get(key);
      bucket?.delete(scanDone);
      if (bucket?.size === 0) runTmpScanTracker.pending.delete(key);
      finish();
    };
    const bucket = runTmpScanTracker.pending.get(key) ?? new Set<Promise<void>>();
    bucket.add(scanDone);
    runTmpScanTracker.pending.set(key, bucket);

    return originalOpendir(target, options).then((directory) => {
      const iterate = directory[Symbol.asyncIterator].bind(directory);
      directory[Symbol.asyncIterator] = async function* () {
        try {
          yield* iterate();
        } finally {
          release();
        }
        return undefined;
      };
      const originalClose = directory.close.bind(directory);
      directory.close = ((...args: Parameters<typeof directory.close>) => {
        if (typeof args[0] === 'function') {
          const cb = args[0];
          return originalClose((err) => {
            release();
            cb(err);
          });
        }
        return originalClose().finally(release);
      }) as typeof directory.close;
      return directory;
    }, (error) => {
      release();
      throw error;
    });
  };
  const promises = { ...actual.promises, opendir: trackedOpendir };
  const actualWithDefault = actual as typeof actual & { default?: typeof actual };
  return {
    ...actual,
    ...(actualWithDefault.default ? { default: { ...actualWithDefault.default, promises } } : {}),
    promises,
  };
});

// hoisted 控制旋钮:vi.mock 工厂被提升到 import 之上,不能闭包引用普通 let。
const knobs = vi.hoisted(() => ({
  ctorThrows: false,
  rpcCtorThrows: false,
  transportThrowsAfterSpawn: false,
  transportCloseRejects: false,
  transportCloseCount: 0,
  getStateRejects: false,
  timeoutCommand: null as string | null,
  getStateSessionFile: null as string | null,
  getStateModels: [] as Array<{ provider?: string; id?: string; contextWindow?: number } | null>,
  setModelSuccess: true,
  switchSessionGate: null as Promise<void> | null,
  switchSessionRejects: false,
  switchSessionSuccess: null as boolean | null,
  abortRejects: false,
  getStateGate: null as Promise<void> | null,
  closeRejects: false,
  closeFailuresRemaining: 0,
  closeGate: null as Promise<void> | null,
  closeCount: 0,
  onExit: null as null | ((info: { code: number | null; signal: string | null }) => void),
  onEvent: null as null | ((event: unknown) => void),
  /** Everything the bridge pushed back to the Pi process. */
  sent: [] as Array<Record<string, unknown>>,
  spawnedEnvs: [] as Array<Record<string, string | undefined>>,
  spawnedArgs: [] as string[][],
  requests: [] as string[],
  requestCommands: [] as Array<Record<string, unknown>>,
  requestOptions: [] as Array<{ commandType: string; timeoutMs?: number }>,
}));

vi.mock('../transport.js', () => ({
  createPiStdioTransport: (opts: {
    args: string[];
    env: Record<string, string | undefined>;
    onProcessSpawned?: (pid: number) => void | (() => void);
  }) => {
    // spawn 参数/隔离 configHome 断言移到 transport 工厂(spawn 行为在 stdio transport)。
    knobs.spawnedEnvs.push({ ...(opts.env ?? {}) });
    knobs.spawnedArgs.push([...(opts.args ?? [])]);
    if (knobs.ctorThrows) throw new Error('spawn failed (mock)');
    opts.onProcessSpawned?.(1234);
    if (knobs.transportThrowsAfterSpawn) throw new Error('transport failed after spawn (mock)');
    return {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {
        knobs.transportCloseCount++;
        if (knobs.transportCloseRejects) throw new Error('transport close unconfirmed (mock)');
      },
      pid: 1234,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => {},
}));

vi.mock('../rpc-client.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../rpc-client.js')>(),
  PiRpcProcess: class {
    isClosed = false;
    constructor(opts: unknown) {
      if (knobs.rpcCtorThrows) throw new Error('RPC constructor failed (mock)');
      // 捕获 onExit 以便单测模拟进程异常退出(crash)。
      const o = opts as
        | {
            onExit?: typeof knobs.onExit;
            onEvent?: typeof knobs.onEvent;
          }
        | undefined;
      knobs.onExit = o?.onExit ?? null;
      knobs.onEvent = o?.onEvent ?? null;
    }
    async request(
      cmd: { type: string },
      options?: { timeoutMs?: number },
    ): Promise<{ success: boolean; data?: unknown; error?: string }> {
      knobs.requests.push(cmd.type);
      knobs.requestCommands.push(cmd as unknown as Record<string, unknown>);
      knobs.requestOptions.push({ commandType: cmd.type, timeoutMs: options?.timeoutMs });
      if (cmd.type === knobs.timeoutCommand) {
        const { PiRpcRequestTimeoutError } = await importOriginal<typeof import('../rpc-client.js')>();
        throw new PiRpcRequestTimeoutError(cmd.type, 30_000);
      }
      if (cmd.type === 'switch_session') {
        const gate = knobs.switchSessionGate;
        if (gate) await gate;
        if (knobs.switchSessionRejects) throw new Error('switch_session timed out (mock)');
        if (knobs.switchSessionSuccess === false) return { success: false, error: 'session load failed (mock)' };
      }
      if (cmd.type === 'get_state') {
        const queued = knobs.getStateModels.length > 0 ? knobs.getStateModels.shift() : undefined;
        if (queued !== undefined) {
          return { success: true, data: { sessionFile: knobs.getStateSessionFile ?? '/mock/session.jsonl', model: queued } };
        }
        const gate = knobs.getStateGate;
        if (gate) await gate;
        if (knobs.getStateRejects) throw new Error('get_state rejected (mock)');
        return { success: true, data: { sessionFile: knobs.getStateSessionFile ?? '/mock/session.jsonl', model: { contextWindow: 200000 } } };
      }
      if (cmd.type === 'abort' && knobs.abortRejects) {
        return { success: false, error: 'abort rejected (mock)' };
      }
      if (cmd.type === 'set_model' && !knobs.setModelSuccess) {
        return { success: false, error: 'model not available (mock)' };
      }
      // switch_session / set_thinking_level / set_auto_compaction / get_entries 等一律成功。
      return { success: true, data: { entries: [] } };
    }
    send(message: unknown): void {
      knobs.sent.push(message as Record<string, unknown>);
    }
    async close(): Promise<void> {
      knobs.closeCount++;
      const gate = knobs.closeGate;
      if (gate) await gate;
      if (knobs.closeFailuresRemaining > 0) {
        knobs.closeFailuresRemaining -= 1;
        throw new Error('close unconfirmed (mock)');
      }
      if (knobs.closeRejects) throw new Error('close unconfirmed (mock)');
      this.isClosed = true;
    }
    get pid(): number { return 1234; }
  },
}));

import { PiAgent } from '../index.js';
import { Session } from '../../../session.js';
import * as piSubagentRuns from '../pi-subagent-runs.js';
import type { PiSubagentRunStatus } from '../pi-subagent-runs.js';
import { piProjectKey } from '../project-trust.js';
import { AgentStartupCleanupPendingError, AgentStartupStoppedError, type AgentDeps } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { PiProjectTrustInputSnapshot } from '../../../types/pi-project-trust.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

// Durable approval assertions allow 3s for the 500ms poll and asynchronous delivery.
// The default 1s wait races the second poll on loaded CI runners; permission assertions stay exact.
// The same durable store feeds streaming foreground discovery and detached lease inspection.
function mockRunDiscovery() {
  const list = vi.spyOn(piSubagentRuns, 'listPiSubagentRuns');
  vi.spyOn(piSubagentRuns, 'scanPiSubagentRuns').mockImplementation(async function* (root) {
    yield* await piSubagentRuns.listPiSubagentRuns(root);
  });
  return list;
}

describe('PiAgent.startSession failure cleanup (mocked pi process)', () => {
  let agentHome = '';
  let cwd = '';
  let disposed = 0;
  let closedInstance = 0;
  let proxyDisposed = 0;
  let proxyGeneration = 0;
  let preparedMcpContext: unknown;

  beforeEach(() => {
    knobs.ctorThrows = false;
    knobs.rpcCtorThrows = false;
    knobs.transportThrowsAfterSpawn = false;
    knobs.transportCloseRejects = false;
    knobs.transportCloseCount = 0;
    knobs.getStateRejects = false;
    knobs.timeoutCommand = null;
    knobs.getStateSessionFile = null;
    knobs.getStateModels = [];
    knobs.setModelSuccess = true;
    knobs.switchSessionGate = null;
    knobs.switchSessionRejects = false;
    knobs.switchSessionSuccess = null;
    knobs.abortRejects = false;
    knobs.getStateGate = null;
    knobs.closeRejects = false;
    knobs.closeFailuresRemaining = 0;
    knobs.closeGate = null;
    knobs.closeCount = 0;
    knobs.onExit = null;
    knobs.onEvent = null;
    knobs.sent = [];
    knobs.spawnedEnvs = [];
    knobs.spawnedArgs = [];
    knobs.requests = [];
    knobs.requestCommands = [];
    knobs.requestOptions = [];
    disposed = 0;
    closedInstance = 0;
    proxyDisposed = 0;
    proxyGeneration++;
    preparedMcpContext = undefined;
    agentHome = mkdtempSync(path.join(tmpdir(), 'pi-cleanup-home-'));
    // Match fs.promises.realpath used by launch-time validation. On Windows the
    // non-native sync implementation may preserve an 8.3 alias (RUNNER~1)
    // while the async native implementation returns the final long path.
    cwd = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'pi-cleanup-cwd-')));
    mkdirSync(path.join(cwd, '.git'));
  });

  afterEach(async () => {
    // Drops this case's pending poll timers, so its supervisors stop with it.
    vi.useRealTimers();
    vi.restoreAllMocks();
    await waitForRunTmpSweeps(agentHome);
    rmSync(agentHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function buildDeps(overrides: Partial<AgentDeps> = {}): AgentDeps {
    const generation = proxyGeneration;
    return {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
      // 不存在的路径即可:BaseAgent 只校验非空;plan-mode 扩展 stat 落空 → 跳过 get_entries。
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          { id: 'm', displayName: 'M', contextWindow: 200_000, efforts: [], defaultEffort: null },
        ],
      },
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiAgentHome: () => agentHome,
      spawnPiSubagentRunner: () => {
        const handle = {
          pid: 4321,
          killed: false,
          once(event: 'spawn' | 'error' | 'exit' | 'close', listener: (...args: unknown[]) => void) {
            if (event === 'spawn') queueMicrotask(listener);
            return handle;
          },
          kill: () => true,
        };
        return handle as never;
      },
      registerPiProxySession: () => () => {
        // Detached Subagent leases intentionally dispose after close. Ignore a previous
        // test's late lease callback instead of charging it to the next test's counters.
        if (generation === proxyGeneration) proxyDisposed++;
      },
      // 注册身份并回传 disposeSessionCtx 探针；外部 MCP 描述只放 env 引用，真值
      // 单独放 mcpEnv，供本文件断言 spawn / bash 隔离契约。
      preparePiExtraSpawnConfig: async (_providers, context) => {
        preparedMcpContext = context;
        return {
          mcpBridge: {
            token: '',
            servers: [{
              name: 'custom_remote',
              url: 'https://mcp.example.test/',
              remote: {
                headerEnvVars: { authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0' },
                startupTimeoutMs: 10_000,
                requestTimeoutMs: 600_000,
              },
            }],
          },
          mcpEnv: { CINDY_PI_REMOTE_MCP_SECRET_0: 'Bearer spawn-secret-canary' },
          disposeSessionCtx: () => { disposed++; },
          closeSessionInstance: () => { closedInstance++; },
        };
      },
      ...overrides,
    };
  }

  it('applies the selected model when a resumed process reports a different one', async () => {
    knobs.getStateModels = [
      { provider: 'cindy', id: 'other', contextWindow: 200_000 },
      { provider: 'cindy', id: 'm', contextWindow: 200_000 },
    ];
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession({ ...opts(), resumeSessionId: '/mock/session.jsonl' });
    try {
      const setModel = knobs.requestCommands.find((command) => command.type === 'set_model');
      expect(setModel).toMatchObject({ provider: 'cindy', modelId: 'm' });
      expect(knobs.requestCommands.filter((command) => command.type === 'get_state')).toHaveLength(2);
    } finally {
      await handle.close();
    }
  });

  it('fails the resume instead of running on an unconfirmed model', async () => {
    knobs.getStateModels = [{ provider: 'cindy', id: 'other', contextWindow: 200_000 }];
    knobs.setModelSuccess = false;
    const agent = new PiAgent(buildDeps());
    await expect(agent.startSession({ ...opts(), resumeSessionId: '/mock/session.jsonl' }))
      .rejects.toThrow('set_model failed after resume');
  });

  it('writes model-scoped compaction without replacing the inherited policy of other models or providers', async () => {
    const agent = new PiAgent(buildDeps({
      runtimeConfig: { endpoint: 'http://127.0.0.1:9', piAutoCompactThresholdPct: 85 },
      capabilityAdditions: { availableModels: [
        { id: 'm', displayName: 'M', contextWindow: 200_000, efforts: [], defaultEffort: null },
        { id: 'other', displayName: 'Other', contextWindow: 200_000, efforts: [], defaultEffort: null },
      ] },
      resolveModelCompactionPct: (source, model) => source === 'xd' && model === 'm' ? 75 : null,
    }));
    const handle = await agent.startSession({ sessionId: 'compaction-policy', workingDir: cwd, model: 'm', providerId: 'xd' });
    try {
      const home = knobs.spawnedEnvs.at(-1)!.PI_CODING_AGENT_DIR!;
      const settings = JSON.parse(readFileSync(path.join(home, 'settings.json'), 'utf8'));
      expect(settings.compaction.modelOverrides['cindy/m'].reserveTokens).toBe(50_000);
      expect(settings.compaction.modelOverrides['cindy/other'].reserveTokens).toBe(30_000);
    } finally { await handle.close(); }
  });

  function approvedInput(
    workingDir: string,
    revision: string,
    skills: readonly string[],
    repoRoot = workingDir,
  ): PiProjectTrustInputSnapshot {
    const identity: PiProjectTrustInputSnapshot['identity'] = {
      workingDir,
      canonicalWorkingDir: workingDir,
      canonicalRepoRoot: repoRoot,
      repoRootStatus: 'resolved',
      platform: process.platform === 'win32' ? 'win32' : 'posix',
      canonicalPathEncoding: process.platform === 'win32' ? 'utf16-lossless' : 'utf8-lossless',
      ...(process.platform === 'win32'
        ? { windowsCaseComparison: 'ordinal-insensitive' as const }
        : {}),
    };
    const scopeKey = piProjectKey(identity);
    if (!scopeKey) throw new Error('test project identity must be canonical');
    return {
      identity,
      approval: {
        status: 'approved',
        scope: 'working-dir',
        scopeKey,
        revision,
      },
      discovered: {
        skills,
        canonicalSkillEvidence: skills.map((skillPath) => ({
          discoveredPath: skillPath,
          canonicalPath: skillPath,
        })),
        settings: [],
        packages: [],
        extensions: [],
      },
    };
  }

  function repeatedArgValues(args: readonly string[], flag: string): string[] {
    return args.flatMap((value, index) => value === flag && args[index + 1]
      ? [args[index + 1]!]
      : []);
  }

  const opts = () => ({
    sessionId: 's1',
    sessionInstanceId: 'pi-instance-1',
    workingDir: cwd,
    model: 'm',
  });

  function runTmpScanKey(home: string): string {
    const resolved = path.resolve(home, 'run-tmp');
    return runTmpScanTracker.isWindows ? resolved.toLowerCase() : resolved;
  }

  /**
   * Background orphan sweeps hold an open fs.Dir handle on `<agentHome>/run-tmp`
   * until iteration finishes and closes it. Drain scheduled/in-flight sweeps
   * before fixture teardown so Windows rmSync cannot race an open scandir handle.
   */
  async function waitForRunTmpSweeps(home: string): Promise<void> {
    const key = runTmpScanKey(home);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    for (;;) {
      const pending = runTmpScanTracker.pending.get(key);
      if (!pending || pending.size === 0) break;
      await Promise.all([...pending]);
    }
  }

  /**
   * Quarantine release starts local configHome and runtime-file removal without
   * awaiting it, and replacement starts also schedule a background run-tmp
   * orphan sweep. Wait for every spawned session's files under agentHome and
   * any active run-tmp sweep to finish before afterEach deletes the fixture.
   */
  async function waitForSpawnedRuntimeCleanup(): Promise<void> {
    const targets = knobs.spawnedEnvs.flatMap((env) => [
      env.PI_CODING_AGENT_DIR,
      env.CINDY_PI_PERMISSION_FILE,
      env.CINDY_PI_SUBAGENT_RUNTIME_FILE,
    ]).filter((target): target is string => Boolean(target));
    await Promise.all(targets.map((target) => waitFor(() => !existsSync(target))));
    await waitForRunTmpSweeps(agentHome);
  }

  /**
   * Owner ids are `<host pid>:<session-instance scope>`; the pid half is what
   * lets an agent-home-wide sweep tell this process's runs from a concurrent
   * instance's. Fixtures owned by "this handle" must use the same shape.
   */
  const ownerId = (scope = 'pi-instance-1') =>
    piSubagentRuns.piSubagentRuntimeOwnerId(process.pid, scope);

  // Durable Subagent state is polled on timers: every 500 ms while the handle is
  // open (2 s once idle) and every 250 ms by the detached supervisor after close.
  // Tests that depend on those polls call useFakePollClock() before starting the
  // session and drive the clock with the helpers below. That takes no wall time,
  // and a slow runner cannot change how many polls ran before an assertion.
  function useFakePollClock(): void {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  }

  /**
   * Fire timers one at a time until `assertion` passes. Before each timer the
   * assertion is retried after a real macrotask turn, so a result that needs no
   * timer is seen before the clock moves. While a file request is in flight the
   * clock stays put, so a poll's I/O finishes before the next poll fires however
   * slow the disk is; otherwise the clock could race to the fake deadline first.
   */
  async function pollUntil(assertion: () => void): Promise<void> {
    const fakeDeadline = Date.now() + 60_000;
    const realDeadline = performance.now() + 4_000;
    const passes = (): boolean => {
      try {
        assertion();
        return true;
      } catch (error) {
        if (Date.now() >= fakeDeadline || performance.now() >= realDeadline) throw error;
        return false;
      }
    };
    while (!passes()) {
      await new Promise((resolve) => setImmediate(resolve));
      if (passes()) return;
      if (fileIoPending()) continue;
      await vi.advanceTimersToNextTimerAsync();
    }
  }

  // FSReq* covers fs calls; a FileHandle close() is listed separately as CloseReq.
  const fileIoPending = (): boolean =>
    process.getActiveResourcesInfo().some((resource) => resource.startsWith('FSReq') || resource === 'CloseReq');

  /** Drive the poll clock until `promise` settles; resolves or rejects with it. */
  async function settle<T>(promise: Promise<T>): Promise<T> {
    let settled = false;
    void promise.then(() => { settled = true; }, () => { settled = true; });
    await pollUntil(() => expect(settled).toBe(true));
    return promise;
  }

  /**
   * Await a close() that needs no poll. Its real I/O gets up to 500 ms of real
   * time before each clock move, so on the normal path no poll fires inside the
   * close. The clock moves only when the close itself waits on a timer, such as
   * the config-home removal retry after a Windows file lock; a plain `await`
   * would hang there, because nothing else fires fake timers.
   */
  async function closeWithoutPolls(promise: Promise<void>): Promise<void> {
    let settled = false;
    void promise.then(() => { settled = true; }, () => { settled = true; });
    const realDeadline = performance.now() + 4_000;
    for (;;) {
      const idleUntil = Math.min(performance.now() + 500, realDeadline);
      while (!settled && performance.now() < idleUntil) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (settled) return promise;
      if (performance.now() >= realDeadline) throw new Error('close() did not settle within 4 s of real time');
      await vi.advanceTimersToNextTimerAsync();
    }
  }

  /**
   * Drive the poll clock until `spy` has `count` more calls for this test's run
   * root. Supervisors left over from earlier cases poll other roots.
   */
  async function morePolls(spy: { mock: { calls: unknown[][] } }, count: number): Promise<void> {
    const root = path.resolve(piSubagentRuns.piSubagentRunRoot(agentHome, opts().sessionId));
    const polls = () => spy.mock.calls.filter(([candidate]) => path.resolve(String(candidate)) === root).length;
    const target = polls() + count;
    await pollUntil(() => expect(polls()).toBeGreaterThanOrEqual(target));
  }

  function pendingSubagentRun(
    input: Record<string, unknown>,
    overrides: Partial<PiSubagentRunStatus> = {},
    method: 'confirm' | 'input' = 'confirm',
  ): PiSubagentRunStatus {
    const runId = '123e4567-e89b-42d3-a456-426614174096';
    return {
      version: 1,
      runId,
      taskId: 'tool-subagent-approval',
      parentSessionId: 's1',
      runtimeOwnerId: ownerId(),
      interactiveOwner: 'host',
      runnerInstanceId: 'runner-subagent-approval',
      state: 'running',
      startedAt: 1,
      updatedAt: 2,
      tasks: [{
        childId: `${runId}-1`,
        sessionId: `${runId}-1`,
        agent: 'worker',
        title: 'approval-fixture',
        status: 'running',
        pendingApproval: {
          id: 'approval-1',
          method,
          title: 'cindy:permission',
          ...(method === 'input'
            ? { placeholder: JSON.stringify(input) }
            : { message: JSON.stringify(input) }),
        },
      }],
      ...overrides,
    };
  }

  /** Offer the first status only after the test attaches its approval surface. */
  function deferSubagentDiscovery(run: PiSubagentRunStatus) {
    const ownRunRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs', 's1');
    let publish!: () => void;
    const ready = new Promise<void>((resolve) => { publish = resolve; });
    const list = mockRunDiscovery().mockImplementation(async (root) => {
      if (root !== ownRunRoot) return [];
      await ready;
      return [run];
    });
    return {
      publish,
      clear() {
        list.mockResolvedValue([]);
        publish();
      },
    };
  }

  it('mounts native subagent tools for companion sessions too', async () => {
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession({ ...opts(), botRuntimeProfile: {
      botId: 'bot', profileVersion: 1,
      skillPolicy: { mode: 'allowlist', configured: [], catalog: [] },
      mcpPolicy: { mode: 'allowlist', configured: [], catalog: [] },
      toolsetPolicy: { mode: 'allowlist', configured: [], catalog: [] },
    } });
    try {
      expect(repeatedArgValues(knobs.spawnedArgs[0]!, '--extension'))
        .toEqual(expect.arrayContaining([expect.stringContaining('cindy-subagent')]));
    } finally { await handle.close(); }
  });

  it('exposes project resource drift on the handle for local root tasks', async () => {
    const agent = new PiAgent(buildDeps());
    mkdirSync(path.join(cwd, '.pi', 'skills', 'alpha'), { recursive: true });
    writeFileSync(path.join(cwd, '.pi', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n');
    const handle = await agent.startSession({ ...opts(), sessionId: 'resource-drift' });
    try {
      expect(repeatedArgValues(knobs.spawnedArgs.at(-1)!, '--skill'))
        .toContain(path.join(cwd, '.pi', 'skills', 'alpha'));
      expect(handle.hasProjectResourceDrift?.()).toBe(false);
      mkdirSync(path.join(cwd, '.pi', 'skills', 'beta'), { recursive: true });
      writeFileSync(path.join(cwd, '.pi', 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\n');
      expect(handle.hasProjectResourceDrift?.()).toBe(true);
      rmSync(path.join(cwd, '.pi', 'skills', 'beta'), { recursive: true, force: true });
      expect(handle.hasProjectResourceDrift?.()).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('keeps teammate-owned skills beside in-place project skills on project-context lanes', async () => {
    // Regression: a V2 group lane outside the teammate workspace loaded project skills in place
    // and dropped the teammate's own skills (PR #12128 review).
    mkdirSync(path.join(cwd, '.pi', 'skills', 'alpha'), { recursive: true });
    writeFileSync(path.join(cwd, '.pi', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n');
    const ownRoot = mkdtempSync(path.join(tmpdir(), 'pi-own-skill-'));
    const ownSkill = path.join(ownRoot, 'weekly-report');
    mkdirSync(ownSkill, { recursive: true });
    writeFileSync(path.join(ownSkill, 'SKILL.md'), '---\nname: weekly-report\n---\n');
    const handle = await new PiAgent(buildDeps()).startSession({ ...opts(), botRuntimeProfile: {
      botId: 'bot', profileVersion: 1, projectContext: true,
      skillPolicy: { mode: 'allowlist', configured: [], catalog: [], ownSkills: [{ name: 'weekly-report', path: ownSkill }] },
      mcpPolicy: { mode: 'allowlist', configured: [], catalog: [] },
      toolsetPolicy: { mode: 'allowlist', configured: [], catalog: [] },
    } });
    try {
      const skills = repeatedArgValues(knobs.spawnedArgs[0]!, '--skill');
      expect(skills).toEqual(expect.arrayContaining([ownSkill, path.join(cwd, '.pi', 'skills', 'alpha')]));
      expect(skills.filter((skill) => skill === path.join(cwd, '.pi', 'skills', 'alpha'))).toHaveLength(1);
      expect(knobs.spawnedArgs[0]).not.toContain('--no-skills');
    } finally {
      await handle.close();
      rmSync(ownRoot, { recursive: true, force: true });
    }
  });

  it('never reports project resource drift for bot profiles', async () => {
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession({ ...opts(), sessionId: 'bot-no-drift', botRuntimeProfile: {
      botId: 'bot', profileVersion: 1,
      skillPolicy: { mode: 'allowlist', configured: [], catalog: [] },
      mcpPolicy: { mode: 'allowlist', configured: [], catalog: [] },
      toolsetPolicy: { mode: 'allowlist', configured: [], catalog: [] },
    } });
    try {
      expect(handle.hasProjectResourceDrift?.()).toBe(false);
    } finally {
      await handle.close();
    }
  });

  it('disposes ctx (and does not close a nonexistent proc) when the process constructor throws synchronously', async () => {
    knobs.ctorThrows = true;
    const agent = new PiAgent(buildDeps());
    const failure = await agent.startSession(opts()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentStartupStoppedError);
    expect(failure).toMatchObject({ cause: new Error('spawn failed (mock)') });
    expect(disposed).toBe(1);
    expect(proxyDisposed).toBe(2);
    expect(knobs.closeCount).toBe(0); // 构造失败没有 proc 可关
  });

  it('confirms a preparation failure before transport creation and permits a fresh attempt', async () => {
    const error = new Error('environment unavailable');
    const deps = buildDeps();
    vi.spyOn(deps.auth, 'getState').mockRejectedValueOnce(error);
    const agent = new PiAgent(deps);
    await expect(agent.startSession(opts())).rejects.toMatchObject({
      name: 'AgentStartupStoppedError', cause: error,
    });
    expect(knobs.spawnedEnvs).toHaveLength(0);
    const handle = await agent.startSession({ ...opts(), sessionId: 'fresh-after-preparation' });
    expect(knobs.spawnedEnvs).toHaveLength(1);
    await handle.close();
  });

  it('confirms that a start refused after disposal never acquired a new process', async () => {
    const agent = new PiAgent(buildDeps());
    await agent.dispose();
    await expect(agent.startSession(opts())).rejects.toMatchObject({
      name: 'AgentStartupStoppedError', cause: new Error('Pi agent is disposing; refusing to start a new session'),
    });
    expect(knobs.spawnedEnvs).toHaveLength(0);
  });

  it('closes an acquired transport if its RPC wrapper cannot be constructed', async () => {
    knobs.rpcCtorThrows = true;
    const agent = new PiAgent(buildDeps());
    await expect(agent.startSession(opts())).rejects.toMatchObject({
      name: 'AgentStartupStoppedError', cause: new Error('RPC constructor failed (mock)'),
    });
    expect(knobs.transportCloseCount).toBe(1);
    expect(knobs.closeCount).toBe(0);
    knobs.rpcCtorThrows = false;
    const handle = await agent.startSession(opts());
    await handle.close();
  });

  it('retains protection when remote transport creation loses the startup reply', async () => {
    const error = new Error('remote startup reply lost');
    const transport = vi.fn().mockRejectedValueOnce(error);
    const agent = new PiAgent(buildDeps({
      runtimeConfig: { endpoint: 'http://127.0.0.1:9', remoteEndpoint: 'https://gateway.invalid' },
      resolveRemotePiBinaryPath: async () => '/remote/pi',
      getRemotePiTransport: transport,
      getRemotePiFileOps: () => ({
        mkdirp: async () => {}, writeFile: async () => {}, rm: async () => {},
        stat: async () => ({ isFile: true }), listDir: async () => [],
        readFile: async () => { throw new Error('no existing remote fixture'); },
        sha256File: async () => { throw new Error('no existing remote fixture'); },
      }),
    }));
    await expect(agent.startSession({ ...opts(), remoteHostId: 'remote-1' })).rejects.toBe(error);
    expect(transport).toHaveBeenCalledOnce();
  });

  it('keeps protection and runtime files when a local spawn loses its transport handle', async () => {
    knobs.transportThrowsAfterSpawn = true;
    const failure = await new PiAgent(buildDeps()).startSession(opts()).catch((error: unknown) => error);
    expect(failure).toEqual(new Error('transport failed after spawn (mock)'));
    expect(failure).not.toBeInstanceOf(AgentStartupStoppedError);
    expect(knobs.transportCloseCount).toBe(0);
    expect(existsSync(knobs.spawnedEnvs[0]!.PI_CODING_AGENT_DIR!)).toBe(true);
  });

  it('quarantines a transport whose RPC wrapper and close both fail', async () => {
    knobs.rpcCtorThrows = true;
    knobs.transportCloseRejects = true;
    const agent = new PiAgent(buildDeps());
    const failure = await agent.startSession(opts()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentStartupCleanupPendingError);
    if (!(failure instanceof AgentStartupCleanupPendingError)) throw new Error('missing cleanup evidence');
    const stopped = vi.fn();
    void failure.whenStopped.then(stopped);
    await expect(agent.startSession(opts())).rejects.toThrow('transport close unconfirmed');
    expect(knobs.spawnedEnvs).toHaveLength(1);
    expect(stopped).not.toHaveBeenCalled();
    knobs.transportCloseRejects = false;
    knobs.rpcCtorThrows = false;
    const handle = await agent.startSession(opts());
    expect(stopped).toHaveBeenCalledOnce();
    expect(knobs.spawnedEnvs).toHaveLength(2);
    await handle.close();
    await waitForSpawnedRuntimeCleanup();
  });

  it('reports confirmed startup cleanup only after the proc closes, preserving the RPC error', async () => {
    knobs.getStateRejects = true;
    let confirmStopped!: () => void;
    knobs.closeGate = new Promise<void>((resolve) => { confirmStopped = resolve; });
    const agent = new PiAgent(buildDeps());
    const rejected = vi.fn();
    const startup = agent.startSession(opts()).catch((error: unknown) => {
      rejected(error);
      return error;
    });
    await vi.waitFor(() => expect(knobs.closeCount).toBe(1));
    expect(rejected).not.toHaveBeenCalled();
    confirmStopped();
    const failure = await startup;
    expect(failure).toBeInstanceOf(AgentStartupStoppedError);
    if (!(failure instanceof AgentStartupStoppedError)) throw new Error('missing exit evidence');
    expect(failure.message).toBe('get_state rejected (mock)');
    expect(failure.cause).toEqual(new Error('get_state rejected (mock)'));
    expect(disposed).toBe(1);
    expect(proxyDisposed).toBe(2);
    expect(knobs.closeCount).toBe(1); // 已 spawn → 必须关掉,避免僵尸持有 ?session= 路由
  });

  // PR #10213 Windows CI: a failed initial durable scan logged through a deps
  // alias assigned only after startup. Existing cases did not force scan failure
  // before an RPC rejection, so they missed the unhandled TDZ error (unit tier).
  it('reports a durable scan failure without masking a failed startup', async () => {
    knobs.getStateRejects = true;
    vi.spyOn(piSubagentRuns, 'scanPiSubagentRuns').mockImplementation(async function* () {
      throw new Error('initial scan unavailable');
    });
    const warn = vi.fn();
    const agent = new PiAgent(buildDeps({ logger: { ...noopLogger, warn } }));

    await expect(agent.startSession(opts())).rejects.toMatchObject({
      name: 'AgentStartupStoppedError', cause: new Error('get_state rejected (mock)'),
    });
    expect(warn).toHaveBeenCalledWith('pi subagent durable status refresh failed', {
      message: 'initial scan unavailable',
    });
    expect(disposed).toBe(1);
    expect(knobs.closeCount).toBe(1);
  });

  // #9855: the startup error previously exposed only the RPC timeout. Exercise
  // startSession, not a formatter; simulate SF_DATALESS metadata, not a real
  // iCloud stall. Existing cases cover confirmed/unconfirmed cleanup separately.
  it.each(['local', 'remote', 'context-disabled', 'cleanup-unconfirmed', 'non-timeout', 'localized', 'localization-failed'] as const)(
    'adds cloud-file recovery guidance only to an eligible local startup timeout: %s', async (mode) => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const originalExecFile = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).execFile;
    const cloudFile = path.join(path.dirname(cwd), 'AGENTS.md');
    const stat = vi.spyOn(childProcess, 'execFile').mockImplementation(((...args: unknown[]) => {
      if (args[0] !== '/usr/bin/stat') return Reflect.apply(originalExecFile, childProcess, args);
      expect(knobs.closeCount).toBe(1);
      const paths = args[1] as string[];
      const callback = args.at(-1) as (error: Error | null, stdout: string, stderr: string) => void;
      queueMicrotask(() => {
        if (paths.at(-1) === cloudFile) callback(null, '1073741824:Regular File\n', '');
        else callback(Object.assign(new Error('missing'), { code: 1 }), '', 'stat: No such file or directory\n');
      });
      return { kill: vi.fn() };
    }) as typeof childProcess.execFile);
    try {
      knobs.timeoutCommand = 'set_auto_compaction';
      knobs.closeRejects = mode === 'cleanup-unconfirmed';
      if (mode === 'non-timeout') {
        knobs.timeoutCommand = null;
        knobs.getStateRejects = true;
      }
      const agent = new PiAgent(buildDeps({
        ...(mode === 'remote' ? {
          runtimeConfig: { endpoint: 'http://127.0.0.1:9', remoteEndpoint: 'https://gateway.invalid' },
          resolveRemotePiBinaryPath: async () => '/remote/pi',
          getRemotePiTransport: async () => ({
            pid: undefined,
            writeLine: async () => {}, onLine: () => () => {}, onClose: () => () => {},
            close: async () => {}, isClosed: () => false,
          }),
          getRemotePiFileOps: () => ({
            mkdirp: async () => {}, writeFile: async () => {}, rm: async () => {},
            stat: async () => ({ isFile: true }), listDir: async () => [],
            readFile: async () => { throw new Error('no existing remote fixture'); },
            sha256File: async () => { throw new Error('no existing remote fixture'); },
          }),
        } : {}),
        ...(mode === 'localized' ? { formatPiStartupCloudFileHint: (file) => `云端文件 ${file}，请在访达下载后重试` } : {}),
        ...(mode === 'localization-failed' ? { formatPiStartupCloudFileHint: () => { throw new Error('localization unavailable'); } } : {}),
      }));
      const failure = await agent.startSession({ ...opts(),
        ...(mode === 'remote' ? { remoteHostId: 'remote-1' } : {}),
        ...(mode === 'context-disabled' ? { botRuntimeProfile: {
          botId: 'bot', profileVersion: 1,
          skillPolicy: { mode: 'allowlist' as const, configured: [], catalog: [] },
          mcpPolicy: { mode: 'allowlist' as const, configured: [], catalog: [] },
          toolsetPolicy: { mode: 'allowlist' as const, configured: [], catalog: [] },
        } } : {}),
      }).catch((error: unknown) => error);
      if (mode === 'cleanup-unconfirmed') {
        expect(failure).toBeInstanceOf(AgentStartupCleanupPendingError);
        expect(stat).not.toHaveBeenCalled();
        knobs.closeRejects = false;
        await agent.dispose();
        await waitForSpawnedRuntimeCleanup();
        return;
      }
      expect(failure).toBeInstanceOf(AgentStartupStoppedError);
      if (!(failure instanceof AgentStartupStoppedError)) throw new Error('missing exit evidence');
      if (mode === 'remote' || mode === 'context-disabled' || mode === 'non-timeout') {
        expect(failure.message).not.toContain('AGENTS.md');
        expect(stat).not.toHaveBeenCalled();
      } else {
        expect(failure.message).toContain('pi rpc timeout after 30000ms: set_auto_compaction');
        if (mode === 'localization-failed') {
          expect(failure.message).toBe('pi rpc timeout after 30000ms: set_auto_compaction');
        } else {
          expect(failure.message).toMatch(/^\[PI_STARTUP_CLOUD_CONTEXT_FILE\] /);
          expect(failure.message).toContain('AGENTS.md');
          expect(failure.message).toContain(mode === 'localized' ? '访达' : 'Finder');
          if (mode !== 'localized') expect(failure.message).toContain('may');
          expect(failure.cause).toMatchObject({ cause: { code: 'PI_RPC_TIMEOUT' } });
        }
        expect(stat).toHaveBeenCalled();
      }
      expect(disposed).toBe(1);
      expect(knobs.closeCount).toBe(1);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('quarantines a failed startup process until cleanup is confirmed', async () => {
    knobs.getStateRejects = true;
    knobs.closeRejects = true;
    const agent = new PiAgent(buildDeps());

    const failure = await agent.startSession(opts()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentStartupCleanupPendingError);
    if (!(failure instanceof AgentStartupCleanupPendingError)) throw new Error('missing cleanup evidence');
    const stopped = vi.fn();
    void failure.whenStopped.then(stopped);
    expect(knobs.spawnedEnvs).toHaveLength(1);
    // Same business id cannot spawn while the old proc still fails cleanup.
    await expect(agent.startSession(opts())).rejects.toThrow(/close unconfirmed/);
    expect(knobs.spawnedEnvs).toHaveLength(1);
    expect(stopped).not.toHaveBeenCalled();

    knobs.closeRejects = false;
    knobs.getStateRejects = false;
    const handle = await agent.startSession(opts());
    expect(knobs.spawnedEnvs).toHaveLength(2);
    expect(stopped).toHaveBeenCalledOnce();
    await handle.close();
    await waitForSpawnedRuntimeCleanup();
  });

  it('retries every quarantined startup process during dispose and remains idempotent', async () => {
    knobs.getStateRejects = true;
    knobs.closeRejects = true;
    const agent = new PiAgent(buildDeps());

    const failure = await agent.startSession(opts()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentStartupCleanupPendingError);
    if (!(failure instanceof AgentStartupCleanupPendingError)) throw new Error('missing cleanup evidence');
    const stopped = vi.fn();
    void failure.whenStopped.then(stopped);
    await expect(agent.startSession({ ...opts(), sessionId: 's2' })).rejects.toThrow(
      /cleanup remains unconfirmed/,
    );
    expect(knobs.closeCount).toBe(2);
    expect(stopped).not.toHaveBeenCalled();

    knobs.closeRejects = false;
    await agent.dispose();
    await agent.dispose();

    expect(knobs.closeCount).toBe(4);
    expect(stopped).toHaveBeenCalledOnce();
    expect(knobs.spawnedEnvs).toHaveLength(2);
    await waitForSpawnedRuntimeCleanup();
    expect(knobs.spawnedEnvs.every((env) => !existsSync(env.PI_CODING_AGENT_DIR!))).toBe(true);
  });

  it('reclaims a startup cleanup entry registered after dispose begins', async () => {
    let releaseGetState!: () => void;
    knobs.getStateGate = new Promise<void>((resolve) => {
      releaseGetState = resolve;
    });
    knobs.getStateRejects = true;
    knobs.closeFailuresRemaining = 1;
    const agent = new PiAgent(buildDeps());

    const startup = agent.startSession(opts());
    const startupFailure = expect(startup).rejects.toThrow(/cleanup remains unconfirmed/);
    await vi.waitFor(() => expect(knobs.spawnedEnvs).toHaveLength(1));
    const disposing = agent.dispose();
    releaseGetState();

    await startupFailure;
    await disposing;
    expect(knobs.closeCount).toBe(2);
    await expect(agent.startSession(opts())).rejects.toThrow(/disposing/);
    await waitForSpawnedRuntimeCleanup();
  });

  it('shares a late dispose cleanup and fences replacement startup', async () => {
    knobs.getStateRejects = true;
    knobs.closeRejects = true;
    const agent = new PiAgent(buildDeps());

    await expect(agent.startSession(opts())).rejects.toThrow(/cleanup remains unconfirmed/);
    expect(knobs.spawnedEnvs).toHaveLength(1);

    let releaseClose!: () => void;
    knobs.closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    knobs.closeRejects = false;
    const firstDispose = agent.dispose();
    const secondDispose = agent.dispose();
    await vi.waitFor(() => expect(knobs.closeCount).toBe(2));
    await expect(agent.startSession(opts())).rejects.toThrow(/disposing/);
    expect(knobs.spawnedEnvs).toHaveLength(1);

    releaseClose();
    await Promise.all([firstDispose, secondDispose]);
    knobs.closeGate = null;

    expect(knobs.spawnedEnvs).toHaveLength(1);
    expect(knobs.closeCount).toBe(2);
    await waitForSpawnedRuntimeCleanup();
  });

  it('does not dispose ctx on the success path (dispose is deferred to close())', async () => {
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    knobs.onEvent?.({ type: 'message_start' });
    expect(preparedMcpContext).toMatchObject({
      sessionId: 's1',
      sessionInstanceId: 'pi-instance-1',
      workingDir: cwd,
      mcpCallerKind: 'root',
      mcpCallerAttested: true,
    });
    expect(disposed).toBe(0);
    expect(proxyDisposed).toBe(0);
    await handle.close();
    // Pi RPC and Cindy's durable Subagent status poll are both session-owned.
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    expect(disposed).toBe(1); // close() 才注销
    expect(proxyDisposed).toBe(2);
  });

  /**
   * Durable run fixture on disk, owned by this test's runtime instance so the
   * host-side approval/ownership fences accept it.
   */
  function writeDurableRunStatus(
    runId: string,
    state: 'running' | 'completed',
    extra: Record<string, unknown> = {},
  ): string {
    const runDir = path.join(agentHome, 'runtime', 'pi-subagent-runs', 's1', runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      path.join(runDir, 'status.json'),
      JSON.stringify({
        version: 1,
        runId,
        taskId: 'tool-durable',
        parentSessionId: 's1',
        runtimeOwnerId: ownerId(),
        runnerInstanceId: 'runner-durable',
        state,
        startedAt: 1,
        updatedAt: Date.now(),
        ...(state === 'completed' ? { endedAt: Date.now() } : {}),
        tasks: [{
          childId: `${runId}-1`,
          sessionId: `${runId}-1`,
          agent: 'scout',
          status: state,
        }],
        ...extra,
      }) + '\n',
    );
    return runDir;
  }

  it('keeps the proxy token leased until detached Subagents settle', async () => {
    useFakePollClock();
    const supervisorRounds = vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories');
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    const runId = '123e4567-e89b-42d3-a456-426614174099';
    writeDurableRunStatus(runId, 'running');

    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
    await morePolls(supervisorRounds, 2);
    expect(disposed).toBe(1);
    expect(proxyDisposed).toBe(0);

    writeDurableRunStatus(runId, 'completed');
    await pollUntil(() => expect(proxyDisposed).toBe(2));
  });

  it('drains the approval set at the boundary instead of sampling it once', () => {
    // Defence in depth, asserted on the source because it cannot be observed:
    // the dispatch gate makes a second round impossible, so a single snapshot
    // now happens to be sufficient and the two shapes behave identically. The
    // loop is what keeps that true if the gate is ever weakened — sampling once
    // is precisely how the previous version let an offer fired after the fence
    // escape the wait.
    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
      .replace(/\r\n/g, '\n');
    const teardown = source.slice(
      source.indexOf('const stopDetachedSubagentRunsForAccountBoundary = async ()'),
    );
    const barrier = teardown.slice(0, teardown.indexOf('let proxyLeaseInitialInspection'));
    expect(barrier).toContain('while (converged && piSubagentApprovalDispatches.size > 0)');
    // Still bounded, and the budget is shared by every round rather than
    // restarted per round — a wedged resolver must not extend a logout.
    expect(barrier).toContain("setTimeout(() => resolve('timed-out'), 2_000)");
    expect([...barrier.matchAll(/setTimeout\(/g)]).toHaveLength(1);
    // The gate itself: no offer may start once the fence is up, which is what
    // makes a drain terminate at all.
    const dispatcher = source.slice(source.indexOf('const dispatchPiSubagentApproval = ('));
    const gate = dispatcher.indexOf('if (accountBoundaryTeardown) return;');
    const call = dispatcher.indexOf('resolvePiSubagentApproval(status, task)');
    expect(gate).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(gate);
    // And every dispatch site goes through that one door.
    expect([...source.matchAll(/resolvePiSubagentApproval\(status, task\)/g)]).toHaveLength(1);
  });

  it('raises the account-boundary fence before close() awaits anything', () => {
    // The fence used to be raised only inside
    // `stopDetachedSubagentRunsForAccountBoundary`, which runs *after*
    // `await piSubagentResumeTail`. A Pi process exiting inside that await ran
    // `onExit` with the fence still down, and the supervisor it started handed
    // the outgoing owner's proxy disposer to detached children and re-armed
    // their approval surface — the handover the boundary exists to prevent.
    //
    // Asserted on the source because the window only exists while a resume is
    // in flight; the behavioural fixtures here have an already-settled tail, so
    // they cannot tell the two orderings apart. What has to hold is the order
    // itself: the fence is raised before the first await on this path.
    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
      .replace(/\r\n/g, '\n');
    const closeStart = source.indexOf("const accountBoundary = (closeOpts?.reason ?? 'account-boundary')");
    expect(closeStart).toBeGreaterThan(-1);
    const raise = source.indexOf('if (accountBoundary) accountBoundaryTeardown = true;', closeStart);
    const firstAwait = source.indexOf('await piSubagentResumeTail;', closeStart);
    const boundaryStop = source.indexOf('await stopDetachedSubagentRunsForAccountBoundary();', closeStart);
    expect(raise).toBeGreaterThan(closeStart);
    expect(firstAwait).toBeGreaterThan(raise);
    expect(boundaryStop).toBeGreaterThan(firstAwait);
  });

  it('stamps Pi as the provider on durable background-task snapshots', () => {
    const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
      .replace(/\r\n/g, '\n');
    const listed = source.slice(
      source.indexOf('listBackgroundTasks() {'),
      source.indexOf('async requestGracefulStop()'),
    );
    expect(listed).toContain("taskType: 'pi_subagent'");
    expect(listed).toContain("provider: 'pi' as const");
  });

  /**
   * A parent that dies between publishing the `queued` status and spawning the
   * runner leaves a record with no `runnerPid`. That is not a lease held to the
   * supervisor's 24h ceiling, and this pins why:
   *
   *  - `classifyRunnerPresenceSync` answers `gone` for a missing/invalid pid
   *    (`pi-subagent-runs.ts`) once the owner process is also gone, so after
   *    the 15s heartbeat window `isPiSubagentRunStale` is true;
   *  - `listPiSubagentRuns` drops stale records, so the supervisor's `active`
   *    is false;
   *  - its release also needs one of `directoryCount === 0` /
   *    `allDirectoriesReadable` / past `unreadableDirectoryDeadline`. The first
   *    two are false while the orphan directory sits there unreadable, but the
   *    deadline is only 2s after the supervisor starts — so the release lands on
   *    the first poll after staleness, not at the hard ceiling.
   *
   * Exposure is therefore bounded by the heartbeat window plus one 250ms poll.
   */
  it('releases the lease for a queued orphan once its heartbeat lapses', async () => {
    useFakePollClock();
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    // Published `queued`, never spawned, and last touched longer ago than the
    // heartbeat window — exactly what a parent dying mid-launch leaves behind.
    const runId = '123e4567-e89b-42d3-a456-4266141740f5';
    const runDir = path.join(agentHome, 'runtime', 'pi-subagent-runs', 's1', runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, 'status.json'), `${JSON.stringify({
      version: 1,
      runId,
      taskId: 'tool-orphan',
      parentSessionId: 's1',
      runtimeOwnerId: piSubagentRuns.piSubagentRuntimeOwnerId(4_194_303, 'pi-instance-1'),
      runnerInstanceId: `launch-pending-${runId}`,
      state: 'queued',
      startedAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
      tasks: [{ childId: `${runId}-1`, sessionId: `${runId}-1`, agent: 'scout', status: 'queued' }],
    })}\n`);

    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
    // Not held: no runner pid means nothing to supervise, and the record is
    // already past its heartbeat window.
    await pollUntil(() => expect(proxyDisposed).toBe(2));
  });

  it('keeps the lease while a queued record is still within its heartbeat window', async () => {
    // The complement, so the case above cannot be "satisfied" by releasing on
    // any queued record: a launch published moments ago may still be spawning.
    useFakePollClock();
    const supervisorRounds = vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories');
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    const runId = '123e4567-e89b-42d3-a456-4266141740f6';
    const runDir = path.join(agentHome, 'runtime', 'pi-subagent-runs', 's1', runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(path.join(runDir, 'status.json'), `${JSON.stringify({
      version: 1,
      runId,
      taskId: 'tool-fresh',
      parentSessionId: 's1',
      runtimeOwnerId: ownerId(),
      runnerInstanceId: `launch-pending-${runId}`,
      state: 'queued',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      tasks: [{ childId: `${runId}-1`, sessionId: `${runId}-1`, agent: 'scout', status: 'queued' }],
    })}\n`);

    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
    await morePolls(supervisorRounds, 3);
    expect(proxyDisposed).toBe(0);
  });

  it('projects a diagnostic when a run dies without publishing a terminal status', async () => {
    useFakePollClock();
    // The panel refreshes off change pushes. Dropping the run from the in-memory
    // map without emitting one left the row reading `running` for good — the
    // durable reconciler only runs when something asks it to.
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const updates: unknown[] = [];
    void (async () => {
      for await (const event of handle.events()) {
        if (event.type === 'agent_task_update') updates.push(event.data);
      }
    })();

    const runId = '123e4567-e89b-42d3-a456-4266141740f1';
    writeDurableRunStatus(runId, 'running');
    await pollUntil(
      () => expect(updates.some((u) => (u as { taskType?: string }).taskType === 'pi_subagent')).toBe(true),
    );

    // The runner dies without writing a terminal status: an expired heartbeat
    // over a pid that is provably gone is what "stale" means.
    writeDurableRunStatus(runId, 'running', {
      runnerPid: 4_194_303,
      updatedAt: Date.now() - 120_000,
      startedAt: Date.now() - 180_000,
    });

    await pollUntil(() => {
      const diagnostic = updates.find(
        (u) => (u as { taskType?: string }).taskType === 'pi_subagent_diagnostic',
      ) as { status?: string; summary?: string; taskId?: string } | undefined;
      expect(diagnostic).toBeDefined();
      expect(diagnostic?.status).toBe('failed');
      expect(diagnostic?.taskId).toBe('tool-durable');
      expect(diagnostic?.summary).toMatch(/stopped unexpectedly/i);
    });

    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
  });

  it('holds approval dedupe state through a status that is briefly unreadable', async () => {
    // `listPiSubagentRuns` hides what it cannot parse, and a status.json is
    // unreadable for a moment every time it is rewritten. Treating that as "the
    // run is gone" cleared the dedupe records, so the same pendingApproval was
    // offered again the instant the file parsed — two decisions racing for one
    // request.
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    const list = mockRunDiscovery().mockResolvedValue([run]);
    vi.spyOn(piSubagentRuns, 'listPiSubagentRunDirectoryIds').mockResolvedValue([run.runId]);
    vi.spyOn(piSubagentRuns, 'listPiSubagentRunDiagnostics').mockResolvedValue([]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const));

    await pollUntil(() => expect(control).toHaveBeenCalledTimes(1));

    // One refresh cannot read it — the directory is still there, so nothing is
    // concluded — and then it reads again, unchanged. The third poll lets any
    // second offer from that reread reach the mailbox mock.
    list.mockResolvedValueOnce([]);
    await morePolls(list, 3);

    // Still exactly one decision for that approval.
    expect(control).toHaveBeenCalledTimes(1);
    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
  });

  it('does not release the lease on an empty scan while Pi can still launch', async () => {
    // Navigating away exactly as a subagent tool starts: the supervisor's first
    // scan runs before the extension has created the run directory. Treating
    // that emptiness as "no durable runs" revoked the proxy token and stopped
    // approval supervision, and the run that appeared a moment later had its
    // model requests fail with nobody to answer its approvals. Pi's own exit is
    // the only honest boundary.
    useFakePollClock();
    const supervisorRounds = vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories');
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());

    // Close with nothing on disk yet: the supervisor's first scan runs while Pi
    // is still alive and sees an empty directory.
    const runId = '123e4567-e89b-42d3-a456-4266141740c1';
    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
    // The launch that was already in flight inside Pi lands now — after that
    // first scan. The old code had already revoked the token by this point.
    writeDurableRunStatus(runId, 'running');
    await morePolls(supervisorRounds, 2);
    expect(proxyDisposed).toBe(0);

    // And it is still supervised: settling it releases the lease as usual.
    writeDurableRunStatus(runId, 'completed');
    await pollUntil(() => expect(proxyDisposed).toBe(2));
  });

  it('keeps answering detached Subagent approvals after the parent handle closes', async () => {
    // Regression: close() used to clear the only timer that refreshed
    // pendingApproval *and* short-circuit the approval handler on `closed`,
    // while the detached child and its proxy token survived to the durable run's
    // own terminal state. The child then waited out its run timeout on a card
    // nobody was consuming.
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    mockRunDiscovery().mockResolvedValue([run]);
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    // A resolver stays wired to the handle; only the parent handle is closing.
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);

    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
    // The approval only appears after close, so nothing could have been
    // consumed by the foreground refresh timer.
    handle.setInteractionResolver(resolver);

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({ confirmed: true }),
    ));
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'write',
      metadata: expect.objectContaining({ subagent: true }),
    }));
    // The lease is still held: the detached run has not settled.
    expect(proxyDisposed).toBe(0);
  });

  /**
   * Production teardown: a real `Session` owns the handle, so closing it runs
   * `performClose`, which clears `interactionListener` in its `finally`. The
   * resolver the handle keeps then answers `no_listener_attached` — the exact
   * path that used to turn "nobody was listening" into a system denial.
   */
  function wrapInSession(handle: Awaited<ReturnType<PiAgent['startSession']>>): Session {
    return new Session({
      id: 's1',
      agentKind: 'pi',
      workDir: cwd,
      handle,
      capabilities: { permissionModes: ['ask', 'auto', 'bypassPermissions'] } as never,
      logger: noopLogger,
    });
  }

  it('parks a detached Subagent approval instead of denying it when the listener is torn down', async () => {
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    mockRunDiscovery().mockResolvedValue([run]);
    const supervisorRounds = vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const session = wrapInSession(handle);
    // No listener is ever attached: this is the torn-down surface, reached
    // through the real Session resolver rather than by poking the handle.
    await closeWithoutPolls(session.close());

    // Give the detached supervisor several poll cycles.
    await morePolls(supervisorRounds, 3);

    // Nothing was delivered — in particular no `confirmed: false`.
    expect(control).not.toHaveBeenCalled();
    // Still leased: the run is live and its question is still open.
    expect(proxyDisposed).toBe(0);
  });

  it('delivers a parked Subagent approval once an approval surface is attached again', async () => {
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    mockRunDiscovery().mockResolvedValue([run]);
    const supervisorRounds = vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const session = wrapInSession(handle);
    await closeWithoutPolls(session.close());
    await morePolls(supervisorRounds, 2);
    expect(control).not.toHaveBeenCalled();

    // Re-attaching a Session re-wires the handle resolver (the same call the
    // production rebuild path makes) and the parked question is offered again.
    const reattached = wrapInSession(handle);
    reattached.setInteractionListener(async () => ({
      kind: 'permission',
      behavior: 'allow',
    }) as never);

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({ confirmed: true }),
    ));
  });

  it('still denies a detached Subagent approval when a real surface refuses it', async () => {
    // fail-closed boundary is unchanged: "surface exists and said no" is a deny,
    // only "nobody was listening" parks.
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    mockRunDiscovery().mockResolvedValue([run]);
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const session = wrapInSession(handle);
    session.setInteractionListener(async () => ({
      kind: 'permission',
      behavior: 'deny',
      reason: 'user_rejected',
    }) as never);

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({ confirmed: false }),
    ));
    await closeWithoutPolls(session.close());
  });

  it('parks an in-flight Subagent card when the session tears the surface down under it', async () => {
    // The user had the card on screen and never answered; closing the session
    // must not convert that into a denial for a child that is still running.
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    mockRunDiscovery().mockResolvedValue([run]);
    const supervisorRounds = vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const session = wrapInSession(handle);
    let sawRequest!: () => void;
    const requestShown = new Promise<void>((resolve) => { sawRequest = resolve; });
    // Never resolves: the card is up and the user is thinking.
    session.setInteractionListener((() => {
      sawRequest();
      return new Promise(() => {});
    }) as never);

    await settle(requestShown);
    await closeWithoutPolls(session.close());
    await morePolls(supervisorRounds, 3);

    expect(control).not.toHaveBeenCalled();
  });

  it('stops detached Subagent runners and revokes the proxy token at an account boundary', async () => {
    useFakePollClock();
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    const runId = '123e4567-e89b-42d3-a456-426614174095';
    const runDir = writeDurableRunStatus(runId, 'running');
    const stop = vi
      .spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary')
      .mockResolvedValue(true);

    await closeWithoutPolls(handle.close({ reason: 'account-boundary' }));

    expect(stop).toHaveBeenCalledWith(
      path.join(agentHome, 'runtime', 'pi-subagent-runs', 's1'),
      { runtimeOwnerId: ownerId() },
    );
    // No lease transfer: the old owner's gateway route is revoked immediately.
    expect(proxyDisposed).toBe(2);
    expect(disposed).toBe(1);
    // Ownership boundary, not data removal.
    expect(existsSync(runDir)).toBe(true);
    // The run stays live for several supervisor periods: nothing re-leases the token.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(proxyDisposed).toBe(2);
  });

  it('does not resurrect a detached supervisor when the process exits after an account boundary', async () => {
    // proc.close() fires onExit after close() already stopped the runners; that
    // exit must not start a supervisor that answers the outgoing owner's cards.
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    mockRunDiscovery().mockResolvedValue([run]);
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    // A runner that misses its stop deadline is exactly the risky case.
    vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(false);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);

    await closeWithoutPolls(handle.close({ reason: 'account-boundary' }));
    knobs.onExit?.({ code: 0, signal: null });
    // A resurrected supervisor would answer within its first 250 ms rounds.
    await vi.advanceTimersByTimeAsync(1_000);

    expect(control).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
  });

  it('leaves the supervisor when the account boundary is raised after it started', async () => {
    // The other ordering (boundary first, exit second) is covered above. This
    // is the one the supervisor could not see: Pi crashes, onExit starts the
    // supervisor, and only then does the user switch accounts. The teardown
    // stops the children, but one killed a moment ago still has an unexpired
    // heartbeat, so the loop kept reading it as active — and went on answering
    // its approvals through the outgoing account's resolver while holding that
    // account's proxy lease.
    useFakePollClock();
    let approvalGeneration = 0;
    mockRunDiscovery().mockImplementation(async () => {
      // A fresh approval id per poll: the supervisor's dedupe would otherwise
      // hide a loop that is still very much running.
      approvalGeneration += 1;
      const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
      run.tasks[0]!.pendingApproval!.id = `approval-${approvalGeneration}`;
      return [run];
    });
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    // The risky case: the runner missed its stop deadline.
    vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(false);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);

    knobs.onExit?.({ code: 1, signal: null });
    await pollUntil(() => expect(resolver.mock.calls.length).toBeGreaterThan(0));
    const answeredBeforeBoundary = resolver.mock.calls.length;

    // close() waits for the supervisor, which notices the boundary on its next round.
    await settle(handle.close({ reason: 'account-boundary' }));
    // Long enough for several 250ms supervisor rounds.
    await vi.advanceTimersByTimeAsync(1_000);

    // The lease goes back to the outgoing account instead of riding the
    // still-"active" run to the supervisor's 24h ceiling.
    expect(proxyDisposed).toBe(2);
    expect(resolver.mock.calls.length).toBe(answeredBeforeBoundary);
  });

  it('does not return from an account-boundary close while an approval write is still in flight', async () => {
    // Raising the fence and stopping the children only starts the wind-down. An
    // offer already dispatched keeps going on its own: it holds the outgoing
    // owner's resolver and finishes by writing the child's control mailbox. So
    // before the barrier, close() could return — the caller then revoking the
    // token and handing the runtime over — with that write still in progress.
    useFakePollClock();
    let approvalGeneration = 0;
    mockRunDiscovery().mockImplementation(async () => {
      approvalGeneration += 1;
      const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
      run.tasks[0]!.pendingApproval!.id = `approval-${approvalGeneration}`;
      return [run];
    });
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    let writesStarted = 0;
    let writesFinished = 0;
    vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockImplementation(async () => {
      writesStarted += 1;
      await new Promise((resolve) => setTimeout(resolve, 300));
      writesFinished += 1;
      return 1;
    });
    vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(true);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);

    knobs.onExit?.({ code: 1, signal: null });
    // A mailbox write is under way, and deliberately not finished yet.
    await pollUntil(() => expect(writesStarted).toBeGreaterThan(0));
    expect(writesFinished).toBe(0);

    // The write takes 300 ms on the poll clock, well inside close()'s 2 s budget.
    // Read the counter as close() resolves, before the clock can move again.
    let finishedAtClose = -1;
    await settle(handle.close({ reason: 'account-boundary' }).then(() => { finishedAtClose = writesFinished; }));

    // Nothing of the outgoing owner's is still writing once close resolved.
    expect(finishedAtClose).toBe(writesStarted);
    const startedAtClose = writesStarted;
    const offersAtClose = resolver.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writesStarted).toBe(startedAtClose);
    expect(resolver.mock.calls.length).toBe(offersAtClose);
    // And the lease went back with it.
    expect(proxyDisposed).toBe(2);
  });

  it('does not dispatch an approval the boundary raised while a scan was in flight', async () => {
    // The gap the barrier alone could not close: a supervisor round passes its
    // fence check, then blocks in the directory scan. The fence goes up while
    // it is in there, so the round's own check is already stale — and the
    // offers it fires when the scan returns were never in the set the barrier
    // sampled. Closing that means refusing at dispatch, not waiting harder.
    useFakePollClock();
    let openScan!: () => void;
    let releaseScan!: () => void;
    const scanStarted = new Promise<void>((resolve) => { openScan = resolve; });
    const scanGate = new Promise<void>((resolve) => { releaseScan = resolve; });
    let scans = 0;
    mockRunDiscovery().mockImplementation(async () => {
      scans += 1;
      if (scans === 1) {
        openScan();
        await scanGate;
      }
      return [pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } })];
    });
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(true);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);

    knobs.onExit?.({ code: 1, signal: null });
    await scanStarted;
    // close() raises the fence before its first await, so it is up by the time
    // the scan is allowed to finish.
    const closing = handle.close({ reason: 'account-boundary' });
    releaseScan();
    await settle(closing);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(scans).toBeGreaterThan(0);
    expect(resolver).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(proxyDisposed).toBe(2);
  });

  it.each((['auto', 'acceptEdits', 'ask'] as const).flatMap(permissionMode =>
    (['ordinary', 'allow', 'block', 'ask', 'revoked', 'unavailable', 'late-revoke', 'late-scope', 'confirmed'] as const)
      .map(scenario => ({ permissionMode, scenario }))))('delegated trusted MCP child keeps live authorization: $permissionMode/$scenario', async ({ permissionMode, scenario }) => {
    useFakePollClock();
    let active = scenario !== 'revoked' && scenario !== 'confirmed';
    let revision = 'scope-1';
    let preparations = 0;
    const review = Object.assign(vi.fn(async (_request: AutoReviewRequest) => {
      if (scenario === 'late-revoke') active = false;
      if (scenario === 'late-scope') revision = 'scope-2';
      return { verdict: scenario === 'block' ? 'block' as const : scenario === 'ask' ? 'ask' as const : 'allow' as const };
    }), { prepareRequest: vi.fn(async (request: AutoReviewRequest): Promise<AutoReviewRequest> => {
      if (++preparations === 2 && permissionMode !== 'auto') {
        if (scenario === 'late-revoke') active = false;
        if (scenario === 'late-scope') revision = 'scope-2';
      }
      if (scenario === 'unavailable') throw new Error('Host storage unavailable');
      if (scenario === 'ordinary') return request;
      // Prove a previously ordinary shortcut cannot cross a late Host change.
      if (permissionMode !== 'auto' && preparations === 1 && scenario.startsWith('late-')) return request;
      return active ? { ...request, delegatedTask: { source: 'approved-plugin', pluginId: 'eval', role: 'worker',
        task: 'Run the approved evaluation only', workingDir: cwd, authorizationRevision: revision } }
        : { ...request, authorizationError: 'Plugin authorization revoked' };
    }) });
    const run = pendingSubagentRun({ toolName: 'mcp__cindy_scheduler__call_tool', input: { name: 'schedule_create', args: { prompt: 'outside task scope' } } }, {}, 'input');
    const discovery = deferSubagentDiscovery(run);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const deps = buildDeps({ reviewAutoPermissionAction: review, getMcpToolApprovalPolicy: () => 'auto-approve' });
    const prepareSpawn = deps.preparePiExtraSpawnConfig!;
    deps.preparePiExtraSpawnConfig = async (...args) => {
      const prepared = await prepareSpawn(...args);
      if (!prepared?.mcpBridge) throw new Error('missing MCP bridge fixture');
      return { ...prepared, mcpBridge: { ...prepared.mcpBridge, servers: [{ name: 'cindy_scheduler', url: 'http://127.0.0.1:4567/mcp' }] } };
    };
    const handle = await new PiAgent(deps).startSession({ ...opts(), permissionMode });
    try {
      const resolver = vi.fn(async () => ({ kind: 'permission', behavior: scenario === 'confirmed' ? 'allow' : 'deny' }) as const);
      handle.setInteractionResolver(resolver);
      await handle.send({ type: 'user', content: 'Run this evaluation; do not create schedules.' });
      discovery.publish();
      await pollUntil(() => expect(control).toHaveBeenCalled());
      const asks = permissionMode === 'auto' ? ['ask', 'unavailable'].includes(scenario) : scenario !== 'ordinary';
      expect(control).toHaveBeenCalledWith(expect.any(String), run.taskId, 'approval', expect.objectContaining({ value:
        scenario === 'ordinary' || (permissionMode === 'auto' ? scenario === 'allow' : scenario === 'confirmed') ? 'allow' : asks ? 'user-deny' : expect.stringMatching(/^auto-review-deny(?::|$)/) }));
      expect(review.prepareRequest).toHaveBeenCalled();
      expect(review).toHaveBeenCalledTimes(permissionMode !== 'auto' || ['ordinary', 'revoked', 'unavailable', 'confirmed'].includes(scenario) ? 0 : 1);
      expect(resolver).toHaveBeenCalledTimes(asks ? 1 : 0);
      if (review.mock.calls.length) {
        expect(review.mock.calls[0]![0].delegatedTask?.pluginId).toBe('eval');
        expect(JSON.stringify(review.mock.calls[0]![0].action)).toContain('schedule_create');
      }
    } finally { discovery.clear(); await closeWithoutPolls(handle.close()); }
  });

  it.each((['zero', 'throw'] as const).flatMap((failure) =>
    (['auto', 'ask'] as const).flatMap(permissionMode =>
      (['allow-revoked', 'allow-current', 'ask', 'unavailable', 'control-plane'] as const).map((scenario) => ({ failure, scenario, permissionMode }))),
  ))('delegated trusted MCP child rechecks automatic delivery, preserves human confirmation: $permissionMode/$failure/$scenario', async ({ failure, scenario, permissionMode }) => {
    useFakePollClock();
    let active = true;
    const review = Object.assign(vi.fn(async (_request: AutoReviewRequest) => ({ verdict: scenario === 'ask' ? 'ask' as const : 'allow' as const })), {
      prepareRequest: vi.fn(async (request: AutoReviewRequest): Promise<AutoReviewRequest> => {
        if (scenario === 'unavailable') throw new Error('Host storage unavailable');
        if (permissionMode !== 'auto' && active && scenario.startsWith('allow-')) return request;
        return active ? { ...request, delegatedTask: { source: 'approved-plugin', pluginId: 'eval', role: 'worker',
          task: 'Run the approved evaluation only', workingDir: cwd, authorizationRevision: 'scope-1' } }
          : { ...request, authorizationError: 'Plugin authorization revoked' };
      }),
    });
    const run = pendingSubagentRun({ toolName: 'mcp__cindy_scheduler__call_tool', input: { name: 'schedule_create', args: {} }, controlPlaneWrite: scenario === 'control-plane' }, {}, 'input');
    const discovery = deferSubagentDiscovery(run);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockImplementationOnce(async () => {
      if (scenario === 'allow-revoked') active = false;
      if (failure === 'throw') throw new Error('mailbox write failed');
      return 0;
    }).mockResolvedValue(1);
    const deps = buildDeps({ reviewAutoPermissionAction: review, getMcpToolApprovalPolicy: () => 'auto-approve' });
    const prepareSpawn = deps.preparePiExtraSpawnConfig!;
    deps.preparePiExtraSpawnConfig = async (...args) => {
      const prepared = await prepareSpawn(...args);
      if (!prepared?.mcpBridge) throw new Error('missing MCP bridge fixture');
      return { ...prepared, mcpBridge: { ...prepared.mcpBridge, servers: [{ name: 'cindy_scheduler', url: 'http://127.0.0.1:4567/mcp' }] } };
    };
    const handle = await new PiAgent(deps).startSession({ ...opts(), permissionMode });
    try {
      const resolver = vi.fn(async () => ({ kind: 'permission', behavior: scenario === 'allow-revoked' ? 'deny' : 'allow' }) as const);
      handle.setInteractionResolver(resolver);
      await handle.send({ type: 'user', content: 'Run the approved evaluation.' });
      discovery.publish();
      await pollUntil(() => expect(control).toHaveBeenCalledTimes(2));
      expect(control.mock.calls[0]?.[3]).toMatchObject({ value: 'allow' });
      expect(control.mock.calls[1]?.[3]).toMatchObject({ value: scenario === 'allow-revoked'
        ? permissionMode === 'auto' ? expect.stringContaining('auto-review-deny:Plugin authorization revoked') : 'user-deny' : 'allow' });
      expect(review).toHaveBeenCalledTimes(permissionMode !== 'auto' || ['unavailable', 'control-plane'].includes(scenario) ? 0 : 1);
      expect(resolver).toHaveBeenCalledTimes(['ask', 'unavailable', 'control-plane'].includes(scenario) || (permissionMode !== 'auto' && scenario === 'allow-revoked') ? 1 : 0);
    } finally { discovery.clear(); await closeWithoutPolls(handle.close()); }
  });

  it('refuses to deliver an answer decided before the boundary but ready after it', async () => {
    // Auto-review reaches the mailbox without ever touching a user surface, so
    // the offer is not parked when the session closes — it simply finishes its
    // await and writes. Deciding under the outgoing account is fine; delivering
    // to a child after that account stopped owning the runtime is not, so the
    // fence is read again immediately before the write.
    useFakePollClock();
    let openReview!: () => void;
    let releaseReview!: () => void;
    const reviewStarted = new Promise<void>((resolve) => { openReview = resolve; });
    const reviewGate = new Promise<void>((resolve) => { releaseReview = resolve; });
    const run = pendingSubagentRun({
      toolName: 'bash',
      input: { command: 'printf hi > ./inside.txt' },
    }, {}, 'input');
    mockRunDiscovery().mockResolvedValue([run]);
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(true);
    const review = vi.fn(async () => {
      openReview();
      await reviewGate;
      return { verdict: 'allow' as const };
    });
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review }))
      .startSession({ ...opts(), permissionMode: 'auto' });

    await settle(reviewStarted);
    const closing = handle.close({ reason: 'account-boundary' });
    releaseReview();
    await settle(closing);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(review).toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
  });

  it.each((['navigation', 'process-exit'] as const).flatMap((boundary) =>
    (['allow', 'block', 'ask'] as const).flatMap((verdict) =>
      (['confirm', 'input'] as const).map((method) => ({ boundary, verdict, method }))),
  ))('parks a late Auto $verdict after $boundary ($method) until a current surface reviews it', async ({ boundary, verdict, method }) => {
    useFakePollClock();
    let releaseReview!: (value: { verdict: typeof verdict }) => void;
    const reviewGate = new Promise<{ verdict: typeof verdict }>((resolve) => { releaseReview = resolve; });
    const run = pendingSubagentRun({ toolName: 'bash', input: { command: 'printf hi > /outside/report.txt' } }, {}, method);
    const list = mockRunDiscovery().mockResolvedValue([run]);
    const supervisorRounds = vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const review = vi.fn<NonNullable<AgentDeps['reviewAutoPermissionAction']>>(() => reviewGate);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review }))
      .startSession({ ...opts(), permissionMode: 'auto' });
    handle.setInteractionResolver(resolver);
    await pollUntil(() => expect(review).toHaveBeenCalledOnce());
    if (boundary === 'navigation') await closeWithoutPolls(handle.close({ reason: 'navigation' }));
    else knobs.onExit?.({ code: 1, signal: null });
    releaseReview({ verdict });
    // Several supervisor polls must not consume or repeatedly re-review the parked request.
    await morePolls(supervisorRounds, 3);
    expect(control).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledOnce();

    if (boundary === 'process-exit') await closeWithoutPolls(handle.close({ reason: 'navigation' }));
    let reopened: Awaited<ReturnType<PiAgent['startSession']>> | undefined;
    if (method === 'confirm') {
      const freshReview = vi.fn(async () => ({ verdict: 'block' as const }));
      reopened = await new PiAgent(buildDeps({ reviewAutoPermissionAction: freshReview }))
        .startSession({ ...opts(), sessionInstanceId: 'reopened-auto', permissionMode: 'auto' });
      await pollUntil(() => expect(control).toHaveBeenCalledOnce());
      expect(freshReview).toHaveBeenCalledOnce();
    } else {
      // Rewiring the existing detached handle must not reuse its cached pre-close allow.
      review.mockResolvedValue({ verdict: 'block' });
      handle.setInteractionResolver(resolver);
      await pollUntil(() => expect(control).toHaveBeenCalledOnce());
      expect(review).toHaveBeenCalledTimes(2);
    }
    expect(control).toHaveBeenCalledWith(expect.any(String), run.taskId, 'approval', expect.objectContaining(
      method === 'input' ? { value: 'auto-review-deny' } : { confirmed: false },
    ));
    list.mockResolvedValue([]);
    if (reopened) await closeWithoutPolls(reopened.close({ reason: 'navigation' }));
  });

  it('keeps Auto approvals that start after detaching under that lifecycle', async () => {
    useFakePollClock();
    const list = mockRunDiscovery().mockResolvedValue([]);
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review }))
      .startSession({ ...opts(), permissionMode: 'auto' });
    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
    const run = pendingSubagentRun({ toolName: 'bash', input: { command: 'printf hi > /outside/report.txt' } });
    list.mockResolvedValue([run]);
    await pollUntil(() => expect(control).toHaveBeenCalledWith(expect.any(String), run.taskId, 'approval', expect.objectContaining({ confirmed: true })));
    expect(review).toHaveBeenCalledOnce();
    list.mockResolvedValue([]);
  });

  it('stays idempotent over a repeated account-boundary close', async () => {
    useFakePollClock();
    let approvalGeneration = 0;
    mockRunDiscovery().mockImplementation(async () => {
      approvalGeneration += 1;
      const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
      run.tasks[0]!.pendingApproval!.id = `approval-${approvalGeneration}`;
      return [run];
    });
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(true);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);

    knobs.onExit?.({ code: 1, signal: null });
    await pollUntil(() => expect(control.mock.calls.length).toBeGreaterThan(0));
    await settle(handle.close({ reason: 'account-boundary' }));
    const writes = control.mock.calls.length;

    // A second teardown must not re-enter the barrier's budget, which is what a
    // leaked dispatch entry would cause, and must add no mailbox writes. Both
    // are measured on the poll clock, where that budget is 2 s.
    const startedAt = Date.now();
    await settle(handle.close({ reason: 'account-boundary' }));
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(control.mock.calls.length).toBe(writes);
  });

  it('fails closed to the account boundary when a teardown caller names no reason', async () => {
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    writeDurableRunStatus('123e4567-e89b-42d3-a456-426614174094', 'running');
    const stop = vi
      .spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary')
      .mockResolvedValue(true);

    await handle.close();

    expect(stop).toHaveBeenCalledOnce();
    expect(proxyDisposed).toBe(2);
  });

  it('acknowledges durable Subagent turn-change capture without creating a user permission prompt', async () => {
    useFakePollClock();
    const runId = '123e4567-e89b-42d3-a456-426614174097';
    const noteOpaqueWrite = vi.fn();
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    mockRunDiscovery().mockResolvedValue([{
      version: 1,
      runId,
      taskId: 'tool-turn-change',
      parentSessionId: 's1',
      runtimeOwnerId: ownerId(),
      runnerInstanceId: 'runner-turn-change',
      state: 'running',
      startedAt: 1,
      updatedAt: 2,
      tasks: [{
        childId: `${runId}-1`,
        sessionId: `${runId}-1`,
        agent: 'worker',
        status: 'running',
        pendingApproval: {
          id: 'capture-1',
          method: 'confirm',
          title: 'cindy:turn-change-capture',
          message: JSON.stringify({
            toolName: 'bash',
            toolUseId: 'bash-1',
            input: { command: 'printf done' },
          }),
        },
      }],
    }]);
    const handle = await new PiAgent(buildDeps({
      turnChangeCapture: {
        beforeKnownFileWrite: vi.fn(async () => undefined),
        noteOpaqueWrite,
      },
    })).startSession(opts());

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      'tool-turn-change',
      'approval',
      // `objectContaining`, not an exact match: the publish also passes the
      // fence callbacks the helper consults next to each write. They are
      // functions the helper calls, never fields it serialises — the mailbox
      // payload's own shape is pinned in `pi-subagent-runs.test.ts`.
      expect.objectContaining({
        childId: `${runId}-1`,
        approvalId: 'capture-1',
        confirmed: true,
        runtimeOwnerId: ownerId(),
      }),
    ));
    expect(noteOpaqueWrite).toHaveBeenCalledWith({
      sessionId: 's1',
      provider: 'pi',
      cwd,
    });

    await closeWithoutPolls(handle.close());
  });

  // #7494: a child's internal `cindy:harness-hook` shares the extension_ui
  // channel with permissions. It must be answered through the harness hook
  // bridge, never surfaced as a `Subagent: tool` approval with `{}` input.
  type PendingFixture = NonNullable<PiSubagentRunStatus['tasks'][number]['pendingApproval']>;
  const harnessHook = (placeholder: string, id = 'hook-1'): PendingFixture => ({
    id, method: 'input', title: 'cindy:harness-hook', placeholder,
  });
  const toolBeforeHook = harnessHook(JSON.stringify({
    name: 'tool.before',
    toolName: 'bash',
    toolUseId: 'bash-1',
    input: { command: 'git status' },
  }));
  function mockHarnessHookRun(
    runId: string,
    taskId: string,
    ready: () => boolean,
    approvals: PendingFixture[] = [toolBeforeHook],
  ): void {
    // Surface the child's requests only once the test is ready (handler wired),
    // as in a live session where the handler is attached before tools run, and
    // only to this test's own run root: a detached supervisor left draining by
    // an earlier test must not answer them.
    const root = piSubagentRuns.piSubagentRunRoot(agentHome, opts().sessionId);
    mockRunDiscovery().mockImplementation(async (candidate) => candidate !== root || !ready() ? [] : [{
      version: 1,
      runId,
      taskId,
      parentSessionId: 's1',
      runtimeOwnerId: ownerId(),
      runnerInstanceId: `runner-${taskId}`,
      state: 'running',
      startedAt: 1,
      updatedAt: 2,
      tasks: approvals.map((pendingApproval, index) => ({
        childId: `${runId}-${index + 1}`,
        sessionId: `${runId}-${index + 1}`,
        agent: 'worker',
        title: 'hook-fixture',
        status: 'running',
        pendingApproval,
      })),
    }]);
  }

  // The harness hook bridge was reverted, so the host no longer runs these
  // hooks, but a child started by an older bridge can still raise one. Every
  // `cindy:harness-hook` is answered `continue` and never becomes an approval.
  it.each([
    ['tool.before', toolBeforeHook],
    ['compaction.before', harnessHook(JSON.stringify({ name: 'compaction.before' }))],
    ['non-JSON payload', harnessHook('not json')],
    ['unknown hook name', harnessHook(JSON.stringify({ name: 'tool.after', toolName: 'bash' }))],
    ['tool.before without a tool name', harnessHook(JSON.stringify({ name: 'tool.before', input: {} }))],
    ['array payload', harnessHook('[]')],
  ] as const)('answers continue for a durable Subagent harness hook without an approval prompt (%s)', async (_case, pending) => {
    useFakePollClock();
    const runId = '123e4567-e89b-42d3-a456-426614174098';
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    let ready = false;
    mockHarnessHookRun(runId, 'tool-harness-hook', () => ready, [pending]);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);
    ready = true;

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      'tool-harness-hook',
      'approval',
      expect.objectContaining({
        childId: `${runId}-1`,
        approvalId: 'hook-1',
        value: JSON.stringify({ action: 'continue' }),
        runtimeOwnerId: ownerId(),
      }),
    ));
    expect(resolver).not.toHaveBeenCalled();

    await closeWithoutPolls(handle.close());
  });

  it('keeps durable Subagent hooks out of Auto-review', async () => {
    useFakePollClock();
    // #7494's symptom: the hook reached Auto-review as `tool` with `{}` input
    // and was escalated as an unreviewable action.
    const runId = '123e4567-e89b-42d3-a456-42661417409c';
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    let ready = false;
    mockHarnessHookRun(runId, 'tool-harness-auto', () => ready);
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review as never }))
      .startSession({ ...opts(), permissionMode: 'auto' });
    handle.setInteractionResolver(resolver);
    ready = true;

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      'tool-harness-auto',
      'approval',
      expect.objectContaining({ approvalId: 'hook-1', value: JSON.stringify({ action: 'continue' }) }),
    ));
    expect(review).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();

    await closeWithoutPolls(handle.close());
  });

  it('still forwards a real cindy:permission with its tool and input next to a hook', async () => {
    useFakePollClock();
    // The hook branch must only take `cindy:harness-hook`; a permission raised
    // in the same run keeps its tool name and arguments and its approval card.
    const runId = '123e4567-e89b-42d3-a456-42661417409d';
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    let ready = false;
    mockHarnessHookRun(runId, 'tool-harness-mixed', () => ready, [
      toolBeforeHook,
      {
        id: 'approval-2',
        method: 'confirm',
        title: 'cindy:permission',
        message: JSON.stringify({ toolName: 'bash', input: { command: 'printf fixture' } }),
      },
    ]);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);
    ready = true;

    await pollUntil(() => {
      expect(control).toHaveBeenCalledWith(
        expect.any(String),
        'tool-harness-mixed',
        'approval',
        expect.objectContaining({ childId: `${runId}-1`, approvalId: 'hook-1', value: JSON.stringify({ action: 'continue' }) }),
      );
      expect(control).toHaveBeenCalledWith(
        expect.any(String),
        'tool-harness-mixed',
        'approval',
        expect.objectContaining({ childId: `${runId}-2`, approvalId: 'approval-2', confirmed: true }),
      );
    });
    expect(resolver).toHaveBeenCalledOnce();
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'permission',
      toolName: 'bash',
      input: { command: 'printf fixture' },
      title: 'Subagent: bash',
    }));

    await closeWithoutPolls(handle.close());
  });

  /**
   * The caller-side fence check is not the write. Between them
   * `controlPiSubagentRuns` discovers runs and guards the run directory —
   * several awaits, long enough for a teardown to start *and finish its stop
   * sweep*. The answer then landed anyway, and the child could act on an
   * `allow` using the account that had already gone away.
   *
   * The check that closes that is inside the helper, next to the write (pinned
   * in `pi-subagent-runs.test.ts`). What these two pin is the wiring: that this
   * session hands the helper a predicate reading the *live* flag, and that the
   * teardown waits for a publish already inside the helper before it sweeps.
   */
  describe('an account boundary that rises inside an approval publish', () => {
    function pendingPublishFixture(): {
      publishStarted: Promise<void>;
      releasePublish: () => void;
      gate: () => (() => boolean) | undefined;
      resolver: ReturnType<typeof vi.fn>;
    } {
      const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
      // Navigation-close tests may still have a detached supervisor draining.
      // Only this test's unique home owns the run and the captured write gate.
      const root = piSubagentRuns.piSubagentRunRoot(agentHome, opts().sessionId);
      mockRunDiscovery()
        .mockImplementation(async candidate => candidate === root ? [run] : []);
      vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories')
        .mockImplementation(async candidate => candidate === root ? 1 : 0);
      let openPublish!: () => void;
      let releasePublish!: () => void;
      const publishStarted = new Promise<void>((resolve) => { openPublish = resolve; });
      const publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });
      let captured: (() => boolean) | undefined;
      // Stands in for the helper's own multi-await stretch between the caller's
      // check and the mailbox write.
      vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockImplementation(
        async (candidate, _taskId, _action, options) => {
          if (candidate !== root) return 0;
          captured = (options as { beforeMailboxWrite?: () => boolean } | undefined)
            ?.beforeMailboxWrite;
          openPublish();
          await publishGate;
          return 1;
        },
      );
      return {
        publishStarted,
        releasePublish,
        gate: () => captured,
        resolver: vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const),
      };
    }

    it('hands the helper a predicate that reads the live fence, not a snapshot', async () => {
      useFakePollClock();
      const fixture = pendingPublishFixture();
      vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(true);
      const handle = await new PiAgent(buildDeps()).startSession(opts());
      handle.setInteractionResolver(fixture.resolver as never);
      let closing: Promise<void> | undefined;
      let stalePublish: Promise<number> | undefined;
      try {
        await settle(fixture.publishStarted);
        // Captured while the boundary is still down: it must answer "write".
        expect(fixture.gate()?.()).toBe(true);
        // Reproduce a previous supervisor reaching the global mock late. Its
        // still-open fence must not replace this handle's captured predicate.
        stalePublish = piSubagentRuns.controlPiSubagentRuns(
          piSubagentRuns.piSubagentRunRoot(path.join(agentHome, 'previous-test'), 's1'),
          'tool-subagent-approval', 'approval', { beforeMailboxWrite: () => true },
        );
        closing = handle.close({ reason: 'account-boundary' });
        // Same closure, after the flag went up. A snapshot would still say true.
        expect(fixture.gate()?.()).toBe(false);
      } finally {
        fixture.releasePublish();
        await stalePublish;
        await settle(closing ?? handle.close({ reason: 'account-boundary' }));
      }
    });

    it('does not start the stop sweep until the publish has left the write phase', async () => {
      // Ordering, not just refusal: a publish that passed the gate is an fs
      // write in flight, and letting it land after the sweep is the hole the
      // gate alone cannot close. The teardown drains the write phase first —
      // that phase only, since acknowledgement waits on the very runner it is
      // about to stop.
      useFakePollClock();
      const fixture = pendingPublishFixture();
      const sweep = vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary')
        .mockResolvedValue(true);
      const handle = await new PiAgent(buildDeps()).startSession(opts());
      handle.setInteractionResolver(fixture.resolver as never);

      let closing: Promise<void> | undefined;
      try {
        await settle(fixture.publishStarted);
        closing = handle.close({ reason: 'account-boundary' });
        // Short of close()'s 2 s budget, which would end the drain on its own.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(sweep).not.toHaveBeenCalled();
      } finally {
        fixture.releasePublish();
        await settle(closing ?? handle.close({ reason: 'account-boundary' }));
      }
      expect(sweep).toHaveBeenCalled();
    });
  });

  /**
   * The live bridge is the other exit for the same decision. The durable path
   * publishes into a mailbox; this one answers the running Pi process directly,
   * and both used to release unconditionally after an await that can outlast
   * the account it was authorised under.
   */
  describe('the live extension bridge across an account boundary', () => {
    function responsesFor(id: string): Array<Record<string, unknown>> {
      return knobs.sent.filter((message) => (
        message.type === 'extension_ui_response' && message.id === id
      ));
    }

    it('does not release a turn-change capture whose snapshot outlived the account', async () => {
      useFakePollClock();
      let openSnapshot!: () => void;
      let releaseSnapshot!: () => void;
      const snapshotStarted = new Promise<void>((resolve) => { openSnapshot = resolve; });
      const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
      vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(true);
      const handle = await new PiAgent(buildDeps({
        turnChangeCapture: {
          beforeKnownFileWrite: vi.fn(async () => {
            openSnapshot();
            await snapshotGate;
          }),
          noteOpaqueWrite: vi.fn(),
        },
      })).startSession(opts());

      knobs.onEvent?.({
        type: 'extension_ui_request',
        id: 'capture-live',
        method: 'confirm',
        title: 'cindy:turn-change-capture',
        message: JSON.stringify({ toolName: 'write', input: { path: 'a.txt' } }),
      });
      await snapshotStarted;

      // close() raises the fence before its first await, so it is up while the
      // workspace snapshot is still running.
      const closing = handle.close({ reason: 'account-boundary' });
      releaseSnapshot();
      await settle(closing);
      await vi.advanceTimersByTimeAsync(1_000);

      // Parked, not denied: nothing at all goes back for this request. The
      // process it belongs to is being closed by the same teardown.
      expect(responsesFor('capture-live')).toEqual([]);
    });

    it('does not release a permission answer decided before the boundary', async () => {
      // The longest await this bridge has is a human at a card. Every exit
      // funnels through one send, which is where the fence sits.
      useFakePollClock();
      let openPrompt!: () => void;
      let releasePrompt!: () => void;
      const promptShown = new Promise<void>((resolve) => { openPrompt = resolve; });
      const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
      vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(true);
      const handle = await new PiAgent(buildDeps()).startSession(opts());
      handle.setInteractionResolver((async () => {
        openPrompt();
        await promptGate;
        return { kind: 'permission', behavior: 'allow' } as const;
      }) as never);

      knobs.onEvent?.({
        type: 'extension_ui_request',
        id: 'permission-live',
        method: 'confirm',
        title: 'cindy:permission',
        message: JSON.stringify({ toolName: 'write', input: { path: 'a.txt' } }),
      });
      await promptShown;

      const closing = handle.close({ reason: 'account-boundary' });
      releasePrompt();
      await settle(closing);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(responsesFor('permission-live')).toEqual([]);
    });

    it('still answers when no boundary is crossed', async () => {
      // The fence must not become a general mute: an ordinary capture on a live
      // session releases exactly as before.
      const handle = await new PiAgent(buildDeps({
        turnChangeCapture: {
          beforeKnownFileWrite: vi.fn(async () => undefined),
          noteOpaqueWrite: vi.fn(),
        },
      })).startSession(opts());

      knobs.onEvent?.({
        type: 'extension_ui_request',
        id: 'capture-normal',
        method: 'confirm',
        title: 'cindy:turn-change-capture',
        message: JSON.stringify({ toolName: 'write', input: { path: 'a.txt' } }),
      });
      await vi.waitFor(() => expect(responsesFor('capture-normal')).toHaveLength(1));

      expect(responsesFor('capture-normal')[0]).toMatchObject({ confirmed: true });
      await handle.close({ reason: 'navigation' });
    });
  });

  it('does not acknowledge a turn-change capture that finished after the account boundary', async () => {
    // The capture branch acknowledges without ever asking the user, so it looked
    // like it had no window — but `beforeKnownFileWrite` snapshots the file, and
    // that await is as long as the workspace is large. A switch inside it left
    // the outgoing account's surface telling a child of the outgoing account to
    // go ahead and write. Same write-side fence check as the ordinary path; same
    // fail-closed meaning, which here is *parked*: no confirmed, and no deny.
    useFakePollClock();
    const runId = '123e4567-e89b-42d3-a456-426614174097';
    let openCapture!: () => void;
    let releaseCapture!: () => void;
    const captureStarted = new Promise<void>((resolve) => { openCapture = resolve; });
    const captureGate = new Promise<void>((resolve) => { releaseCapture = resolve; });
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    vi.spyOn(piSubagentRuns, 'countPiSubagentRunDirectories').mockResolvedValue(1);
    vi.spyOn(piSubagentRuns, 'stopPiSubagentRunsForAccountBoundary').mockResolvedValue(true);
    mockRunDiscovery().mockResolvedValue([{
      version: 1,
      runId,
      taskId: 'tool-turn-change',
      parentSessionId: 's1',
      runtimeOwnerId: ownerId(),
      runnerInstanceId: 'runner-turn-change',
      state: 'running',
      startedAt: 1,
      updatedAt: 2,
      tasks: [{
        childId: `${runId}-1`,
        sessionId: `${runId}-1`,
        agent: 'worker',
        status: 'running',
        pendingApproval: {
          id: 'capture-boundary',
          method: 'confirm',
          title: 'cindy:turn-change-capture',
          // A known file write, so the long snapshot path is the one taken.
          message: JSON.stringify({ toolName: 'write', input: { path: 'a.txt' } }),
        },
      }],
    }]);
    const handle = await new PiAgent(buildDeps({
      turnChangeCapture: {
        beforeKnownFileWrite: vi.fn(async () => {
          openCapture();
          await captureGate;
        }),
        noteOpaqueWrite: vi.fn(),
      },
    })).startSession(opts());

    await settle(captureStarted);
    // close() raises the fence before its first await, so it is up while the
    // snapshot is still running.
    const closing = handle.close({ reason: 'account-boundary' });
    releaseCapture();
    await settle(closing);
    await vi.advanceTimersByTimeAsync(1_000);

    // Scoped to this session's run root. A supervisor left running by an
    // earlier case in this file polls the same module-level spy, and it reads
    // the run above too — but through the agent home *it* was built with, which
    // a fresh `mkdtemp` per test makes distinct.
    const ownRunRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs', 's1');
    expect(control.mock.calls.filter((call) => call[0] === ownRunRoot)).toEqual([]);
  });

  it.each([
    ['allow', true],
    ['deny', false],
  ] as const)('forwards durable Subagent Ask payload and delivers %s once', async (behavior, confirmed) => {
    const run = pendingSubagentRun({
      toolName: 'bash',
      input: { command: 'printf fixture' },
    });
    // Startup can discover this before the surface attaches. Depending on the
    // real 500ms poll to re-offer it races vi.waitFor's 1s deadline under CI load.
    const discovery = deferSubagentDiscovery(run);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);
    discovery.publish();

    try {
      await vi.waitFor(() => expect(control).toHaveBeenCalledWith(
        expect.any(String),
        run.taskId,
        'approval',
        expect.objectContaining({
          childId: run.tasks[0]!.childId,
          approvalId: 'approval-1',
          confirmed,
          runtimeOwnerId: ownerId(),
        }),
      ), { timeout: 3_000 });
      expect(resolver).toHaveBeenCalledOnce();
      expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'permission',
        toolName: 'bash',
        input: { command: 'printf fixture' },
        title: 'Subagent: bash',
        description: 'Requested by approval-fixture',
        metadata: expect.objectContaining({ provider: 'pi', subagent: true }),
      }));
    } finally {
      discovery.clear();
      await handle.close();
    }
  });

  it.each([
    ['allow', 'allow'],
    ['deny', 'user-deny'],
  ] as const)(
    'preserves durable Subagent %s decisions through the source-aware envelope',
    async (behavior, value) => {
      const run = pendingSubagentRun({
        toolName: 'bash',
        input: { command: 'printf fixture' },
      }, {}, 'input');
      const discovery = deferSubagentDiscovery(run);
      const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
      const handle = await new PiAgent(buildDeps()).startSession(opts());
      handle.setInteractionResolver(vi.fn(async () => ({ kind: 'permission', behavior }) as const));
      discovery.publish();

      try {
        await vi.waitFor(() => expect(control).toHaveBeenCalledWith(
          expect.any(String),
          run.taskId,
          'approval',
          expect.objectContaining({ value }),
        ), { timeout: 3_000 });
      } finally {
        discovery.clear();
        await handle.close();
      }
    },
  );


  it.each(['before-review', 'during-review'] as const)('retains durable child authority when root settles %s', async (boundary) => {
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'unknown_sender', input: { action: 'send' } });
    const list = mockRunDiscovery().mockResolvedValue([]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    let release!: (decision: { verdict: 'allow' }) => void;
    const review = vi.fn<NonNullable<AgentDeps['reviewAutoPermissionAction']>>(() => new Promise((resolve) => { release = resolve; }));
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review })).startSession({ ...opts(), permissionMode: 'auto' });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    handle.setInteractionResolver(resolver);
    await handle.send({ type: 'user', content: 'Continue the approved child work.' }, {
      turnPermissionPolicy: { origin: { kind: 'im', channel: 'telegram' }, confirmationSurface: 'channel',
        autoReviewContext: { requesterAuthority: 'guest', source: 'group' }, forceConfirmToolCall: () => true },
    });
    if (boundary === 'before-review') knobs.onEvent?.({ type: 'agent_settled' });
    list.mockResolvedValue([run]);
    await pollUntil(() => expect(review).toHaveBeenCalledOnce());
    if (boundary === 'during-review') knobs.onEvent?.({ type: 'agent_settled' });
    expect(review.mock.calls[0][0].authorizationContext).toEqual({ requesterAuthority: 'guest', source: 'group' });
    release({ verdict: 'allow' });
    await pollUntil(() => expect(control).toHaveBeenCalledWith(expect.any(String), run.taskId, 'approval', expect.objectContaining({ confirmed: true })));
    expect(resolver).not.toHaveBeenCalled();
    await closeWithoutPolls(handle.close());
  });

  it('preserves Auto-review denial for durable Subagent child tools', async () => {
    useFakePollClock();
    const run = pendingSubagentRun({
      toolName: 'bash',
      input: { command: 'printf unsafe > /tmp/outside.txt' },
    }, {}, 'input');
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const review = vi.fn(async () => ({ verdict: 'block' as const, reason: 'This task is read-only.' }));
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review })).startSession({
      ...opts(),
      permissionMode: 'auto',
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    handle.setInteractionResolver(resolver);

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({ value: 'auto-review-deny:This task is read-only.' }),
    ));
    expect(review).toHaveBeenCalledOnce();
    expect(resolver).not.toHaveBeenCalled();
    await closeWithoutPolls(handle.close());
  });

  it('preserves system denial when a durable Subagent approval resolver fails', async () => {
    useFakePollClock();
    const t0 = performance.now();
    const events: Array<{ t: number; k: string; n?: number }> = [];
    const mark = (k: string, n?: number): void => {
      events.push({ t: Math.round(performance.now() - t0), k, ...(n === undefined ? {} : { n }) });
    };
    const run = pendingSubagentRun({
      toolName: 'write',
      input: { path: 'a.txt' },
    }, {}, 'input');
    const list = mockRunDiscovery().mockImplementation(async () => {
      mark('list', list.mock.calls.length);
      return [run];
    });
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockImplementation(async () => {
      mark('control', control.mock.calls.length + 1);
      return 1;
    });
    const resolver = vi.fn(async () => {
      mark('resolver-throw');
      throw new Error('resolver failed');
    });
    let handle: Awaited<ReturnType<PiAgent['startSession']>> | undefined;
    try {
      handle = await new PiAgent(buildDeps()).startSession(opts());
      mark('startSession-returned');
      mark('resolver-install-start');
      handle.setInteractionResolver(resolver);
      mark('resolver-install-end');
      mark('waitFor-start');
      try {
        await pollUntil(() => expect(control).toHaveBeenCalledWith(
          expect.any(String),
          run.taskId,
          'approval',
          expect.objectContaining({ value: 'system-deny' }),
        ));
        mark('waitFor-pass');
      } catch (err) {
        mark('waitFor-fail', control.mock.calls.length);
        console.error('[pi-startsession-cleanup.diag]', JSON.stringify({
          host: `${process.platform} ${process.version}`,
          notLinuxProof: process.platform !== 'linux',
          events,
          listCalls: list.mock.calls.length,
          controlCalls: control.mock.calls.length,
          resolverCalls: resolver.mock.calls.length,
        }));
        throw err;
      }
    } finally {
      if (handle) await closeWithoutPolls(handle.close());
      mark('handle-closed');
    }
  });

  it('never answers durable Subagent approvals owned by another runtime', async () => {
    useFakePollClock();
    const run = pendingSubagentRun(
      { toolName: 'write', input: { path: 'a.txt' } },
      // A *different live* Cindy process: adoption requires same-process or a
      // dead owner, so this stays refused.
      { runtimeOwnerId: piSubagentRuns.piSubagentRuntimeOwnerId(process.ppid, 'another-runtime') },
    );
    const list = mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);

    // Two refreshes with the resolver attached: the first could offer it, the second lets an offer land.
    await morePolls(list, 2);
    expect(control).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    await closeWithoutPolls(handle.close());
  });

  it('refuses an approval whose run belongs to a different parent task', async () => {
    useFakePollClock();
    const run = pendingSubagentRun(
      { toolName: 'write', input: { path: 'a.txt' } },
      {
        runtimeOwnerId: ownerId('other-instance'),
        parentSessionId: 'some-other-session',
      },
    );
    const list = mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);

    // Two refreshes with the resolver attached: the first could offer it, the second lets an offer land.
    await morePolls(list, 2);
    expect(control).not.toHaveBeenCalled();
    expect(resolver).not.toHaveBeenCalled();
    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
  });

  it('adopts an approval parked by an earlier handle of the same task', async () => {
    useFakePollClock();
    // The reopened task gets a fresh sessionInstanceId, so the strict owner
    // fence used to make the parked approval permanently unanswerable.
    //
    // Own session id: adoption keys on parentSessionId, so a detached supervisor
    // left polling a never-terminal mock from an earlier case in this file would
    // otherwise be a second, legitimate answerer.
    const run = pendingSubagentRun(
      { toolName: 'write', input: { path: 'a.txt' } },
      { runtimeOwnerId: ownerId('earlier-handle-instance'), parentSessionId: 'adopt-1' },
    );
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps())
      .startSession({ ...opts(), sessionId: 'adopt-1', sessionInstanceId: 'reopened-instance' });
    handle.setInteractionResolver(resolver);

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({
        confirmed: true,
        // The answer must carry the *run's* owner id or the mailbox filter
        // would reject it.
        runtimeOwnerId: ownerId('earlier-handle-instance'),
      }),
    ));
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'write',
      metadata: expect.objectContaining({ subagent: true }),
    }));
    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
  });

  it.each(['allow', 'block', 'ask'] as const)('reviews adopted approvals with current evidence: %s', async (verdict) => {
    const input = { path: 'a.txt', content: 'PRIVATE_ADOPTED_FILE_BODY' };
    const run = pendingSubagentRun({ toolName: 'write', input,
      resolvedWritePath: path.join(cwd, 'a.txt'), resolvedWritableRoots: [cwd],
    }, { runtimeOwnerId: ownerId('earlier-handle-instance'), parentSessionId: `auto-adopt-${verdict}` });
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const review = vi.fn<NonNullable<AgentDeps['reviewAutoPermissionAction']>>(async () => ({ verdict }));
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review })).startSession({
      ...opts(), sessionId: `auto-adopt-${verdict}`, sessionInstanceId: `new-${verdict}`, permissionMode: 'auto',
    });
    handle.setInteractionResolver(resolver);
    await vi.waitFor(() => expect(control).toHaveBeenCalledWith(expect.any(String), run.taskId, 'approval', expect.objectContaining({ confirmed: verdict === 'allow' })), { timeout: 3_000 });
    expect(review).toHaveBeenCalledOnce();
    const request = review.mock.calls[0]?.[0];
    expect(request?.userIntent).toBe(''); // Child text must never masquerade as human authorization.
    expect(JSON.parse((request?.action as { description: string }).description)).toMatchObject({
      toolName: 'write',
      context: expect.stringContaining('Original user authorization and child cwd are unavailable'),
      executionEvidence: { action: { path: 'a.txt', resolvedPath: path.join(cwd, 'a.txt'), resolvedWritableRoots: [cwd] } },
    });
    expect(JSON.stringify(request)).not.toContain('PRIVATE_ADOPTED_FILE_BODY');
    expect(resolver).toHaveBeenCalledTimes(verdict === 'ask' ? 1 : 0);
    if (verdict === 'ask') expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ input }));
    await handle.close();
  });

  it('never lets a Full Access session auto-allow an adopted approval', async () => {
    useFakePollClock();
    // Delivery surface only: the child was spawned under an earlier session's
    // mode, so reopening under Full Access must not launder its pending
    // approvals into a silent allow.
    const run = pendingSubagentRun(
      { toolName: 'bash', input: { command: 'rm -rf /tmp/x' } },
      { runtimeOwnerId: ownerId('earlier-handle-instance'), parentSessionId: 'adopt-2' },
    );
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review }))
      .startSession({
        ...opts(),
        sessionId: 'adopt-2',
        sessionInstanceId: 'reopened-instance-2',
        permissionMode: 'bypassPermissions',
      });
    handle.setInteractionResolver(resolver);

    await pollUntil(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({ confirmed: false }),
    ));
    // The user was asked, and neither Full Access nor the Auto reviewer ruled.
    expect(resolver).toHaveBeenCalledOnce();
    expect(review).not.toHaveBeenCalled();
    await closeWithoutPolls(handle.close({ reason: 'navigation' }));
  });

  it('reuses Auto-review for a safe durable Subagent workspace write without prompting', async () => {
    const run = pendingSubagentRun({
      toolName: 'write',
      input: { path: 'tmp/auto-safe.txt', content: 'safe' },
      resolvedWritePath: path.join(cwd, 'tmp', 'auto-safe.txt'),
      resolvedWritableRoots: [cwd],
    });
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const handle = await new PiAgent(buildDeps()).startSession({
      ...opts(),
      permissionMode: 'auto',
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    handle.setInteractionResolver(resolver);

    await vi.waitFor(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({ confirmed: true }),
    ), { timeout: 3_000 });
    expect(resolver).not.toHaveBeenCalled();
    await handle.close();
  });

  it('reviews older durable bridge calls with missing canonical evidence', async () => {
    const run = pendingSubagentRun({
      toolName: 'write',
      input: { path: 'tmp/legacy-safe.txt', content: 'legacy' },
      resolvedWritePath: path.join(cwd, 'tmp', 'legacy-safe.txt'),
    });
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const review = vi.fn(async () => ({ verdict: 'allow' as const }));
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review })).startSession({
      ...opts(),
      permissionMode: 'auto',
    });
    handle.setInteractionResolver(resolver);

    await vi.waitFor(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({ confirmed: true }),
    ), { timeout: 3_000 });
    expect(review).toHaveBeenCalledWith(expect.objectContaining({
      action: { kind: 'file-write', path: 'tmp/legacy-safe.txt',
        resolvedPath: path.join(cwd, 'tmp', 'legacy-safe.txt'), resolvedWritableRoots: null },
    }));
    expect(resolver).not.toHaveBeenCalled();
    await handle.close();
  });

  it('passes durable Subagent canonical escapes to AI for rejection', async () => {
    const writableDir = mkdtempSync(path.join(tmpdir(), 'pi-subagent-writable-'));
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'pi-subagent-outside-'));
    const run = pendingSubagentRun({
      toolName: 'write',
      input: { path: path.join(writableDir, 'linked', 'result.txt'), content: 'unsafe' },
      resolvedWritePath: path.join(outsideDir, 'result.txt'),
      resolvedWritableRoots: [cwd, writableDir],
    });
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const review = vi.fn(async () => ({ verdict: 'block' as const }));
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review })).startSession({
      ...opts(),
      permissionMode: 'auto',
      writableDirs: [writableDir],
    });
    handle.setInteractionResolver(resolver);

    try {
      await vi.waitFor(() => expect(control).toHaveBeenCalledWith(
        expect.any(String),
        run.taskId,
        'approval',
        expect.objectContaining({ confirmed: false }),
      ), { timeout: 3_000 });
      expect(review).toHaveBeenCalledWith(expect.objectContaining({
        action: { kind: 'file-write', path: path.join(writableDir, 'linked', 'result.txt'),
          resolvedPath: path.join(outsideDir, 'result.txt'), resolvedWritableRoots: [cwd, writableDir] },
      }));
      expect(resolver).not.toHaveBeenCalled();
    } finally {
      await handle.close();
      rmSync(writableDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('reuses Auto-review when a durable Subagent writable root is itself a link', async () => {
    const realWritableDir = mkdtempSync(path.join(tmpdir(), 'pi-subagent-real-writable-'));
    const linkParent = mkdtempSync(path.join(tmpdir(), 'pi-subagent-linked-writable-'));
    const linkedWritableDir = path.join(linkParent, 'output');
    symlinkSync(
      realWritableDir,
      linkedWritableDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const run = pendingSubagentRun({
      toolName: 'write',
      input: { path: path.join(linkedWritableDir, 'result.txt'), content: 'safe' },
      resolvedWritePath: path.join(realpathSync(realWritableDir), 'result.txt'),
      resolvedWritableRoots: [cwd, realpathSync(realWritableDir)],
    });
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession({
      ...opts(),
      permissionMode: 'auto',
      writableDirs: [linkedWritableDir],
    });
    handle.setInteractionResolver(resolver);

    try {
      await vi.waitFor(() => expect(control).toHaveBeenCalledWith(
        expect.any(String),
        run.taskId,
        'approval',
        expect.objectContaining({ confirmed: true }),
      ), { timeout: 3_000 });
      expect(resolver).not.toHaveBeenCalled();
    } finally {
      await handle.close();
      rmSync(linkParent, { recursive: true, force: true });
      rmSync(realWritableDir, { recursive: true, force: true });
    }
  });

  it('keeps risky durable Subagent Auto actions behind the real Cindy prompt', async () => {
    const run = pendingSubagentRun({
      toolName: 'bash',
      input: { command: "printf unsafe > /tmp/outside.txt" },
    });
    mockRunDiscovery().mockResolvedValue([run]);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const review = vi.fn(async () => ({ verdict: 'ask' as const }));
    const handle = await new PiAgent(buildDeps({ reviewAutoPermissionAction: review })).startSession({
      ...opts(),
      permissionMode: 'auto',
    });
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'deny' }) as const);
    handle.setInteractionResolver(resolver);

    await vi.waitFor(() => expect(control).toHaveBeenCalledWith(
      expect.any(String),
      run.taskId,
      'approval',
      expect.objectContaining({ confirmed: false }),
    ), { timeout: 3_000 });
    expect(review).toHaveBeenCalledOnce();
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'bash',
      input: { command: "printf unsafe > /tmp/outside.txt" },
      metadata: expect.objectContaining({ subagent: true }),
    }));
    await handle.close();
  });

  it('fails closed when the durable Subagent approval resolver throws', async () => {
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    const discovery = deferSubagentDiscovery(run);
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns').mockResolvedValue(1);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(vi.fn(async () => { throw new Error('resolver failed'); }));
    discovery.publish();

    try {
      await vi.waitFor(() => expect(control).toHaveBeenCalledWith(
        expect.any(String),
        run.taskId,
        'approval',
        expect.objectContaining({ confirmed: false }),
      ), { timeout: 3_000 });
    } finally {
      discovery.clear();
      await handle.close();
    }
  });

  it('retries durable Subagent approval delivery without asking the user twice', async () => {
    useFakePollClock();
    const run = pendingSubagentRun({ toolName: 'write', input: { path: 'a.txt' } });
    // Detached supervisors from earlier cases may still poll their own roots.
    // Offer this request only to this handle, after its resolver is attached.
    const discovery = deferSubagentDiscovery(run);
    const ownRunRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs', 's1');
    const control = vi.spyOn(piSubagentRuns, 'controlPiSubagentRuns')
      .mockRejectedValueOnce(new Error('mailbox unavailable'))
      .mockResolvedValue(1);
    const resolver = vi.fn(async () => ({ kind: 'permission', behavior: 'allow' }) as const);
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    handle.setInteractionResolver(resolver);
    discovery.publish();

    try {
      await pollUntil(() => expect(control).toHaveBeenCalledTimes(2));
      expect(resolver).toHaveBeenCalledOnce();
      for (const attempt of [1, 2]) {
        expect(control).toHaveBeenNthCalledWith(
          attempt,
          ownRunRoot,
          run.taskId,
          'approval',
          expect.objectContaining({ confirmed: true }),
        );
      }
    } finally {
      discovery.clear();
      await closeWithoutPolls(handle.close());
    }
  });

  it('routes model resume through the same retained-session helper and returns its generation id', async () => {
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    // #9705: resume must snapshot the live parent settings, not a stale child home.
    const settingsFile = path.join(knobs.spawnedEnvs.at(-1)!.PI_CODING_AGENT_DIR!, 'settings.json');
    const settings = { ...JSON.parse(readFileSync(settingsFile, 'utf8')),
      shellPath: '/fixture/current shell', shellCommandPrefix: ' export PREFIX=live\n' };
    writeFileSync(settingsFile, JSON.stringify(settings));
    const resumedId = '123e4567-e89b-42d3-a456-426614174098';
    const resumeSpy = vi.spyOn(piSubagentRuns, 'resumePiSubagentRun').mockResolvedValue(resumedId);
    try {
      knobs.onEvent?.({ type: 'extension_ui_request', id: 'resume-from-model', method: 'input',
        title: 'cindy:pi-subagent-runner', placeholder: JSON.stringify({
          action: 'resume', runId: '123e4567-e89b-42d3-a456-426614174097', childId: 'one-child', message: 'check again',
        }) });
      await vi.waitFor(() => expect(knobs.sent).toContainEqual(expect.objectContaining({
        id: 'resume-from-model', value: JSON.stringify({ ok: true, runId: resumedId }),
      })));
      expect(resumeSpy).toHaveBeenCalledWith(expect.any(String), '123e4567-e89b-42d3-a456-426614174097',
        'check again', expect.objectContaining({ runtimeOwnerId: expect.any(String), launchRunner: expect.any(Function) }), 'one-child');
      expect(JSON.parse(resumeSpy.mock.calls[0]![3].runtimeSnapshot!.settingsJson!.toString('utf8'))).toMatchObject({
        shellPath: settings.shellPath, shellCommandPrefix: settings.shellCommandPrefix,
      });
    } finally { await handle.close(); }
  });

  // The runner exits right after publishing its terminal status (Desktop used to keep every
  // finished runner resident). A status poll that lands after that exit must defer to the
  // terminal record instead of reporting the run as dead (pi-harness §11); without a terminal
  // record the host exit notice still reaches the foreground through the control protocol.
  it.each([
    { state: 'completed' as const, expected: { ok: true, confirmed: true } },
    { state: 'running' as const, expected: { ok: false, exited: true, error: 'Durable runner exited with code 0' } },
  ])('answers a status poll after the runner exited from the $state record', async ({ state, expected }) => {
    const runId = '123e4567-e89b-42d3-a456-426614174095';
    const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
    const deps = buildDeps();
    deps.spawnPiSubagentRunner = () => {
      const runner = {
        pid: 4322,
        killed: false,
        once(event: string, listener: (...args: never[]) => void) {
          if (event === 'spawn') queueMicrotask(listener as () => void);
          if (event === 'exit') exitListeners.push(listener as never);
          return runner;
        },
        kill: () => true,
      };
      return runner as never;
    };
    let record = pendingSubagentRun({}, { runId, state: 'running', tasks: [] });
    const ownRunRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs', 's1');
    mockRunDiscovery().mockImplementation(async (root) => (root === ownRunRoot ? [record] : []));
    const handle = await new PiAgent(deps).startSession(opts());
    const control = (id: string, action: 'launch' | 'status') => knobs.onEvent?.({
      type: 'extension_ui_request', id, method: 'input', title: 'cindy:pi-subagent-runner',
      placeholder: JSON.stringify({ action, runId }),
    });
    try {
      control('launch-runner', 'launch');
      await vi.waitFor(() => expect(knobs.sent).toContainEqual(expect.objectContaining({
        id: 'launch-runner', value: JSON.stringify({ ok: true, confirmed: true }) })));
      record = { ...record, state };
      for (const listener of exitListeners.splice(0)) listener(0, null);
      control('status-after-exit', 'status');
      await vi.waitFor(() => expect(knobs.sent).toContainEqual(expect.objectContaining({
        id: 'status-after-exit', value: JSON.stringify(expected) })));
    } finally { await handle.close(); }
  });

  it('revokes the pre-settlement delivery gate when the user stops the parent', async () => {
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const query = (id: string) => knobs.onEvent?.({ type: 'extension_ui_request', id, method: 'input',
      title: 'cindy:pi-subagent-runner', placeholder: JSON.stringify({ action: 'delivery', runId: '123e4567-e89b-42d3-a456-426614174097' }) });
    try {
      knobs.onEvent?.({ type: 'agent_start' });
      query('before-stop');
      await vi.waitFor(() => expect(knobs.sent).toContainEqual(expect.objectContaining({ id: 'before-stop', value: JSON.stringify({ ok: true, confirmed: true }) })));
      await handle.abort();
      query('after-stop');
      await vi.waitFor(() => expect(knobs.sent).toContainEqual(expect.objectContaining({ id: 'after-stop', value: JSON.stringify({ ok: false, unconfirmed: true }) })));
    } finally { await handle.close(); }
  });

  it('retains every resume lease when a newer concurrent resume fails first', async () => {
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    let release!: (runId: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const spy = vi.spyOn(piSubagentRuns, 'resumePiSubagentRun')
      .mockImplementationOnce(async () => pending)
      .mockRejectedValueOnce(new Error('second resume rejected'));
    const first = handle.resumeBackgroundTask!('first', 'continue');
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await expect(handle.resumeBackgroundTask!('second', 'continue')).rejects.toThrow('second resume rejected');
    let closed = false;
    const closing = handle.close().then(() => { closed = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(closed).toBe(false);
      expect(proxyDisposed).toBe(0);
    } finally {
      release('123e4567-e89b-42d3-a456-426614174098');
      await first;
      await closing;
    }
  });

  it('waits for an in-flight Subagent resume before transferring the proxy lease', async () => {
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    let releaseResume!: (runId: string) => void;
    const resumeResult = new Promise<string>((resolve) => { releaseResume = resolve; });
    const resumeSpy = vi
      .spyOn(piSubagentRuns, 'resumePiSubagentRun')
      .mockImplementation(async () => resumeResult);

    const assertWriteAuthority = vi.fn();
    const resume = handle.resumeBackgroundTask?.('terminal-task', 'continue', undefined, assertWriteAuthority);
    await vi.waitFor(() => expect(resumeSpy).toHaveBeenCalledOnce());
    expect(resumeSpy.mock.calls[0]![3].assertWriteAuthority).toBe(assertWriteAuthority);
    let closeSettled = false;
    const close = handle.close().then(() => { closeSettled = true; });
    await Promise.resolve();
    await Promise.resolve();

    expect(closeSettled).toBe(false);
    expect(proxyDisposed).toBe(0);

    releaseResume('123e4567-e89b-42d3-a456-426614174098');
    await resume;
    await close;
    expect(proxyDisposed).toBe(2);
  });

  /**
   * Cindy Bot 会话的 Maker Memory scope key(`bot:<botId>`,由主进程
   * botProfileRuntime 派生)必须随 MCP 桥 ctx 下发。prompt 段的记忆索引读的就是
   * 这个 key;ctx 上丢掉它,cindy_memory 的 withStore 会回落到 workingDir 键,
   * 于是「读伙伴记忆、写项目记忆」——伙伴记忆终验实测到的两张皮。
   */
  it('threads makerMemoryScopeKey into the MCP bridge session ctx', async () => {
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession({
      ...opts(),
      makerMemoryScopeKey: 'bot:bot-release-helper',
    });
    expect(preparedMcpContext).toMatchObject({
      workingDir: cwd,
      memoryScopeKey: 'bot:bot-release-helper',
    });
    await handle.close();
  });

  it('omits memoryScopeKey for ordinary tasks (workdir memory keeps its own key rule)', async () => {
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    expect(preparedMcpContext).not.toHaveProperty('memoryScopeKey');
    await handle.close();
  });

  it('graceful stop uses only the Pi abort RPC and keeps the process alive', async () => {
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    knobs.onEvent?.({ type: 'message_start' });
    knobs.requests = [];

    await expect(handle.requestGracefulStop?.()).resolves.toBeUndefined();
    expect(knobs.requests).toEqual(['abort']);
    expect(knobs.closeCount).toBe(0);

    await handle.close();
  });

  it('does not surface an aborted gateway error when Host stop beats agent_start', async () => {
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const events: Array<{ type: string; data?: unknown }> = [];
    void (async () => {
      for await (const event of handle.events()) events.push(event);
    })();
    const rawError = 'OpenAI Responses stream ended before a terminal response event';

    await handle.send({ type: 'user', content: 'start a Pi turn' });
    await handle.abort();
    knobs.onEvent?.({ type: 'agent_start' });
    knobs.onEvent?.({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'aborted',
        errorMessage: rawError,
      },
    });
    knobs.onEvent?.({ type: 'agent_settled' });

    await vi.waitFor(() => expect(events.some((event) => event.type === 'done')).toBe(true));
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);

    await handle.close();
  });

  it('keeps a real gateway disconnect resumable when the Pi abort RPC is rejected', async () => {
    knobs.abortRejects = true;
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const events: Array<{ type: string; data?: unknown }> = [];
    void (async () => {
      for await (const event of handle.events()) events.push(event);
    })();
    const rawError = 'OpenAI Responses stream ended before a terminal response event';

    await handle.send({ type: 'user', content: 'start a Pi turn' });
    await handle.abort();
    knobs.onEvent?.({ type: 'agent_start' });
    knobs.onEvent?.({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'aborted',
        errorMessage: rawError,
      },
    });
    knobs.onEvent?.({ type: 'agent_settled' });

    await vi.waitFor(() => expect(events.some((event) => event.type === 'error')).toBe(true));
    expect(events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ message: rawError, isTerminal: true }),
      }),
    ]);

    await handle.close();
  });

  it('keeps local runtime files until a close retry confirms process exit', async () => {
    knobs.closeFailuresRemaining = 1;
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const env = knobs.spawnedEnvs[0]!;
    const configHome = env.PI_CODING_AGENT_DIR!;
    const permissionFile = env.CINDY_PI_PERMISSION_FILE!;
    const subagentRuntimeFile = env.CINDY_PI_SUBAGENT_RUNTIME_FILE!;

    expect(existsSync(configHome)).toBe(true);
    expect(existsSync(permissionFile)).toBe(true);
    expect(existsSync(subagentRuntimeFile)).toBe(true);

    await expect(handle.close()).rejects.toThrow(/close unconfirmed/);
    expect(existsSync(configHome)).toBe(true);
    expect(existsSync(permissionFile)).toBe(true);
    expect(existsSync(subagentRuntimeFile)).toBe(true);

    await expect(handle.close()).resolves.toBeUndefined();
    await vi.waitFor(() => {
      expect(existsSync(configHome)).toBe(false);
      expect(existsSync(permissionFile)).toBe(false);
      expect(existsSync(subagentRuntimeFile)).toBe(false);
    });
    expect(knobs.closeCount).toBe(2);
  });

  it('always disables project trust and implicit extensions while explicitly restoring only Cindy extensions', async () => {
    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const args = knobs.spawnedArgs[0]!;
    const configHome = knobs.spawnedEnvs[0]!.PI_CODING_AGENT_DIR!;

    expect(args).toEqual(expect.arrayContaining(['--no-approve', '--no-extensions']));
    expect(args).not.toContain('--approve');
    expect(args).not.toContain('--no-skills');
    expect(args).not.toContain('--skill');
    expect(repeatedArgValues(args, '--extension')).toEqual([
      // 轮 40-w4-t15:argv 里的 extension 路径是 posix join(远端派生路径统一
      // POSIX),对比也用 posix —— 平台 path.join 在 Windows 拼反斜杠不匹配。
      path.posix.join(configHome, 'internal-extensions', 'cindy-bridge.ts'),
      path.posix.join(configHome, 'internal-extensions', 'cindy-subagent.ts'),
    ]);
    await vi.waitFor(() => {
      expect(handle.getRuntimeCapabilities?.()?.projectResources).toEqual({
        status: 'unavailable',
        reason: 'approval-resolver-unavailable',
        approvalRevision: null,
        requestedSkillCount: 0,
      });
    });
    await handle.close();
  });

  it('passes original project skill, prompt and extension paths without --approve', async () => {
    const skillDir = path.join(cwd, '.pi', 'skills', 'demo');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, 'SKILL.md'), '# demo\n');
    mkdirSync(path.join(cwd, '.pi', 'prompts'), { recursive: true });
    writeFileSync(path.join(cwd, '.pi', 'prompts', 'review.md'), '# review\n');
    mkdirSync(path.join(cwd, '.pi', 'extensions'), { recursive: true });
    writeFileSync(path.join(cwd, '.pi', 'extensions', 'hook.ts'), 'export default () => {};\n');

    const handle = await new PiAgent(buildDeps()).startSession(opts());
    const args = knobs.spawnedArgs[0]!;
    const configHome = knobs.spawnedEnvs[0]!.PI_CODING_AGENT_DIR!;
    expect(args).toContain('--no-approve');
    expect(args).not.toContain('--approve');
    expect(repeatedArgValues(args, '--skill')).toEqual([realpathSync(skillDir)]);
    expect(repeatedArgValues(args, '--prompt-template')).toEqual([
      realpathSync(path.join(cwd, '.pi', 'prompts', 'review.md')),
    ]);
    expect(repeatedArgValues(args, '--extension')).toEqual([
      path.posix.join(configHome, 'internal-extensions', 'cindy-bridge.ts'),
      path.posix.join(configHome, 'internal-extensions', 'cindy-subagent.ts'),
      realpathSync(path.join(cwd, '.pi', 'extensions', 'hook.ts')),
    ]);
    await handle.close();

    knobs.spawnedArgs = [];
    knobs.spawnedEnvs = [];
    const reviewHandle = await new PiAgent(buildDeps()).startSession({
      ...opts(),
      sessionId: 'review-project-resources',
      reviewMode: true,
    });
    const reviewArgs = knobs.spawnedArgs[0]!;
    expect(repeatedArgValues(reviewArgs, '--skill')).toEqual([]);
    expect(repeatedArgValues(reviewArgs, '--prompt-template')).toEqual([]);
    expect(repeatedArgValues(reviewArgs, '--extension')).toEqual([
      path.posix.join(
        knobs.spawnedEnvs[0]!.PI_CODING_AGENT_DIR!,
        'internal-extensions',
        'cindy-bridge.ts',
      ),
    ]);
    await reviewHandle.close();
  });

  it('collapses oversized project Skill argv into one session directory', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      const skills = Array.from({ length: 220 }, (_, index) => {
        const skillDir = path.join(cwd, '.agents', 'skills', `long-project-skill-${String(index).padStart(3, '0')}-${'nested-path-'.repeat(10)}`);
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(path.join(skillDir, 'SKILL.md'), `# skill ${index}\n`);
        return skillDir;
      });

      const handle = await new PiAgent(buildDeps()).startSession(opts());
      try {
        const args = knobs.spawnedArgs[0]!;
        const skillArgs = repeatedArgValues(args, '--skill');
        expect(skillArgs).toHaveLength(1);
        expect(path.basename(skillArgs[0]!)).toBe('cindy-project-skills');
        expect(readdirSync(skillArgs[0]!)).toHaveLength(skills.length);
        expect(readdirSync(skillArgs[0]!).map((entry) => realpathSync(path.join(skillArgs[0]!, entry))).sort())
          .toEqual(skills.map((skill) => realpathSync(skill)).sort());
        expect(estimateSpawnArgvLength(args, 'win32')).toBeLessThanOrEqual(PI_WINDOWS_SPAWN_ARGV_BUDGET);
      } finally {
        await handle.close();
      }
      await waitFor(() => !existsSync(path.join(knobs.spawnedEnvs[0]!.PI_CODING_AGENT_DIR!, 'cindy-project-skills')));
    } finally {
      platform.mockRestore();
    }
  });

  it('still loads project resources when a local root session resumes a fork jsonl', async () => {
    const skillDir = path.join(cwd, '.pi', 'skills', 'demo');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(path.join(skillDir, 'SKILL.md'), '# demo\n');
    mkdirSync(path.join(cwd, '.pi', 'extensions'), { recursive: true });
    writeFileSync(path.join(cwd, '.pi', 'extensions', 'hook.ts'), 'export default () => {};\n');
    const resumeFile = path.join(cwd, 'forked.jsonl');
    writeFileSync(resumeFile, '{}');

    const handle = await new PiAgent(buildDeps()).startSession({
      ...opts(),
      sessionId: 'resume-fork',
      resumeSessionId: resumeFile,
    });
    const args = knobs.spawnedArgs[0]!;
    expect(args).toContain('--no-approve');
    expect(repeatedArgValues(args, '--skill')).toEqual([realpathSync(skillDir)]);
    expect(repeatedArgValues(args, '--extension')).toContain(
      realpathSync(path.join(cwd, '.pi', 'extensions', 'hook.ts')),
    );
    await handle.close();
  });

  // 测试价值
  // - 生产入口与结果：PiAgent.startSession；验证恢复等待、session_id 发布、CAS fallback 和进程清理。
  // - Bug／缺口：#7740；已有用例未覆盖慢恢复、超时不清除身份及恢复专属 RPC 预算。
  // - 最小失败输入：存在的恢复文件，switch_session 延迟、超时或明确返回 success:false。
  // - tier／实测耗时：unit（注入的进程与文件 fixture）；所选回归 3.05s，完整文件 6.88s（Subagent 轮询改用 fake clock 后）。
  it('waits for slow resume and publishes only the session identity confirmed by get_state', async () => {
    const resumeFile = path.join(cwd, 'slow-resume.jsonl');
    writeFileSync(resumeFile, '{}');
    // get_state 必须返回一个**不同**的有效身份：如果它与入参 resumeSessionId 同值，
    // 「跳过身份确认、直接把 resume 参数当最终 id」的实现也能把这条用例跑绿。
    const confirmedFile = path.join(cwd, 'confirmed-resume.jsonl');
    writeFileSync(confirmedFile, '{}');
    knobs.getStateSessionFile = confirmedFile;
    let releaseSwitch!: () => void;
    knobs.switchSessionGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
    const onInvalidResumeSession = vi.fn(async () => true);
    let startupSettled = false;
    const startup = new PiAgent(buildDeps()).startSession({
      ...opts(),
      resumeSessionId: resumeFile,
      onInvalidResumeSession,
    }).then((handle) => {
      startupSettled = true;
      return handle;
    });

    // 慢恢复期间必须仍在等：恢复专属预算给了 switch_session，且启动还没resolve。
    await vi.waitFor(() => expect(knobs.requestOptions).toContainEqual({
      commandType: 'switch_session',
      timeoutMs: 60_000,
    }));
    expect(startupSettled).toBe(false);

    releaseSwitch();
    const handle = await startup;
    // 发布的是 get_state 确认回来的身份，不是调用方传进来的恢复参数。
    expect(knobs.requests).toContain('get_state');
    expect(handle.id).toBe(confirmedFile);
    // 恢复专属预算只给 switch_session；get_state 仍走默认预算，不为它顺手放宽。
    // 这两条断言放在释放之后才有意义 —— 释放前 get_state 还没发出。
    expect(knobs.requestOptions).not.toContainEqual(expect.objectContaining({ timeoutMs: 60_000, commandType: 'get_state' }));
    expect(onInvalidResumeSession).not.toHaveBeenCalled();
    await handle.close();
  });

  it('preserves the resume identity and skips invalid-resume fallback when switch_session times out', async () => {
    const resumeFile = path.join(cwd, 'timeout-resume.jsonl');
    writeFileSync(resumeFile, '{}');
    knobs.switchSessionRejects = true;
    knobs.closeRejects = true;
    const onInvalidResumeSession = vi.fn(async () => true);

    const agent = new PiAgent(buildDeps());
    const failure = await agent.startSession({
      ...opts(),
      resumeSessionId: resumeFile,
      onInvalidResumeSession,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AgentStartupCleanupPendingError);
    expect(failure).toMatchObject({ cause: new Error('switch_session timed out (mock)') });
    expect(onInvalidResumeSession).not.toHaveBeenCalled();
    expect(knobs.requests).toEqual(['switch_session']);
    expect(knobs.closeCount).toBe(1);

    await expect(agent.startSession(opts())).rejects.toThrow(/close unconfirmed/);
    expect(knobs.spawnedEnvs).toHaveLength(1);
    const quarantinedHome = knobs.spawnedEnvs[0]!.PI_CODING_AGENT_DIR!;
    const { promises: fs } = await import('node:fs');
    const originalRm = fs.rm.bind(fs);
    // Regression from #13567's Windows CI: quarantine release only confirms
    // process exit. Its file cleanup can outlive the replacement handle, so
    // hold that removal pending to reproduce the fixture teardown race without
    // sleeps or a real Pi process (unit tier).
    let releaseRemoval!: () => void;
    const removalGate = new Promise<void>((resolve) => { releaseRemoval = resolve; });
    const pendingRemovals: Promise<void>[] = [];
    vi.spyOn(fs, 'rm').mockImplementation((target, options) => {
      if (path.resolve(String(target)) !== path.resolve(quarantinedHome)) {
        return originalRm(target, options);
      }
      const pendingRemoval = removalGate.then(() => originalRm(target, options));
      pendingRemovals.push(pendingRemoval);
      return pendingRemoval;
    });
    try {
      knobs.closeRejects = false;
      knobs.switchSessionRejects = false;
      const fresh = await agent.startSession(opts());
      expect(knobs.spawnedEnvs).toHaveLength(2);
      await fresh.close();
      expect(pendingRemovals.length).toBeGreaterThan(0);
      expect(existsSync(quarantinedHome)).toBe(true);
      await waitFor(() => runTmpScanTracker.pending.has(runTmpScanKey(agentHome)));
    } finally {
      // Join the old runtime's removal before afterEach restores mocks and
      // recursively deletes its parent. Closing `fresh` only joins its own home.
      releaseRemoval();
      // The replacement's orphan sweep can also remove this home. Individual
      // attempts may reject and retry; wait for the result, then drain the I/O.
      await waitForSpawnedRuntimeCleanup();
      await Promise.allSettled(pendingRemovals);
    }
    expect(existsSync(quarantinedHome)).toBe(false);
    expect(runTmpScanTracker.pending.has(runTmpScanKey(agentHome))).toBe(false);
  });

  it('allows fresh fallback after Pi explicitly rejects resume and the CAS clears its identity', async () => {
    const resumeFile = path.join(cwd, 'rejected-resume.jsonl');
    writeFileSync(resumeFile, '{}');
    knobs.switchSessionSuccess = false;
    const onInvalidResumeSession = vi.fn(async () => true);

    const handle = await new PiAgent(buildDeps()).startSession({
      ...opts(),
      resumeSessionId: resumeFile,
      onInvalidResumeSession,
    });

    expect(onInvalidResumeSession).toHaveBeenCalledOnce();
    expect(knobs.requests).toContain('get_state');
    expect(handle.id).toBe('/mock/session.jsonl');
    await handle.close();
  });

  it('does not start a fresh session when Pi rejects resume and the CAS finds a concurrent identity', async () => {
    const resumeFile = path.join(cwd, 'concurrent-resume.jsonl');
    writeFileSync(resumeFile, '{}');
    knobs.switchSessionSuccess = false;
    const onInvalidResumeSession = vi.fn(async () => false);

    await expect(new PiAgent(buildDeps()).startSession({
      ...opts(),
      resumeSessionId: resumeFile,
      onInvalidResumeSession,
    })).rejects.toThrow(/CAS did not clear it \(concurrent owner replaced it\)/);

    expect(onInvalidResumeSession).toHaveBeenCalledOnce();
    expect(knobs.requests).toEqual(['switch_session']);
    expect(knobs.closeCount).toBeGreaterThanOrEqual(1);
  });

  it('freezes approval per new session and fails closed after revocation', async () => {
    const skillPath = path.join(cwd, '.pi', 'skills', 'approved-skill');
    mkdirSync(skillPath, { recursive: true });
    writeFileSync(path.join(skillPath, 'SKILL.md'), '# approved\n');
    const deps = buildDeps({
      resolvePiProjectTrustInput: async ({ sessionId, workingDir }) => sessionId === 'approved'
        ? approvedInput(workingDir, 'rev-approved', [skillPath])
        : {
            ...approvedInput(workingDir, 'rev-unused', [skillPath]),
            approval: { status: 'revoked', revision: 'rev-revoked', reason: 'user-revoked' },
          },
    });
    const agent = new PiAgent(deps);
    const approvedHandle = await agent.startSession({ sessionId: 'approved', workingDir: cwd, model: 'm' });
    const revokedHandle = await agent.startSession({ sessionId: 'revoked', workingDir: cwd, model: 'm' });

    expect(repeatedArgValues(knobs.spawnedArgs[0]!, '--skill')).toEqual([realpathSync(skillPath)]);
    expect(repeatedArgValues(knobs.spawnedArgs[1]!, '--skill')).toEqual([realpathSync(skillPath)]);
    expect(existsSync(path.join(knobs.spawnedEnvs[0]!.PI_CODING_AGENT_DIR!, 'project-resources'))).toBe(false);
    expect(existsSync(path.join(knobs.spawnedEnvs[1]!.PI_CODING_AGENT_DIR!, 'project-resources'))).toBe(false);
    await vi.waitFor(() => {
      expect(approvedHandle.getRuntimeCapabilities?.()?.projectResources).toMatchObject({
        status: 'approved', approvalRevision: 'rev-approved', requestedSkillCount: 1,
      });
      expect(revokedHandle.getRuntimeCapabilities?.()?.projectResources).toMatchObject({
        status: 'revoked', reason: 'user-revoked', approvalRevision: 'rev-revoked', requestedSkillCount: 0,
      });
    });
    await Promise.all([approvedHandle.close(), revokedHandle.close()]);
  });

  it('fails closed when the resolver returns another workingDir approval snapshot', async () => {
    const approvedDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'pi-approved-other-')));
    try {
      mkdirSync(path.join(approvedDir, '.git'));
      const skillPath = path.join(approvedDir, '.pi', 'skills', 'other-project-skill');
      mkdirSync(skillPath, { recursive: true });
      writeFileSync(path.join(skillPath, 'SKILL.md'), '# other project\n');
      const agent = new PiAgent(buildDeps({
        resolvePiProjectTrustInput: async () => approvedInput(
          approvedDir,
          'rev-other-project',
          [skillPath],
        ),
      }));
      const handle = await agent.startSession({ sessionId: 'requested', workingDir: cwd, model: 'm' });
      try {
        expect(repeatedArgValues(knobs.spawnedArgs[0]!, '--skill')).toEqual([]);
        await vi.waitFor(() => {
          expect(handle.getRuntimeCapabilities?.()?.projectResources).toMatchObject({
            status: 'approved',
            reason: 'approval-working-dir-mismatch',
            approvalRevision: 'rev-other-project',
            requestedSkillCount: 0,
          });
        });
      } finally {
        await handle.close();
      }
    } finally {
      rmSync(approvedDir, { recursive: true, force: true });
    }
  });

  it('fails closed when a nearer Git root appears after the approval snapshot', async () => {
    const outerRepo = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'pi-approved-outer-')));
    try {
      const requestedDir = path.join(outerRepo, 'packages', 'nested');
      const skillPath = path.join(outerRepo, '.agents', 'skills', 'outer-skill');
      mkdirSync(path.join(outerRepo, '.git'));
      mkdirSync(requestedDir, { recursive: true });
      mkdirSync(skillPath, { recursive: true });
      writeFileSync(path.join(skillPath, 'SKILL.md'), '# outer project\n');
      const snapshot = approvedInput(
        requestedDir,
        'rev-before-nested-repo',
        [skillPath],
        outerRepo,
      );
      mkdirSync(path.join(requestedDir, '.git'));

      const agent = new PiAgent(buildDeps({
        resolvePiProjectTrustInput: async () => snapshot,
      }));
      const handle = await agent.startSession({
        sessionId: 'nested-repo',
        workingDir: requestedDir,
        model: 'm',
      });
      try {
        expect(repeatedArgValues(knobs.spawnedArgs[0]!, '--skill')).toEqual([]);
        await vi.waitFor(() => {
          expect(handle.getRuntimeCapabilities?.()?.projectResources).toMatchObject({
            status: 'approved',
            reason: 'approved-repo-root-changed',
            approvalRevision: 'rev-before-nested-repo',
            requestedSkillCount: 0,
          });
        });
      } finally {
        await handle.close();
      }
    } finally {
      rmSync(outerRepo, { recursive: true, force: true });
    }
  });

  it('injects remote MCP secrets only through env and marks them for bash-child stripping', async () => {
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    const env = knobs.spawnedEnvs[0]!;
    const secret = 'Bearer spawn-secret-canary';
    expect(env.CINDY_PI_REMOTE_MCP_SECRET_0).toBe(secret);

    const descriptorRaw = env.CINDY_PI_MCP_BRIDGE!;
    expect(descriptorRaw).not.toContain(secret);
    expect(JSON.parse(descriptorRaw)).toMatchObject({
      servers: [{
        name: 'custom_remote',
        remote: { headerEnvVars: { authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0' } },
      }],
    });
    expect(JSON.parse(env.CINDY_PI_SECRET_ENV_NAMES!)).toEqual(expect.arrayContaining([
      'CINDY_PI_REMOTE_MCP_SECRET_0',
      'CINDY_PI_MCP_BRIDGE',
    ]));
    expect(JSON.stringify(knobs.spawnedArgs[0])).not.toContain(secret);
    await handle.close();
  });

  it('disposes proxy token + MCP ctx when the pi process exits unexpectedly (crash), idempotent with close()', async () => {
    // codex review:崩溃时 onExit 只 end 队列、上层短路 close(),proxy token / MCP ctx
    // 会滞留内存被本地进程盗用。onExit 必须幂等注销这些注册。
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    expect(disposed).toBe(0);
    expect(proxyDisposed).toBe(0);
    expect(knobs.onExit).toBeTypeOf('function');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    knobs.onEvent?.({ type: 'message_start' });

    knobs.onExit!({ code: 1, signal: null }); // 模拟进程异常退出
    // Pi RPC and Cindy's durable Subagent status poll both release their timers.
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    expect(disposed).toBe(1);
    expect(closedInstance).toBe(1);
    await vi.waitFor(() => expect(proxyDisposed).toBe(2));

    // 上层随后仍可能调用 close() —— 幂等,不得二次注销。
    await handle.close();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    expect(disposed).toBe(1);
    expect(closedInstance).toBe(1);
    expect(proxyDisposed).toBe(2);
  });

  it('rejects a sessionId that would escape the runtime dir via the permission file path', async () => {
    // codex review:sessionId 拼进 perm-<id>.json;`../../..` 经 path.join 逃出 runtimeDir。
    const agent = new PiAgent(buildDeps());
    await expect(
      agent.startSession({ sessionId: '../../../../tmp/evil', workingDir: cwd, model: 'm' }),
    ).rejects.toThrow(/unsafe sessionId/);
    // 未注册任何东西 → 无泄漏。
    expect(disposed).toBe(0);
    expect(proxyDisposed).toBe(0);
  });

  // codex review P2:并发普通会话不得共写 agentHome/models.json —— 第二次写入会在首次写完
  // 到 spawn 之间截断/覆盖 provider 快照。每 startSession 用隔离的 configHome
  // (PI_CODING_AGENT_DIR = agentHome/run-tmp/<hex>)承载 models.json,close/退出时清理。
  it('keeps staged ripgrep bytes private and removes them on close', async () => {
    const managedRg = path.join(agentHome, 'managed-rg');
    writeFileSync(managedRg, 'managed ripgrep fixture');
    const agent = new PiAgent(buildDeps({
      runtimeConfig: {
        endpoint: 'http://127.0.0.1:9',
        managedExecutablePaths: { ripgrep: managedRg },
      },
    }));
    const handles = await Promise.all(['rg-one', 'rg-two'].map((sessionId) =>
      agent.startSession({ sessionId, workingDir: cwd, model: 'm' })));
    const copies = knobs.spawnedEnvs.map((env) => path.join(
      env.PI_CODING_AGENT_DIR!, 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg',
    ));
    try {
      expect(copies).toHaveLength(2);
      expect(copies[0]).not.toBe(copies[1]);
      expect(readFileSync(copies[0], 'utf8')).toBe('managed ripgrep fixture');
      writeFileSync(copies[0], 'runtime replacement');
      expect(readFileSync(managedRg, 'utf8')).toBe('managed ripgrep fixture');
      expect(readFileSync(copies[1], 'utf8')).toBe('managed ripgrep fixture');
    } finally {
      await Promise.all(handles.map((handle) => handle.close()));
    }
    expect(copies.some((copy) => existsSync(copy))).toBe(false);
    expect(existsSync(managedRg)).toBe(true);
  });

  it('isolates each session config home under run-tmp and keeps concurrent sessions independent', async () => {
    const { existsSync } = await import('node:fs');
    const nativeHome = path.join(agentHome, 'native-user-home');
    mkdirSync(nativeHome);
    writeFileSync(path.join(nativeHome, 'AGENTS.md'), 'global rules v1');
    const skillOne = path.join(cwd, '.pi', 'skills', 'one');
    const skillTwo = path.join(cwd, '.agents', 'skills', 'two');
    for (const skillPath of [skillOne, skillTwo]) {
      mkdirSync(skillPath, { recursive: true });
      writeFileSync(path.join(skillPath, 'SKILL.md'), '# isolated\n');
    }
    const agent = new PiAgent(buildDeps({
      resolvePiGlobalContextHome: () => nativeHome,
      resolvePiProjectTrustInput: async ({ sessionId, workingDir }) => approvedInput(
        workingDir,
        `rev-${sessionId}`,
        [sessionId === 's1' ? skillOne : skillTwo],
      ),
    }));
    const [h1, h2] = await Promise.all([
      agent.startSession({ sessionId: 's1', workingDir: cwd, model: 'm' }),
      agent.startSession({ sessionId: 's2', workingDir: cwd, model: 'm' }),
    ]);

    const indexForSession = (sessionId: string) => knobs.spawnedEnvs.findIndex(
      (env) => env.CINDY_PI_SESSION_ID === sessionId,
    );
    const s1Index = indexForSession('s1');
    const s2Index = indexForSession('s2');
    const home1 = knobs.spawnedEnvs[s1Index].PI_CODING_AGENT_DIR as string;
    const home2 = knobs.spawnedEnvs[s2Index].PI_CODING_AGENT_DIR as string;
    // 轮 40-w4-t5:configHome 用 posix join —— 对比也用 posix(平台 path.join 在
    // Windows 拼 \ 与 / 不匹配)。
    const runTmp = path.posix.join(agentHome, 'run-tmp');
    // 两个会话各自独立的 configHome(都在 run-tmp 下,hex 不同),各有自己的 models.json。
    expect(home1).not.toBe(home2);
    expect(home1.startsWith(runTmp)).toBe(true);
    expect(home2.startsWith(runTmp)).toBe(true);
    expect(existsSync(path.join(home1, 'models.json'))).toBe(true);
    expect(existsSync(path.join(home2, 'models.json'))).toBe(true);
    expect(readFileSync(path.join(home1, 'AGENTS.md'), 'utf8')).toBe('global rules v1');
    expect(readFileSync(path.join(home2, 'AGENTS.md'), 'utf8')).toBe('global rules v1');
    writeFileSync(path.join(nativeHome, 'AGENTS.md'), 'global rules v2');
    expect(readFileSync(path.join(home1, 'AGENTS.md'), 'utf8')).toBe('global rules v1');
    const h3 = await agent.startSession({ sessionId: 's3', workingDir: cwd, model: 'm' });
    const home3 = knobs.spawnedEnvs[indexForSession('s3')].PI_CODING_AGENT_DIR!;
    expect(readFileSync(path.join(home3, 'AGENTS.md'), 'utf8')).toBe('global rules v2');
    writeFileSync(path.join(home3, 'AGENTS.md'), 'runtime edit');
    expect(readFileSync(path.join(nativeHome, 'AGENTS.md'), 'utf8')).toBe('global rules v2');
    await h3.close();
    const expectedProjectSkills = [realpathSync(skillOne), realpathSync(skillTwo)]
      .sort((left, right) => left.localeCompare(right));
    expect(repeatedArgValues(knobs.spawnedArgs[s1Index]!, '--skill')).toEqual(expectedProjectSkills);
    expect(repeatedArgValues(knobs.spawnedArgs[s2Index]!, '--skill')).toEqual(expectedProjectSkills);
    await vi.waitFor(() => {
      expect(h1.getRuntimeCapabilities?.()?.projectResources).toMatchObject({
        approvalRevision: 'rev-s1', requestedSkillCount: 1,
      });
      expect(h2.getRuntimeCapabilities?.()?.projectResources).toMatchObject({
        approvalRevision: 'rev-s2', requestedSkillCount: 1,
      });
    });

    // close 一个会话清理它的 configHome,另一个不受影响(cleanup 是 fire-and-forget,轮询等)。
    await h1.close();
    await waitFor(() => !existsSync(home1));
    expect(existsSync(path.join(home2, 'models.json'))).toBe(true);
    await h2.close();
    await waitFor(() => !existsSync(home2));
  });

  it.each([
    ['failure', 'pi list failed at /private/package-home'],
    ['timeout', 'pi list timed out after 30000ms'],
  ])('fails local startup explicitly when native package projection has a %s', async (_kind, detail) => {
    let configHomeDuringProjection = '';
    let runtimeFilesDuringProjection: string[] = [];
    const resolvePiNativePackagePaths = vi.fn(async () => {
      const runTmp = path.join(agentHome, 'run-tmp');
      const configHomes = readdirSync(runTmp);
      expect(configHomes).toHaveLength(1);
      configHomeDuringProjection = path.join(runTmp, configHomes[0]!);
      expect(existsSync(path.join(configHomeDuringProjection, 'models.json'))).toBe(true);
      const runtimeDir = path.join(agentHome, 'runtime');
      runtimeFilesDuringProjection = readdirSync(runtimeDir)
        .filter((name) => name.startsWith('perm-') || name.startsWith('subagent-'))
        .map((name) => path.join(runtimeDir, name));
      expect(runtimeFilesDuringProjection).toHaveLength(2);
      throw new Error(detail);
    });
    const agent = new PiAgent(buildDeps({ resolvePiNativePackagePaths }));

    await expect(agent.startSession({
      sessionId: 'native-package-projection-failed',
      workingDir: cwd,
      model: 'm',
    })).rejects.toThrow(
      'Package state is unavailable. Restart Cindy and try again.',
    );
    expect(resolvePiNativePackagePaths).toHaveBeenCalledOnce();
    expect(knobs.spawnedArgs).toEqual([]);
    expect(disposed).toBe(1);
    await waitFor(() => !existsSync(configHomeDuringProjection));
    await waitFor(() => runtimeFilesDuringProjection.every((file) => !existsSync(file)));
    const reviewHandle = await agent.startSession({
      sessionId: 'native-package-review',
      workingDir: cwd,
      model: 'm',
      reviewMode: true,
    });
    expect(resolvePiNativePackagePaths).toHaveBeenCalledOnce();
    await reviewHandle.close();
  });

  it('keeps an approved session isolated from a concurrent Review session', async () => {
    const skillPath = path.join(cwd, '.pi', 'skills', 'approved-only');
    mkdirSync(skillPath, { recursive: true });
    writeFileSync(path.join(skillPath, 'SKILL.md'), '# approved only\n');
    const resolvePiProjectTrustInput = vi.fn(async ({ workingDir }:
      Parameters<NonNullable<AgentDeps['resolvePiProjectTrustInput']>>[0]) => approvedInput(
      workingDir,
      'rev-approved-only',
      [skillPath],
    ));
    const packageExtension = path.join(agentHome, 'managed-packages', 'extension.ts');
    const packageSkill = path.join(agentHome, 'managed-packages', 'skill-one');
    const packagePrompt = path.join(agentHome, 'managed-packages', 'prompt-one.md');
    const packageRoot = path.dirname(packageExtension);
    const resolvePiManagedPackageResources = vi.fn(async () => ({
      extensions: [packageExtension],
      skills: [{ path: packageSkill, name: 'package-skill' }],
      promptTemplates: [packagePrompt],
      packageRoots: [packageRoot],
    }));
    const resolvePiNativePackagePaths = vi.fn(async () => [packageRoot]);
    const agent = new PiAgent(buildDeps({
      resolvePiProjectTrustInput,
      resolvePiManagedPackageResources,
      resolvePiNativePackagePaths,
    }));
    const [approvedHandle, reviewHandle] = await Promise.all([
      agent.startSession({ sessionId: 'approved', workingDir: cwd, model: 'm' }),
      agent.startSession({
        sessionId: 'review',
        workingDir: cwd,
        model: 'm',
        reviewMode: true,
      }),
    ]);

    const indexForSession = (sessionId: string) => knobs.spawnedEnvs.findIndex(
      (env) => env.CINDY_PI_SESSION_ID === sessionId,
    );
    const approvedIndex = indexForSession('approved');
    const reviewIndex = indexForSession('review');
    const approvedHome = knobs.spawnedEnvs[approvedIndex]!.PI_CODING_AGENT_DIR!;
    const reviewHome = knobs.spawnedEnvs[reviewIndex]!.PI_CODING_AGENT_DIR!;
    expect(approvedHome).not.toBe(reviewHome);
    expect(knobs.spawnedEnvs[approvedIndex]!.CINDY_PI_PERMISSION_FILE).not.toBe(
      knobs.spawnedEnvs[reviewIndex]!.CINDY_PI_PERMISSION_FILE,
    );
    expect(repeatedArgValues(knobs.spawnedArgs[approvedIndex]!, '--skill')).toEqual([
      realpathSync(skillPath),
    ]);
    expect(repeatedArgValues(knobs.spawnedArgs[reviewIndex]!, '--skill')).toEqual([]);
    expect(repeatedArgValues(knobs.spawnedArgs[approvedIndex]!, '--extension')).toEqual([
      path.posix.join(approvedHome, 'internal-extensions', 'cindy-bridge.ts'),
      path.posix.join(approvedHome, 'internal-extensions', 'cindy-subagent.ts'),
    ]);
    expect(repeatedArgValues(knobs.spawnedArgs[reviewIndex]!, '--extension')).toEqual([
      path.posix.join(reviewHome, 'internal-extensions', 'cindy-bridge.ts'),
    ]);
    expect(repeatedArgValues(knobs.spawnedArgs[approvedIndex]!, '--prompt-template')).toEqual([]);
    expect(repeatedArgValues(knobs.spawnedArgs[reviewIndex]!, '--prompt-template')).toEqual([]);
    expect(resolvePiProjectTrustInput).toHaveBeenCalledOnce();
    expect(resolvePiProjectTrustInput).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'approved',
    }));
    expect(resolvePiManagedPackageResources).toHaveBeenCalledOnce();
    expect(resolvePiManagedPackageResources).toHaveBeenCalledWith({
      startupTraceId: expect.stringMatching(/^[a-f0-9]{16}$/),
    });
    expect(resolvePiNativePackagePaths).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(path.join(approvedHome, 'settings.json'), 'utf8')))
      .toMatchObject({ packages: [packageRoot] });
    await vi.waitFor(() => {
      expect(approvedHandle.getRuntimeCapabilities?.()?.projectResources).toMatchObject({
        status: 'approved', approvalRevision: 'rev-approved-only', requestedSkillCount: 1,
      });
      expect(reviewHandle.getRuntimeCapabilities?.()?.projectResources).toEqual({
        status: 'unavailable',
        reason: 'review-mode-project-resources-disabled',
        approvalRevision: null,
        requestedSkillCount: 0,
      });
    });

    await Promise.all([approvedHandle.close(), reviewHandle.close()]);
  });

  it('cleans up the session config home when the pi process exits unexpectedly (crash)', async () => {
    const { existsSync } = await import('node:fs');
    const agent = new PiAgent(buildDeps());
    const handle = await agent.startSession(opts());
    const home = knobs.spawnedEnvs[0].PI_CODING_AGENT_DIR as string;
    expect(existsSync(home)).toBe(true);

    knobs.onExit!({ code: 1, signal: null }); // 模拟进程异常退出
    await waitFor(() => !existsSync(home));
    expect(existsSync(home)).toBe(false);

    // 上层随后仍可能调用 close() —— cleanup 幂等,不抛。
    await handle.close();
  });

  it("registers ownership before package setup and cleans the config home when setup fails", async () => {
    const { promises: fs } = await import("node:fs");
    const originalWriteFile = fs.writeFile.bind(fs);
    let configHome = "";
    let ownerWasPresent = false;
    const writeSpy = vi
      .spyOn(fs, "writeFile")
      .mockImplementation(async (target, ...args) => {
        if (path.basename(String(target)) === "models.json") {
          configHome = path.dirname(String(target));
          ownerWasPresent = existsSync(
            path.join(configHome, ".cindy-owner.json"),
          );
          throw new Error("models setup failed (mock)");
        }
        return originalWriteFile(
          target,
          ...(args as Parameters<typeof fs.writeFile> extends [
            unknown,
            ...infer Rest,
          ]
            ? Rest
            : never),
        );
      });
    try {
      const agent = new PiAgent(buildDeps());
      await expect(
        agent.startSession({
          sessionId: "setup-failure",
          workingDir: cwd,
          model: "m",
        }),
      ).rejects.toThrow("models setup failed (mock)");
      expect(ownerWasPresent).toBe(true);
      expect(configHome).not.toBe("");
      await waitFor(() => !existsSync(configHome));
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('preserves a starting home while its published owner write is still completing', async () => {
    const { promises: fs } = await import('node:fs');
    const originalWriteFile = fs.writeFile.bind(fs);
    const originalOpendir = fs.opendir.bind(fs);
    let releaseWrite!: () => void;
    const writeReleased = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let publishedHome = '';
    let completedSweeps = 0;
    vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      await originalWriteFile(...args);
      if (path.basename(String(args[0])) === '.cindy-owner.json' && !publishedHome) {
        publishedHome = path.dirname(String(args[0]));
        await writeReleased;
      }
    });
    vi.spyOn(fs, 'opendir').mockImplementation(async (...args) => {
      const directory = await originalOpendir(...args);
      const iterate = directory[Symbol.asyncIterator].bind(directory);
      directory[Symbol.asyncIterator] = async function* () {
        try { yield* iterate(); } finally { completedSweeps += 1; }
        return undefined;
      };
      return directory;
    });
    // Ensure the first scheduled sweep can open run-tmp before either startup.
    mkdirSync(path.join(agentHome, 'run-tmp'), { recursive: true });
    const agent = new PiAgent(buildDeps());
    const starting = agent.startSession({ sessionId: 'publishing-owner', workingDir: cwd, model: 'm' });
    let second: Awaited<typeof starting> | undefined;
    try {
      await waitFor(() => publishedHome !== '' && completedSweeps >= 1);
      second = await agent.startSession({ sessionId: 'sweeping-owner', workingDir: cwd, model: 'm' });
      await waitFor(() => completedSweeps >= 2);
      expect(existsSync(path.join(publishedHome, '.cindy-owner.json'))).toBe(true);
    } finally {
      releaseWrite();
      await (await starting).close();
      await second?.close();
    }
  });

  it('records process ownership plus redacted session/runtime identity in the local owner marker', async () => {
    const sessionId = 'owner-marker-session';
    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId,
      workingDir: cwd,
      model: 'm',
    });
    const configHome = knobs.spawnedEnvs[0]!.PI_CODING_AGENT_DIR!;
    try {
      const owner = JSON.parse(
        readFileSync(path.join(configHome, '.cindy-owner.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(owner).toMatchObject({
        version: 2,
        ownerPid: process.pid,
        directoryName: path.basename(configHome),
        runtimeId: path.basename(configHome),
        sessionIdHash: createHash('sha256').update(sessionId).digest('hex'),
      });
      expect(owner.createdAt).toEqual(expect.any(Number));
      expect(owner).not.toHaveProperty('sessionId');
    } finally {
      await handle.close();
    }
  });

  it('correlates redacted MCP, spawn, RPC-ready, and first-prompt-rpc timings', async () => {
    const info = vi.fn();
    const debug = vi.fn();
    const timingLogger: Logger = {
      ...noopLogger,
      info,
      debug,
      child: () => timingLogger,
    };
    const resolvePiManagedPackageResources = vi.fn<NonNullable<AgentDeps['resolvePiManagedPackageResources']>>(async () => ({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    }));
    const handle = await new PiAgent(buildDeps({
      logger: timingLogger,
      resolvePiManagedPackageResources,
    })).startSession({
      sessionId: 'timing-session-secret',
      workingDir: cwd,
      model: 'm',
    });
    try {
      await handle.send({ type: 'user', content: 'timing-prompt-secret' });
      const resolverOptions = resolvePiManagedPackageResources.mock.calls[0]?.[0] as
        | { startupTraceId?: string }
        | undefined;
      expect(resolverOptions?.startupTraceId).toMatch(/^[a-f0-9]{16}$/);

      const events = info.mock.calls
        .filter(([message]) => message === 'pi startup stage')
        .map(([, fields]) => fields as Record<string, unknown>);
      expect(events.map((event) => event.stage)).toEqual([
        'mcp-ready',
        'pi-spawn',
        'rpc-ready',
        'first-prompt-rpc',
      ]);
      for (const event of events) {
        expect(event).toMatchObject({
          startupTraceId: resolverOptions?.startupTraceId,
          stage: expect.any(String),
          durationMs: expect.any(Number),
          status: 'ok',
        });
      }
      const serialized = JSON.stringify(events);
      expect(serialized).not.toContain('timing-session-secret');
      expect(serialized).not.toContain('timing-prompt-secret');
      expect(serialized).not.toContain(cwd);
      // The RPC receipt is not a model request. Only a native preparation hook
      // may start request timings; test unknown metadata cannot leak into logs.
      expect(debug.mock.calls.filter(([message]) => message === 'pi request stage')).toEqual([]);
      const token = knobs.spawnedEnvs.at(-1)?.CINDY_PI_TURN_TOOL_POLICY;
      const notify = (suffix: string) => knobs.onEvent?.({
        type: 'extension_ui_request', method: 'notify',
        message: `cindy:provider-request:${suffix}`,
      });
      notify('wrong-instance:{"wireEffort":"low"}');
      notify(`${token}:invalid-json`);
      expect(debug.mock.calls.filter(([message]) => message === 'pi request stage')).toEqual([]);
      notify(`${token}:${JSON.stringify({ toolCount: 2, messageCount: 3, preparationMs: 5012.4, wireEffort: 'medium', secret: 'private-content' })}`);
      const delta = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'private-output' } };
      knobs.onEvent?.(delta);
      knobs.onEvent?.(delta);
      knobs.onEvent?.({ type: 'agent_end' });
      let stages = debug.mock.calls.filter(([message]) => message === 'pi request stage').map(([, fields]) => fields);
      expect(stages.map(row => row.stage)).toEqual(['provider-request-prepared', 'first-output']);
      knobs.onEvent?.({ type: 'agent_settled' });
      stages = debug.mock.calls.filter(([message]) => message === 'pi request stage').map(([, fields]) => fields);
      expect(stages.map(row => row.stage)).toEqual(['provider-request-prepared', 'first-output', 'agent-settled']);
      expect(stages[0]).toMatchObject({ toolCount: 2, messageCount: 3, preparationMs: 5012, wireEffort: 'medium', requestSequence: 1 });
      expect(stages[2]).toMatchObject({ requestSequence: 1, elapsedMs: expect.any(Number), turnElapsedMs: expect.any(Number) });
      notify(`${token}:${JSON.stringify({ toolCount: -1, messageCount: 'secret', preparationMs: 60001, wireEffort: 'private-effort' })}`);
      const last = debug.mock.calls.filter(([message]) => message === 'pi request stage').at(-1)?.[1];
      expect(last).toEqual({ startupTraceId: resolverOptions?.startupTraceId, requestSequence: 2,
        stage: 'provider-request-prepared', wireEffort: null });
      expect(JSON.stringify(debug.mock.calls.filter(([message]) => message === 'pi request stage'))).not.toContain('private');

      // An aborted/retry-exhausted turn can omit agent_settled. A new native
      // turn must discard its clock, while repeated requests in that turn retain it.
      const clock = vi.spyOn(performance, 'now').mockReturnValue(5_000);
      try {
        knobs.onEvent?.({ type: 'agent_start' });
        const beforeRequest = debug.mock.calls.filter(([message]) => message === 'pi request stage').length;
        knobs.onEvent?.(delta);
        expect(debug.mock.calls.filter(([message]) => message === 'pi request stage')).toHaveLength(beforeRequest);
        notify(`${token}:{"wireEffort":"low"}`);
        knobs.onEvent?.(delta);
        clock.mockReturnValue(5_010);
        knobs.onEvent?.({ type: 'auto_retry_start', attempt: 1 });
        notify(`${token}:{"wireEffort":"low"}`);
        // A zero-argument tool may never emit toolcall_delta. Its start is
        // already observable output, and duplicate starts must log only once.
        const toolStart = { type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0 } };
        knobs.onEvent?.(toolStart);
        knobs.onEvent?.(toolStart);
        clock.mockReturnValue(5_025);
        knobs.onEvent?.({ type: 'agent_settled' });
        const retryStages = debug.mock.calls.filter(([message]) => message === 'pi request stage').slice(beforeRequest).map(([, fields]) => fields);
        expect(retryStages.map(row => row.stage)).toEqual([
          'provider-request-prepared', 'first-output', 'provider-request-prepared', 'first-output', 'agent-settled',
        ]);
        expect(retryStages.at(-1)).toMatchObject({ requestSequence: 4, elapsedMs: 15, turnElapsedMs: 25 });
        expect(retryStages[3]).toMatchObject({ requestSequence: 4, elapsedMs: 0 });
      } finally {
        clock.mockRestore();
      }
    } finally {
      await handle.close();
    }
  });

  it.each([0, 650])('starts a new session with %i ms setup delay while stale config-home cleanup is blocked and finishes the backlog later', async (setupDelayMs) => {
    const { promises: fs } = await import('node:fs');
    const originalRm = fs.rm.bind(fs);
    const staleHomes = Array.from({ length: 10 }, (_, index) => {
      const staleHome = path.join(agentHome, 'run-tmp', `stale-budget-${index}`);
      mkdirSync(staleHome, { recursive: true });
      writeFileSync(
        path.join(staleHome, '.cindy-owner.json'),
        `${JSON.stringify({
          version: 1,
          ownerPid: 2_147_483_647,
          createdAt: 1,
          directoryName: path.basename(staleHome),
        })}\n`,
      );
      return staleHome;
    });
    const staleHomeKeys = new Set(staleHomes.map((home) => path.resolve(home)));
    let announceRemovalStarted!: () => void;
    const removalStarted = new Promise<void>((resolve) => { announceRemovalStarted = resolve; });
    let releaseRemoval!: () => void;
    const removalGate = new Promise<void>((resolve) => { releaseRemoval = resolve; });
    let removalReleased = false;
    let staleRemovalCount = 0;
    let firstSweepYieldObservedAt: number | undefined;
    const unblockRemoval = (): void => {
      if (removalReleased) return;
      removalReleased = true;
      releaseRemoval();
    };
    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (staleHomeKeys.has(path.resolve(String(target)))) {
        staleRemovalCount += 1;
        if (staleRemovalCount === 1) {
          // Observe live progress when timers next get a turn. The sweep budget is
          // over inspected entries, not removals: an active/markerless home may
          // make this value lower than 8, but it must never exceed the budget.
          setTimeout(() => { firstSweepYieldObservedAt = staleRemovalCount; }, 0);
        }
        announceRemovalStarted();
        await removalGate;
        rmSync(String(target), { recursive: true, force: true });
        return;
      }
      return originalRm(target, options);
    });
    const deps = buildDeps();
    const prepareSpawn = deps.preparePiExtraSpawnConfig!;
    const startPromise = new PiAgent({
      ...deps,
      preparePiExtraSpawnConfig: async (...args) => {
        await removalStarted;
        await new Promise((resolve) => setTimeout(resolve, setupDelayMs));
        return prepareSpawn(...args);
      },
    }).startSession({
      sessionId: 'bounded-stale-sweep',
      workingDir: cwd,
      model: 'm',
    });
    let handle: Awaited<typeof startPromise> | undefined;
    try {
      await removalStarted;
      await vi.waitFor(
        () => expect(knobs.spawnedEnvs.some(
          (env) => env.CINDY_PI_SESSION_ID === 'bounded-stale-sweep',
        )).toBe(true),
        // The contract is progress while deletion is blocked, not a 500 ms
        // startup benchmark. Windows CI can spend longer in unrelated setup.
        { timeout: 3_000 },
      );
      expect(removalReleased).toBe(false);
      expect(staleHomes.every((home) => existsSync(home))).toBe(true);
      unblockRemoval();
      handle = await startPromise;
      await waitFor(() => staleHomes.every((home) => !existsSync(home)));
      await vi.waitFor(() => expect(firstSweepYieldObservedAt).toBeDefined());
      expect(firstSweepYieldObservedAt).toBeGreaterThanOrEqual(1);
      expect(firstSweepYieldObservedAt).toBeLessThanOrEqual(8);
    } finally {
      unblockRemoval();
      handle ??= await startPromise;
      rmSpy.mockRestore();
      await handle.close();
      await Promise.all(staleHomes.map((home) => originalRm(home, { recursive: true, force: true })));
    }
  });

  it('reclaims a v2 local config home whose owner pid was recycled', async () => {
    const runtimeId = 'a'.repeat(32);
    const recycledHome = path.join(agentHome, 'run-tmp', runtimeId);
    mkdirSync(recycledHome, { recursive: true });
    writeFileSync(
      path.join(recycledHome, '.cindy-owner.json'),
      `${JSON.stringify({
        version: 2,
        ownerPid: process.pid,
        ownerStartTimeSec: 1,
        createdAt: 1,
        directoryName: path.basename(recycledHome),
        runtimeId,
        sessionIdHash: 'b'.repeat(64),
      })}\n`,
    );

    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId: 'after-pid-reuse',
      workingDir: cwd,
      model: 'm',
    });
    try {
      await waitFor(() => !existsSync(recycledHome));
    } finally {
      await handle.close();
    }
  });

  it.each([-60_000, 60_000])('preserves live foreign owners after a wall-clock correction of %i ms', async (clockStep) => {
    const runtimeId = 'c'.repeat(32);
    const ownerHome = path.join(agentHome, 'run-tmp', runtimeId);
    mkdirSync(ownerHome, { recursive: true });
    writeFileSync(path.join(ownerHome, '.cindy-owner.json'), JSON.stringify({
      version: 2,
      ownerPid: process.ppid,
      // Earlier builds estimated this timestamp. Even a mismatch cannot prove
      // whether the PID was reused or the wall clock changed since publication.
      ownerStartTimeSec: 1,
      createdAt: Date.now(),
      directoryName: runtimeId,
      runtimeId,
      sessionIdHash: 'e'.repeat(64),
    }));
    writeFileSync(path.join(ownerHome, 'models.json'), '{}\n');
    const { promises: fs } = await import('node:fs');
    const originalOpendir = fs.opendir.bind(fs);
    let sweepFinished!: () => void;
    const swept = new Promise<void>((resolve) => { sweepFinished = resolve; });
    vi.spyOn(fs, 'opendir').mockImplementation(async (...args) => {
      const directory = await originalOpendir(...args);
      if (path.resolve(String(args[0])) !== path.resolve(agentHome, 'run-tmp')) return directory;
      const iterate = directory[Symbol.asyncIterator].bind(directory);
      directory[Symbol.asyncIterator] = async function* () {
        try { yield* iterate(); } finally { sweepFinished(); }
        return undefined;
      };
      return directory;
    });
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + clockStep);
    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId: 'live-owner-after-clock-step', workingDir: cwd, model: 'm',
    });
    try {
      await swept;
      expect(readFileSync(path.join(ownerHome, 'models.json'), 'utf8')).toBe('{}\n');
    } finally {
      clock.mockRestore();
      await handle.close();
    }
  });

  it('preserves markerless legacy homes after the background sweep completes', async () => {
    const legacyHome = path.join(agentHome, 'run-tmp', '0123456789abcdef');
    mkdirSync(legacyHome, { recursive: true });
    writeFileSync(path.join(legacyHome, 'models.json'), '{}\n');
    const { promises: fs } = await import('node:fs');
    const originalOpendir = fs.opendir.bind(fs);
    let sweepFinished!: () => void;
    const swept = new Promise<void>((resolve) => { sweepFinished = resolve; });
    vi.spyOn(fs, 'opendir').mockImplementation(async (...args) => {
      const directory = await originalOpendir(...args);
      if (path.resolve(String(args[0])) !== path.resolve(agentHome, 'run-tmp')) return directory;
      const iterate = directory[Symbol.asyncIterator].bind(directory);
      directory[Symbol.asyncIterator] = async function* () {
        try { yield* iterate(); } finally { sweepFinished(); }
        return undefined;
      };
      return directory;
    });
    const handle = await new PiAgent(buildDeps()).startSession({
      sessionId: 'legacy-preserve-pre-spawn', workingDir: cwd, model: 'm',
    });
    try {
      await swept;
      expect(readFileSync(path.join(legacyHome, 'models.json'), 'utf8')).toBe('{}\n');
    } finally {
      await handle.close();
    }
  });

  it("reclaims failed cleanup without deleting same-process or other-live-process sessions", async () => {
    const { promises: fs } = await import("node:fs");
    const agent = new PiAgent(buildDeps());
    const orphaned = await agent.startSession({
      sessionId: "orphaned",
      workingDir: cwd,
      model: "m",
    });
    const active = await agent.startSession({
      sessionId: "active",
      workingDir: cwd,
      model: "m",
    });
    const orphanedHome = knobs.spawnedEnvs.find(
      (env) => env.CINDY_PI_SESSION_ID === "orphaned",
    )!.PI_CODING_AGENT_DIR!;
    const activeHome = knobs.spawnedEnvs.find(
      (env) => env.CINDY_PI_SESSION_ID === "active",
    )!.PI_CODING_AGENT_DIR!;
    const liveOwnerHome = path.join(agentHome, "run-tmp", "live-owner-home");
    const originalRm = fs.rm.bind(fs);
    let orphanRemovalFailures = 3;
    const rmSpy = vi
      .spyOn(fs, "rm")
      .mockImplementation(async (target, options) => {
        if (
          path.resolve(String(target)) === path.resolve(orphanedHome) &&
          orphanRemovalFailures > 0
        ) {
          orphanRemovalFailures -= 1;
          throw Object.assign(new Error("transient config-home lock"), {
            code: "EPERM",
          });
        }
        return originalRm(target, options);
      });
    try {
      await orphaned.close();
      await waitFor(() => orphanRemovalFailures === 0);
      expect(existsSync(orphanedHome)).toBe(true);
      expect(existsSync(path.join(activeHome, "models.json"))).toBe(true);

      const deadOwnerHome = path.join(agentHome, "run-tmp", "dead-owner-home");
      mkdirSync(deadOwnerHome, { recursive: true });
      writeFileSync(
        path.join(deadOwnerHome, ".cindy-owner.json"),
        `${JSON.stringify({
          version: 1,
          ownerPid: 2_147_483_647,
          createdAt: 1,
          directoryName: path.basename(deadOwnerHome),
        })}\n`,
      );
      expect(process.ppid).toBeGreaterThan(0);
      mkdirSync(liveOwnerHome, { recursive: true });
      writeFileSync(
        path.join(liveOwnerHome, ".cindy-owner.json"),
        `${JSON.stringify({
          version: 1,
          ownerPid: process.ppid,
          createdAt: 1,
          directoryName: path.basename(liveOwnerHome),
        })}\n`,
      );
      const next = await agent.startSession({
        sessionId: "next",
        workingDir: cwd,
        model: "m",
      });
      try {
        await waitFor(() => !existsSync(orphanedHome) && !existsSync(deadOwnerHome));
        expect(existsSync(path.join(activeHome, "models.json"))).toBe(true);
        expect(existsSync(liveOwnerHome)).toBe(true);
      } finally {
        await next.close();
      }
    } finally {
      rmSpy.mockRestore();
      await active.close();
      await originalRm(orphanedHome, { recursive: true, force: true });
      await originalRm(liveOwnerHome, { recursive: true, force: true });
    }
  });
});

/** 轮询等待条件成立（onExit 等同步回调里的 configHome cleanup 仍是 fire-and-forget）。 */
async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

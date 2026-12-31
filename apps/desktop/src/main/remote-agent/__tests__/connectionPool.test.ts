import { CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT, REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Session, type AgentEvent, type AgentSessionHandle, type BackgroundTaskSnapshot, type StartSessionOptions } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  isRemoteRunLimitError,
  RemoteConnectionPool,
  type PooledRemoteConnection,
} from '../controller/connectionPool';
import { BackgroundWakeDeferral, canStartBackgroundWake } from '../controller/backgroundJobWakeup';
import { hostRewritesResumeId, startRemoteAgentSession, type StartRemoteAgentDeps } from '../controller/startRemote';
import { ExecServerRelay } from '../controller/execServerRelay';
import { RemoteAgentRunClient } from '../controller/runClient';
import { decideProviderGroupFailure, providerGroupFailureSignals, ProviderGroupUsageLimitError } from '../../provider-group/failurePolicy';
import { holdsContextRecoveryBroadcast, isContextOverflowErrorData } from '../../maker-ipc/contextOverflowRollover';
import { classifyNetworkRecoveryReason } from '../../maker-ipc/networkRecoveryAutoResume';
import { RemoteExecutor } from '../executor/executor';
import { newRecoveryArchiveRunId } from '../archiveIdentity';
import { LEGACY_WORKSPACE_SEGMENTS, NAMED_WORKSPACE_LEVELS } from '../workspaceNames';
import { createRemoteAgentHost, type HostedStartInput } from '../host/runHost';
import type { RemoteAgentLimits } from '../../../shared/remoteAgentLimits';
import { GoalController } from '../../goal-host/controller';
import type { GoalState } from '../../goal-host/types';

interface FakeMember extends PooledRemoteConnection {
  name: string;
  occupied: boolean;
  idle: boolean;
  activity: number;
  released: number;
}

function member(name: string, activity: number, idle = true): FakeMember {
  const item: FakeMember = {
    name,
    occupied: true,
    idle,
    activity,
    released: 0,
    occupiesSlot: () => item.occupied,
    isIdle: () => item.idle,
    lastActivityAt: () => item.activity,
    release: async () => {
      if (!item.occupied || !item.idle) return false;
      item.occupied = false;
      item.released += 1;
      return true;
    },
  };
  return item;
}

const MINUTE = 60_000;

function poolWith(minutes: number, now: number) {
  let idleMinutes = minutes;
  const pool = new RemoteConnectionPool({ idleMinutes: () => idleMinutes, now: () => now, checkMs: 3_600_000 });
  return { pool, setMinutes: (value: number) => { idleMinutes = value; } };
}

describe('remote connection pool', () => {
  const now = 100 * MINUTE;

  it('recognizes capacity rejections from new and old hosts, but not staged-data pressure', () => {
    expect(isRemoteRunLimitError(new Error('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] remote task limit for this device reached'))).toBe(true);
    expect(isRemoteRunLimitError(new Error('[REMOTE_AGENT_BUSY] [TOTAL_LIMIT] remote task limit for the provider computer reached'))).toBe(true);
    expect(isRemoteRunLimitError(new Error('[REMOTE_AGENT_BUSY] too many tasks are running from this computer'))).toBe(true);
    expect(isRemoteRunLimitError(new Error('[REMOTE_AGENT_BUSY] too much staged data'))).toBe(false);
    expect(isRemoteRunLimitError(new Error('[REMOTE_AGENT_UNAVAILABLE] [DEVICE_LIMIT]'))).toBe(false);
  });

  it('does not release below the watermark, however long a connection has been idle', async () => {
    const { pool } = poolWith(10, now);
    pool.noteMaxRuns(10);
    const members = Array.from({ length: 7 }, (_, index) => member(`m${index}`, now - 1_000 * MINUTE));
    members.forEach((item) => pool.add(item));
    await pool.trim();
    expect(members.map((item) => item.released)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it('at the watermark releases eligible connections oldest first until below it', async () => {
    const { pool } = poolWith(10, now);
    pool.noteMaxRuns(10);
    const fresh = Array.from({ length: 6 }, (_, index) => member(`fresh${index}`, now - MINUTE));
    const old = member('old', now - 30 * MINUTE);
    const older = member('older', now - 60 * MINUTE);
    const busy = member('busy', now - 90 * MINUTE, false);
    [...fresh, old, older, busy].forEach((item) => pool.add(item));
    expect(pool.occupied()).toBe(9);
    await pool.trim();
    expect([older.released, old.released, busy.released]).toEqual([1, 1, 0]);
    expect(fresh.every((item) => item.released === 0)).toBe(true);
    expect(pool.occupied()).toBe(7);
  });

  it('at the watermark without eligible connections releases nothing', async () => {
    const { pool } = poolWith(10, now);
    pool.noteMaxRuns(5);
    const members = [
      member('busy', now - 60 * MINUTE, false),
      member('recent1', now - 9 * MINUTE),
      member('recent2', now - MINUTE),
      member('recent3', now),
    ];
    members.forEach((item) => pool.add(item));
    await pool.trim();
    expect(members.map((item) => item.released)).toEqual([0, 0, 0, 0]);
  });

  it.each([
    [1, null],
    [2, null],
    [4, null],
    [5, 4],
    [16, 13],
  ])('maxRuns %i has watermark %s; small limits never release early', async (maxRuns, watermark) => {
    const { pool } = poolWith(10, now);
    pool.noteMaxRuns(maxRuns);
    expect(pool.watermark()).toBe(watermark);
    const members = Array.from({ length: maxRuns }, (_, index) => member(`m${index}`, now - (100 + index) * MINUTE));
    members.forEach((item) => pool.add(item));
    await pool.trim();
    const released = members.reduce((sum, item) => sum + item.released, 0);
    expect(released).toBe(watermark === null ? 0 : maxRuns - watermark + 1);
  });

  it('when full makes room for exactly one before opening, and only with an eligible connection', async () => {
    const { pool } = poolWith(10, now);
    pool.noteMaxRuns(2);
    const a = member('a', now - 20 * MINUTE);
    const b = member('b', now - 30 * MINUTE);
    const self = member('self', now, false);
    [a, b, self].forEach((item) => pool.add(item));
    await pool.beforeOpen(self);
    expect([a.released, b.released, self.released]).toEqual([0, 1, 0]);
    a.activity = now - MINUTE;
    const c = member('c', now - 5 * MINUTE);
    pool.add(c);
    await pool.beforeOpen(self);
    expect([a.released, c.released]).toEqual([0, 0]);
  });

  it('uses the latest caps value for the per-device limit', async () => {
    const { pool } = poolWith(10, now);
    const a = member('a', now - 20 * MINUTE);
    const self = member('self', now, false);
    [a, self].forEach((item) => pool.add(item));
    pool.noteMaxRuns(4);
    await pool.beforeOpen(self);
    expect(a.released).toBe(0);
    pool.noteMaxRuns(1);
    await pool.beforeOpen(self);
    expect(a.released).toBe(1);
  });

  it.each([0, 120, undefined, 'offline'] as const)('refreshes the provider policy before releasing when it becomes %s', async policy => {
    let offline = policy === 'offline';
    let minutes: number | undefined = typeof policy === 'number' ? policy : undefined;
    const pool = new RemoteConnectionPool({
      now: () => now, checkMs: 3_600_000,
      readCaps: async () => {
        if (offline) throw new Error('DEVICE_OFFLINE');
        return { maxRuns: 5, idleReclaimMinutes: minutes };
      },
    });
    pool.noteMaxRuns(5);
    pool.noteIdleReclaimMinutes(1);
    const members = Array.from({ length: 4 }, (_, index) => member(`m${index}`, now - 10 * MINUTE));
    const remove = members.map(item => pool.add(item));
    try {
      await pool.trim();
      expect(members.every(item => item.released === 0)).toBe(true);
      offline = false;
      minutes = 1;
      await pool.trim();
      expect(members.reduce((sum, item) => sum + item.released, 0)).toBe(1);
    } finally { remove.forEach(unregister => unregister()); }
  });

  it('after a capacity rejection releases one eligible connection, none when nothing qualifies', async () => {
    const { pool } = poolWith(10, now);
    pool.noteMaxRuns(16);
    const self = member('self', now, false);
    const a = member('a', now - 20 * MINUTE);
    const b = member('b', now - 40 * MINUTE);
    [self, a, b].forEach((item) => pool.add(item));
    expect(await pool.releaseForRetry(self)).toBe(true);
    expect([a.released, b.released]).toEqual([0, 1]);
    a.idle = false;
    expect(await pool.releaseForRetry(self)).toBe(false);
  });

  it('with 0 minutes never releases on any path', async () => {
    const { pool } = poolWith(0, now);
    pool.noteMaxRuns(5);
    const self = member('self', now, false);
    const members = Array.from({ length: 5 }, (_, index) => member(`m${index}`, now - 1_000 * MINUTE));
    [self, ...members].forEach((item) => pool.add(item));
    await pool.trim();
    await pool.beforeOpen(self);
    expect(await pool.releaseForRetry(self)).toBe(false);
    expect(members.every((item) => item.released === 0)).toBe(true);
  });

  it('only counts the idle threshold that is set when deciding', async () => {
    const { pool, setMinutes } = poolWith(30, now);
    pool.noteMaxRuns(1);
    const self = member('self', now, false);
    const a = member('a', now - 20 * MINUTE);
    [self, a].forEach((item) => pool.add(item));
    expect(await pool.releaseForRetry(self)).toBe(false);
    setMinutes(15);
    expect(await pool.releaseForRetry(self)).toBe(true);
  });

  it('keeps counting a connection whose close did not get through until a retried close succeeds or the provider reclaims it', async () => {
    vi.useFakeTimers();
    try {
      const pool = new RemoteConnectionPool({ idleMinutes: () => 10, now: () => now, checkMs: 60 * MINUTE, closeRetryMs: 2_000, closeHoldMs: 3 * MINUTE });
      pool.noteMaxRuns(2);
      const stuck = member('stuck', now - 60 * MINUTE);
      stuck.occupied = false;
      const other = member('other', now - 30 * MINUTE);
      const self = member('self', now, false);
      [stuck, other, self].forEach((item) => pool.add(item));
      let retries = 0;
      let reachable = false;
      const retryClose = async () => {
        retries += 1;
        if (!reachable) throw new Error('link down');
      };
      pool.holdAfterFailedClose(stuck, retryClose);
      await pool.beforeOpen(self);
      expect(other.released).toBe(1);
      expect(pool.occupied(self)).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(retries).toBe(1);
      expect(pool.occupied(self)).toBe(1);
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      expect(pool.occupied(self)).toBe(0);
      reachable = true;
      pool.holdAfterFailedClose(stuck, retryClose);
      expect(pool.occupied(self)).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(retries).toBe(2);
      expect(pool.occupied(self)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a held old run counted after its task leaves the pool, until the provider reclaims it', async () => {
    vi.useFakeTimers();
    try {
      const pool = new RemoteConnectionPool({ idleMinutes: () => 10, now: () => now, checkMs: 60 * MINUTE, closeRetryMs: 2_000, closeHoldMs: 3 * MINUTE });
      const stuck = member('stuck', now - 60 * MINUTE);
      stuck.occupied = false;
      const leave = pool.add(stuck);
      pool.holdAfterFailedClose(stuck, async () => { throw new Error('link down'); });
      leave();
      expect(pool.occupied()).toBe(1);
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      expect(pool.occupied()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checks the watermark periodically while connections are registered', async () => {
    vi.useFakeTimers();
    try {
      let clock = now;
      const pool = new RemoteConnectionPool({ idleMinutes: () => 10, now: () => clock, checkMs: MINUTE });
      pool.noteMaxRuns(5);
      const members = Array.from({ length: 4 }, (_, index) => member(`m${index}`, now - index * MINUTE));
      const leave = members.map((item) => pool.add(item));
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(members.every((item) => item.released === 0)).toBe(true);
      clock = now + 12 * MINUTE;
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(members.reduce((sum, item) => sum + item.released, 0)).toBe(1);
      expect(members[3].released).toBe(1);
      leave.forEach((fn) => fn());
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('resume ids the provider would rewrite', () => {
  const mac = { workingDir: '/Users/alice/work/app', homeDir: '/Users/alice', extraDirs: ['/Volumes/data/ref'], writableDirs: [] };
  const win = { workingDir: 'C:\\Users\\alice\\work\\app', homeDir: 'C:\\Users\\alice', extraDirs: [], writableDirs: [] };
  it.each([
    ['session uuid', 'f3b1c7de-0c2a-4c5e-9e7a-1a2b3c4d5e6f', mac, false],
    ['Pi file under another Mac user', '/Users/bob/Library/Application Support/Cindy/pi/sessions/s.jsonl', mac, true],
    ['Pi file under this home', '/Users/alice/Library/pi/s.jsonl', mac, true],
    ['Pi file under an extra folder', '/Volumes/data/ref/s.jsonl', mac, true],
    ['Pi file on a Linux provider', '/home/bob/.local/share/cindy/pi/s.jsonl', mac, false],
    ['Pi file on a Windows provider', 'C:\\Users\\bob\\AppData\\Roaming\\Cindy\\pi\\s.jsonl', mac, false],
    ['Pi file under another Windows user', 'C:\\Users\\bob\\AppData\\Roaming\\Cindy\\pi\\s.jsonl', win, true],
    ['Pi file on a Mac provider for a Windows task', '/Users/bob/Library/pi/s.jsonl', win, false],
  ] as const)('%s', (_label, id, workspace, rewritten) => {
    expect(hostRewritesResumeId(id, workspace)).toBe(rewritten);
  });
});

const RG = path.resolve(__dirname, '../../../../../ripgrep-bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'rg.exe' : 'rg');
const CONTROLLER = 'controller-device-1';

let root: string;
let project: string;
let hostRoot: string;

function queue() {
  const items: AgentEvent[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  return {
    push(event: AgentEvent) {
      items.push(event);
      wake?.();
      wake = null;
    },
    end() {
      ended = true;
      wake?.();
      wake = null;
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) {
          yield items.shift()!;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
  };
}

interface Scenario {
  started: HostedStartInput[];
  calls: Array<{ method: string; args: unknown[] }>;
  closes: number;
  failResume: 'callback' | 'silent' | null;
  backgroundTasks: BackgroundTaskSnapshot[];
  pendingWake: number;
  releaseHold: (() => void) | null;
  failSetExtraDirs: number;
}

let scenario: Scenario;
let nextNative = 0;
let catTarget = '';
let nextNativeId: string | null = null;

async function connectStartupTools(tunnel: { url: string; token: string }): Promise<void> {
  for (const [id, method] of [[1, 'initialize'], [2, 'tools/list']] as const) {
    const response = await fetch(`${tunnel.url}/mcp/cindy_exec`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }),
    });
    await response.arrayBuffer();
    if (response.status !== 200) throw new Error(`cindy_exec ${method} failed with ${response.status}`);
  }
}

function fakeAgent(input: HostedStartInput): AgentSessionHandle {
  scenario.started.push(input);
  const events = queue();
  let running = false;
  const resume = input.options.resumeSessionId;
  let id = resume ?? `native-${(nextNative += 1)}`;
  if (nextNativeId) {
    id = nextNativeId;
    nextNativeId = null;
  }
  let model = input.options.model;
  let planMode = input.options.planMode === true;
  let effort = input.options.effort;
  const failResume = resume ? scenario.failResume : null;
  if (failResume) {
    id = `native-${(nextNative += 1)}`;
    if (failResume === 'callback') void input.onInvalidResumeSession?.(resume!);
  }
  const auth = { authorization: `Bearer ${input.tunnel.token}` };
  const tool = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(`${input.tunnel.url}/mcp/cindy_exec`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await response.json() as { result: { content: Array<{ text: string }> } };
    return body.result.content.map((item) => item.text).join('');
  };
  const record = (method: string, args: unknown[]) => scenario.calls.push({ method, args });
  const say = (text: string) => events.push({ type: 'text', data: { text, isFinal: true }, source: input.kind });
  return {
    get id() {
      return id;
    },
    agentKind: input.kind,
    get model() {
      return model;
    },
    async send(message) {
      record('send', [message]);
      const text = typeof message.content === 'string' ? message.content : '';
      running = true;
      if (text === 'hold') {
        await new Promise<void>((resolve) => {
          scenario.releaseHold = resolve;
        });
      } else if (text === 'bg') {
        fs.rmSync(path.join(project, 'bg.ready'), { force: true });
        fs.writeFileSync(path.join(project, 'bg.cjs'), `
          const fs = require('node:fs');
          fs.writeFileSync('bg.ready', '');
          const timer = setInterval(() => {
            if (!fs.existsSync('bg.go')) return;
            clearInterval(timer);
            console.log('bg-finished');
          }, 10);
        `);
        say(await tool('Bash', { command: 'node bg.cjs', run_in_background: true }));
      } else if (text.startsWith('read ')) {
        say(await tool('BashOutput', { bash_id: text.slice(5) }));
      } else if (text === 'cat') {
        say(await tool('Read', { file_path: catTarget }));
      } else if (text === 'whoami') {
        say(`${id} ${model} ${effort ?? ''} plan:${planMode}`);
      } else {
        say(`ok:${text}`);
      }
      running = false;
      events.push({ type: 'done', data: {}, source: input.kind });
    },
    async steer() {},
    async abort() {
      record('abort', []);
    },
    async close() {
      events.end();
    },
    events: () => events,
    getUsageSnapshot: () => ({ tokenUsage: scenario.calls.length ? 7 : 0, contextTokens: scenario.calls.length ? 5 : 0, contextWindow: 100, costUsd: 0 }),
    setInteractionResolver() {},
    isTurnRunning: () => running,
    getPlanMode: () => planMode,
    getEffort: () => effort ?? null,
    listBackgroundTasks: () => scenario.backgroundTasks,
    countPendingWakeContinuations: () => scenario.pendingWake,
    async setPermissionMode(mode) {
      record('setPermissionMode', [mode]);
    },
    async setModel(next, opts) {
      record('setModel', [next, opts]);
      model = next;
      if (opts?.effort) effort = opts.effort;
    },
    async setEffort(next) {
      record('setEffort', [next]);
      effort = next;
    },
    async setPlanMode(enabled) {
      record('setPlanMode', [enabled]);
      planMode = enabled;
    },
    async setExtraDirs(dirs, libraryRoot) {
      record('setExtraDirs', [dirs, libraryRoot]);
      if (scenario.failSetExtraDirs > 0) {
        scenario.failSetExtraDirs -= 1;
        throw new Error('extra dirs rejected');
      }
    },
    async requiresModelSwitchRebuild() {
      record('requiresModelSwitchRebuild', []);
      return true;
    },
    async commitRewindFiles(userUuid, priorAssistantUuid) {
      record('commitRewindFiles', [userUuid, priorAssistantUuid]);
      return { ok: true } as never;
    },
  } as AgentSessionHandle;
}

let limits: RemoteAgentLimits;
let host: ReturnType<typeof createRemoteAgentHost>;
let intercept: ((request: Record<string, unknown>) => unknown) | null;
let opens: number;

function createHost(extra: Partial<Parameters<typeof createRemoteAgentHost>[0]> = {}) {
  return createRemoteAgentHost({
    readLimits: () => limits,
    checkHostedReserve: async () => 'ok',
    isAgentAvailable: () => true,
    startHosted: async (input) => fakeAgent(input),
    isControllerAuthorized: () => true,
    captureOwner: () => 'owner',
    isOwnerCurrent: () => true,
    runsRoot: hostRoot,
    ...extra,
  });
}

function deps(pool?: RemoteConnectionPool, controllerId = CONTROLLER): StartRemoteAgentDeps {
  return {
    invoke: async (args) => {
      const request = JSON.parse(JSON.stringify(args[0])) as Record<string, unknown>;
      if (request.op === 'open') opens += 1;
      if (request.op === 'close') scenario.closes += 1;
      if (intercept) {
        const replaced = intercept(request);
        if (replaced !== undefined) return replaced;
      }
      const result = await host.handle(controllerId, request);
      return JSON.parse(JSON.stringify(result ?? null));
    },
    rgPath: RG,
    prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
    collectProjectFiles: async () => [],
    isGitRepo: async () => false,
    newId: randomUUID,
    ...(pool ? { pool } : {}),
  };
}

const TINY_MINUTES = 1 / 60_000;
let idleMinutes: number;

function newPool(): RemoteConnectionPool {
  return new RemoteConnectionPool({ idleMinutes: () => idleMinutes, checkMs: 3_600_000 });
}

const opened: AgentSessionHandle[] = [];

async function start(pool: RemoteConnectionPool | undefined, extra: Partial<StartSessionOptions> = {}): Promise<AgentSessionHandle> {
  const handle = await startRemoteAgentSession('claude-code', {
    sessionId: randomUUID(), workingDir: project, model: 'm1', ...extra,
  } as StartSessionOptions, deps(pool));
  opened.push(handle);
  return handle;
}

function watch(handle: AgentSessionHandle) {
  const seen: AgentEvent[] = [];
  const waiters: Array<{ test: (event: AgentEvent) => boolean; resolve: (event: AgentEvent) => void }> = [];
  void (async () => {
    for await (const event of handle.events()) {
      seen.push(event);
      for (const waiter of [...waiters]) {
        if (waiter.test(event)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(event);
        }
      }
    }
  })();
  return {
    seen,
    until: (test: (event: AgentEvent) => boolean) => new Promise<AgentEvent>((resolve) => {
      const found = seen.find(test);
      if (found) resolve(found);
      else waiters.push({ test, resolve });
    }),
  };
}

const textOf = (event: AgentEvent) => (event.data as { text?: string }).text ?? '';

async function ask(handle: AgentSessionHandle, watcher: ReturnType<typeof watch>, content: string): Promise<string> {
  const doneBefore = watcher.seen.filter((event) => event.type === 'done').length;
  await handle.send({ type: 'user', content });
  await watcher.until(() => watcher.seen.filter((event) => event.type === 'done').length > doneBefore);
  const texts = watcher.seen.filter((event) => event.type === 'text');
  return textOf(texts[texts.length - 1]);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForBackgroundReady(): Promise<void> {
  await vi.waitFor(() => expect(fs.existsSync(path.join(project, 'bg.ready'))).toBe(true), { timeout: 5_000, interval: 20 });
}

async function finishBackground(handle: AgentSessionHandle, events: ReturnType<typeof watch>, id: string): Promise<void> {
  fs.writeFileSync(path.join(project, 'bg.go'), '');
  let output = '';
  await vi.waitFor(async () => {
    const latest = await ask(handle, events, `read ${id}`);
    output += /<output>\n([\s\S]*?)\n<\/output>/.exec(latest)?.[1] ?? '';
    expect(latest).toContain('<status>completed</status>');
    expect(latest).toContain('<exit_code>0</exit_code>');
    expect(output).toContain('bg-finished');
  }, { timeout: 5_000, interval: 20 });
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-ra-pool-')));
  project = path.join(root, 'project');
  hostRoot = path.join(root, 'host');
  fs.mkdirSync(project);
  scenario = { started: [], calls: [], closes: 0, failResume: null, backgroundTasks: [], pendingWake: 0, releaseHold: null, failSetExtraDirs: 0 };
  limits = { perDevice: 1, total: 64 };
  intercept = null;
  opens = 0;
  idleMinutes = TINY_MINUTES;
  host = createHost();
});

afterEach(async () => {
  scenario.releaseHold?.();
  await Promise.allSettled(opened.splice(0).map((handle) => handle.close({ reason: 'navigation' })));
  await host.abortAll();
  await host.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('remote connection pool with a real host', () => {
  it.each(['ACCESS_REVOKED', 'REMOTE_DISABLED'])('requires manual retry when a shared poll ends with %s', async code => {
    const message = '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now';
    let refused = false;
    intercept = request => request.op !== 'poll' ? undefined : host.handle(CONTROLLER, request).then(result => {
      if (refused) throw Object.assign(new Error(message), { code });
      return result;
    });
    const handle = await startRemoteAgentSession('claude-code', {
      sessionId: randomUUID(), workingDir: project, model: 'm1',
    }, { ...deps(), remoteRunRecovery: true });
    opened.push(handle);
    const watcher = watch(handle);
    const sending = handle.send({ type: 'user', content: 'hold' });
    await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
    refused = true;
    await host.abortAll();
    await sending;
    const failure = await watcher.until(event => event.type === 'error');
    expect(failure.data).toMatchObject({
      message, isTerminal: true, remoteCloseReason: 'read-failed', reason: REMOTE_RUN_MANUAL_RECOVERY_REASON,
    });
    expect(classifyNetworkRecoveryReason(failure.data as { message: string; reason: string })).toBeNull();
    expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(1);
  });

  it.each([
    {
      code: 'REMOTE_AGENT_SHARE_UNAVAILABLE',
      message: '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now',
      terminalReason: REMOTE_RUN_MANUAL_RECOVERY_REASON,
      recovery: null,
    },
    {
      code: 'DEVICE_OFFLINE',
      message: '[REMOTE_AGENT_UNAVAILABLE] target device offline',
      terminalReason: 'remote_agent_lost',
      recovery: 'remote-device',
    },
  ])('requires manual retry after a prolonged outage only for $code', async ({ code, message, terminalReason, recovery }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    let unavailable = false;
    intercept = request => {
      if (request.op !== 'poll' || !unavailable) return undefined;
      throw Object.assign(new Error(message), { code });
    };
    try {
      const handle = await startRemoteAgentSession('claude-code', {
        sessionId: randomUUID(), workingDir: project, model: 'm1',
      }, { ...deps(), remoteRunRecovery: true });
      opened.push(handle);
      const watcher = watch(handle);
      const sending = handle.send({ type: 'user', content: 'hold' }).catch(() => undefined);
      await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
      unavailable = true;
      await vi.advanceTimersByTimeAsync(200_000);
      const failure = await watcher.until(event => event.type === 'error');
      expect(failure.data).toMatchObject({
        message, isTerminal: true, remoteCloseReason: 'unreachable', reason: terminalReason,
      });
      expect(classifyNetworkRecoveryReason(failure.data as { message: string; reason: string })).toBe(recovery);
      unavailable = false;
      await vi.advanceTimersByTimeAsync(200_000);
      expect(watcher.seen.filter(event => event.type === 'error')).toHaveLength(1);
      expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(1);
      expect(opens).toBe(1);
      scenario.releaseHold?.();
      await sending;
    } finally {
      unavailable = false;
      intercept = null;
      vi.useRealTimers();
    }
  });

  it.each(['eof', 'closed', 'detached', 'ended', 'superseded'] as const)(
    'preserves %s closing an unfinished turn without replaying the send', async close => {
      let interrupt = false;
      let closedRunId = '';
      const reason = close === 'eof' ? 'ended' : close;
      intercept = request => request.op !== 'poll' ? undefined : host.handle(CONTROLLER, request).then(result => {
        if (!interrupt) return result;
        interrupt = false;
        return { runs: (request.runs as Array<{ runId: string; cursor: number }>).map(run => {
          closedRunId = run.runId;
          const items = [
            { t: 'state', state: { turnRunning: false, preparing: false } },
            { t: 'event', event: { type: 'done', source: 'claude-code', turnScope: 'background', data: {} } },
            ...(close === 'eof' ? [] : [{ t: 'closed', reason, error: { code: 'AGENT_ERROR', message: 'provider stream ended early' } }]),
          ];
          const data = Buffer.from(items.map(item => JSON.stringify(item)).join('\n') + '\n');
          return { ...run, cursor: run.cursor + data.length, data: data.toString('base64'), done: true };
        }) };
      });
      const handle = await start(undefined);
      const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
      const session = new Session({ id: 'premature-close', agentKind: 'claude-code', workDir: project,
        handle, capabilities: {} as never, logger, turnStallMs: 0 });
      const seen: AgentEvent[] = [];
      session.onEvent(event => seen.push(event));
      try {
        const sending = session.send('hold').catch(() => undefined);
        await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
        interrupt = true;
        await host.abortAll();
        await sending;
        if (close === 'superseded') {
          await vi.waitFor(() => expect(seen.some(event => event.type === 'done'
            && (event.data as { status?: string })?.status === 'cancelled')).toBe(true));
          expect(seen.filter(event => event.type === 'error')).toEqual([]);
          const terminals = seen.filter(event => event.type === 'done' && event.turnScope !== 'background');
          expect(terminals).toHaveLength(1);
          expect(terminals[0].data).toMatchObject({ status: 'cancelled', reason,
            remoteCloseReason: reason, remoteRunId: closedRunId });
        } else {
          await vi.waitFor(() => expect(seen.some(event => event.type === 'error')).toBe(true));
          const errors = seen.filter(event => event.type === 'error');
          expect(errors).toHaveLength(1);
          expect(errors[0].data).toMatchObject({
            reason: 'remote_agent_closed', isTerminal: true,
            remoteCloseReason: reason, remoteRunId: closedRunId,
            message: close === 'eof' ? expect.stringContaining('(ended)') : 'provider stream ended early',
          });
        }
        expect(session.isTurnRunning()).toBe(false);
        await expect(handle.send({ type: 'user', content: 'must not reconnect' })).rejects.toThrow();
        expect(opens).toBe(1);
        expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(1);
      } finally {
        scenario.releaseHold?.();
        await session.close();
      }
    },
  );

  it.each([false, true])('retains Stop intent across a late busy snapshot, next turn: %s', async nextTurn => {
    let interrupt = false;
    intercept = request => request.op !== 'poll' ? undefined : host.handle(CONTROLLER, request).then(result => {
      if (!interrupt) return result;
      interrupt = false;
      const data = Buffer.from([
        { t: 'state', state: { turnRunning: true } },
        { t: 'closed', reason: 'ended' },
      ].map(item => JSON.stringify(item)).join('\n') + '\n');
      return { runs: (request.runs as Array<{ runId: string; cursor: number }>).map(run => ({
        ...run, cursor: run.cursor + data.length, data: data.toString('base64'), done: true,
      })) };
    });
    const handle = await start(undefined);
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({ id: 'stop-late-busy', agentKind: 'claude-code', workDir: project,
      handle, capabilities: {} as never, logger, turnStallMs: 0 });
    const seen: AgentEvent[] = [];
    session.onEvent(event => seen.push(event));
    try {
      let sending = session.send('hold').catch(() => undefined);
      await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
      await session.abort();
      if (nextTurn) {
        scenario.releaseHold?.();
        await sending;
        await vi.waitFor(() => expect(seen.some(event => event.type === 'done')).toBe(true));
        scenario.releaseHold = null;
        sending = session.send('hold').catch(() => undefined);
        await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
      }
      interrupt = true;
      await host.abortAll();
      await sending;
      await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
      const errors = seen.filter(event => event.type === 'error');
      expect(errors).toHaveLength(nextTurn ? 1 : 0);
      if (nextTurn) expect(errors[0].data).toMatchObject({ reason: 'remote_agent_closed', remoteCloseReason: 'ended' });
      else expect(seen.filter(event => event.type === 'done')).toEqual([expect.objectContaining({ data: expect.objectContaining({ status: 'cancelled' }) })]);
      expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(nextTurn ? 2 : 1);
      expect(opens).toBe(1);
    } finally {
      scenario.releaseHold?.();
      await session.close();
    }
  });

  it('seals only the generation confirmed by the provider and ignores replay after reopen', async () => {
    const sessionId = randomUUID();
    const first = await start(undefined, { sessionId });
    const target = { op: 'worker-archive', sessionId };
    const { runId } = await host.handle(CONTROLLER, target) as { runId: string };
    expect(first.guardRemoteRunForArchive?.(runId, 'check')).toBe(true);
    const stop = { ...target, runId };
    await expect(host.handle(CONTROLLER, stop)).resolves.toEqual({ sessionId, runId, runtimeClosed: true });
    expect(first.guardRemoteRunForArchive?.(runId, 'seal')).toBe(true);
    await first.close();
    const second = await start(undefined, { sessionId });
    expect(second.guardRemoteRunForArchive?.(runId, 'seal')).toBe(false);
    await expect(host.handle(CONTROLLER, stop)).rejects.toThrow(/cannot be confirmed/);
    const latest = await host.handle(CONTROLLER, target) as { runId: string };
    expect(latest.runId).not.toBe(runId);
    expect(second.guardRemoteRunForArchive?.(latest.runId, 'check')).toBe(true);
  });

  it('seals a released proxy with a recovery receipt after the provider process restarts', async () => {
    const sessionId = randomUUID();
    const handle = await start(undefined, { sessionId });
    const probe = { op: 'worker-archive', sessionId };
    const old = await host.handle(CONTROLLER, probe) as { runId: string };
    expect(handle.guardRemoteRunForArchive?.(newRecoveryArchiveRunId(), 'check')).toBe(false);
    expect(handle.guardRemoteRunForArchive?.(old.runId, 'check')).toBe(true);
    await host.abortAll('app-quit');
    await host.dispose();
    host = createHost({ archiveStartupId: randomUUID() });
    const recovery = await host.handle(CONTROLLER, probe) as { runId: string };
    expect(recovery.runId).not.toBe(old.runId);
    expect(handle.guardRemoteRunForArchive?.(recovery.runId, 'seal')).toBe(false);
    await vi.waitFor(() => expect(handle.guardRemoteRunForArchive?.(recovery.runId, 'check')).toBe(true));
    await expect(host.handle(CONTROLLER, { ...probe, runId: recovery.runId }))
      .resolves.toEqual({ sessionId, runId: recovery.runId, runtimeClosed: true });
    expect(handle.guardRemoteRunForArchive?.(recovery.runId, 'seal')).toBe(true);
    await handle.close();
    const next = await start(undefined, { sessionId });
    expect(next.guardRemoteRunForArchive?.(recovery.runId, 'check')).toBe(false);
    await expect(host.handle(CONTROLLER, { ...probe, runId: recovery.runId })).rejects.toThrow(/cannot be confirmed/);
  });

  it('offline Stop retires the Session so a new message can resume after recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const transport = { ...deps(), codexPath: () => path.join(root, 'unused-codex') };
    const invoke = transport.invoke;
    let offline = false;
    const unavailable = () => Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] target device offline'), { code: 'DEVICE_OFFLINE' });
    transport.invoke = async args => {
      if (offline) throw unavailable();
      const result = await invoke(args);
      if (offline) throw unavailable();
      return result;
    };
    let session: Session | undefined;
    let replacement: Session | undefined;
    let hostStopped: Promise<void> | undefined;
    const logger = { trace() {}, debug() {}, info() {}, warn: vi.fn(), error() {}, fatal() {}, child() { return logger; } };
    try {
      const handle = await startRemoteAgentSession('codex', {
        sessionId: 'stop-offline', workingDir: project, model: 'm1',
      }, transport);
      opened.push(handle);
      session = new Session({ id: 'stop-offline', agentKind: 'codex', workDir: project,
        handle, capabilities: {} as never, logger, turnStallMs: 0 });
      const seen: AgentEvent[] = [];
      session.onEvent(event => seen.push(event));
      const first = session.send('first');
      await vi.waitFor(() => expect(seen.some(e => e.type === 'done')).toBe(true));
      await first;
      const nativeId = handle.id;
      const sending = session.send('hold').catch(() => undefined);
      await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
      await vi.advanceTimersByTimeAsync(2_000);
      expect(handle.isTurnRunning?.()).toBe(true);
      offline = true;
      hostStopped = host.dispose();
      await session.abort().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
      expect(logger.warn.mock.calls.some(call => call[0] === 'abort recovery close failed')).toBe(false);
      expect(session.isTurnRunning()).toBe(false);
      expect(seen.filter(event => event.type === 'done')).toHaveLength(2);
      await sending;
      const workspaces = path.join(hostRoot, 'workspaces');
      const [controllerDirectory] = fs.readdirSync(workspaces);
      expect(controllerDirectory).toBeTruthy();
      await vi.waitFor(() => expect(fs.readdirSync(path.join(workspaces, controllerDirectory))).toEqual([]));
      await hostStopped;
      host = createHost();
      offline = false;
      const resumed = await startRemoteAgentSession('codex', {
        sessionId: 'stop-offline', workingDir: project, model: 'm1', resumeSessionId: nativeId,
      }, transport);
      opened.push(resumed);
      replacement = new Session({ id: 'stop-offline', agentKind: 'codex', workDir: project,
        handle: resumed, capabilities: {} as never, logger, turnStallMs: 0 });
      replacement.onEvent(event => seen.push(event));
      const newMessage = replacement.send('after stop');
      await vi.waitFor(() => expect(seen.some(e => e.type === 'text' && textOf(e) === 'ok:after stop')).toBe(true));
      await expect(newMessage).resolves.toMatchObject({ accepted: true });
      expect(resumed.id).toBe(nativeId);
      expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(3);
    } finally {
      offline = false;
      scenario.releaseHold?.();
      await session?.close().catch(() => undefined);
      await replacement?.close().catch(() => undefined);
      await hostStopped;
      vi.useRealTimers();
    }
  });

  it('does not recover a turn after the provider owner disconnects it', async () => {
    const handle = await start(undefined);
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({ id: 'owner-disconnected', agentKind: 'claude-code', workDir: project,
      handle, capabilities: {} as never, logger, turnStallMs: 0 });
    const seen: AgentEvent[] = [];
    session.onEvent(event => seen.push(event));
    try {
      const sending = session.send('hold').catch(() => undefined);
      await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
      await host.abortAll('navigation');
      await sending;
      await vi.waitFor(() => expect(seen.some(e => e.type === 'error')).toBe(true));
      const errors = seen.filter(e => e.type === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0].data).toMatchObject({ reason: 'user-revoked' });
      expect(decideProviderGroupFailure(providerGroupFailureSignals(errors[0].data), 'run')).toEqual({ action: 'stay', why: 'user' });
      await expect(handle.send({ type: 'user', content: 'must not reconnect' })).rejects.toThrow();
      expect(opens).toBe(1);
    } finally {
      scenario.releaseHold?.();
      await session.close();
    }
  });

  it('does not recover a run that disappears before opening succeeds', async () => {
    intercept = request => request.op === 'poll'
      ? { runs: (request.runs as Array<{ runId: string; cursor: number }>).map(run => ({ ...run, missing: true })) }
      : undefined;
    await expect(start(undefined)).rejects.toThrow('REMOTE_AGENT_EXPIRED');
    expect(opens).toBe(1);
  });

  it.each(['missing', 'aborted'] as const)('keeps idle local resources after %s and resumes the original conversation', async reason => {
    let interrupt = false;
    let injected = false;
    intercept = request => request.op !== 'poll' ? undefined : host.handle(CONTROLLER, request).then(result => {
      if (!interrupt || injected) return result;
      injected = true;
      return { runs: (request.runs as Array<{ runId: string; cursor: number }>).map(run => {
        if (reason === 'missing') return { ...run, missing: true };
        const data = Buffer.from(JSON.stringify({ t: 'closed', reason }) + '\n');
        return { ...run, cursor: run.cursor + data.length, data: data.toString('base64'), done: true };
      }) };
    });
    const handle = await start(undefined);
    const watcher = watch(handle);
    await ask(handle, watcher, 'first');
    const id = handle.id;
    const oldClose = vi.spyOn(RemoteExecutor.prototype, 'close');
    interrupt = true;
    await host.abortAll();
    await vi.waitFor(() => expect(injected).toBe(true));
    expect(watcher.seen.filter(e => e.type === 'error')).toEqual([]);
    expect(oldClose).not.toHaveBeenCalled();
    intercept = null;
    expect(await ask(handle, watcher, 'second')).toBe('ok:second');
    expect(scenario.started.at(-1)?.options.resumeSessionId).toBe(id);
    oldClose.mockRestore();
  });

  it('one controller losing its run does not interrupt the other controller sharing the host', async () => {
    const aDeps = deps();
    const invoke = aDeps.invoke;
    let loseRun = false;
    let lost = false;
    aDeps.invoke = async args => {
      const result = await invoke(args);
      const request = args[0] as { op: string; runs: Array<{ runId: string; cursor: number }> };
      if (loseRun && request.op === 'poll') {
        loseRun = false;
        lost = true;
        return { runs: request.runs.map(run => ({ ...run, missing: true })) };
      }
      return result;
    };
    const a = await startRemoteAgentSession('claude-code', {
      sessionId: randomUUID(), workingDir: project, model: 'm1',
    }, aDeps);
    const b = await startRemoteAgentSession('claude-code', {
      sessionId: randomUUID(), workingDir: project, model: 'm1',
    }, deps(undefined, 'controller-device-2'));
    opened.push(a, b);
    const wa = watch(a);
    const wb = watch(b);
    await ask(a, wa, 'a-first');
    await ask(b, wb, 'b-first');
    const nativeB = b.id;
    loseRun = true;
    await host.abortControllers(controller => controller === CONTROLLER);
    await vi.waitFor(() => expect(lost).toBe(true));
    expect(await ask(a, wa, 'a-resumed')).toBe('ok:a-resumed');
    expect(await ask(b, wb, 'b-still-running')).toBe('ok:b-still-running');
    expect(wb.seen.filter(e => e.type === 'error')).toEqual([]);
    expect(wa.seen.filter(e => e.type === 'error')).toEqual([]);
    expect(b.id).toBe(nativeB);
    expect(scenario.started).toHaveLength(3);
  });

  it('does not send a restart continuation into a replacement native conversation', async () => {
    const handle = await start(undefined);
    const watcher = watch(handle);
    const sending = handle.send({ type: 'user', content: 'hold' });
    await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
    await host.abortAll('app-quit');
    await sending;
    await watcher.until(e => e.type === 'done');
    scenario.failResume = 'silent';
    await expect(handle.send({ type: 'user', content: 'continue' })).rejects.toThrow('original conversation');
    expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(1);
    scenario.releaseHold?.();
  });

  it.each([
    { reason: 'missing' },
    { reason: 'missing', authorization: true },
    { reason: 'controller-gone', authorization: true },
    { reason: 'missing', authorization: false },
    { reason: 'missing', authorization: 'unclaimed' as const },
    { reason: 'controller-gone', authorization: 'unclaimed' as const },
    { reason: 'aborted' },
    { reason: 'provider-restarting' },
    { reason: 'provider-restarting', message: 'provider is shutting down' },
    { reason: 'provider-restarting', message: '' },
    { reason: 'provider-restarting', message: 'prompt is too long' },
    { reason: 'provider-restarting', message: 'tool execution failed' },
    { reason: 'aborted', message: 'user rejected the request' },
  ])('settles $reason ($message, authorization=$authorization) during the first turn once and reconnects the live Session', async ({ reason, message, authorization }) => {
    const clients: RemoteAgentRunClient[] = [];
    const onData = RemoteAgentRunClient.prototype.onData;
    const receive = vi.spyOn(RemoteAgentRunClient.prototype, 'onData').mockImplementation(function (this: RemoteAgentRunClient, data, done) {
      if (!clients.includes(this)) clients.push(this);
      onData.call(this, data, done);
    });
    let interrupt = false;
    intercept = request => request.op !== 'poll' ? undefined : host.handle(CONTROLLER, request).then(result => {
      if (!interrupt) return result;
      interrupt = false;
      return { runs: (request.runs as Array<{ runId: string; cursor: number }>).map(run => {
        if (reason === 'missing') return { ...run, missing: true };
        const data = Buffer.from(JSON.stringify({ t: 'closed', reason,
          ...(message !== undefined ? { error: { code: 'AGENT_ERROR', message } } : {}) }) + '\n');
        return { ...run, cursor: run.cursor + data.length, data: data.toString('base64'), done: true };
      }) };
    });
    const onRunEnded = vi.fn(() => authorization ?? false);
    const handle = authorization === undefined ? await start(undefined, { planMode: true })
      : await startRemoteAgentSession('claude-code', {
        sessionId: randomUUID(), workingDir: project, model: 'm1', planMode: true,
      }, { ...deps(), remoteRunRecovery: true, onRunEnded });
    if (authorization !== undefined) opened.push(handle);
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({ id: 'restart-live-session', agentKind: 'claude-code', workDir: project,
      handle, capabilities: {} as never, logger, turnStallMs: 0 });
    const seen: AgentEvent[] = [];
    session.onEvent(event => seen.push(event));
    try {
      const sending = session.send('hold');
      await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
      const id = handle.id;
      interrupt = true;
      await host.abortAll();
      await expect(sending).resolves.toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(seen.some(e => e.type === 'done')).toBe(true));
      expect(seen.filter(e => e.type === 'error')).toHaveLength(1);
      const closedRunId = clients[0].runId;
      const interruption = seen.find(e => e.type === 'error')!;
      expect(isContextOverflowErrorData(interruption.data)).toBe(false);
      expect(holdsContextRecoveryBroadcast({ remoteHostId: null }, interruption)).toBe(false);
      expect(decideProviderGroupFailure(providerGroupFailureSignals(interruption.data), 'run')).toMatchObject(
        typeof authorization === 'boolean' ? { action: 'stay' } : { action: 'switch', connection: 'lost', cool: false },
      );
      expect(interruption.data).toMatchObject({
        reason: typeof authorization !== 'boolean' ? 'remote_agent_restarted'
          : authorization ? REMOTE_RUN_ENDED_REASON : REMOTE_RUN_MANUAL_RECOVERY_REASON,
        isTerminal: true,
        remoteCloseReason: reason, remoteRunId: closedRunId,
        sdkError: `Remote agent stream closed (${reason}); runId: ${closedRunId}`,
        message: authorization === false || authorization === 'unclaimed'
          ? '[REMOTE_AGENT_UNAVAILABLE] The remote run has ended. Continue the conversation when the other computer is reachable.'
          : '[REMOTE_AGENT_UNAVAILABLE] The remote run is no longer available; reconnecting to the original conversation.',
      });
      expect(session.isTurnRunning()).toBe(false);
      if (authorization !== undefined) expect(onRunEnded).toHaveBeenCalledWith(closedRunId, id);
      if (authorization === false) {
        expect(opens).toBe(1);
        return;
      }
      const continuation = authorization === true ? CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT : 'continued';
      await expect(session.send(continuation)).resolves.toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(seen.some(e => e.type === 'text' && textOf(e) === `ok:${continuation}`)).toBe(true));
      expect(scenario.started.at(-1)?.options).toMatchObject({ resumeSessionId: id, planMode: true });
      expect(clients).toHaveLength(2);
      clients[0].onData(Buffer.from(JSON.stringify({ t: 'closed', reason: 'superseded' }) + '\n'), true);
      expect(seen.filter(e => e.type === 'error')).toHaveLength(1);
      expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(2);
      expect(opens).toBe(2);
    } finally {
      scenario.releaseHold?.();
      await session.close();
      receive.mockRestore();
    }
  });
  it.each(['navigation', 'app-quit', 'account-boundary'] as const)('attempts every local disposer and retains all failures across %s teardown', async reason => {
    const pool = newPool();
    const failures = ['pool', 'relay', 'mcp', 'executor'].map((name) => new Error(`${name} cleanup failed`));
    const remove = vi.fn();
    const add = pool.add.bind(pool);
    const addSpy = vi.spyOn(pool, 'add').mockImplementation((member) => {
      const leave = add(member);
      return () => { leave(); remove(); throw failures[0]; };
    });
    const closeRelay = ExecServerRelay.prototype.close;
    const relaySpy = vi.spyOn(ExecServerRelay.prototype, 'close').mockImplementation(function (this: ExecServerRelay) {
      closeRelay.call(this);
      throw failures[1];
    });
    const closeExecutor = RemoteExecutor.prototype.close;
    const executorSpy = vi.spyOn(RemoteExecutor.prototype, 'close').mockImplementation(async function (this: RemoteExecutor) {
      await closeExecutor.call(this);
      throw failures[3];
    });
    const disposeMcp = vi.fn(() => { throw failures[2]; });
    try {
      const handle = await startRemoteAgentSession('codex', {
        sessionId: randomUUID(), workingDir: project, model: 'm1',
      }, {
        ...deps(pool),
        codexPath: () => path.join(root, 'unused-codex'),
        prepareMcp: async () => ({ servers: new Map(), dispose: disposeMcp }),
      });
      opened.push(handle);
      const first = await Promise.allSettled([handle.close({ reason })]);
      expect(first[0].status).toBe('rejected');
      if (first[0].status !== 'rejected') throw new Error('Local cleanup failure must reach the owner');
      expect(first[0].reason).toBeInstanceOf(AggregateError);
      const cleanupErrors = (first[0].reason as AggregateError).errors;
      expect(cleanupErrors).toEqual([failures[0], failures[1], expect.any(AggregateError)]);
      expect((cleanupErrors[2] as AggregateError).errors).toEqual([failures[3], failures[2]]);
      const repeated = await Promise.allSettled([handle.detach!({ reason })]);
      expect(repeated[0].status).toBe('rejected');
      if (repeated[0].status === 'rejected') expect(repeated[0].reason).toBe(first[0].reason);
      expect(remove).toHaveBeenCalledOnce();
      expect(relaySpy).toHaveBeenCalledOnce();
      expect(disposeMcp).toHaveBeenCalledOnce();
      expect(executorSpy).toHaveBeenCalledOnce();
      expect(pool.size).toBe(0);
    } finally {
      addSpy.mockRestore();
      relaySpy.mockRestore();
      executorSpy.mockRestore();
    }
  });

  it('waits for a reconnect before opening, without blocking another controller', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ready = deps();
    let attempts = 0;
    const pending = startRemoteAgentSession('claude-code', {
      sessionId: 'restored-task', workingDir: project, model: 'm1', resumeSessionId: 'native-before-restart',
    } as StartSessionOptions, {
      ...ready,
      invoke: async (args) => {
        if ((args[0] as { op: string }).op === 'caps' && ++attempts <= 2) {
          throw Object.assign(new Error('not online within 1500ms'), { code: 'NOT_CONNECTED' });
        }
        return ready.invoke(args);
      },
    });
    void pending.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(attempts).toBe(1));
      expect(opens).toBe(0);
      await expect(host.handle('another-controller', { op: 'caps' })).resolves.toMatchObject({ virtualWorkspace: true });
      await vi.waitFor(() => expect(attempts).toBe(3));
      vi.useRealTimers();
      const handle = await pending;
      opened.push(handle);
      expect(opens).toBe(1);
      expect(scenario.started[0].options.resumeSessionId).toBe('native-before-restart');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['caps', 'open'] as const)('does not replay %s after a permanent denial or uncertain write', async (phase) => {
    const ready = deps();
    let attempts = 0;
    await expect(startRemoteAgentSession('claude-code', {
      sessionId: 'failed-resume', workingDir: project, model: 'm1',
    } as StartSessionOptions, {
      ...ready,
      invoke: async (args) => {
        if ((args[0] as { op: string }).op === phase) {
          attempts += 1;
          throw Object.assign(new Error(phase === 'caps' ? 'share paused' : 'reply lost'), {
            code: phase === 'caps' ? 'REMOTE_AGENT_SHARE_PAUSED' : 'NOT_CONNECTED',
          });
        }
        return ready.invoke(args);
      },
    })).rejects.toThrow();
    expect(attempts).toBe(1);
    expect(scenario.started).toHaveLength(0);
  });

  it('makes room when full, then reconnects the released task to the same conversation', async () => {
    const pool = newPool();
    const a = await start(pool);
    const aEvents = watch(a);
    expect(await ask(a, aEvents, 'hello')).toBe('ok:hello');
    const nativeA = a.id;
    await sleep(5);
    const b = await start(pool);
    expect(host.limitUsage().total).toBe(1);
    expect(scenario.started).toHaveLength(2);
    expect(scenario.started[1].options.resumeSessionId).toBeUndefined();
    expect(a.id).toBe(nativeA);
    expect(a.getUsageSnapshot().tokenUsage).toBeGreaterThan(0);
    await sleep(5);
    expect(await ask(a, aEvents, 'whoami')).toBe(`${nativeA} m1  plan:false`);
    expect(scenario.started).toHaveLength(3);
    expect(scenario.started[2].options.resumeSessionId).toBe(nativeA);
    expect(host.limitUsage().total).toBe(1);
    const bEvents = watch(b);
    await sleep(5);
    expect(await ask(b, bEvents, 'again')).toBe('ok:again');
  });

  it('keeps background commands on this computer across a release and reads them by the same id', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    const started = await ask(a, events, 'bg');
    const id = /with ID: (\S+?)\./.exec(started)?.[1];
    expect(id).toBeTruthy();
    await waitForBackgroundReady();
    await sleep(5);
    await start(pool);
    expect(scenario.started).toHaveLength(2);
    await sleep(5);
    expect(await ask(a, events, `read ${id}`)).toContain('<status>running</status>');
    expect(scenario.started[2].options.resumeSessionId).toBe(a.id);
    await finishBackground(a, events, id!);
    expect(await ask(a, events, 'after-background')).toBe('ok:after-background');
    expect(scenario.started).toHaveLength(3);
  });

  it('keeps this computer\'s part when the provider reclaims an idle task, then reconnects to the same conversation', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      limits = { perDevice: 16, total: 64, idleMinutes: TINY_MINUTES };
      const a = await start(undefined);
      const events = watch(a);
      const started = await ask(a, events, 'bg');
      const id = /with ID: (\S+?)\./.exec(started)?.[1];
      expect(id).toBeTruthy();
      await waitForBackgroundReady();
      const nativeA = a.id;
      await sleep(5);
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(host.runCount()).toBe(0));
      expect(events.seen.filter((event) => event.type === 'error')).toEqual([]);
      expect(await ask(a, events, `read ${id}`)).toContain('<status>running</status>');
      expect(scenario.started).toHaveLength(2);
      expect(scenario.started[1].options.resumeSessionId).toBe(nativeA);
      await finishBackground(a, events, id!);
      expect(await ask(a, events, 'after-background')).toBe('ok:after-background');
    } finally {
      vi.useRealTimers();
    }
  });

  it('at capacity only releases a resumable plugin engine and reconnects its original native session', async () => {
    limits = { perDevice: 1, total: 20, idleMinutes: 30 };
    await host.dispose();
    let resumable = false;
    host = createHost({
      pluginEngines: {
        isOffered: providerId => providerId === 'acp-plugin:p:h',
        start: async input => {
          await connectStartupTools(input.tunnel);
          const handle = fakeAgent({ ...input, kind: 'pi' });
          return { ...handle, agentKind: 'acp' as const, canResumeAfterClose: () => resumable };
        },
      },
    });
    const onRemotePluginEngineReset = vi.fn();
    const plugin = await startRemoteAgentSession('acp', {
      sessionId: randomUUID(), workingDir: project, model: 'gemini-4-neon', providerId: 'acp-plugin:p:h',
    } as StartSessionOptions, { ...deps(), onRemotePluginEngineReset });
    opened.push(plugin);
    const events = watch(plugin);
    expect(await ask(plugin, events, 'first')).toBe('ok:first');
    const nativeId = plugin.id;
    await expect(start(undefined)).rejects.toThrow('[DEVICE_LIMIT]');
    resumable = true;
    const other = await start(undefined);
    expect(await ask(other, watch(other), 'second')).toBe('ok:second');
    await vi.waitFor(() => expect(onRemotePluginEngineReset).toHaveBeenCalledOnce());
    expect(await ask(plugin, events, 'again')).toBe('ok:again');
    expect(scenario.started.at(-1)?.options.resumeSessionId).toBe(nativeId);
    expect(host.limitUsage().total).toBe(1);
  });

  it('records setting changes while released and opens with them, without reconnecting just for them', async () => {
    const pool = newPool();
    const extra = path.join(root, 'extra');
    fs.mkdirSync(extra);
    const a = await start(pool, { permissionMode: 'default' } as Partial<StartSessionOptions>);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    await start(pool);
    const before = scenario.calls.length;
    await a.setModel!('m2', { providerId: 'p2', effort: 'high' });
    await a.setPermissionMode!('acceptEdits');
    await a.setPlanMode!(true);
    await a.setExtraDirs!([extra]);
    await a.abort();
    expect(scenario.calls.slice(before)).toEqual([]);
    expect(scenario.started).toHaveLength(2);
    expect(a.model).toBe('m2');
    expect(a.getPlanMode?.()).toBe(true);
    expect(a.getEffort?.()).toBe('high');
    await sleep(5);
    expect(await ask(a, events, 'whoami')).toBe(`${a.id} m2 high plan:true`);
    const reopened = scenario.started[2];
    expect(reopened.options).toMatchObject({
      model: 'm2', providerId: 'p2', effort: 'high', permissionMode: 'acceptEdits', planMode: true,
      resumeSessionId: a.id,
    });
    expect(reopened.workspace.extraDirs).toEqual([]);
    expect(scenario.calls.filter((call) => call.method === 'setExtraDirs').map((call) => (call.args[0] as string[]).length)).toEqual([1]);
  });

  it('does not reapply one-shot rewind or fork options when reconnecting', async () => {
    const pool = newPool();
    const a = await start(pool, { vendorOptions: { source: 's', resumeSessionAt: 'msg-1', forkSession: true } } as Partial<StartSessionOptions>);
    const events = watch(a);
    await ask(a, events, 'hello');
    expect(scenario.started[0].options.vendorOptions).toEqual({ source: 's', resumeSessionAt: 'msg-1', forkSession: true });
    await sleep(5);
    await start(pool);
    await sleep(5);
    await ask(a, events, 'again');
    expect(scenario.started[2].options.vendorOptions).toEqual({ source: 's' });
  });

  it('tells the user when the conversation could not be resumed, via the invalid-resume callback', async () => {
    const pool = newPool();
    const invalidated: string[] = [];
    const a = await start(pool, { onInvalidResumeSession: async (expected: string) => { invalidated.push(expected); return true; } } as Partial<StartSessionOptions>);
    const events = watch(a);
    await ask(a, events, 'hello');
    const original = a.id;
    await sleep(5);
    await start(pool);
    scenario.failResume = 'callback';
    await sleep(5);
    await ask(a, events, 'again');
    expect(invalidated).toEqual([original]);
    const lost = events.seen.filter((event) => event.type === 'error');
    expect(lost).toHaveLength(1);
    expect(lost[0].data).toMatchObject({ isTerminal: false });
    expect(String((lost[0].data as { message: string }).message)).toContain('[REMOTE_AGENT_RESUME_LOST]');
  });

  it('tells the user when the other computer silently started a different conversation', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    await start(pool);
    scenario.failResume = 'silent';
    await sleep(5);
    await ask(a, events, 'again');
    const errors = events.seen.filter((event) => event.type === 'error');
    expect(errors.map((event) => (event.data as { message: string }).message)).toEqual([
      expect.stringContaining('[REMOTE_AGENT_RESUME_LOST]'),
    ]);
  });

  it('does not release a task while it is busy', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    const sending = a.send({ type: 'user', content: 'hold' });
    await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
    await sleep(5);
    await expect(start(pool)).rejects.toThrow('[DEVICE_LIMIT]');
    scenario.releaseHold?.();
    await sending;
    await events.until((event) => event.type === 'done');
    expect(scenario.started).toHaveLength(1);
    expect(scenario.closes).toBe(0);
  });

  it.each([
    ['background tasks', () => { scenario.backgroundTasks = [{ taskId: 't1', taskType: 'local_agent' }]; }],
    ['pending wake continuations', () => { scenario.pendingWake = 1; }],
  ])('treats %s on the other computer as busy', async (_label, arrange) => {
    arrange();
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    await expect(start(pool)).rejects.toThrow('[DEVICE_LIMIT]');
    expect(a.id).toBeTruthy();
  });

  it.each([
    ['background tasks', () => { scenario.backgroundTasks = [{ taskId: 't1', taskType: 'local_agent' }]; }, () => { scenario.backgroundTasks = []; }],
    ['pending wake continuations', () => { scenario.pendingWake = 1; }, () => { scenario.pendingWake = 0; }],
  ])('counts the end of long %s as activity and waits the full idle time after it', async (_label, arrange, finish) => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      limits = { perDevice: 16, total: 64 };
      idleMinutes = 10;
      arrange();
      const pool = new RemoteConnectionPool({ idleMinutes: () => idleMinutes, now: () => Date.now(), checkMs: 3_600_000 });
      const a = await start(pool);
      await ask(a, watch(a), 'hello');
      vi.setSystemTime(Date.now() + 30 * 60_000);
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(false);
      finish();
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.waitFor(() => expect(a.listBackgroundTasks!().length + a.countPendingWakeContinuations!()).toBe(0));
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(false);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['0 minutes (the default: never release)', 0],
    ['an idle threshold not reached yet', 30],
  ])('with a single slot and %s reports the rejection without releasing or retrying', async (_label, minutes) => {
    idleMinutes = minutes;
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    opens = 0;
    await expect(start(pool)).rejects.toThrow('[REMOTE_AGENT_BUSY] [DEVICE_LIMIT]');
    expect(opens).toBe(1);
    expect(scenario.closes).toBe(0);
  });

  it.each([
    ['new', '[REMOTE_AGENT_BUSY] [DEVICE_LIMIT] remote task limit for this device reached'],
    ['old', '[REMOTE_AGENT_BUSY] too many tasks are running from this computer'],
  ])('after a capacity rejection (%s host wording) releases one and retries once', async (_label, message) => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    let rejected = 0;
    intercept = (request) => {
      if (request.op === 'open' && rejected === 0) {
        rejected += 1;
        throw new Error(message);
      }
      return undefined;
    };
    opens = 0;
    await start(pool);
    expect(opens).toBe(2);
    expect(scenario.closes).toBe(1);
    expect(host.limitUsage().total).toBe(1);
  });

  it('retries a capacity rejection only once', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    for (const content of ['a', 'b']) {
      const handle = await start(pool);
      await ask(handle, watch(handle), content);
    }
    await sleep(5);
    intercept = (request) => {
      if (request.op === 'open') throw new Error('[REMOTE_AGENT_BUSY] [TOTAL_LIMIT] remote task limit for the provider computer reached');
      return undefined;
    };
    opens = 0;
    await expect(start(pool)).rejects.toThrow('[TOTAL_LIMIT]');
    expect(opens).toBe(2);
    expect(scenario.closes).toBe(1);
  });

  it('does not release for staged-data pressure', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    const a = await start(pool);
    await ask(a, watch(a), 'hello');
    await sleep(5);
    intercept = (request) => {
      if (request.op === 'open') throw new Error('[REMOTE_AGENT_BUSY] too much staged data');
      return undefined;
    };
    opens = 0;
    await expect(start(pool)).rejects.toThrow('too much staged data');
    expect(opens).toBe(1);
    expect(scenario.closes).toBe(0);
  });

  it('a send during a release waits for it and reconnects once; two sends open one connection', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    let closeGate: (() => void) | null = null;
    intercept = (request) => {
      if (request.op !== 'close' || closeGate) return undefined;
      return new Promise((resolve) => {
        closeGate = () => resolve(host.handle(CONTROLLER, request).then((value) => value ?? null));
      });
    };
    const releasing = pool.releaseForRetry(member('other', 0, false));
    await vi.waitFor(() => expect(closeGate).not.toBeNull());
    const first = a.send({ type: 'user', content: 'one' });
    const second = a.send({ type: 'user', content: 'two' });
    await sleep(5);
    expect(scenario.started).toHaveLength(1);
    closeGate!();
    expect(await releasing).toBe(true);
    await Promise.all([first, second]);
    await events.until(() => events.seen.filter((event) => event.type === 'done').length >= 3);
    expect(scenario.started).toHaveLength(2);
    expect(scenario.started[1].options.resumeSessionId).toBe(a.id);
    expect(scenario.calls.filter((call) => call.method === 'send')).toHaveLength(3);
  });

  it('a second send during the post-reconnect restore waits for it and goes after the first', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await a.setExtraDirs!([], path.join(root, 'library'));
    await sleep(5);
    await start(pool);
    await sleep(5);
    let restoreGate: (() => void) | null = null;
    intercept = (request) => {
      if (restoreGate || request.op !== 'call' || request.method !== 'setExtraDirs') return undefined;
      return new Promise((resolve) => {
        restoreGate = () => resolve(host.handle(CONTROLLER, request).then((value) => value ?? null));
      });
    };
    const before = scenario.calls.length;
    const first = a.send({ type: 'user', content: 'one' });
    await vi.waitFor(() => expect(restoreGate).not.toBeNull());
    const second = a.send({ type: 'user', content: 'two' });
    await sleep(5);
    expect(scenario.calls.slice(before).filter((call) => call.method === 'send')).toEqual([]);
    restoreGate!();
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(scenario.calls.slice(before).map((call) => call.method === 'send'
      ? `send:${(call.args[0] as { content: string }).content}`
      : call.method)).toEqual(['setExtraDirs', 'send:one', 'send:two']));
    expect(scenario.started).toHaveLength(3);
  });

  it('after a failed reconnect the next send tries again instead of reusing the failed attempt', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
    intercept = (request) => {
      if (request.op !== 'open') return undefined;
      intercept = null;
      throw new Error('[REMOTE_AGENT_UNAVAILABLE] offline');
    };
    await expect(a.send({ type: 'user', content: 'lost' })).rejects.toThrow('offline');
    expect(await ask(a, events, 'again')).toBe('ok:again');
    expect(scenario.started).toHaveLength(2);
  });

  it('retains the Session after six caps timeouts and resumes the same history on explicit retry', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    const handle = await start(pool);
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({ id: 'caps-reconnect', agentKind: 'claude-code', workDir: project,
      handle, capabilities: {} as never, logger, turnStallMs: 0 });
    try {
      expect(await session.send('first')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done' }));
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
      let caps = 0;
      vi.useFakeTimers();
      intercept = request => request.op !== 'caps' ? undefined : new Promise((_resolve, reject) => {
        caps++;
        setTimeout(() => reject(Object.assign(new Error('[INVOKE_TIMEOUT] no invoke-result'),
          { code: 'INVOKE_TIMEOUT', inFlight: true })), 30_000);
      });
      const sending = session.send('not dispatched').catch(error => error);
      await vi.advanceTimersByTimeAsync(190_000);
      const result = await sending;
      expect(caps).toBe(6);
      expect(result).toMatchObject({ accepted: false, reason: 'provider-rejected-before-dispatch' });
      expect(session.getStatus()).not.toBe('closed');
      expect(opens).toBe(1);
      expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(1);
      vi.useRealTimers();
      intercept = null;
      expect(await session.send('not dispatched')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done', generation: 2 }));
      expect(scenario.started).toHaveLength(2);
      expect(scenario.started[1].options.resumeSessionId).toBe(handle.id);
      expect(scenario.calls.filter(call => call.method === 'send').map(call =>
        (call.args[0] as { content: string }).content)).toEqual(['first', 'not dispatched']);
    } finally {
      vi.useRealTimers();
      intercept = null;
      await session.close();
    }
  });

  it.each([null, 5_000_000])('preserves group quota metadata on reconnect (reset=%s)', async resetAtMs => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    const handle = await start(pool);
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({ id: 'quota-reconnect', agentKind: 'claude-code', workDir: project,
      handle, capabilities: {} as never, logger, turnStallMs: 0 });
    try {
      expect(await session.send('first')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done' }));
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
      const remoteQuota = Object.assign(new Error(new ProviderGroupUsageLimitError({ resetAtMs }).message),
        { code: 'IPC_ERROR' });
      intercept = request => {
        if (request.op === 'open') throw remoteQuota;
        return undefined;
      };
      const result = await session.send('not dispatched').catch(error => error);
      expect(result).toBeInstanceOf(ProviderGroupUsageLimitError);
      expect(result.limit).toEqual({ resetAtMs });
      expect(opens).toBe(2);
      expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(1);
    } finally {
      intercept = null;
      await session.close();
    }
  });

  it('blocks a Goal after six preparation timeouts without automatically starting another handshake', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    const handle = await start(pool);
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({ id: 'goal-caps-reconnect', agentKind: 'claude-code', workDir: project,
      handle, capabilities: {} as never, logger, turnStallMs: 0 });
    const goalSession = {
      id: session.id,
      agentKind: 'claude-code' as const,
      send: session.send.bind(session),
      onEvent: session.onEvent.bind(session),
      getStatus: session.getStatus.bind(session),
      getTurnGeneration: session.getTurnGeneration.bind(session),
      isTurnRunning: session.isTurnRunning.bind(session),
      abort: session.abort.bind(session),
    };
    let goal: GoalState | null = null;
    const controller = new GoalController({
      storage: {
        get: async () => goal,
        upsert: async state => { goal = { ...state }; },
        update: async (_id, patch) => goal ? (goal = { ...goal, ...patch }) : null,
        clear: async () => { goal = null; },
        listActive: async () => goal?.status === 'active' ? [goal] : [],
        listUsageLimited: async () => [],
      },
      getSession: () => goalSession,
      ensureSession: async () => goalSession,
      isSessionInTurn: () => false,
      stopActiveGoalTurn() {},
      emitStatus() {},
      getDefaults: () => ({ maxTurns: 20, budgetTokens: null, noProgressLimit: 3 }),
      logger,
    });
    try {
      expect(await session.send('first')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done' }));
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
      let caps = 0;
      vi.useFakeTimers();
      intercept = request => request.op !== 'caps' ? undefined : new Promise((_resolve, reject) => {
        caps++;
        setTimeout(() => reject(Object.assign(new Error('[INVOKE_TIMEOUT] no invoke-result'),
          { code: 'INVOKE_TIMEOUT', inFlight: true })), 30_000);
      });
      const setting = controller.setGoal({ sessionId: session.id, objective: 'continue the task' });
      await vi.advanceTimersByTimeAsync(190_000);
      await setting;
      expect(goal).toMatchObject({ status: 'blocked', turnsUsed: 0 });
      await vi.advanceTimersByTimeAsync(190_000);
      expect(caps).toBe(6);
      expect(opens).toBe(1);
      expect(scenario.calls.filter(call => call.method === 'send')).toHaveLength(1);
    } finally {
      controller.dispose();
      vi.useRealTimers();
      intercept = null;
      await session.close();
    }
  });

  it('when a release close does not get through, makes room before opening instead of hitting the limit, then closes it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const retryRequested = Promise.withResolvers<void>();
    const deliverRetry = Promise.withResolvers<void>();
    try {
      limits = { perDevice: 2, total: 64 };
      const pool = new RemoteConnectionPool({ idleMinutes: () => idleMinutes, checkMs: 3_600_000, closeRetryMs: 20 });
      const a = await start(pool);
      await ask(a, watch(a), 'hello');
      vi.setSystemTime(Date.now() + 1);
      const b = await start(pool);
      await ask(b, watch(b), 'hello');
      vi.setSystemTime(Date.now() + 1);

      const closeRunIds: unknown[] = [];
      let usageBeforeOpen: number | undefined;
      intercept = (request) => {
        if (request.op === 'open') usageBeforeOpen = host.limitUsage().total;
        if (request.op !== 'close') return undefined;
        closeRunIds.push(request.runId);
        if (closeRunIds.length === 1) throw new Error('[DEVICE_LINK_TIMEOUT] link down');
        if (request.runId !== closeRunIds[0]) return undefined;
        retryRequested.resolve();
        return deliverRetry.promise.then(() => host.handle(CONTROLLER, request));
      };

      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
      await retryRequested.promise;
      expect(pool.occupied()).toBe(2);
      expect(host.limitUsage().total).toBe(2);

      opens = 0;
      await start(pool);
      expect(opens).toBe(1);
      expect(usageBeforeOpen).toBe(1);
      expect(closeRunIds).toHaveLength(3);
      expect(closeRunIds[2]).not.toBe(closeRunIds[0]);
      expect(pool.occupied()).toBe(2);
      expect(host.limitUsage().total).toBe(2);

      deliverRetry.resolve();
      await vi.waitFor(() => {
        expect(host.limitUsage().total).toBe(1);
        expect(pool.occupied()).toBe(1);
      });
      expect(closeRunIds).toHaveLength(3);
    } finally {
      deliverRetry.resolve();
      vi.useRealTimers();
    }
  });

  it('fails the reconnect when restoring settings fails: nothing is sent, the run is closed, and the next send restores them', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await a.setExtraDirs!([], path.join(root, 'library'));
    await sleep(5);
    expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
    expect(host.limitUsage().total).toBe(0);
    scenario.failSetExtraDirs = 1;
    const before = scenario.calls.length;
    await expect(a.send({ type: 'user', content: 'one' })).rejects.toThrow('[REMOTE_AGENT_UNAVAILABLE]');
    expect(scenario.calls.slice(before).map((call) => call.method)).toEqual(['setExtraDirs']);
    await vi.waitFor(() => expect(host.limitUsage().total).toBe(0));
    expect(await ask(a, events, 'two')).toBe('ok:two');
    expect(scenario.calls.slice(before).map((call) => call.method)).toEqual(['setExtraDirs', 'setExtraDirs', 'send']);
    expect(scenario.started).toHaveLength(3);
  });

  it('keeps beforeTurn writableDirs working after idle reconnect to an upgraded peer and skips removed methods on downgrade', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    let peerSupportsWritableDirs = false;
    const baseCapabilities = {
      switchModel: { supported: false, reason: 'sdk-missing' as const },
      availableModels: [],
      hasFastMode: false,
      effort: { supported: false, reason: 'sdk-missing' as const },
      effortLevels: [],
      reasoningDisplay: [],
      permissionModes: [],
      setPermissionModeMidSession: { supported: true as const },
      multimodal: { text: { supported: true as const }, image: { supported: false as const, reason: 'sdk-missing' as const }, file: { supported: true as const } },
      fork: { supported: false as const, reason: 'sdk-missing' as const },
      rewind: { supported: false as const, reason: 'sdk-missing' as const },
      abort: { supported: true as const },
      sameTurnSteer: { supported: false as const, reason: 'sdk-missing' as const },
      memory: { supported: { supported: false as const, reason: 'sdk-missing' as const } },
      extraDirs: { supported: false as const, reason: 'not-implemented' as const },
      writableDirs: { supported: false as const, reason: 'not-implemented' as const },
    };
    const hostWithUpgrade = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => limits,
      isAgentAvailable: () => true,
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
      startHosted: async (input) => fakeAgent(input),
      pluginEngines: {
        isOffered: (providerId) => providerId === 'acp-plugin:p:h',
        start: async (input) => {
          await connectStartupTools(input.tunnel);
          const inner = fakeAgent({ ...input, kind: 'pi' });
          const caps = {
            ...baseCapabilities,
            writableDirs: peerSupportsWritableDirs
              ? { supported: true as const }
              : { supported: false as const, reason: 'not-implemented' as const },
          };
          return {
            ...inner,
            agentKind: 'acp' as const,
            get negotiatedCapabilities() {
              return caps;
            },
            ...(peerSupportsWritableDirs
              ? {
                  async setWritableDirs(dirs: string[]) {
                    scenario.calls.push({ method: 'setWritableDirs', args: [dirs] });
                  },
                }
              : {}),
          };
        },
      },
    });
    const prevHost = host;
    host = hostWithUpgrade;
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const extraWritable = path.join(root, 'writable-extra');
    fs.mkdirSync(extraWritable, { recursive: true });
    let appliedWritableDirs: string[] = [];
    const handle = await startRemoteAgentSession('acp', {
      sessionId: randomUUID(),
      workingDir: project,
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:p:h',
    } as StartSessionOptions, deps(pool));
    opened.push(handle);
    const session = new Session({
      id: 'acp-upgrade-reconnect',
      agentKind: 'acp',
      agentDeviceId: 'provider-device',
      workDir: project,
      handle,
      capabilities: baseCapabilities,
      logger,
      turnStallMs: 0,
      beforeTurn: async (sess) => {
        if (sess.capabilities.writableDirs?.supported) {
          await sess.setWritableDirs(appliedWritableDirs);
        }
      },
    });
    try {
      expect(session.capabilities.writableDirs?.supported).toBe(false);
      expect(await session.send('turn-1')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done' }));

      await sleep(5);
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
      peerSupportsWritableDirs = true;

      expect(await session.send('turn-2')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done' }));
      expect(session.capabilities.writableDirs?.supported).toBe(true);

      appliedWritableDirs = [extraWritable];
      expect(await session.send('turn-3')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done' }));
      expect(scenario.calls.filter((call) => call.method === 'setWritableDirs')).toHaveLength(1);

      await sleep(5);
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
      peerSupportsWritableDirs = false;
      expect(await session.send('turn-4')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done' }));
      expect(session.capabilities.writableDirs?.supported).toBe(false);
      expect(scenario.calls.filter((call) => call.method === 'setWritableDirs')).toHaveLength(1);
    } finally {
      await session.close();
      await hostWithUpgrade.dispose();
      host = prevHost;
    }
  });

  it('skips setWritableDirs in reapply when initial peer supported it but reconnected peer does not', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    let peerSupportsWritableDirs = true;
    const hostWithDowngrade = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      readLimits: () => limits,
      isAgentAvailable: () => true,
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: hostRoot,
      startHosted: async (input) => {
        const inner = fakeAgent(input);
        return {
          ...inner,
          ...(peerSupportsWritableDirs
            ? {
                async setWritableDirs(dirs: string[]) {
                  scenario.calls.push({ method: 'setWritableDirs', args: [dirs] });
                },
              }
            : {}),
        };
      },
    });
    const prevHost = host;
    host = hostWithDowngrade;
    const extraWritable = path.join(root, 'writable-downgrade');
    fs.mkdirSync(extraWritable, { recursive: true });
    try {
      const a = await start(pool);
      const events = watch(a);
      await ask(a, events, 'first');
      await a.setWritableDirs!([extraWritable]);
      expect(scenario.calls.filter((call) => call.method === 'setWritableDirs')).toHaveLength(1);

      await sleep(5);
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
      peerSupportsWritableDirs = false;
      expect(await ask(a, events, 'after-downgrade')).toBe('ok:after-downgrade');
      expect(a.setWritableDirs).toBeUndefined();
      expect(scenario.calls.filter((call) => call.method === 'setWritableDirs')).toHaveLength(1);
    } finally {
      await hostWithDowngrade.dispose();
      host = prevHost;
    }
  });

  it.each([
    ['gets through', 1],
    ['still fails', Infinity],
  ])('when its own release close did not get through and the retried close %s, a reconnect closes the old run first', async (_label, drops) => {
    const pool = new RemoteConnectionPool({ idleMinutes: () => idleMinutes, checkMs: 3_600_000, closeRetryMs: 3_600_000 });
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    let dropped = 0;
    intercept = (request) => {
      if (request.op !== 'close' || dropped >= drops) return undefined;
      dropped += 1;
      throw new Error('[DEVICE_LINK_TIMEOUT] link down');
    };
    expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
    expect(host.limitUsage().total).toBe(1);
    opens = 0;
    expect(await ask(a, events, 'again')).toBe('ok:again');
    expect(opens).toBe(1);
    expect(dropped).toBeGreaterThanOrEqual(1);
    expect(dropped).toBeLessThanOrEqual(3);
    if (drops === 1) expect(dropped).toBe(1);
    expect(host.limitUsage().total).toBe(1);
    expect(scenario.started).toHaveLength(2);
  });

  it('still counts the old run of a task closed while its release close was undelivered, then drops it once closed', async () => {
    limits = { perDevice: 2, total: 64 };
    const pool = new RemoteConnectionPool({ idleMinutes: () => idleMinutes, checkMs: 3_600_000, closeRetryMs: 50 });
    const a = await start(pool);
    await ask(a, watch(a), 'hello');
    await sleep(5);
    const b = await start(pool);
    await ask(b, watch(b), 'hello');
    let dropped = false;
    intercept = (request) => {
      if (request.op !== 'close' || dropped) return undefined;
      dropped = true;
      throw new Error('[DEVICE_LINK_TIMEOUT] link down');
    };
    expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
    await a.close({ reason: 'navigation' });
    expect(host.limitUsage().total).toBe(2);
    await sleep(5);
    opens = 0;
    await start(pool);
    expect(opens).toBe(1);
    await vi.waitFor(() => expect(host.limitUsage().total).toBe(1));
    await vi.waitFor(() => expect(pool.occupied()).toBe(1));
  });

  it('keeps the provider-group new-round mark until a reconnect succeeds', async () => {
    limits = { perDevice: 16, total: 64 };
    const pool = newPool();
    let newRound = false;
    const a = await startRemoteAgentSession('claude-code', {
      sessionId: randomUUID(), workingDir: project, model: 'm1',
    } as StartSessionOptions, {
      ...deps(pool),
      groupSwitch: { offer() {}, takeNewRound: () => { const taken = newRound; newRound = false; return taken; } },
    });
    opened.push(a);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
    newRound = true;
    const sentOptions: Array<Record<string, unknown>> = [];
    let offline = true;
    intercept = (request) => {
      if (request.op === 'open' && offline) {
        offline = false;
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] offline');
      }
      if (request.op === 'call' && request.method === 'send') {
        sentOptions.push((request.payload as { json: unknown[] }).json[1] as Record<string, unknown>);
      }
      return undefined;
    };
    await expect(a.send({ type: 'user', content: 'lost' })).rejects.toThrow('offline');
    expect(newRound).toBe(true);
    expect(await ask(a, events, 'again')).toBe('ok:again');
    expect(sentOptions).toHaveLength(1);
    expect(sentOptions[0].groupNewRound).toBe(true);
    expect(newRound).toBe(false);
  });

  it('gives up a release once a send has started', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    const sending = a.send({ type: 'user', content: 'hold' });
    expect(await pool.releaseForRetry(member('other', 0, false))).toBe(false);
    await vi.waitFor(() => expect(scenario.releaseHold).not.toBeNull());
    expect(await pool.releaseForRetry(member('other', 0, false))).toBe(false);
    scenario.releaseHold?.();
    await sending;
    await events.until((event) => event.type === 'done' && events.seen.filter((item) => item.type === 'done').length >= 2);
    expect(scenario.closes).toBe(0);
  });

  it.each(['navigation', 'account-boundary'] as const)('closing a released task (%s) does not contact the other computer', async (reason) => {
    const pool = newPool();
    const a = await start(pool);
    await ask(a, watch(a), 'hello');
    await sleep(5);
    await start(pool);
    const closes = scenario.closes;
    await expect(a.close({ reason })).resolves.toBeUndefined();
    await expect(a.close({ reason })).resolves.toBeUndefined();
    expect(scenario.closes).toBe(closes);
    expect(pool.size).toBe(1);
  });

  it('detaching a released task on app quit does not contact the other computer', async () => {
    const pool = newPool();
    const a = await start(pool);
    await ask(a, watch(a), 'hello');
    await sleep(5);
    await start(pool);
    const closes = scenario.closes;
    await expect(a.detach!({ reason: 'app-quit' })).resolves.toBeUndefined();
    expect(scenario.closes).toBe(closes);
  });

  it('closing during a release waits for it and stays quiet', async () => {
    const pool = newPool();
    const a = await start(pool);
    await ask(a, watch(a), 'hello');
    await sleep(5);
    let closeGate: (() => void) | null = null;
    intercept = (request) => {
      if (request.op !== 'close' || closeGate) return undefined;
      return new Promise((resolve) => {
        closeGate = () => resolve(host.handle(CONTROLLER, request).then((value) => value ?? null));
      });
    };
    const opening = start(pool);
    await vi.waitFor(() => expect(closeGate).not.toBeNull());
    const closing = a.close({ reason: 'navigation' });
    closeGate!();
    await expect(closing).resolves.toBeUndefined();
    await opening;
    expect(scenario.closes).toBe(1);
  });

  it('keeps a task whose session id the provider would rewrite, so its conversation is not lost', async () => {
    const pool = newPool();
    nextNativeId = path.join(project, '..', 'pi-sessions', 'a.jsonl');
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await sleep(5);
    await expect(start(pool)).rejects.toThrow('[DEVICE_LIMIT]');
    expect(scenario.closes).toBe(0);
  });

  it('keeps a task with a pending rewind until its next turn finishes', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await a.commitRewindFiles!('', 'assistant-1');
    await sleep(5);
    await expect(start(pool)).rejects.toThrow('[DEVICE_LIMIT]');
    await ask(a, events, 'after rewind');
    await sleep(5);
    await start(pool);
    expect(scenario.closes).toBe(1);
  });

  it('carries rewind and fork options when released before the first turn ran', async () => {
    const pool = newPool();
    const vendorOptions = { resumeSessionAt: 'msg-1', forkSession: true };
    const a = await start(pool, { resumeSessionId: 'native-old', vendorOptions } as Partial<StartSessionOptions>);
    await sleep(5);
    await start(pool);
    const events = watch(a);
    await sleep(5);
    await ask(a, events, 'first');
    expect(scenario.started[2].options).toMatchObject({ resumeSessionId: 'native-old', vendorOptions });
  });

  it('closes the other computer\'s process when the task is closed while reconnecting', async () => {
    const pool = newPool();
    const a = await start(pool);
    await ask(a, watch(a), 'hello');
    await sleep(5);
    await start(pool);
    await sleep(5);
    let openGate: (() => void) | null = null;
    const cleanupGate: { release?: () => void } = {};
    let openDelivered = false;
    intercept = (request) => {
      if (request.op === 'close' && openDelivered) return new Promise(resolve => {
        cleanupGate.release = () => resolve(host.handle(CONTROLLER, request).then(value => value ?? null));
      });
      if (request.op !== 'open' || openGate) return undefined;
      return new Promise((resolve) => {
        openGate = () => { openDelivered = true; resolve(host.handle(CONTROLLER, request).then((value) => value ?? null)); };
      });
    };
    const sending = a.send({ type: 'user', content: 'late' });
    await vi.waitFor(() => expect(openGate).not.toBeNull());
    let sendSettled = false;
    const result = sending.then(() => { sendSettled = true; return 'sent'; }, () => { sendSettled = true; return 'rejected'; });
    await a.close({ reason: 'navigation' });
    openGate!();
    try {
      await vi.waitFor(() => expect(cleanupGate.release).toBeTypeOf('function'));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(host.limitUsage().total).toBe(1);
      expect(sendSettled).toBe(false);
    } finally { cleanupGate.release?.(); }
    await expect(result).resolves.toBe('rejected');
    await vi.waitFor(() => expect(host.limitUsage().total).toBe(0));
    expect(pool.size).toBe(1);
  });

  it('does not grant a cleared library folder again after reconnecting', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await a.setExtraDirs!([], path.join(root, 'library'));
    await a.setExtraDirs!([]);
    await sleep(5);
    await start(pool);
    await sleep(5);
    const before = scenario.calls.length;
    await ask(a, events, 'again');
    expect(scenario.calls.slice(before).map((call) => call.method)).toEqual(['send']);
  });

  const dirWith = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'f.txt'), `in-${name}`);
    return dir;
  };
  const lastExtraDirs = () => scenario.calls.filter((call) => call.method === 'setExtraDirs').at(-1)!.args[0] as string[];

  it('deduplicates confirmed extraDirs only on the live connection and retries after failure', async () => {
    const pool = newPool();
    const handle = await start(pool);
    const events = watch(handle);
    const first = dirWith('first');
    const second = dirWith('second');
    const library = dirWith('library');
    const otherLibrary = dirWith('other-library');
    const calls = () => scenario.calls.filter(({ method }) => method === 'setExtraDirs');

    await handle.setExtraDirs!([first], library);
    await handle.setExtraDirs!([first], library);
    expect(calls()).toHaveLength(1);

    const changes = [
      { dirs: [first, second], root: library },
      { dirs: [second, first], root: library },
      { dirs: [first], root: library },
      { dirs: [first], root: otherLibrary },
      { dirs: [first], root: null },
    ];
    for (const [index, change] of changes.entries()) {
      await handle.setExtraDirs!(change.dirs, change.root);
      await handle.setExtraDirs!(change.dirs, change.root);
      expect(calls()).toHaveLength(index + 2);
    }

    scenario.failSetExtraDirs = 1;
    await expect(handle.setExtraDirs!([second], null)).rejects.toThrow();
    await handle.setExtraDirs!([first], null);
    await handle.setExtraDirs!([second], null);
    await handle.setExtraDirs!([second], null);
    expect(calls()).toHaveLength(9);
    await handle.setExtraDirs!([second], null, undefined, { rollback: true });
    expect(calls()).toHaveLength(10);

    await sleep(5);
    expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
    await ask(handle, events, 'reconnect');
    const before = calls().length;
    await handle.setExtraDirs!([second], null);
    await handle.setExtraDirs!([second], null);
    expect(calls()).toHaveLength(before + 1);
  });

  it('does not use an extraDirs confirmation after overlapping updates', async () => {
    const handle = await start(undefined);
    const first = dirWith('first');
    const second = dirWith('second');
    let releaseFirst: (() => void) | undefined;
    intercept = (request) => {
      if (releaseFirst || request.op !== 'call' || request.method !== 'setExtraDirs') return undefined;
      return new Promise((resolve) => {
        releaseFirst = () => resolve(host.handle(CONTROLLER, request).then((value) => value ?? null));
      });
    };
    const older = handle.setExtraDirs!([first]);
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    try {
      await handle.setExtraDirs!([second]);
    } finally {
      releaseFirst!();
      await older;
    }
    await handle.setExtraDirs!([second]);
    const calls = scenario.calls.filter(({ method }) => method === 'setExtraDirs');
    expect(calls).toHaveLength(3);
    expect(calls[2].args).toEqual(calls[0].args);
  });
  const readVirtual = (handle: AgentSessionHandle, watcher: ReturnType<typeof watch>, file: string) => {
    catTarget = file;
    return ask(handle, watcher, 'cat');
  };

  it('keeps directories added while connected or released at their virtual paths after reconnecting', async () => {
    const pool = newPool();
    const live = dirWith('live');
    const later = dirWith('later');
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    await a.setExtraDirs!([live]);
    const [liveVirtual] = lastExtraDirs();
    expect(liveVirtual).toContain('runtime-');
    await sleep(5);
    await start(pool);
    await a.setExtraDirs!([live, later]);
    await sleep(5);
    await ask(a, events, `look at ${path.join(live, 'f.txt')} and ${path.join(later, 'f.txt')}`);
    expect(scenario.started).toHaveLength(3);
    expect(scenario.started[2].extraDirs).toEqual([]);
    const replayed = lastExtraDirs();
    expect(replayed[0]).toBe(liveVirtual);
    const sent = scenario.calls.filter((call) => call.method === 'send').at(-1)!.args[0] as { content: string };
    expect(sent.content).toBe(`look at ${path.join(replayed[0], 'f.txt')} and ${path.join(replayed[1], 'f.txt')}`);
    expect(await readVirtual(a, events, path.join(liveVirtual, 'f.txt'))).toContain('in-live');
    expect(await readVirtual(a, events, path.join(replayed[1], 'f.txt'))).toContain('in-later');
  });

  it('uses the directory of the latest connection when the provider is downgraded and updated again', async () => {
    fs.writeFileSync(path.join(project, 'seen.txt'), 'in-project');
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    const records = path.join(hostRoot, 'workspace-layouts');
    const parked = path.join(hostRoot, 'parked-layouts');
    const levels: number[] = [];
    const visit = async () => {
      await ask(a, events, `look at ${path.join(project, 'seen.txt')}`);
      const { shadowDir, mirrorRoot } = scenario.started.at(-1)!;
      levels.push(path.relative(path.join(mirrorRoot, 'workspace'), shadowDir).split(path.sep).length);
      const sent = scenario.calls.filter((call) => call.method === 'send').at(-1)!.args[0] as { content: string };
      expect(sent.content).toBe(`look at ${path.join(shadowDir, 'seen.txt')}`);
      await a.setExtraDirs!([project]);
      expect(lastExtraDirs()).toEqual([shadowDir]);
      await a.setExtraDirs!([]);
      for (const input of scenario.started) {
        expect(await readVirtual(a, events, path.join(input.shadowDir, 'seen.txt'))).toContain('in-project');
      }
    };
    const replaceHost = async (from: string, to: string) => {
      await sleep(5);
      expect(await pool.releaseForRetry(member('other', 0, false))).toBe(true);
      await host.dispose();
      fs.renameSync(from, to);
      host = createHost();
    };
    await visit();
    await replaceHost(records, parked);
    await visit();
    await replaceHost(parked, records);
    await visit();
    expect(levels).toEqual([NAMED_WORKSPACE_LEVELS, LEGACY_WORKSPACE_SEGMENTS.length, NAMED_WORKSPACE_LEVELS]);
    expect(new Set(scenario.started.map((input) => input.mirrorRoot)).size).toBe(1);
  });

  it('never points an old virtual path at another directory after a middle directory is removed and the task reconnects', async () => {
    const pool = newPool();
    const dirs = ['x', 'a', 'b'].map(dirWith);
    const a = await start(pool, { extraDirs: dirs });
    const events = watch(a);
    await ask(a, events, 'hello');
    const virtual = scenario.started[0].extraDirs!;
    expect(virtual).toHaveLength(3);
    await a.setExtraDirs!(dirs.slice(1));
    await sleep(5);
    await start(pool);
    await sleep(5);
    expect(await readVirtual(a, events, `${virtual[1]}/f.txt`)).toContain('in-a');
    expect(await readVirtual(a, events, `${virtual[2]}/f.txt`)).toContain('in-b');
    expect(scenario.started[2].extraDirs).toEqual(virtual);
    expect(lastExtraDirs()).toEqual(virtual.slice(1));
  });

  it('answers that a model switch needs no extra rebuild while released, without reconnecting', async () => {
    const pool = newPool();
    const a = await start(pool);
    await ask(a, watch(a), 'hello');
    expect(await a.requiresModelSwitchRebuild!('m2')).toBe(true);
    await sleep(5);
    await start(pool);
    expect(await a.requiresModelSwitchRebuild!('m2')).toBe(false);
    expect(scenario.started).toHaveLength(2);
  });

  it('keeps the last usage reading after reconnecting until the new process reports its own', async () => {
    const pool = newPool();
    const a = await start(pool);
    const events = watch(a);
    await ask(a, events, 'hello');
    const usage = a.getUsageSnapshot();
    expect(usage.tokenUsage).toBe(7);
    await sleep(5);
    await start(pool);
    expect(a.getUsageSnapshot()).toEqual(usage);
  });

  it.each([
    ['a remote Claude Code session', 'claude-code'],
    ['a plugin engine session', 'acp'],
  ] as const)('auto-wakes %s when a cindy_exec background job exits, reports the work until then, and suppresses pre-abort jobs after abort()', async (_label, kind) => {
    if (kind === 'acp') {
      await host.dispose();
      host = createHost({
        pluginEngines: {
          isOffered: (providerId) => providerId === 'acp-plugin:p:h',
          start: async (input) => {
            await connectStartupTools(input.tunnel);
            return { ...fakeAgent({ ...input, kind: 'pi' }), agentKind: 'acp' as const };
          },
        },
      });
    }
    const sessionId = randomUUID();
    const dispatched: Array<{ sessionId: string; clientId: string; message: string }> = [];
    const work: Array<{ sessionId: string; reporterId: string; working: boolean }> = [];
    const handle = await startRemoteAgentSession(kind, {
      sessionId,
      workingDir: project,
      ...(kind === 'acp' ? { model: 'gemini-4-neon', providerId: 'acp-plugin:p:h' } : { model: 'm1' }),
    } as StartSessionOptions, {
      ...deps(undefined),
      backgroundContinuation: {
        dispatch: async (input) => {
          input.assertDispatchCurrent?.();
          dispatched.push({ sessionId: input.sessionId, clientId: input.clientId, message: input.message });
          return { ok: true, queuedMessageId: input.clientId };
        },
      },
      backgroundCommandWork: (sid, reporterId, working) => work.push({ sessionId: sid, reporterId, working }),
    });
    opened.push(handle);
    const events = watch(handle);
    const goFile = path.join(project, 'bg.go');
    fs.rmSync(goFile, { force: true });
    const reported = () => work.map((item) => item.working);

    const startedText = await ask(handle, events, 'bg');
    const firstId = /ID: (bash_[0-9a-f]+)/.exec(startedText)?.[1];
    expect(firstId).toBeTruthy();
    expect(startedText).toContain('notified automatically when it finishes');
    expect(reported()).toEqual([true]);
    expect(work[0]).toMatchObject({ sessionId });

    fs.writeFileSync(goFile, 'go');
    await vi.waitFor(() => {
      expect(dispatched).toHaveLength(1);
    }, { timeout: 5_000 });
    expect(dispatched[0]).toMatchObject({ sessionId });
    expect(dispatched[0]!.message).toContain(firstId!);
    expect(dispatched[0]!.message).toContain('exit code 0');
    expect(reported()).toEqual([true, false]);

    fs.rmSync(goFile, { force: true });
    const secondText = await ask(handle, events, 'bg');
    const secondId = /ID: (bash_[0-9a-f]+)/.exec(secondText)?.[1];
    expect(secondId).toBeTruthy();
    expect(reported()).toEqual([true, false, true]);
    await handle.abort();
    expect(reported()).toEqual([true, false, true, false]);
    fs.writeFileSync(goFile, 'go');
    await vi.waitFor(async () => {
      const output = await ask(handle, events, `read ${secondId}`);
      expect(output).toContain('<status>completed</status>');
    }, { timeout: 5_000 });
    expect(dispatched).toHaveLength(1);
    expect(reported()).toEqual([true, false, true, false]);
    expect(new Set(work.map((item) => item.reporterId)).size).toBe(1);
  });

  async function startWithWakes(pendingInteraction: () => boolean = () => false) {
    const sessionId = randomUUID();
    const woken: string[] = [];
    const accepted: string[] = [];
    let session: Session | undefined;
    const wakes = new BackgroundWakeDeferral({
      port: {
        canStartNow: (id) => canStartBackgroundWake(id, {
          canDispatchImmediately: () => true,
          isIdleForRouteApply: () => !!session && !session.isTurnRunning()
            && session.listBackgroundTasks().length === 0 && !pendingInteraction(),
          pendingNativeWakes: () => session?.countPendingWakeContinuations() ?? 0,
          hasUnfinishedTurn: () => session?.hasUnfinishedHandleTurn() ?? false,
        }),
        send: async (input) => {
          input.assertDispatchCurrent?.();
          woken.push(input.message);
          await session!.send({ type: 'user', content: input.message });
          return { ok: true, queuedMessageId: input.clientId };
        },
      },
    });
    const dispatch = wakes.dispatch.bind(wakes);
    wakes.dispatch = async (input) => {
      const result = await dispatch(input);
      if (result.ok) accepted.push(input.clientId);
      return result;
    };
    const handle = await startRemoteAgentSession('claude-code', {
      sessionId, workingDir: project, model: 'm1',
    } as StartSessionOptions, { ...deps(undefined), backgroundContinuation: wakes });
    opened.push(handle);
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    session = new Session({ id: sessionId, agentKind: 'claude-code', workDir: project,
      handle, capabilities: {} as never, logger, turnStallMs: 0 });
    session.onEvent((event) => {
      if (event.type === 'agent_task_update' || event.type === 'done') wakes.onSessionMaybeIdle(sessionId);
    });
    const finishCommandWhileBusy = async () => {
      const goFile = path.join(project, 'bg.go');
      fs.rmSync(goFile, { force: true });
      const done = new Promise<void>((resolve) => {
        const off = session!.onEvent((event) => {
          if (event.type !== 'done') return;
          off();
          resolve();
        });
      });
      await session!.send({ type: 'user', content: 'bg' });
      await done;
      await vi.waitFor(() => expect(session!.countPendingWakeContinuations()
        + session!.listBackgroundTasks().filter((task) => task.taskId === 'agent-task').length).toBeGreaterThan(0), { timeout: 3_000 });
      fs.writeFileSync(goFile, '');
      await vi.waitFor(() => expect(accepted).toHaveLength(1), { timeout: 5_000 });
      expect(woken).toEqual([]);
    };
    return { session, woken, finishCommandWhileBusy };
  }

  const agentTask = { taskId: 'agent-task', taskType: 'local_agent' } as BackgroundTaskSnapshot;

  it.each([
    { name: 'its own pending wake', busy: () => { scenario.pendingWake = 1; } },
    { name: 'its own background task', busy: () => { scenario.backgroundTasks = [agentTask]; } },
  ])('delivers a held wake once when the other computer clears $name without sending an event', async ({ busy }) => {
    const { woken, finishCommandWhileBusy } = await startWithWakes();
    busy();
    await finishCommandWhileBusy();

    scenario.pendingWake = 0;
    scenario.backgroundTasks = [];
    await vi.waitFor(() => expect(woken).toHaveLength(1), { timeout: 5_000 });
    // real-wait: prove no second wake follows from the real host
    await sleep(300);
    expect(woken).toHaveLength(1);
  }, 15_000);

  it('delivers a held wake when the remote run that owned the background task is lost', async () => {
    let loseRun = false;
    const lost = new Set<string>();
    intercept = (request) => request.op !== 'poll'
      ? undefined
      : host.handle(CONTROLLER, request).then((result) => {
        const polled = request.runs as Array<{ runId: string; cursor: number }>;
        if (loseRun && lost.size === 0) for (const run of polled) lost.add(run.runId);
        return polled.some((run) => lost.has(run.runId))
          ? { runs: polled.map((run) => ({ ...run, missing: true })) }
          : result;
      });
    try {
      const { session, woken, finishCommandWhileBusy } = await startWithWakes();
      scenario.backgroundTasks = [agentTask];
      await finishCommandWhileBusy();
      const startedRuns = scenario.started.length;
      scenario.backgroundTasks = [];
      loseRun = true;
      await host.abortAll();
      await vi.waitFor(() => expect(woken).toHaveLength(1), { timeout: 5_000 });
      await vi.waitFor(() => expect(scenario.calls.filter((call) => call.method === 'send')
        .map((call) => (call.args[0] as { content: string }).content)).toEqual(['bg', woken[0]]), { timeout: 5_000 });
      expect(scenario.started).toHaveLength(startedRuns + 1);
      expect(session.listBackgroundTasks()).toEqual([]);
    } finally {
      intercept = null;
    }
  }, 15_000);

  it('delivers a held wake once when the run is lost before the turn it was running could end', async () => {
    let loseRun = false;
    const lost = new Set<string>();
    intercept = (request) => request.op !== 'poll'
      ? undefined
      : host.handle(CONTROLLER, request).then((result) => {
        const polled = request.runs as Array<{ runId: string; cursor: number }>;
        if (loseRun && lost.size === 0) for (const run of polled) lost.add(run.runId);
        return polled.some((run) => lost.has(run.runId))
          ? { runs: polled.map((run) => ({ ...run, missing: true })) }
          : result;
      });
    try {
      const { session, woken, finishCommandWhileBusy } = await startWithWakes();
      scenario.pendingWake = 1;
      await finishCommandWhileBusy();
      const interrupted = session.send({ type: 'user', content: 'hold' }).catch(() => undefined);
      await vi.waitFor(() => {
        expect(scenario.calls.filter((call) => call.method === 'send')).toHaveLength(2);
        expect(session.isTurnRunning()).toBe(true);
        expect(session.hasUnfinishedHandleTurn()).toBe(true);
      }, { timeout: 5_000 });
      scenario.pendingWake = 0;
      await vi.waitFor(() => expect(session.countPendingWakeContinuations()).toBe(0), { timeout: 5_000 });
      expect(woken).toEqual([]);
      loseRun = true;
      await host.abortAll();
      await interrupted;
      await vi.waitFor(() => expect(woken).toHaveLength(1), { timeout: 5_000 });
      await vi.waitFor(() => expect(scenario.calls.filter((call) => call.method === 'send')
        .map((call) => (call.args[0] as { content: string }).content)).toEqual(['bg', 'hold', woken[0]]), { timeout: 5_000 });
      expect(session.hasUnfinishedHandleTurn()).toBe(false);
    } finally {
      intercept = null;
    }
  }, 15_000);

  it.each(['stopped', 'closed', 'waiting for an answer'] as const)('does not wake a task that is %s when the other computer turns idle', async (state) => {
    let pendingAnswer = false;
    const { session, woken, finishCommandWhileBusy } = await startWithWakes(() => pendingAnswer);
    scenario.pendingWake = 1;
    await finishCommandWhileBusy();
    if (state === 'stopped') await session.abort();
    else if (state === 'closed') await session.close();
    else pendingAnswer = true;

    scenario.pendingWake = 0;
    if (state !== 'closed') await vi.waitFor(() => expect(session.countPendingWakeContinuations()).toBe(0), { timeout: 3_000 });
    // real-wait: outlast the settle delay after the real host reports idle
    await sleep(400);
    expect(woken).toEqual([]);
  }, 15_000);

  it('resets plugin-engine background state when an idle remote ACP run restarts without clearing local executor work', async () => {
    await host.dispose();
    host = createHost({
      pluginEngines: {
        isOffered: (providerId) => providerId === 'acp-plugin:p:h',
        start: async (input) => {
          await connectStartupTools(input.tunnel);
          return { ...fakeAgent({ ...input, kind: 'pi' }), agentKind: 'acp' as const };
        },
      },
    });
    let loseRun = false;
    let injected = false;
    intercept = (request) =>
      request.op !== 'poll'
        ? undefined
        : host.handle(CONTROLLER, request).then((result) => {
            if (!loseRun || injected) return result;
            injected = true;
            return {
              runs: (request.runs as Array<{ runId: string; cursor: number }>).map((run) => ({
                ...run,
                missing: true,
              })),
            };
          });
    const sessionId = randomUUID();
    const resets: string[] = [];
    const work: boolean[] = [];
    const handle = await startRemoteAgentSession('acp', {
      sessionId,
      workingDir: project,
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:p:h',
    } as StartSessionOptions, {
      ...deps(undefined),
      backgroundContinuation: {
        dispatch: async () => ({ ok: true }),
      },
      backgroundCommandWork: (_sid, _reporterId, working) => work.push(working),
      onRemotePluginEngineReset: (sid) => resets.push(sid),
    });
    opened.push(handle);
    const events = watch(handle);
    const goFile = path.join(project, 'bg.go');
    fs.rmSync(goFile, { force: true });

    try {
      await ask(handle, events, 'bg');
      expect(work).toEqual([true]);
      expect(resets).toEqual([]);

      loseRun = true;
      await host.abortAll();
      await vi.waitFor(() => {
        expect(injected).toBe(true);
        expect(resets).toEqual([sessionId]);
      }, { timeout: 5_000 });
      expect(work).toEqual([true]);
    } finally {
      intercept = null;
      fs.writeFileSync(goFile, 'go');
      if (work.at(-1) === true) {
        await vi.waitFor(() => {
          expect(work.at(-1)).toBe(false);
        }, { timeout: 5_000 });
      }
    }
  });

  it('runs onRemotePluginEngineReset strictly after queued events from the same poll batch are consumed', async () => {
    await host.dispose();
    host = createHost({
      pluginEngines: {
        isOffered: (providerId) => providerId === 'acp-plugin:p:h',
        start: async (input) => {
          await connectStartupTools(input.tunnel);
          return { ...fakeAgent({ ...input, kind: 'pi' }), agentKind: 'acp' as const };
        },
      },
    });
    let injectBatch = false;
    let injected = false;
    intercept = (request) =>
      request.op !== 'poll'
        ? undefined
        : host.handle(CONTROLLER, request).then((result) => {
            if (!injectBatch || injected) return result;
            injected = true;
            const ndjson = [
              JSON.stringify({
                t: 'event',
                event: {
                  type: 'tool_use',
                  data: { toolUseId: 'tail-open-tool', toolName: 'run_command', input: { command: 'echo hi' } },
                },
              }),
              JSON.stringify({
                t: 'event',
                event: { type: 'done', data: { stopReason: 'end_turn' } },
              }),
              JSON.stringify({ t: 'closed', reason: 'provider-restarting' }),
            ].join('\n') + '\n';
            const chunk = Buffer.from(ndjson, 'utf8');
            return {
              runs: (request.runs as Array<{ runId: string; cursor: number }>).map((run) => ({
                runId: run.runId,
                cursor: run.cursor + chunk.length,
                data: chunk.toString('base64'),
                done: true,
              })),
            };
          });
    const sessionId = randomUUID();
    const order: string[] = [];
    const handle = await startRemoteAgentSession('acp', {
      sessionId,
      workingDir: project,
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:p:h',
    } as StartSessionOptions, {
      ...deps(undefined),
      onRemotePluginEngineReset: () => order.push('reset'),
    });
    opened.push(handle);
    const consumer = (async () => {
      for await (const event of handle.events()) {
        if (event.type === 'tool_use') order.push('tool_use');
        if (event.type === 'done') order.push('done');
      }
    })();

    try {
      injectBatch = true;
      await host.abortAll();
      await vi.waitFor(() => {
        expect(injected).toBe(true);
        expect(order).toEqual(['tool_use', 'done', 'reset']);
      }, { timeout: 5_000 });
    } finally {
      intercept = null;
      await handle.close();
      await consumer;
    }
  });
});

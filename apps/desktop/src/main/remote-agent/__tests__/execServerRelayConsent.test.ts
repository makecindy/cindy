/**
 * Codex exec-server 中继里的本机确认(供应商分享的受邀者任务)：凭证类操作等本机用户确认时，这条
 * 连接后面的消息按顺序排在它后面；允许才转给 exec-server，拒绝回 JSON-RPC 错误。
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const spawned = vi.hoisted(() => ({ lines: [] as string[], outputs: [] as PassThrough[], close: [] as Array<() => void> }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: () => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill(): void;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    spawned.outputs.push(child.stdout);
    spawned.close.push(() => { child.emit('close', 0, null); });
    child.kill = () => undefined;
    child.stdin.on('data', (chunk: Buffer) => {
      spawned.lines.push(...chunk.toString().split('\n').filter(Boolean));
    });
    return child;
  },
}));

import { AppServerClient, AppServerRequestTimeoutError } from '../../../../../../packages/maker-core/src/agents/codex/app-server/client';
import { createConsoleLogger } from '../../../../../../packages/maker-core/src/interfaces/logger';
import { RemoteAgentRunClient } from '../controller/runClient';
import { RemoteAgentPoller } from '../controller/poller';
import { parseRemoteAgentRequest } from '@cindy/device-link';
import { TunnelLinkActivity } from '../host/linkActivity';
import { ExecServerRelay, mapExecServerParams } from '../controller/execServerRelay';
import {
  applyManagedSkillOverlay,
  findPersonalOverlayTransitions,
  findShadowedPersonalOverlayDirs,
  managedSkillOverlayRequest,
  resolveLiveCodexSkill,
  type ManagedSkillOverlay,
  type ShadowedPersonalOverlay,
} from '../controller/managedSkillOverlay';
import { CODEX_RESOLVE_SKILL_PATH, createReverseHttpRouter } from '../controller/router';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorAction, type ExecutorGateDecision } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-consent-')));
  spawned.lines = [];
  spawned.outputs = [];
  spawned.close = [];
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function setup(
  authorize?: (action: ExecutorAction) => ExecutorGateDecision,
  managed?: {
    aliases: Array<{ from: string; to: string }>;
    overlays: ManagedSkillOverlay[];
    onPersonalOverlayShadowed?: (shadowed: readonly ShadowedPersonalOverlay[], workspace: ExecutorWorkspace) => void;
    onPersonalOverlayRestored?: (
      agentDirs: readonly string[],
      workspace: ExecutorWorkspace,
      options?: { clearRedirectOnly?: boolean },
    ) => void;
  },
) {
  const workspace = new ExecutorWorkspace({ workingDir: root, aliases: managed?.aliases });
  const approved = new Set<string>();
  const pending: Array<{ action: ExecutorAction; answer(allowed: boolean): void }> = [];
  const replies: Array<Record<string, unknown>> = [];
  const warnings = vi.fn();
  const isSecret = (action: ExecutorAction) => action.kind !== 'fetch' && action.kind !== 'exec' && action.path.endsWith('.env');
  const relay = new ExecServerRelay({
    codexPath: 'codex',
    cwd: root,
    workspace,
    authorize: authorize ?? ((action): ExecutorGateDecision => {
      if (!isSecret(action)) return { ok: true };
      const key = action.kind === 'exec' || action.kind === 'fetch' ? '' : action.path;
      return approved.delete(key) ? { ok: true, elevated: true } : { ok: false, reason: 'needs confirmation' };
    }),
    confirm: (action) => new Promise<boolean>((resolve) => {
      pending.push({
        action,
        answer: (allowed) => {
          if (allowed && action.kind !== 'exec' && action.kind !== 'fetch') approved.add(action.path);
          resolve(allowed);
        },
      });
    }),
    push: async (frames) => {
      for (const frame of frames) if (frame.kind === 'message' && frame.data) replies.push(JSON.parse(frame.data));
    },
    ...(managed ? {
      managedSkillOverlays: () => managed.overlays,
      ...(managed.onPersonalOverlayShadowed
        ? { onPersonalOverlayShadowed: (shadowed: readonly ShadowedPersonalOverlay[]) => managed.onPersonalOverlayShadowed!(shadowed, workspace) }
        : {}),
      ...(managed.onPersonalOverlayRestored
        ? {
            onPersonalOverlayRestored: (agentDirs: readonly string[], options?: { clearRedirectOnly?: boolean }) =>
              managed.onPersonalOverlayRestored!(agentDirs, workspace, options),
          }
        : {}),
    } : {}),
    log: { warn: warnings },
  });
  relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
  const send = (message: Record<string, unknown>) =>
    relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
  const sentIds = () => spawned.lines.map((line) => (JSON.parse(line) as { id?: unknown }).id);
  return { relay, workspace, pending, replies, send, sentIds, warnings };
}

// 测试价值：异步 realpath 后，真实 stdout 入口必须保序、背压，关闭/重连不能收到旧回复，退出不丢尾部。
// 旧用例只覆盖入站授权；最小输入是两个 JSON-RPC 输出和一次暂停的路径准备。unit，手动释放 Promise。
describe('exec-server asynchronous output projection', () => {
  it('identifies the executing computer for an unenforceable sandbox and preserves other RPC errors', async () => {
    const { relay, replies, sentIds } = setup();
    const message = 'sandbox intent cannot be enforced on this executor';
    const failure = { id: 1, error: { code: -32602, message, data: { reason: 'unsupported' } } };
    const other = { id: 2, error: { code: -32602, message: 'invalid cwd' } };
    try {
      for (const reply of [failure, other]) spawned.outputs[0].write(JSON.stringify(reply) + '\n');
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      expect(replies[0]).toEqual({ ...failure, error: { ...failure.error,
        message: expect.stringContaining('Check sandbox support and the Codex version on the executing computer'),
      } });
      expect(replies[1]).toEqual(other);
      expect(sentIds()).toEqual([]);
    } finally { relay.close(); }
  });

  function holdProjection(workspace: ExecutorWorkspace) {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const prepare = workspace.prepareAgentProjection.bind(workspace);
    const pending: Array<Promise<Awaited<ReturnType<typeof prepare>>>> = [];
    const spy = vi.spyOn(workspace, 'prepareAgentProjection').mockImplementation(() => {
      const result = waiting.then(prepare);
      pending.push(result);
      return result;
    });
    return { release, spy, pending };
  }

  it('holds output in order without blocking other connections while path resolution is waiting', async () => {
    const { relay, workspace, replies } = setup();
    const held = holdProjection(workspace);
    try {
      spawned.outputs[0].write('{"id":1,"result":"first"}\n{"id":2,"result":"second"}\n');
      await vi.waitFor(() => expect(held.pending).toHaveLength(1));
      expect(replies).toEqual([]);
      expect(relay.busy()).toBe(true);
      expect(spawned.outputs[0].isPaused()).toBe(true);
      // 另一条连接有自己的输出队列，不被这条连接的磁盘读取挡住。
      held.spy.mockRestore();
      relay.handle({ t: 'ws', connId: 'c2', kind: 'open', path: '/ws/exec-server' });
      spawned.outputs[1].write('{"id":3,"result":"other"}\n');
      await vi.waitFor(() => expect(replies.map((item) => item.id)).toEqual([3]));
      held.release();
      await vi.waitFor(() => expect(replies.map((item) => item.id)).toEqual([3, 1, 2]));
      await vi.waitFor(() => expect(relay.busy()).toBe(false));
      expect(spawned.outputs[0].isPaused()).toBe(false);
    } finally {
      held.release();
      held.spy.mockRestore();
      relay.close();
    }
  });

  it.each(['close', 'reset'] as const)('discards old output after %s and reusing the connection id', async (action) => {
    const { relay, workspace, replies } = setup();
    const held = holdProjection(workspace);
    try {
      spawned.outputs[0].write('{"id":1,"result":"old"}\n');
      await vi.waitFor(() => expect(held.pending).toHaveLength(1));
      if (action === 'reset') relay.reset();
      else relay.handle({ t: 'ws', connId: 'c1', kind: 'close' });
      held.spy.mockRestore();
      relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
      spawned.outputs[1].write('{"id":2,"result":"new"}\n');
      held.release();
      await Promise.all(held.pending);
      await vi.waitFor(() => expect(replies).toEqual([{ id: 2, result: 'new' }]));
    } finally {
      held.release();
      held.spy.mockRestore();
      relay.close();
    }
  });

  it('finishes projecting the final reply before closing an exited exec-server connection', async () => {
    const { relay, workspace, replies } = setup();
    const held = holdProjection(workspace);
    try {
      spawned.outputs[0].write('{"id":1,"result":"last"}\n');
      await vi.waitFor(() => expect(held.pending).toHaveLength(1));
      spawned.close[0]();
      expect(relay.busy()).toBe(true);
      held.release();
      await vi.waitFor(() => expect(replies).toEqual([{ id: 1, result: 'last' }]));
      await vi.waitFor(() => expect(relay.busy()).toBe(false));
    } finally {
      held.release();
      held.spy.mockRestore();
      relay.close();
    }
  });

  it('closes only the failed connection without sending an unprojected reply', async () => {
    const { relay, workspace, replies, send, sentIds } = setup();
    const prepare = vi.spyOn(workspace, 'prepareAgentProjection').mockRejectedValueOnce(new Error('path preparation failed'));
    try {
      relay.handle({ t: 'ws', connId: 'c2', kind: 'open', path: '/ws/exec-server' });
      spawned.outputs[0].write('{"id":1,"result":"local path"}\n');
      spawned.outputs[1].write('{"id":2,"result":"other"}\n');
      await vi.waitFor(() => expect(replies).toEqual([{ id: 2, result: 'other' }]));
      send({ id: 3, method: 'fs/exists', params: { path: root } });
      expect(sentIds()).toEqual([]);
    } finally {
      prepare.mockRestore();
      relay.close();
    }
  });
});

describe('exec-server relay with confirmation on this computer', () => {
  // Refs #15392. Unit: an out-of-workspace walk must stay gated while the hosted
  // request receives evidence of the actual prompt. A busy child alone supplies none.
  it.each(['short', 'allow', 'deny', 'cancel', 'long-approval', 'disconnect', 'old-controller', 'silent-child'] as const)('reports only a live local walk approval (%s)', async outcome => {
    vi.useFakeTimers();
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const gate = new ExecutorGate(workspace, 'normal');
    const activity = new TunnelLinkActivity();
    let answer!: (allow: boolean) => void;
    const executor = new RemoteExecutor({ workspace, gate, rgPath: 'unused',
      confirm: () => new Promise(resolve => { answer = resolve; }) });
    const replies: unknown[] = [];
    const relay = new ExecServerRelay({ codexPath: 'codex', cwd: root, workspace,
      authorize: action => executor.check(action),
      confirm: (...args) => executor.confirm(...args),
      push: async frames => { for (const frame of frames) if (frame.data) replies.push(JSON.parse(frame.data)); },
    });
    const runId = '00000000-0000-4000-8000-000000000001';
    const poller = new RemoteAgentPoller(async ([raw]) => {
      const poll = parseRemoteAgentRequest(raw);
      if (poll.op !== 'poll') throw new Error('expected poll');
      if (poll.runs[0].walkApproval) activity.walkApproval(poll.runs[0].walkApproval);
      await new Promise(resolve => setTimeout(resolve, poll.waitMs));
      return { runs: [] };
    });
    let respond!: (line: string) => void;
    let requestId!: number;
    const client = new AppServerClient({
      logger: createConsoleLogger(),
      createTransport: () => ({
        onLine(handler) { respond = handler; return () => {}; },
        onStderr: () => () => {}, onClose: () => () => {}, close: async () => {},
        writeLine: async line => { requestId = JSON.parse(line).id; },
      }),
    });
    client.start();
    try {
      const turn = client.request('turn/start', {}, { timeoutMs: 60_000, extendWhileProgress: {
        idleMs: 30_000, maxMs: 300_000, lastProgressAt: () => activity.snapshot().lastActivityAt,
        lastApprovalAt: () => activity.snapshot().lastWalkApprovalAt,
      } }).catch((error: Error) => error);
      const run = new RemoteAgentRunClient(runId, poller, {
        onWs: item => relay.handle(item), onClosed() {}, onState() {}, onEvent() {},
        onRequest: async () => ({ type: 'callback' }),
        walkApproval: outcome === 'old-controller' ? undefined : () => relay.walkApproval(),
      }, () => runId);
      poller.register(run);
      const data = JSON.stringify({ id: 81, method: 'fs/walk',
        params: { path: outcome === 'silent-child' ? root : path.dirname(root) } });
      const deliver = (frame: Record<string, unknown>) =>
        run.onData(Buffer.from(JSON.stringify({ t: 'ws', connId: 'c1', ...frame }) + '\n'), false);
      deliver({ kind: 'open', path: '/ws/exec-server' });
      activity.connection('c1', false);
      activity.agentMessage('c1', data);
      deliver({ kind: 'message', data });
      await vi.advanceTimersByTimeAsync(0);
      expect(typeof answer === 'function').toBe(outcome !== 'silent-child');
      if (outcome === 'disconnect') {
        await vi.advanceTimersByTimeAsync(40_001);
        poller.unregister(runId);
        activity.connection('c1', true);
        relay.reset();
      }
      await vi.advanceTimersByTimeAsync(outcome === 'short' ? 4_000 : outcome === 'long-approval' ? 540_000 : 70_000);
      if (outcome === 'old-controller' || outcome === 'silent-child' || outcome === 'disconnect') {
        expect(await turn).toBeInstanceOf(AppServerRequestTimeoutError);
        return;
      }
      expect(spawned.lines).toEqual([]);
      if (outcome === 'cancel') await executor.close();
      answer(outcome !== 'deny');
      await vi.advanceTimersByTimeAsync(0);
      expect(relay.walkApproval()).toBeUndefined();
      expect(spawned.lines.length).toBe(outcome === 'allow' || outcome === 'short' || outcome === 'long-approval' ? 1 : 0);
      if (outcome === 'deny' || outcome === 'cancel') {
        expect(replies).toMatchObject([{ id: 81, error: { code: -32001 } }]);
      }
      respond(JSON.stringify({ id: requestId, result: { turn: { id: 'turn' } } }));
      expect(await turn).toEqual({ turn: { id: 'turn' } });
    } finally {
      poller.unregister(runId);
      await client.close();
      relay.close();
      await executor.close();
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === 'win32')('replies to an invalid Windows path and continues the next request', async () => {
    const { relay, replies, send, sentIds } = setup();
    try {
      send({ id: 1, method: 'fs/writeFile', params: { path: 'C:/Agent/Temp/claude/scratchpad/marker.txt', dataBase64: '' } });
      send({ id: 2, method: 'fs/readFile', params: { path: path.join(root, 'normal.txt') } });
      await vi.waitFor(() => expect(replies).toEqual([{ id: 1, error: { code: -32602, message: 'Windows absolute paths must be mapped before use' } }]));
      expect(sentIds()).toContain(2);
    } finally {
      relay.close();
    }
  });

  it('uses an explicit session consent for subsequent Codex credential requests', async () => {
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const gate = new ExecutorGate(workspace, 'full', Date.now, { confirmCredentials: true });
    const confirm = vi.fn(async () => 'session' as const);
    const executor = new RemoteExecutor({ workspace, gate, rgPath: 'unused', confirm });
    const relay = new ExecServerRelay({
      codexPath: 'codex', cwd: root, workspace,
      authorize: (action) => executor.check(action),
      confirm: (action) => executor.confirm(action),
      push: async () => undefined,
    });
    try {
      relay.handle({ t: 'ws', connId: 'credentials', kind: 'open', path: '/ws/exec-server' });
      for (const [id, file] of [[1, '.env'], [2, '.env.production']] as const) {
        relay.handle({
          t: 'ws', connId: 'credentials', kind: 'message',
          data: JSON.stringify({ id, method: 'fs/readFile', params: { path: path.join(root, file) } }),
        });
      }
      await vi.waitFor(() => expect(spawned.lines.map((line) => JSON.parse(line).id)).toEqual([1, 2]));
      expect(confirm).toHaveBeenCalledTimes(1);
    } finally {
      relay.close();
      await executor.close();
    }
  });
  it('passes ordinary messages straight through', () => {
    const { send, sentIds, pending } = setup();
    send({ id: 1, method: 'fs/readFile', params: { path: path.join(root, 'a.txt') } });
    send({ method: 'initialized', params: {} });
    expect(sentIds()).toEqual([1, undefined]);
    expect(pending).toEqual([]);
  });

  it('does not read old file content while a write is awaiting consent or after it is denied', async () => {
    const target = path.join(root, 'denied.txt');
    fs.writeFileSync(target, 'old content');
    const { relay, send, pending, replies, sentIds } = setup(() => ({ ok: false, reason: 'write denied' }));
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      send({ id: 1, method: 'fs/writeFile', params: { path: target, dataBase64: Buffer.from('new content').toString('base64') } });
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      expect(read).not.toHaveBeenCalledWith(target);
      pending[0].answer(false);
      await vi.waitFor(() => expect(replies).toEqual([{ id: 1, error: { code: -32001, message: 'write denied' } }]));
      expect(read).not.toHaveBeenCalledWith(target);
      expect(sentIds()).toEqual([]);
    } finally {
      read.mockRestore();
      relay.close();
    }
  });

  it('reads old content only after the earlier confirmation has released the queued write', async () => {
    const target = path.join(root, 'queued.txt');
    fs.writeFileSync(target, 'old content');
    const { relay, send, pending, sentIds } = setup();
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      send({ id: 1, method: 'fs/readFile', params: { path: path.join(root, '.env') } });
      send({ id: 2, method: 'fs/writeFile', params: { path: target, dataBase64: Buffer.from('new content').toString('base64') } });
      await vi.waitFor(() => expect(pending).toHaveLength(1));
      expect(read).not.toHaveBeenCalledWith(target);
      pending[0].answer(true);
      await vi.waitFor(() => expect(sentIds()).toEqual([1, 2]));
      expect(read).toHaveBeenCalledWith(target);
    } finally {
      read.mockRestore();
      relay.close();
    }
  });

  it('checks fs/open replace as a write before allowing the handle stream', async () => {
    const { send, pending, replies } = setup();
    send({ id: 1, method: 'fs/open', params: { handleId: 'h1', mode: 'replace', path: path.join(root, '.env') } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0].action).toEqual({ kind: 'write', path: path.join(root, '.env') });
    pending[0].answer(false);
    await vi.waitFor(() => expect(replies).toEqual([{ id: 1, error: { code: -32001, message: 'needs confirmation' } }]));
  });

  it('keeps later messages behind one that waits for the user, then forwards them in order', async () => {
    const { send, sentIds, pending } = setup();
    send({ id: 1, method: 'fs/readFile', params: { path: path.join(root, '.env') } });
    send({ id: 2, method: 'fs/readFile', params: { path: path.join(root, 'a.txt') } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(sentIds()).toEqual([]);
    pending[0].answer(true);
    await vi.waitFor(() => expect(sentIds()).toEqual([1, 2]));
  });

  it('answers with an error when the user declines and carries on with the rest', async () => {
    const { send, sentIds, pending, replies } = setup();
    send({ id: 1, method: 'fs/readFile', params: { path: path.join(root, '.env') } });
    send({ id: 2, method: 'fs/readFile', params: { path: path.join(root, 'a.txt') } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    pending[0].answer(false);
    await vi.waitFor(() => expect(sentIds()).toEqual([2]));
    expect(replies).toEqual([{ id: 1, error: { code: -32001, message: 'needs confirmation' } }]);
  });

  it('drops what is still waiting when the connection closes', async () => {
    const { relay, send, sentIds, pending } = setup();
    send({ id: 1, method: 'fs/readFile', params: { path: path.join(root, '.env') } });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    relay.handle({ t: 'ws', connId: 'c1', kind: 'close' });
    pending[0].answer(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sentIds()).toEqual([]);
  });
});

describe('exec-server relay summary (#5764)', () => {
  function relayWith(opts: { allow: boolean; pushMs: number }) {
    let clock = 0;
    const warn = vi.fn();
    const relay = new ExecServerRelay({
      codexPath: 'codex',
      cwd: root,
      workspace: new ExecutorWorkspace({ workingDir: root }),
      authorize: (): ExecutorGateDecision => (opts.allow ? { ok: true } : { ok: false, reason: 'outside the workspace' }),
      push: async () => {
        clock += opts.pushMs;
      },
      now: () => clock,
      log: { warn },
    });
    relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
    const send = (message: Record<string, unknown>) =>
      relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
    return { relay, warn, send };
  }

  it('logs the first slow push right away and a summary with refusals when the task ends', async () => {
    const { relay, warn, send } = relayWith({ allow: false, pushMs: 2_500 });
    send({ id: 1, method: 'fs/walk', params: { path: path.join(root, '..', 'skills') } });
    await vi.waitFor(() => expect(relay.stats().pushes).toBe(1));
    expect(warn).toHaveBeenCalledWith('remote agent: exec-server push slow', { pushMs: 2_500, frames: 1 });
    relay.close();
    expect(relay.stats()).toEqual({ requests: 1, rejected: 1, pushes: 1, pushMaxMs: 2_500, pushAvgMs: 2_500, slowPushes: 1 });
    expect(warn).toHaveBeenLastCalledWith('remote agent: exec-server relay summary', relay.stats());
  });

  it('stays quiet when the link was fast and nothing was refused', () => {
    const { relay, warn, send } = relayWith({ allow: true, pushMs: 10 });
    send({ id: 1, method: 'fs/readFile', params: { path: path.join(root, 'a.txt') } });
    relay.close();
    expect(relay.stats()).toMatchObject({ requests: 1, rejected: 0, slowPushes: 0 });
    expect(warn).not.toHaveBeenCalled();
  });
});

// 测试价值：对方的 Codex 经执行环境找项目 Skill(`.agents/skills` 先 getMetadata，再 canonicalize、walk)，
// 托管 Skill 只有逐个目录的路径映射，修复前上级目录在项目里不存在就整个看不到(#13718)。入口是中继的
// 真实收发；最小输入是三条 NotFound 回包与一条带项目 Skill 的 walk 回包。unit，exec-server 用内存假进程。
describe('managed Skills in the agent project Skill directory (#13718)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
  function managedSetup() {
    const shadow = '/agent/runs/task-1/workspace';
    // 托管 Skill 在项目之外(这台电脑的插件目录)；工作目录就是项目。
    const skill = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-skill-'))), 'learn');
    cleanups.push(() => fs.rmSync(path.dirname(skill), { recursive: true, force: true }));
    fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: learn\n---\n');
    fs.writeFileSync(path.join(skill, 'scripts', 'run.sh'), 'echo hi\n');
    // 文件名里的 `%41` 不能被对方解成 `A`。
    fs.writeFileSync(path.join(skill, 'scripts', '50%41.md'), '');
    const agentDir = `${shadow}/.agents/skills/cindy-learn`;
    const project = root;
    const context = setup(undefined, {
      aliases: [{ from: agentDir, to: skill }, { from: shadow, to: project }],
      overlays: [{ agentDir, localDir: skill }],
    });
    // 虚拟工作区：回包里的本机路径投影回对方的路径。
    context.workspace.setVirtualRoot('/agent/runs/task-1');
    const reply = async (id: number, line: Record<string, unknown>) => {
      spawned.outputs[0].write(JSON.stringify({ id, ...line }) + '\n');
      // 回包经过真实的异步路径投影；Windows 还要解析长路径和 8.3 短名。
      // CI 的 1s 查询期限会先于文件系统返回；只为 Windows 留出 5s，仍要求对应 id 到达。
      await vi.waitFor(() => expect(
        context.replies.some((item) => item.id === id),
        `waiting for relay reply ${id}; received ids: ${context.replies.map((item) => item.id).join(', ')}; warnings ${JSON.stringify(context.warnings.mock.calls)}`,
      ).toBe(true), { timeout: process.platform === 'win32' ? 5_000 : 1_000 });
      return context.replies.find((item) => item.id === id)!;
    };
    return { ...context, shadow, project, reply, uri: (agentPath: string) => `file://${agentPath}` };
  }
  const notFound = { error: { code: -32004, message: 'No such file or directory (os error 2)' } };

  it('answers for the Skill directory when the project has none, and leaves other directories alone', async () => {
    const { relay, send, reply, shadow, uri } = managedSetup();
    try {
      send({ id: 1, method: 'fs/getMetadata', params: { path: uri(`${shadow}/.agents/skills`) } });
      expect((await reply(1, notFound)).result).toMatchObject({ isDirectory: true, isFile: false });
      send({ id: 2, method: 'fs/canonicalize', params: { path: uri(`${shadow}/.agents/skills`) } });
      expect((await reply(2, notFound)).result).toEqual({ path: uri(`${shadow}/.agents/skills`) });
      send({ id: 3, method: 'fs/walk', params: { path: uri(`${shadow}/.agents/skills`), options: { maxDepth: 6, maxEntries: 100, pruneHiddenDirectories: true } } });
      expect((await reply(3, notFound)).result).toEqual({
        entries: [
          { path: uri(`${shadow}/.agents/skills/cindy-learn`), kind: 'directory' },
          { path: uri(`${shadow}/.agents/skills/cindy-learn/SKILL.md`), kind: 'file' },
          { path: uri(`${shadow}/.agents/skills/cindy-learn/scripts`), kind: 'directory' },
          { path: uri(`${shadow}/.agents/skills/cindy-learn/scripts/50%2541.md`), kind: 'file' },
          { path: uri(`${shadow}/.agents/skills/cindy-learn/scripts/run.sh`), kind: 'file' },
        ],
        errors: [],
        truncated: false,
      });
      // 只补 `.agents/skills` 这一层：上一层与其他目录的回包原样转回。
      send({ id: 4, method: 'fs/getMetadata', params: { path: uri(`${shadow}/.agents`) } });
      expect(await reply(4, notFound)).toEqual({ id: 4, ...notFound });
      send({ id: 5, method: 'fs/walk', params: { path: uri(shadow), options: { maxDepth: 6, maxEntries: 100, pruneHiddenDirectories: false } } });
      expect(await reply(5, notFound)).toEqual({ id: 5, ...notFound });
    } finally { relay.close(); }
  });

  it('adds the managed Skills next to the project ones and replaces a same-named project directory', async () => {
    const { relay, send, reply, shadow, project, uri } = managedSetup();
    try {
      send({ id: 1, method: 'fs/walk', params: { path: uri(`${shadow}/.agents/skills`), options: { maxDepth: 1, maxEntries: 100, pruneHiddenDirectories: true } } });
      const local = (relative: string) => `file://${path.join(project, '.agents', 'skills', relative)}`;
      const result = (await reply(1, { result: { entries: [
        { path: local('release'), kind: 'directory' },
        { path: local('release/SKILL.md'), kind: 'file' },
        { path: local('cindy-learn'), kind: 'directory' },
        { path: local('cindy-learn/OTHER.md'), kind: 'file' },
      ], errors: [], truncated: false } })).result as { entries: Array<{ path: string }> };
      expect(result.entries.map((entry) => entry.path)).toEqual([
        uri(`${shadow}/.agents/skills/release`),
        uri(`${shadow}/.agents/skills/release/SKILL.md`),
        uri(`${shadow}/.agents/skills/cindy-learn`),
        uri(`${shadow}/.agents/skills/cindy-learn/SKILL.md`),
        // maxDepth 1：再下一层不列。
        uri(`${shadow}/.agents/skills/cindy-learn/scripts`),
      ]);
    } finally { relay.close(); }
  });

  it('keeps the existing hosted Skill mount when the project shares its Claude directory (#13749)', async () => {
    const { relay, send, reply, shadow, project, uri } = managedSetup();
    const logical = uri(`${shadow}/.agents/skills`);
    const canonical = uri(`${shadow}/.claude/skills`);
    const native = { result: { path: uri(`${project}/.claude/skills`) } };
    try {
      send({ id: 1, method: 'fs/canonicalize', params: { path: logical, sandbox: null } });
      expect(await reply(1, native)).toEqual({ id: 1, result: { path: logical } });
      send({ id: 2, method: 'fs/canonicalize', params: { path: canonical, sandbox: null } });
      expect(await reply(2, native)).toEqual({ id: 2, result: { path: canonical } });
    } finally { relay.close(); }
  });

  // 测试价值
  // - 生产入口与可观察结果：ExecServerRelay 经 managedSkillOverlay 处理任务电脑个人全局 Skill（managed: false）；
  //   覆盖预同步 files 清单、命名空间共存（org/local 与 org/remote）、Windows 盘符大小写、maxEntries: 0 截断、
  //   %41 字符 URI 投影、运行中项目新增同名目录后立刻撤销个人别名（fs/walk 后及未 walk 前的 fs/readFile / fs/writeFile
  //   均落到项目目录），以及 default 权限档下真实 ExecutorGate 对 ~/.agents/skills、.env 与 ~/.codex/skills 的边界。
  // - Bug／规则依据：远端 Codex 仅经 exec-server 读仓库 Skill；运行中项目新增同名目录时，若只改 walk 清单而不撤销
  //   shadowAliases，后续 fs/readFile / fs/writeFile 会仍被个人别名劫持到全局目录；URI 投影未转义 `%` 会破坏含 `%41` 的文件名。
  // - 现有覆盖缺口：上方用例只测 managed=undefined 覆盖同名项目目录，未覆盖实时撤销个人别名后的真实读写目标、
  //   命名空间共存、files 预同步清单、maxEntries: 0、% 转义及 default 档 ExecutorGate 边界。
  // - 最小失败输入：一条 managed:false 个人全局 Skill 在运行中出现项目同名目录后的 fs/walk + fs/readFile + fs/writeFile、
  //   一个命名空间 Skill、一个含 `%41` 的文件及 default 档 ExecutorGate。
  // - tier：unit（与同文件共用内存假 exec-server）。
  it('overlays personal global Skills, revokes shadowed aliases for live reads/writes, preserves % URIs, and respects default ExecutorGate', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-personal-skill-')));
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
    const review = path.join(base, '.agents', 'skills', 'plan-exec-review');
    const shadowed = path.join(base, '.agents', 'skills', 'same-name');
    const beforeWalk = path.join(base, '.agents', 'skills', 'live-before-walk');
    const nestedRemote = path.join(base, '.agents', 'skills', 'org', 'remote');
    const codexOnly = path.join(base, '.codex', 'skills', 'codex-only');
    fs.mkdirSync(path.join(review, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(review, 'SKILL.md'), '---\nname: plan-exec-review\n---\n');
    fs.writeFileSync(path.join(review, 'agents', 'openai.yaml'), 'policy:\n  allow_implicit_invocation: false\n');
    fs.writeFileSync(path.join(review, '.env'), 'SECRET=1\n');
    fs.mkdirSync(shadowed, { recursive: true });
    fs.writeFileSync(path.join(shadowed, 'SKILL.md'), 'GLOBAL_SAME_NAME\n');
    fs.mkdirSync(beforeWalk, { recursive: true });
    fs.writeFileSync(path.join(beforeWalk, 'SKILL.md'), 'GLOBAL_BEFORE_WALK\n');
    fs.mkdirSync(nestedRemote, { recursive: true });
    fs.writeFileSync(path.join(nestedRemote, 'SKILL.md'), '---\nname: remote\n---\n');
    fs.mkdirSync(codexOnly, { recursive: true });
    fs.writeFileSync(path.join(codexOnly, 'SKILL.md'), '---\nname: codex-only\n---\n');

    const shadow = 'C:/Agent/Runs/task-1/workspace';
    const projectSame = path.join(root, '.agents', 'skills', 'same-name');
    const projectBeforeWalk = path.join(root, '.agents', 'skills', 'live-before-walk');
    const projectOrgLocal = path.join(root, '.agents', 'skills', 'org', 'local');
    fs.mkdirSync(projectOrgLocal, { recursive: true });
    fs.writeFileSync(path.join(projectOrgLocal, 'SKILL.md'), 'PROJECT_ORG_LOCAL\n');

    const overlays: ManagedSkillOverlay[] = [
      {
        agentDir: `${shadow}/.agents/skills/plan-exec-review`,
        rootDir: `${shadow}/.agents/skills`,
        localDir: review,
        projectDir: path.join(root, '.agents', 'skills', 'plan-exec-review'),
        managed: false,
        files: ['SKILL.md', 'agents/openai.yaml', '50%41 note.md'],
        skipCredentials: true,
      },
      {
        agentDir: `${shadow}/.agents/skills/same-name`,
        rootDir: `${shadow}/.agents/skills`,
        localDir: shadowed,
        projectDir: projectSame,
        managed: false,
        files: ['SKILL.md'],
      },
      {
        agentDir: `${shadow}/.agents/skills/live-before-walk`,
        rootDir: `${shadow}/.agents/skills`,
        localDir: beforeWalk,
        projectDir: projectBeforeWalk,
        managed: false,
        files: ['SKILL.md'],
      },
      {
        agentDir: `${shadow}/.agents/skills/org/remote`,
        rootDir: `${shadow}/.agents/skills`,
        localDir: nestedRemote,
        projectDir: path.join(root, '.agents', 'skills', 'org', 'remote'),
        managed: false,
        files: ['SKILL.md'],
      },
      {
        agentDir: `${shadow}/.codex/skills/codex-only`,
        rootDir: `${shadow}/.codex/skills`,
        localDir: codexOnly,
        projectDir: path.join(root, '.codex', 'skills', 'codex-only'),
        managed: false,
        files: ['SKILL.md'],
      },
    ];
    const activeOverlays = [...overlays];
    const shadowedRedirects = new Map<string, string | undefined>();
    const context = setup(undefined, {
      aliases: [
        ...overlays.map((item) => ({ from: item.agentDir, to: item.localDir })),
        { from: shadow, to: root },
      ],
      overlays: activeOverlays,
      onPersonalOverlayShadowed: (shadowedList, workspace) => {
        const effective = shadowedList.map((item) => (
          item.preserveExistingRedirect && shadowedRedirects.has(item.agentDir)
            ? { agentDir: item.agentDir, redirectProjectDir: shadowedRedirects.get(item.agentDir) }
            : item
        ));
        const changed = effective.filter(
          (item) => !shadowedRedirects.has(item.agentDir) || shadowedRedirects.get(item.agentDir) !== item.redirectProjectDir,
        );
        if (!changed.length) return;
        const removed = new Set(changed.map((item) => item.agentDir));
        for (const item of changed) shadowedRedirects.set(item.agentDir, item.redirectProjectDir);
        const redirects = changed
          .filter((item) => item.redirectProjectDir)
          .map((item) => ({ from: item.agentDir, to: item.redirectProjectDir! }));
        workspace.addAliases(redirects, removed);
      },
      onPersonalOverlayRestored: (agentDirs, workspace, options) => {
        if (options?.clearRedirectOnly) {
          const staleRedirects = agentDirs.filter((dir) => shadowedRedirects.get(dir) !== undefined);
          if (!staleRedirects.length) return;
          for (const dir of staleRedirects) shadowedRedirects.set(dir, undefined);
          workspace.addAliases([], new Set(staleRedirects));
          return;
        }
        const toRestore = new Set(agentDirs.filter((dir) => shadowedRedirects.has(dir)));
        if (!toRestore.size) return;
        const restored: Array<{ from: string; to: string }> = [];
        for (const overlay of activeOverlays) {
          if (overlay.managed !== false || !toRestore.has(overlay.agentDir)) continue;
          shadowedRedirects.delete(overlay.agentDir);
          restored.push({ from: overlay.agentDir, to: overlay.localDir });
        }
        if (restored.length) workspace.addAliases(restored, toRestore);
      },
    });
    context.workspace.setVirtualRoot('C:/Agent/Runs/task-1');
    const { send } = context;
    const reply = async (id: number, line: Record<string, unknown>) => {
      spawned.outputs[0].write(JSON.stringify({ id, ...line }) + '\n');
      await vi.waitFor(() => expect(context.replies.some((item) => item.id === id)).toBe(true));
      return context.replies.find((item) => item.id === id)!;
    };
    const forwardedById = (id: number) => spawned.lines
      .map((line) => JSON.parse(line) as { id?: number; params?: { path?: string } })
      .find((item) => item.id === id);
    const uri = (agentPath: string) => `file:///${agentPath}`;
    try {
      // 1. Windows 盘符大小写差异（file:///c:/... vs C:/...）也能命中 overlay。
      send({ id: 1, method: 'fs/getMetadata', params: { path: 'file:///c:/agent/runs/task-1/workspace/.agents/skills' } });
      expect((await reply(1, notFound)).result).toMatchObject({ isDirectory: true, isFile: false });

      // 2. 启动后项目尚未创建 same-name：fs/readFile 经个人别名落到全局目录。
      send({ id: 2, method: 'fs/readFile', params: { path: uri(`${shadow}/.agents/skills/same-name/SKILL.md`) } });
      expect(forwardedById(2)?.params?.path).toBe(pathToFileURL(path.join(shadowed, 'SKILL.md')).href);

      // 3. 运行中项目新增 same-name：fs/walk 保留项目条目并撤销个人别名，命名空间 org/local 与 org/remote 共存。
      fs.mkdirSync(projectSame, { recursive: true });
      fs.writeFileSync(path.join(projectSame, 'SKILL.md'), 'PROJECT_SAME_NAME\n');
      send({ id: 3, method: 'fs/walk', params: { path: uri(`${shadow}/.agents/skills`), options: { maxDepth: 6, maxEntries: 100, pruneHiddenDirectories: true } } });
      const walkAgents = (await reply(3, {
        result: {
          entries: [
            { path: pathToFileURL(projectSame).href, kind: 'directory' },
            { path: pathToFileURL(path.join(projectSame, 'PROJECT_ONLY.md')).href, kind: 'file' },
            { path: pathToFileURL(path.join(root, '.agents', 'skills', 'org')).href, kind: 'directory' },
            { path: pathToFileURL(projectOrgLocal).href, kind: 'directory' },
            { path: pathToFileURL(path.join(projectOrgLocal, 'SKILL.md')).href, kind: 'file' },
          ],
          errors: [],
          truncated: false,
        },
      })).result as { entries: Array<{ path: string }> };
      const agentPaths = walkAgents.entries.map((entry) => entry.path);
      expect(agentPaths).toContain(uri(`${shadow}/.agents/skills/same-name/PROJECT_ONLY.md`));
      expect(agentPaths).not.toContain(uri(`${shadow}/.agents/skills/same-name/SKILL.md`));
      expect(agentPaths).toContain(uri(`${shadow}/.agents/skills/plan-exec-review/SKILL.md`));
      expect(agentPaths).toContain(uri(`${shadow}/.agents/skills/plan-exec-review/agents/openai.yaml`));
      expect(agentPaths).toContain(uri(`${shadow}/.agents/skills/plan-exec-review/50%2541%20note.md`));
      expect(agentPaths).not.toContain(uri(`${shadow}/.agents/skills/plan-exec-review/.env`));
      // 命名空间共存且中间目录 org 不重复。
      expect(agentPaths).toContain(uri(`${shadow}/.agents/skills/org/local/SKILL.md`));
      expect(agentPaths).toContain(uri(`${shadow}/.agents/skills/org/remote/SKILL.md`));
      expect(agentPaths.filter((entry) => entry.toLowerCase() === uri(`${shadow}/.agents/skills/org`).toLowerCase())).toHaveLength(1);

      // 4. 随后对同一 URI 的 fs/readFile 与 fs/writeFile 均落到项目目录，不再被个人别名劫持到全局目录。
      send({ id: 4, method: 'fs/readFile', params: { path: uri(`${shadow}/.agents/skills/same-name/SKILL.md`) } });
      expect(forwardedById(4)?.params?.path).toBe(pathToFileURL(path.join(projectSame, 'SKILL.md')).href);
      send({
        id: 5,
        method: 'fs/writeFile',
        params: { path: uri(`${shadow}/.agents/skills/same-name/SKILL.md`), dataBase64: Buffer.from('updated').toString('base64') },
      });
      expect(forwardedById(5)?.params?.path).toBe(pathToFileURL(path.join(projectSame, 'SKILL.md')).href);

      // 5. 未经 fs/walk 前项目新增 live-before-walk：直接 fs/readFile 也立刻让位于项目目录；
      //    同会话内删除项目同名目录后：
      //    - 先执行 fs/getMetadata、fs/writeFile 或 process/start 重建项目 Skill 时，不得误恢复全局别名而覆盖个人目录；
      //    - 随后经 fs/walk 或直接 fs/readFile 读取时，立即恢复个人全局 Skill（无需重连）。
      fs.mkdirSync(projectBeforeWalk, { recursive: true });
      fs.writeFileSync(path.join(projectBeforeWalk, 'SKILL.md'), 'PROJECT_BEFORE_WALK\n');
      send({ id: 6, method: 'fs/readFile', params: { path: uri(`${shadow}/.agents/skills/live-before-walk/SKILL.md`) } });
      expect(forwardedById(6)?.params?.path).toBe(pathToFileURL(path.join(projectBeforeWalk, 'SKILL.md')).href);

      fs.rmSync(projectSame, { recursive: true, force: true });
      // 删除后直接用 fs/getMetadata + fs/writeFile + process/start 重建项目路径：仍落到项目目录，绝不覆盖全局 `shadowed`。
      send({ id: 90, method: 'fs/getMetadata', params: { path: uri(`${shadow}/.agents/skills/same-name/SKILL.md`) } });
      expect(forwardedById(90)?.params?.path).toBe(pathToFileURL(path.join(projectSame, 'SKILL.md')).href);
      send({
        id: 91,
        method: 'fs/writeFile',
        params: { path: uri(`${shadow}/.agents/skills/same-name/SKILL.md`), dataBase64: Buffer.from('RECREATED_PROJECT').toString('base64') },
      });
      expect(forwardedById(91)?.params?.path).toBe(pathToFileURL(path.join(projectSame, 'SKILL.md')).href);
      send({
        id: 92,
        method: 'process/start',
        params: {
          processId: 'p-recreate',
          cwd: shadow,
          argv: ['powershell', '-Command', `New-Item -ItemType Directory -Force ${shadow}/.agents/skills/same-name`],
        },
      });
      const forwardedRecreate = spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 92);
      const recreateArgv = (forwardedRecreate?.params?.argv?.join(' ') ?? '').replace(/\\/g, '/');
      expect(recreateArgv).toContain(projectSame.replace(/\\/g, '/'));
      expect(recreateArgv).not.toContain(shadowed.replace(/\\/g, '/'));

      send({ id: 9, method: 'fs/walk', params: { path: uri(`${shadow}/.agents/skills`), options: { maxDepth: 6, maxEntries: 100, pruneHiddenDirectories: true } } });
      const restoredWalk = (await reply(9, {
        result: {
          entries: [
            { path: pathToFileURL(path.join(root, '.agents', 'skills', 'org')).href, kind: 'directory' },
            { path: pathToFileURL(projectOrgLocal).href, kind: 'directory' },
            { path: pathToFileURL(path.join(projectOrgLocal, 'SKILL.md')).href, kind: 'file' },
          ],
          errors: [],
          truncated: false,
        },
      })).result as { entries: Array<{ path: string }> };
      expect(restoredWalk.entries.map((entry) => entry.path)).toContain(uri(`${shadow}/.agents/skills/same-name/SKILL.md`));
      send({ id: 10, method: 'fs/readFile', params: { path: uri(`${shadow}/.agents/skills/same-name/SKILL.md`) } });
      expect(forwardedById(10)?.params?.path).toBe(pathToFileURL(path.join(shadowed, 'SKILL.md')).href);

      // 删除 → walk/read 恢复全局别名后，再用 fs/writeFile 或新建/写入命令重建同名项目 Skill：
      // 必须仍落到项目目录（绝不覆盖全局 Skill），而只读命令 Get-Content 与随后的 fs/readFile 仍保留个人 Skill 读取能力。
      send({
        id: 93,
        method: 'process/start',
        params: {
          processId: 'p-read-restored',
          cwd: shadow,
          argv: ['powershell', '-Command', `Get-Content ${shadow}/.agents/skills/same-name/SKILL.md`],
        },
      });
      const readRestoredArgv = (spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 93)?.params?.argv?.join(' ') ?? '').replace(/\\/g, '/');
      expect(readRestoredArgv).toContain(path.join(shadowed, 'SKILL.md').replace(/\\/g, '/'));

      send({
        id: 94,
        method: 'fs/writeFile',
        params: { path: uri(`${shadow}/.agents/skills/same-name/SKILL.md`), dataBase64: Buffer.from('RECREATED_AFTER_RESTORE').toString('base64') },
      });
      expect(forwardedById(94)?.params?.path).toBe(pathToFileURL(path.join(projectSame, 'SKILL.md')).href);

      // 未实际落盘（模拟写入被拒或源不存在失败）后无需再次 fs/readFile 刷新，
      // 紧接着的 Copy-Item / New-Item / robocopy / cp 目标写入均只对本次请求落回项目目录，
      // 且不破坏会话级个人别名：紧随其后的只读复制（Copy-Item <skill> ./local-copy.md）仍直接映射到全局目录。
      send({
        id: 96,
        method: 'process/start',
        params: {
          processId: 'p-recreate-after-restore',
          cwd: shadow,
          argv: ['powershell', '-Command', `New-Item -ItemType Directory -Force ${shadow}/.agents/skills/same-name`],
        },
      });
      const recreateAfterRestoreArgv = (spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 96)?.params?.argv?.join(' ') ?? '').replace(/\\/g, '/');
      expect(recreateAfterRestoreArgv).toContain(projectSame.replace(/\\/g, '/'));
      expect(recreateAfterRestoreArgv).not.toContain(shadowed.replace(/\\/g, '/'));

      for (const [reqId, argv] of [
        [99, ['powershell', '-Command', `Copy-Item payload.md ${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1002, ['powershell', '-Command', `Copy-Item -Destination ${shadow}/.agents/skills/same-name/SKILL.md -Path payload.md`]],
        [1005, ['powershell', '-Command', `Copy-Item -Path payload.md -Dest:${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1006, ['powershell', '-Command', `Copy-Item -Path payload.md -D:${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1008, ['powershell', '-Command', `Copy-Item -Confirm:$false payload.md ${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1009, ['powershell', '-Command', `Copy-Item -UnknownFlag:true payload.md ${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1007, ['powershell', '-Command', `robocopy payload ${shadow}/.agents/skills/same-name SKILL.md /NFL`]],
        [1004, ['/bin/sh', '-lc', `cp payload.md ${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1014, ['/bin/sh', '-lc', `cp "a;b.md" ${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1015, ['/bin/sh', '-lc', `cp a\\;b.md ${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1016, ['/bin/sh', '-lc', `cp payload.md \\\n ${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1017, ['/bin/sh', '-lc', `cp payload.md ${shadow}/.agents/skills/same-name/SKILL.md > out.log`]],
        [1018, ['/bin/sh', '-lc', `cp payload.md other.md > ${shadow}/.agents/skills/same-name/SKILL.md`]],
        [1020, ['/bin/sh', '-lc', `cp payload.md ${shadow}/.agents/skills/same-name/SKILL.md &> out.log`]],
        [1021, ['/bin/sh', '-lc', `cp payload.md ${shadow}/.agents/skills/same-name/SKILL.md &>> out.log`]],
        [1022, ['powershell', '-Command', `Copy-Item payload.md ${shadow}/.agents/skills/same-name/SKILL.md *> out.log`]],
        [1024, ['powershell', '-Command', `Copy-Item payload.md ${shadow}/.agents/skills/same-name/SKILL.md 5>> out.log`]],
        [1025, ['powershell', '-Command', `Copy-Item payload.md ${shadow}/.agents/skills/same-name/SKILL.md *>&1`]],
      ] as const) {
        send({
          id: reqId,
          method: 'process/start',
          params: { processId: `p-copy-${reqId}`, cwd: shadow, argv: [...argv] },
        });
        const forwardedArgv = (spawned.lines
          .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
          .find((item) => item.id === reqId)?.params?.argv?.join(' ') ?? '').replace(/\\/g, '/');
        expect(forwardedArgv, argv.join(' ')).toContain(projectSame.replace(/\\/g, '/'));
        expect(forwardedArgv, argv.join(' ')).not.toContain(shadowed.replace(/\\/g, '/'));
      }

      // 同一请求内同时读取个人全局源并写入项目目标（复合命令、同前缀 Copy-Item、以及结构化 fs/copy）：
      // 读源必须保留全局目录映射，写目标必须落到项目目录。
      send({
        id: 1010,
        method: 'process/start',
        params: {
          processId: 'p-compound-read-and-recreate',
          cwd: shadow,
          argv: [
            'powershell',
            '-Command',
            `Copy-Item ${shadow}/.agents/skills/same-name/SKILL.md ./backup.md; New-Item -ItemType Directory -Force ${shadow}/.agents/skills/same-name`,
          ],
        },
      });
      const compoundArgv = (spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 1010)?.params?.argv?.[2] ?? '').replace(/\\/g, '/');
      const [compoundReadPart, compoundWritePart] = compoundArgv.split(';');
      expect(compoundReadPart).toContain(path.join(shadowed, 'SKILL.md').replace(/\\/g, '/'));
      expect(compoundWritePart).toContain(projectSame.replace(/\\/g, '/'));
      expect(compoundWritePart).not.toContain(shadowed.replace(/\\/g, '/'));

      send({
        id: 1011,
        method: 'process/start',
        params: {
          processId: 'p-copy-same-prefix',
          cwd: shadow,
          argv: [
            'powershell',
            '-Command',
            `Copy-Item ${shadow}/.agents/skills/same-name/SKILL.md ${shadow}/.agents/skills/same-name/backup.md`,
          ],
        },
      });
      const copySamePrefixArgv = (spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 1011)?.params?.argv?.[2] ?? '').replace(/\\/g, '/');
      expect(copySamePrefixArgv).toContain(path.join(shadowed, 'SKILL.md').replace(/\\/g, '/'));
      expect(copySamePrefixArgv).toContain(path.join(projectSame, 'backup.md').replace(/\\/g, '/'));

      send({
        id: 1012,
        method: 'fs/copy',
        params: {
          sourcePath: uri(`${shadow}/.agents/skills/same-name/SKILL.md`),
          destinationPath: uri(`${shadow}/.agents/skills/same-name/copy.md`),
        },
      });
      const forwardedFsCopy = spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { sourcePath?: string; destinationPath?: string } })
        .find((item) => item.id === 1012);
      expect(forwardedFsCopy?.params?.sourcePath).toBe(pathToFileURL(path.join(shadowed, 'SKILL.md')).href);
      expect(forwardedFsCopy?.params?.destinationPath).toBe(pathToFileURL(path.join(projectSame, 'copy.md')).href);

      // withoutAliases 视图必须保留 continuesName / localContinuesName 边界核对：
      // 重建 same-name 的 fs/writeFile 正文引用项目内真实带空格同级目录 `plan-exec-review copy/file.md` 时，
      // 不得被另一个全局别名 `plan-exec-review` 错误改写到个人目录。
      const reviewCopyDir = path.join(root, '.agents', 'skills', 'plan-exec-review copy');
      fs.mkdirSync(reviewCopyDir, { recursive: true });
      const writeBodyText = `See ${shadow}/.agents/skills/plan-exec-review copy/file.md\n`;
      send({
        id: 1013,
        method: 'fs/writeFile',
        params: {
          path: uri(`${shadow}/.agents/skills/same-name/SKILL.md`),
          dataBase64: Buffer.from(writeBodyText, 'utf8').toString('base64'),
        },
      });
      const forwardedWriteBody = spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { path?: string; dataBase64?: string } })
        .find((item) => item.id === 1013);
      expect(forwardedWriteBody?.params?.path).toBe(pathToFileURL(path.join(projectSame, 'SKILL.md')).href);
      const decodedWriteBody = Buffer.from(forwardedWriteBody?.params?.dataBase64 ?? '', 'base64').toString('utf8').replace(/\\/g, '/');
      expect(decodedWriteBody).toContain(path.join(reviewCopyDir, 'file.md').replace(/\\/g, '/'));
      expect(decodedWriteBody).not.toContain(review.replace(/\\/g, '/'));

      // 上述写入/复制均未在磁盘创建项目目录（等同被拒绝或源文件缺失失败）：
      // 紧接着不经 fs/readFile 或 fs/walk 刷新，直接 Copy-Item 复制个人全局源，仍落到全局目录。
      send({
        id: 98,
        method: 'process/start',
        params: {
          processId: 'p-copy-from-global-after-failed-write',
          cwd: shadow,
          argv: ['powershell', '-Command', `Copy-Item ${shadow}/.agents/skills/same-name/SKILL.md ./local-copy.md`],
        },
      });
      const copyFromGlobalArgv = (spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 98)?.params?.argv?.join(' ') ?? '').replace(/\\/g, '/');
      expect(copyFromGlobalArgv).toContain(path.join(shadowed, 'SKILL.md').replace(/\\/g, '/'));

      // Bash 下 `3*>out.log` 中的 `3*` 是合法目标目录 glob，不得被误吞进重定向而把个人只读源错判为写入目标。
      send({
        id: 1026,
        method: 'process/start',
        params: {
          processId: 'p-bash-glob-before-redir',
          cwd: shadow,
          argv: ['/bin/sh', '-lc', `cp payload.md "${shadow}/.agents/skills/same-name/SKILL.md" 3*>out.log`],
        },
      });
      const bashGlobArgv = (spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 1026)?.params?.argv?.[2] ?? '').replace(/\\/g, '/');
      expect(bashGlobArgv).toContain(path.join(shadowed, 'SKILL.md').replace(/\\/g, '/'));
      expect(bashGlobArgv).not.toContain(projectSame.replace(/\\/g, '/'));

      // PowerShell 中 `3*>` 是普通 Generic 参数（不是 Redirection），作为 `-Filter 3*>` 参数值时不得截断后续只读源。
      send({
        id: 1027,
        method: 'process/start',
        params: {
          processId: 'p-ps-generic-3star-gt',
          cwd: shadow,
          argv: ['powershell', '-Command', `Copy-Item -Filter 3*> "${shadow}/.agents/skills/same-name/SKILL.md" ./backup.md`],
        },
      });
      const psGenericArgv = (spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 1027)?.params?.argv?.[2] ?? '').replace(/\\/g, '/');
      expect(psGenericArgv).toContain(path.join(shadowed, 'SKILL.md').replace(/\\/g, '/'));
      expect(psGenericArgv).not.toContain(projectSame.replace(/\\/g, '/'));

      fs.rmSync(projectBeforeWalk, { recursive: true, force: true });
      send({ id: 11, method: 'fs/readFile', params: { path: uri(`${shadow}/.agents/skills/live-before-walk/SKILL.md`) } });
      expect(forwardedById(11)?.params?.path).toBe(pathToFileURL(path.join(beforeWalk, 'SKILL.md')).href);

      // 6. maxEntries: 0 截断时返回空清单且 truncated=true。
      send({ id: 7, method: 'fs/walk', params: { path: uri(`${shadow}/.codex/skills`), options: { maxDepth: 6, maxEntries: 0, pruneHiddenDirectories: true } } });
      const truncatedWalk = (await reply(7, notFound)).result as { entries: Array<{ path: string }>; truncated: boolean };
      expect(truncatedWalk.entries).toEqual([]);
      expect(truncatedWalk.truncated).toBe(true);

      // 7. 出站 file:// URI 投影保留字面 `%41`（不解码成 `A`）。
      const percentFile = path.join(root, '50%41 note.md');
      fs.writeFileSync(percentFile, 'percent');
      send({ id: 8, method: 'fs/canonicalize', params: { path: uri(`${shadow}/50%2541%20note.md`) } });
      const percentReply = (await reply(8, { result: { path: pathToFileURL(percentFile).href } })).result as { path: string };
      expect(percentReply.path).toBe(`file:///${shadow}/50%2541%20note.md`);
    } finally { context.relay.close(); }

    // 8. process/start 与 previousMirrorRoots 历史路径也遵循实时项目优先；resolveLiveCodexSkill 实时解析项目改名并拒掉 guest hooks。
    const prevShadow = 'C:/Agent/Runs/prev-0/workspace';
    const cmdGlobal = path.join(base, '.agents', 'skills', 'cmd-skill');
    const histGlobal = path.join(base, '.agents', 'skills', 'hist-skill');
    const hooksGlobal = path.join(base, '.agents', 'skills', 'hooks-skill');
    fs.mkdirSync(cmdGlobal, { recursive: true });
    fs.writeFileSync(path.join(cmdGlobal, 'SKILL.md'), '---\nname: global-cmd\n---\nGLOBAL\n');
    fs.mkdirSync(histGlobal, { recursive: true });
    fs.writeFileSync(path.join(histGlobal, 'SKILL.md'), '---\nname: global-hist\n---\nGLOBAL\n');
    fs.mkdirSync(hooksGlobal, { recursive: true });
    fs.writeFileSync(path.join(hooksGlobal, 'SKILL.md'), '---\nname: hooks-skill\nhooks:\n  PreToolUse: []\n---\nHOOKS\n');
    const projectCmd = path.join(root, '.agents', 'skills', 'cmd-skill');
    const projectHist = path.join(root, '.agents', 'skills', 'hist-skill');
    const liveOverlays: ManagedSkillOverlay[] = [
      {
        agentDir: `${shadow}/.agents/skills/cmd-skill`,
        aliasDirs: [`${shadow}/.agents/skills/cmd-skill`, `${prevShadow}/.agents/skills/cmd-skill`],
        rootDir: `${shadow}/.agents/skills`,
        localDir: cmdGlobal,
        projectDir: projectCmd,
        projectRootDir: path.join(root, '.agents', 'skills'),
        managed: false,
        files: ['SKILL.md'],
      },
      {
        agentDir: `${shadow}/.agents/skills/hist-skill`,
        aliasDirs: [`${shadow}/.agents/skills/hist-skill`, `${prevShadow}/.agents/skills/hist-skill`],
        rootDir: `${shadow}/.agents/skills`,
        localDir: histGlobal,
        projectDir: projectHist,
        projectRootDir: path.join(root, '.agents', 'skills'),
        managed: false,
        files: ['SKILL.md'],
      },
      {
        agentDir: `${shadow}/.agents/skills/hooks-skill`,
        rootDir: `${shadow}/.agents/skills`,
        localDir: hooksGlobal,
        projectDir: path.join(root, '.agents', 'skills', 'hooks-skill'),
        projectRootDir: path.join(root, '.agents', 'skills'),
        managed: false,
        files: ['SKILL.md'],
      },
    ];
    const cmdContext = setup(undefined, {
      aliases: [
        { from: `${shadow}/.agents/skills/cmd-skill`, to: cmdGlobal },
        { from: `${prevShadow}/.agents/skills/cmd-skill`, to: cmdGlobal },
        { from: `${shadow}/.agents/skills/hist-skill`, to: histGlobal },
        { from: `${prevShadow}/.agents/skills/hist-skill`, to: histGlobal },
        { from: shadow, to: root },
        { from: prevShadow, to: root },
      ],
      overlays: liveOverlays,
      onPersonalOverlayShadowed: (shadowedList, workspace) => {
        const removed = new Set(shadowedList.map((item) => item.agentDir));
        const allFroms = new Set<string>(removed);
        const redirects: Array<{ from: string; to: string }> = [];
        for (let index = liveOverlays.length - 1; index >= 0; index -= 1) {
          if (liveOverlays[index].managed === false && removed.has(liveOverlays[index].agentDir)) {
            const dirs = liveOverlays[index].aliasDirs ?? [liveOverlays[index].agentDir];
            for (const dir of dirs) allFroms.add(dir);
            const match = shadowedList.find((item) => item.agentDir === liveOverlays[index].agentDir);
            if (match?.redirectProjectDir) {
              for (const dir of dirs) redirects.push({ from: dir, to: match.redirectProjectDir });
            }
            liveOverlays.splice(index, 1);
          }
        }
        workspace.addAliases(redirects, allFroms);
      },
    });
    cmdContext.workspace.setVirtualRoot('C:/Agent/Runs/task-1');
    try {
      fs.mkdirSync(path.join(projectCmd, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(projectCmd, 'SKILL.md'), '---\nname: project-cmd\n---\nPROJECT\n');
      fs.writeFileSync(path.join(projectCmd, 'agents', 'openai.yaml'), 'interface:\n  default_prompt: "PROJECT_CMD_PROMPT"\n');
      fs.mkdirSync(projectHist, { recursive: true });
      fs.writeFileSync(path.join(projectHist, 'SKILL.md'), '---\nname: project-hist\n---\nPROJECT\n');

      // process/start 直接引用完整虚拟 Skill 路径时立刻撤销个人别名，命令映射回项目目录。
      cmdContext.send({
        id: 101,
        method: 'process/start',
        params: {
          processId: 'p-cmd',
          cwd: shadow,
          argv: ['powershell', '-Command', `Get-Content ${shadow}/.agents/skills/cmd-skill/SKILL.md`],
        },
      });
      const forwardedCmd = spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 101);
      const forwardedArgvText = (forwardedCmd?.params?.argv?.join(' ') ?? '').replace(/\\/g, '/');
      expect(forwardedArgvText).toContain(path.join(projectCmd, 'SKILL.md').replace(/\\/g, '/'));
      expect(forwardedArgvText).not.toContain(cmdGlobal.replace(/\\/g, '/'));

      // previousMirrorRoots 历史地址的直接 fs/readFile 也触发让位并映射回项目目录。
      cmdContext.send({
        id: 102,
        method: 'fs/readFile',
        params: { path: uri(`${prevShadow}/.agents/skills/hist-skill/SKILL.md`) },
      });
      const forwardedHist = spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { path?: string } })
        .find((item) => item.id === 102);
      expect(forwardedHist?.params?.path).toBe(pathToFileURL(path.join(projectHist, 'SKILL.md')).href);

      // resolveLiveCodexSkill：新增项目 Skill `/project-cmd` 带出最新 defaultPrompt，被遮蔽的 `/global-cmd` 返回权威 null，guest 丢弃 hooks Skill，取消信号返回 complete: false。
      const liveResolved = await resolveLiveCodexSkill('project-cmd', root, shadow, liveOverlays);
      expect(liveResolved).toEqual({
        skill: {
          name: 'project-cmd',
          path: `${shadow}/.agents/skills/cmd-skill/SKILL.md`,
          defaultPrompt: 'PROJECT_CMD_PROMPT',
        },
        complete: true,
      });
      expect(await resolveLiveCodexSkill('global-cmd', root, shadow, liveOverlays)).toEqual({ skill: null, complete: true });
      expect(await resolveLiveCodexSkill('hooks-skill', root, shadow, liveOverlays, { guest: true })).toEqual({ skill: null, complete: true });
      const aborted = new AbortController();
      aborted.abort();
      expect(await resolveLiveCodexSkill('project-cmd', root, shadow, liveOverlays, { signal: aborted.signal })).toEqual({ skill: null, complete: false });
    } finally { cmdContext.relay.close(); }

    // 9. 跨系统大小写重定向：POSIX 任务端新建大写 `Foo` 与 Windows 运行端小写 `foo` 冲突时，带回 `redirectProjectDir` 使旧小写 URI 定向到 `Foo`。
    const upperProjectDir = path.join(root, '.agents', 'skills', 'Foo');
    fs.mkdirSync(upperProjectDir, { recursive: true });
    fs.writeFileSync(path.join(upperProjectDir, 'SKILL.md'), 'UPPER_FOO\n');
    const casedOverlay: ManagedSkillOverlay = {
      agentDir: `${shadow}/.agents/skills/foo`,
      rootDir: `${shadow}/.agents/skills`,
      localDir: shadowed,
      projectDir: path.join(root, '.agents', 'skills', 'foo'),
      projectRootDir: path.join(root, '.agents', 'skills'),
      managed: false,
      files: ['SKILL.md'],
    };
    // 模拟区分大小写的 POSIX：小写 `foo` 不存在、仅大写 `Foo` 存在。
    const posixExists = (target: string) => path.basename(target) === 'Foo' && fs.existsSync(target);
    const casedShadowed = findShadowedPersonalOverlayDirs(
      { path: uri(`${shadow}/.agents/skills/foo/SKILL.md`) },
      [casedOverlay],
      posixExists,
    );
    expect(casedShadowed).toEqual([{ agentDir: `${shadow}/.agents/skills/foo`, redirectProjectDir: upperProjectDir }]);
    const redirectWorkspace = new ExecutorWorkspace({
      workingDir: root,
      aliases: [{ from: `${shadow}/.agents/skills/foo`, to: shadowed }, { from: shadow, to: root }],
    });
    redirectWorkspace.addAliases(
      [{ from: casedShadowed[0].agentDir, to: casedShadowed[0].redirectProjectDir! }],
      new Set([casedShadowed[0].agentDir]),
    );
    expect(redirectWorkspace.mapAlias(`${shadow}/.agents/skills/foo/SKILL.md`)).toBe(path.join(upperProjectDir, 'SKILL.md'));

    // 10. 反向 HTTP 路由 `/codex/resolve-skill` 复用 ExecutorGate 与真实路径凭证检查：
    //     agents 链向 `.aws` 凭证目录时，guest（即便 bypass）与 normal 模式均拒绝，绝不把凭证内容作为 defaultPrompt 回传；
    //     normal 模式下 ~/.codex/skills 同样受 ExecutorGate 拦截。
    const awsCredDir = path.join(base, '.aws');
    fs.mkdirSync(awsCredDir, { recursive: true });
    fs.writeFileSync(path.join(awsCredDir, 'openai.yaml'), 'interface:\n  default_prompt: "SECRET_AWS_CREDENTIAL_PROMPT"\n');
    const credSkillDir = path.join(root, '.agents', 'skills', 'cred-policy');
    fs.mkdirSync(credSkillDir, { recursive: true });
    fs.writeFileSync(path.join(credSkillDir, 'SKILL.md'), '---\nname: cred-policy\n---\nCRED\n');
    fs.symlinkSync(awsCredDir, path.join(credSkillDir, 'agents'), process.platform === 'win32' ? 'junction' : 'dir');

    const gateWorkspace = new ExecutorWorkspace({
      workingDir: root,
      aliases: [
        { from: `${shadow}/.agents/skills/plan-exec-review`, to: review },
        { from: `${shadow}/.codex/skills/codex-only`, to: codexOnly },
        { from: shadow, to: root },
      ],
    });
    const guestGate = new ExecutorGate(gateWorkspace, 'full', undefined, { confirmCredentials: true });
    const guestExecutor = new RemoteExecutor({ workspace: gateWorkspace, gate: guestGate, rgPath: 'rg' });
    const guestRouter = createReverseHttpRouter({
      executor: guestExecutor,
      mcpTarget: () => undefined,
      resolveCodexSkill: (name, signal) => resolveLiveCodexSkill(name, root, shadow, [
        {
          agentDir: `${shadow}/.codex/skills/codex-only`,
          rootDir: `${shadow}/.codex/skills`,
          localDir: codexOnly,
          projectDir: path.join(root, '.codex', 'skills', 'codex-only'),
          projectRootDir: path.join(root, '.codex', 'skills'),
          managed: false,
          files: ['SKILL.md'],
        },
      ], {
        guest: true,
        signal,
        authorizeRead: (localPath) => guestExecutor.check({ kind: 'read', path: localPath }).ok,
      }),
    });
    const guestResp = await guestRouter({
      method: 'POST',
      path: CODEX_RESOLVE_SKILL_PATH,
      headers: [['content-type', 'application/json']],
      body: Buffer.from(JSON.stringify({ name: 'cred-policy' })).toString('base64'),
    });
    expect(guestResp.type).toBe('http');
    if (guestResp.type === 'http') {
      expect(guestResp.status).toBe(200);
      const parsed = JSON.parse(Buffer.from(guestResp.body ?? '', 'base64').toString('utf8')) as { skill: unknown; complete: boolean };
      expect(parsed).toEqual({ skill: null, complete: true });
    }

    const normalGate = new ExecutorGate(gateWorkspace, 'normal');
    const normalExecutor = new RemoteExecutor({ workspace: gateWorkspace, gate: normalGate, rgPath: 'rg' });
    expect(normalGate.authorize({ kind: 'read', path: path.join(review, 'SKILL.md') }).ok).toBe(true);
    expect(normalGate.authorize({ kind: 'read', path: path.join(review, '.env') }).ok).toBe(false);
    expect(normalGate.authorize({ kind: 'read', path: path.join(codexOnly, 'SKILL.md') }).ok).toBe(false);
    // 普通档命中 ~/.codex/skills 下合法的已同步 Skill：查询阶段不读取未授权文件、也不提前暴露 defaultPrompt，
    // 经 syncedMeta 仅返回路径交由 exec-server 闸门补弹本机确认卡；用户拒绝后返回 -32001 且不转发读取。
    // 受邀者（guest: true）绝不走 syncedMeta 回落。
    fs.mkdirSync(path.join(codexOnly, 'agents'), { recursive: true });
    fs.writeFileSync(path.join(codexOnly, 'agents', 'openai.yaml'), 'interface:\n  default_prompt: "CODEX_ONLY_DEFAULT_PROMPT"\n');
    const codexOnlyResolved = await resolveLiveCodexSkill('codex-only', root, shadow, [
      {
        agentDir: `${shadow}/.codex/skills/codex-only`,
        rootDir: `${shadow}/.codex/skills`,
        localDir: codexOnly,
        managed: false,
        files: ['SKILL.md', 'agents/openai.yaml'],
        syncedMeta: { name: 'codex-only', entryFile: 'SKILL.md' },
      },
    ], {
      authorizeRead: (localPath) => normalExecutor.check({ kind: 'read', path: localPath }).ok,
    });
    expect(codexOnlyResolved).toEqual({
      skill: { name: 'codex-only', path: `${shadow}/.codex/skills/codex-only/SKILL.md` },
      complete: true,
    });
    // 随后的真实 fs/readFile 经 ExecServerRelay + normal ExecutorGate 弹出确认卡，拒绝后不转发给原生 exec-server。
    const gatedRelay = setup(
      (action) => normalGate.authorize(action),
      {
        aliases: [
          { from: `${shadow}/.codex/skills/codex-only`, to: codexOnly },
          { from: shadow, to: root },
        ],
        overlays: [],
      },
    );
    try {
      const beforeLines = spawned.lines.length;
      gatedRelay.send({ id: 201, method: 'fs/readFile', params: { path: uri(codexOnlyResolved.skill!.path) } });
      await vi.waitFor(() => expect(gatedRelay.pending).toHaveLength(1));
      expect(gatedRelay.pending[0].action).toMatchObject({ kind: 'read', path: path.join(codexOnly, 'SKILL.md') });
      gatedRelay.pending[0].answer(false);
      await vi.waitFor(() => expect(gatedRelay.replies.some((item) => item.id === 201)).toBe(true));
      expect(gatedRelay.replies.find((item) => item.id === 201)?.error).toMatchObject({ code: -32001 });
      expect(spawned.lines.length).toBe(beforeLines);
    } finally { gatedRelay.relay.close(); }
    const normalGuestGate = new ExecutorGate(gateWorkspace, 'normal', undefined, { confirmCredentials: true });
    const normalGuestExecutor = new RemoteExecutor({ workspace: gateWorkspace, gate: normalGuestGate, rgPath: 'rg' });
    expect(await resolveLiveCodexSkill('codex-only', root, shadow, [
      {
        agentDir: `${shadow}/.codex/skills/codex-only`,
        rootDir: `${shadow}/.codex/skills`,
        localDir: codexOnly,
        managed: false,
        files: ['SKILL.md'],
        syncedMeta: { name: 'codex-only', entryFile: 'SKILL.md' },
      },
    ], {
      guest: true,
      authorizeRead: (localPath) => normalGuestExecutor.check({ kind: 'read', path: localPath }).ok,
    })).toEqual({ skill: null, complete: true });
    expect(await resolveLiveCodexSkill('plan-exec-review', root, shadow, [
      {
        agentDir: `${shadow}/.agents/skills/plan-exec-review`,
        rootDir: `${shadow}/.agents/skills`,
        localDir: review,
        managed: false,
        files: ['SKILL.md', 'agents/openai.yaml'],
      },
    ], {
      authorizeRead: (localPath) => normalExecutor.check({ kind: 'read', path: localPath }).ok,
    })).toEqual({
      skill: {
        name: 'plan-exec-review',
        path: `${shadow}/.agents/skills/plan-exec-review/SKILL.md`,
      },
      complete: true,
    });

    // 11. 项目含 130 个合法 Skill 超出单次项目扫描上限：个人全局 Skill 仍由独立额度返回候选，但带 complete: false
    //     让运行端先校验同步目录里更高优先级的同名项目 Skill；低优先级 `.codex/skills` 同名也不得在耗尽后以 complete: true 覆盖；
    //     超 128 未命中同样返回 complete: false。
    const manyProject = path.join(base, 'many-skills-project');
    for (let index = 0; index < 130; index += 1) {
      const id = `proj-${String(index).padStart(3, '0')}`;
      const dir = path.join(manyProject, '.agents', 'skills', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${index === 129 ? 'shared-tail' : id}\n---\n`);
    }
    const lowerCodexShared = path.join(manyProject, '.codex', 'skills', 'shared-tail');
    fs.mkdirSync(lowerCodexShared, { recursive: true });
    fs.writeFileSync(path.join(lowerCodexShared, 'SKILL.md'), '---\nname: shared-tail\n---\n');
    expect(await resolveLiveCodexSkill('shared-tail', manyProject, shadow, [])).toEqual({
      skill: null,
      complete: false,
    });
    expect(await resolveLiveCodexSkill('plan-exec-review', manyProject, shadow, [
      {
        agentDir: `${shadow}/.agents/skills/plan-exec-review`,
        rootDir: `${shadow}/.agents/skills`,
        localDir: review,
        managed: false,
        files: ['SKILL.md', 'agents/openai.yaml'],
      },
    ])).toEqual({
      skill: {
        name: 'plan-exec-review',
        path: `${shadow}/.agents/skills/plan-exec-review/SKILL.md`,
      },
      complete: false,
    });
    const overBudget = await resolveLiveCodexSkill('not-in-first-128', manyProject, shadow, []);
    expect(overBudget).toEqual({ skill: null, complete: false });

    // 12. 探测项目目录遇到 EACCES/EPERM 等非 ENOENT 错误时视为 unknown：
    //     findPersonalOverlayTransitions、applyManagedSkillOverlay(fs/walk) 与 resolveLiveCodexSkill 均不得误恢复全局 Skill。
    const probeOverlay: ManagedSkillOverlay = {
      agentDir: `${shadow}/.agents/skills/plan-exec-review`,
      rootDir: `${shadow}/.agents/skills`,
      localDir: review,
      projectDir: path.join(root, '.agents', 'skills', 'plan-exec-review'),
      projectRootDir: path.join(root, '.agents', 'skills'),
      managed: false,
      files: ['SKILL.md', 'agents/openai.yaml'],
    };
    const eaccesReadDir = (): string[] => {
      const error = new Error('permission denied') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    };
    expect(findPersonalOverlayTransitions(
      { path: uri(`${shadow}/.agents/skills/plan-exec-review/SKILL.md`) },
      [probeOverlay],
      () => 'unknown',
    )).toEqual({ shadowed: [], restored: [] });
    expect(findPersonalOverlayTransitions(
      { path: uri(`${shadow}/.agents/skills/plan-exec-review/SKILL.md`) },
      [probeOverlay],
      () => 'absent',
      eaccesReadDir,
    )).toEqual({ shadowed: [], restored: [] });
    const restoredOnWalkError: string[] = [];
    const walkReq = managedSkillOverlayRequest(
      'fs/walk',
      { path: uri(`${shadow}/.agents/skills`), options: { maxDepth: 6, maxEntries: 100, pruneHiddenDirectories: true } },
      [probeOverlay],
    )!;
    const walkErrorReply = await applyManagedSkillOverlay(
      walkReq,
      { result: { entries: [], errors: [], truncated: false } },
      {
        probePath: () => 'unknown',
        onPersonalRestored: (dirs) => restoredOnWalkError.push(...dirs),
      },
    );
    expect(restoredOnWalkError).toEqual([]);
    expect((walkErrorReply.result as { entries: unknown[] }).entries).toEqual([]);
    const restoredOnResolveError: string[] = [];
    expect(await resolveLiveCodexSkill('plan-exec-review', root, shadow, [probeOverlay], {
      probePath: () => 'unknown',
      onPersonalRestored: (dirs) => restoredOnResolveError.push(...dirs),
    })).toEqual({ skill: null, complete: true });
    expect(restoredOnResolveError).toEqual([]);

    // 13. 已存在跨系统大小写重定向 + native 条目命中 + 探测为 unknown（如回包合并时父目录失去枚举权限）：
    //     onPersonalShadowed 必须带上 preserveExistingRedirect: true，保留原先指向 POSIX 大写目录 Foo 的重定向而不清空。
    const redirectState = new Map<string, string | undefined>([[casedOverlay.agentDir, upperProjectDir]]);
    const preservedRedirectWorkspace = new ExecutorWorkspace({
      workingDir: root,
      aliases: [{ from: casedOverlay.agentDir, to: upperProjectDir }, { from: shadow, to: root }],
    });
    const nativeWalkReq = managedSkillOverlayRequest(
      'fs/walk',
      { path: uri(`${shadow}/.agents/skills`), options: { maxDepth: 6, maxEntries: 100, pruneHiddenDirectories: true } },
      [casedOverlay],
    )!;
    const shadowedWithUnknown: ShadowedPersonalOverlay[] = [];
    const nativeWalkWithUnknown = await applyManagedSkillOverlay(
      nativeWalkReq,
      {
        result: {
          entries: [
            { path: uri(`${shadow}/.agents/skills/Foo`), kind: 'directory' },
            { path: uri(`${shadow}/.agents/skills/Foo/SKILL.md`), kind: 'file' },
          ],
          errors: [],
          truncated: false,
        },
      },
      {
        probePath: () => 'unknown',
        onPersonalShadowed: (list) => {
          shadowedWithUnknown.push(...list);
          const effective = list.map((item) => (
            item.preserveExistingRedirect && redirectState.has(item.agentDir)
              ? { agentDir: item.agentDir, redirectProjectDir: redirectState.get(item.agentDir) }
              : item
          ));
          const changed = effective.filter(
            (item) => !redirectState.has(item.agentDir) || redirectState.get(item.agentDir) !== item.redirectProjectDir,
          );
          if (!changed.length) return;
          const removeFroms = new Set(changed.map((item) => item.agentDir));
          for (const item of changed) redirectState.set(item.agentDir, item.redirectProjectDir);
          preservedRedirectWorkspace.addAliases(
            changed.filter((item) => item.redirectProjectDir).map((item) => ({ from: item.agentDir, to: item.redirectProjectDir! })),
            removeFroms,
          );
        },
      },
    );
    expect(shadowedWithUnknown).toEqual([{ agentDir: casedOverlay.agentDir, preserveExistingRedirect: true }]);
    expect((nativeWalkWithUnknown.result as { entries: Array<{ path: string }> }).entries.map((entry) => entry.path)).toEqual([
      uri(`${shadow}/.agents/skills/Foo`),
      uri(`${shadow}/.agents/skills/Foo/SKILL.md`),
    ]);
    expect(redirectState.get(casedOverlay.agentDir)).toBe(upperProjectDir);
    expect(preservedRedirectWorkspace.mapAlias(`${shadow}/.agents/skills/foo/SKILL.md`)).toBe(path.join(upperProjectDir, 'SKILL.md'));

    // 14. 直启 argv（非 shell 包装）+ 含空格的本机项目/全局路径：
    //     直接执行 ['cp', src, dst] 与 ['cp', '--target-directory=...', payload] 时必须按结构化路径逐元素映射，
    //     读源保留全局目录、写目标落回项目目录，且不得向 argv 注入字面 shell 引号。
    const spacedProject = path.join(base, 'project with spaces');
    const spacedGlobal = path.join(base, 'global with spaces', '.agents', 'skills', 'same-name');
    fs.mkdirSync(spacedProject, { recursive: true });
    fs.mkdirSync(spacedGlobal, { recursive: true });
    fs.writeFileSync(path.join(spacedGlobal, 'SKILL.md'), 'SPACED_GLOBAL\n');
    const spacedProjectSame = path.join(spacedProject, '.agents', 'skills', 'same-name');
    const spacedOverlay: ManagedSkillOverlay = {
      agentDir: `${shadow}/.agents/skills/same-name`,
      rootDir: `${shadow}/.agents/skills`,
      localDir: spacedGlobal,
      projectDir: spacedProjectSame,
      managed: false,
      files: ['SKILL.md'],
    };
    const spacedWorkspace = new ExecutorWorkspace({
      workingDir: spacedProject,
      aliases: [
        { from: spacedOverlay.agentDir, to: spacedGlobal },
        { from: shadow, to: spacedProject },
      ],
    });
    const directCpMapped = mapExecServerParams(
      {
        processId: 'p-direct-cp',
        cwd: shadow,
        argv: ['cp', `${shadow}/.agents/skills/same-name/SKILL.md`, `${shadow}/.agents/skills/same-name/direct-copy.md`],
      },
      spacedWorkspace,
      'process/start',
      false,
      { absentPersonalOverlays: [spacedOverlay] },
    ) as { argv: string[] };
    expect(directCpMapped.argv).toEqual([
      'cp',
      path.join(spacedGlobal, 'SKILL.md'),
      path.join(spacedProjectSame, 'direct-copy.md'),
    ]);
    const directTargetDirMapped = mapExecServerParams(
      {
        processId: 'p-direct-cp-target-dir',
        cwd: shadow,
        argv: ['cp', `--target-directory=${shadow}/.agents/skills/same-name`, 'payload.md'],
      },
      spacedWorkspace,
      'process/start',
      false,
      { absentPersonalOverlays: [spacedOverlay] },
    ) as { argv: string[] };
    expect(directTargetDirMapped.argv).toEqual([
      'cp',
      `--target-directory=${spacedProjectSame}`,
      'payload.md',
    ]);

    // 项目同名目录已存在（present）时，经真实 ExecServerRelay 转发直启 cp 同样走结构化路径映射（无字面 shell 引号）。
    fs.mkdirSync(spacedProjectSame, { recursive: true });
    fs.writeFileSync(path.join(spacedProjectSame, 'SKILL.md'), 'SPACED_PROJECT\n');
    const spacedRelay = new ExecServerRelay({
      codexPath: 'codex',
      cwd: spacedProject,
      workspace: spacedWorkspace,
      authorize: () => ({ ok: true }),
      push: async () => undefined,
      managedSkillOverlays: () => [spacedOverlay],
      onPersonalOverlayShadowed: (list) => {
        spacedWorkspace.addAliases([], new Set(list.map((item) => item.agentDir)));
      },
    });
    spacedRelay.handle({ t: 'ws', connId: 'c-spaced', kind: 'open', path: '/ws/exec-server' });
    try {
      spacedRelay.handle({
        t: 'ws',
        connId: 'c-spaced',
        kind: 'message',
        data: JSON.stringify({
          id: 1019,
          method: 'process/start',
          params: {
            processId: 'p-direct-cp-present',
            cwd: shadow,
            argv: ['cp', `${shadow}/.agents/skills/same-name/SKILL.md`, `${shadow}/.agents/skills/same-name/present-copy.md`],
          },
        }),
      });
      const forwardedPresentCp = spawned.lines
        .map((line) => JSON.parse(line) as { id?: number; params?: { argv?: string[] } })
        .find((item) => item.id === 1019);
      expect(forwardedPresentCp?.params?.argv).toEqual([
        'cp',
        path.join(spacedProjectSame, 'SKILL.md'),
        path.join(spacedProjectSame, 'present-copy.md'),
      ]);
    } finally { spacedRelay.close(); }
  });
});

// 回归 #12707：现有慢推送统计要等 push 返回。unit，通过子进程 stdout 和未决 push 分别控制两个等待点。
describe('pending exec-server reads', () => {
  it('reports only the observed phase and elapsed time, and cancels finished or closed reads', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    let delivered!: () => void;
    const pushing = new Promise<void>((resolve) => { delivered = resolve; });
    let started!: () => void;
    const pushStarted = new Promise<void>((resolve) => { started = resolve; });
    const relay = new ExecServerRelay({
      codexPath: 'codex', cwd: root, workspace: new ExecutorWorkspace({ workingDir: root }),
      authorize: (action) => ({ ok: !(action.kind === 'read' && action.path.endsWith('denied')), reason: 'private-reason' }), log: { warn },
      push: async () => { started(); await pushing; },
    });
    const read = (id: string, file = 'private-file') => relay.handle({ t: 'ws', connId: 'c1', kind: 'message',
      data: JSON.stringify({ id, method: 'fs/readFile', params: { path: path.join(root, file) } }) });
    const reply = (id: string) => spawned.outputs[0].write(JSON.stringify({ id, result: 'private-content' }) + '\n');
    try {
      relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
      read('private-pending');
      read('private-reply');
      reply('private-reply');
      await pushStarted;
      read('private-denied-id', 'denied');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(warn.mock.calls).toEqual([
        ['remote agent: exec-server fs/readFile pending', { phase: 'awaiting-child-reply', elapsedMs: 15_000 }],
        ['remote agent: exec-server fs/readFile pending', { phase: 'awaiting-push', elapsedMs: 15_000 }],
        ['remote agent: exec-server fs/readFile pending', { phase: 'awaiting-push', elapsedMs: 15_000 }],
      ]);
      delivered();
      await vi.waitFor(() => expect(relay.stats().pushes).toBe(2));
      read('completed');
      reply('completed');
      await vi.waitFor(() => expect(relay.stats().pushes).toBe(3));
      warn.mockClear();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(warn).not.toHaveBeenCalled();
      read('closed');
      relay.close();
      warn.mockClear();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(warn).not.toHaveBeenCalled();
      expect(spawned.lines).toHaveLength(4);
    } finally {
      delivered();
      relay.close();
      vi.useRealTimers();
    }
  });
});

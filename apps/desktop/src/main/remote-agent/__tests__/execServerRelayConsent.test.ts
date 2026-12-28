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
import { RemoteAgentPoller, type RemoteAgentInvoke } from '../controller/poller';
import { parseRemoteAgentRequest, type RemoteAgentPushFrame } from '@cindy/device-link';
import { TunnelLinkActivity } from '../host/linkActivity';
import { ExecServerRelay, execServerActions, mapExecServerParams } from '../controller/execServerRelay';
import type { ManagedSkillOverlay } from '../controller/managedSkillOverlay';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorAction, type ExecutorGateDecision, type ExecutorGateMode } from '../executor/gate';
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
  managed?: { aliases: Array<{ from: string; to: string }>; overlays: ManagedSkillOverlay[] },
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
    ...(managed ? { managedSkillOverlays: () => managed.overlays } : {}),
    log: { warn: warnings },
  });
  relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
  const send = (message: Record<string, unknown>) =>
    relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
  const sentIds = () => spawned.lines.map((line) => (JSON.parse(line) as { id?: unknown }).id);
  return { relay, workspace, pending, replies, send, sentIds, warnings };
}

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
  it('hard-rejects process/start and writes in read-only mode without asking for confirmation', async () => {
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const gate = new ExecutorGate(workspace, 'readonly');
    const confirm = vi.fn(async () => true as const);
    const executor = new RemoteExecutor({ workspace, gate, rgPath: 'unused', confirm });
    const replies: Array<Record<string, unknown>> = [];
    const relay = new ExecServerRelay({
      codexPath: 'codex', cwd: root, workspace,
      authorize: (action) => executor.check(action),
      confirm: (...args) => executor.confirm(...args),
      push: async (frames) => {
        for (const frame of frames) if (frame.kind === 'message' && frame.data) replies.push(JSON.parse(frame.data));
      },
    });
    const send = (message: Record<string, unknown>) =>
      relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
    try {
      relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
      send({ id: 1, method: 'process/start', params: { processId: 'p1', argv: ['echo', 'hi'], cwd: root } });
      send({ id: 2, method: 'fs/writeFile', params: { path: path.join(root, 'a.txt'), dataBase64: 'eA==' } });
      send({ id: 3, method: 'fs/readFile', params: { path: path.join(root, 'a.txt') } });
      await vi.waitFor(() => expect(replies).toHaveLength(2));
      expect(replies).toEqual([
        { id: 1, error: { code: -32001, message: expect.stringContaining('read-only') } },
        { id: 2, error: { code: -32001, message: expect.stringContaining('read-only') } },
      ]);
      expect(spawned.lines).toHaveLength(1);
      expect(JSON.parse(spawned.lines[0]).id).toBe(3);
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      relay.close();
      await executor.close();
    }
  });

  it('passes ordinary messages straight through', async () => {
    const { send, sentIds, pending } = setup();
    send({ id: 1, method: 'fs/readFile', params: { path: path.join(root, 'a.txt') } });
    send({ method: 'initialized', params: {} });
    expect(sentIds()).toEqual([1, undefined]);
    await vi.waitFor(() => expect(sentIds()).toEqual([1, undefined, expect.stringMatching(/^cindy-config-/)]));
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

describe('exec-server relay message forwarding', () => {
  const info = { id: 2, method: 'environment/info', params: null };

  function forwarding(mode: ExecutorGateMode = 'normal') {
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const answers: Array<(allowed: boolean) => void> = [];
    const executor = new RemoteExecutor({
      workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused',
      confirm: () => new Promise<boolean>((resolve) => { answers.push(resolve); }),
    });
    const frames: RemoteAgentPushFrame[] = [];
    const confirmations: Array<Promise<boolean>> = [];
    const relay = new ExecServerRelay({
      codexPath: 'codex', cwd: root, workspace,
      authorize: (action) => executor.check(action),
      confirm: (...args) => {
        const confirmation = executor.confirm(...args);
        confirmations.push(confirmation);
        return confirmation;
      },
      push: async (batch) => { frames.push(...batch); },
    });
    const raw = (data: string) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data });
    relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
    return { raw, frames, answers, confirmations, close: async () => { relay.close(); await executor.close(); } };
  }

  describe.each(['normal', 'plan', 'readonly'] as const)('in %s mode', (mode) => {
    it.each([
      ['more than one message', [info, { ...info, id: 3 }].map((item) => JSON.stringify(item)).join('\n')],
      ['text that is not JSON', 'not json'],
      ['a list', JSON.stringify([info])],
      ['a bare value', '1'],
      ['null', 'null'],
      ['an object without a method or a reply', JSON.stringify({ id: 2, params: {} })],
      ['a reply without an id', JSON.stringify({ result: {} })],
      ['a reply with both a result and an error', JSON.stringify({ id: 2, result: {}, error: {} })],
      ['a method that is not text', JSON.stringify({ id: 2, method: 1 })],
      ['a request with an unusable id', JSON.stringify({ ...info, id: null })],
      ['an unexpected notification', JSON.stringify({ method: 'environment/info', params: null })],
    ])('closes the connection instead of forwarding %s', async (_label, data) => {
      const { raw, frames, answers, close } = forwarding(mode);
      try {
        raw(data);
        raw(JSON.stringify(info));
        await vi.waitFor(() => expect(frames).toEqual([{ connId: 'c1', kind: 'close' }]));
        expect(spawned.lines).toEqual([]);
        expect(answers).toEqual([]);
      } finally { await close(); }
    });

    it('forwards requests, the initialized notification and replies as one line each', async () => {
      const { raw, frames, close } = forwarding(mode);
      const messages = [
        { id: 1, method: 'initialize', params: { clientName: 'codex' } },
        { method: 'initialized', params: {} },
        { ...info, trace: { traceparent: 'fixture' } },
        { id: 'text-id', method: 'fs/getMetadata', params: { path: path.join(root, 'line\nbreak.txt') } },
        { id: 1, result: { decision: { type: 'deny', reason: 'fixture' } } },
        { id: 2, result: null },
        { id: 3, error: { code: -32603, message: 'fixture' } },
      ];
      try {
        for (const message of messages) raw(JSON.stringify(message, null, 2));
        await vi.waitFor(() => expect(spawned.lines).toHaveLength(3));
        const { id } = JSON.parse(spawned.lines[2]) as { id: string };
        spawned.outputs[0].write(`${JSON.stringify({ id, result: {} })}\n`);
        await vi.waitFor(() => expect(spawned.lines).toHaveLength(messages.length + 1));
        const configRead = {
          id: expect.stringMatching(/^cindy-config-/), method: 'environmentConfig/read',
          params: { cwd: pathToFileURL(root).href, configPaths: [['mcp_servers']], requirementsPaths: [['mcp_servers']] },
        };
        expect(spawned.lines.map((line) => JSON.parse(line))).toEqual([...messages.slice(0, 2), configRead, ...messages.slice(2)]);
        expect(spawned.lines.filter((_line, index) => index !== 2)).toEqual(messages.map((message) => JSON.stringify(message)));
        expect(frames).toEqual([]);
      } finally { await close(); }
    });
  });

  it('drops a request that is waiting for confirmation when the connection is closed', async () => {
    const { raw, frames, answers, confirmations, close } = forwarding();
    try {
      raw(JSON.stringify({ id: 1, method: 'fs/writeFile', params: { path: path.join(root, '..', 'outside.txt'), dataBase64: '' } }));
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      raw('not json');
      answers[0](true);
      await vi.waitFor(() => expect(frames).toEqual([{ connId: 'c1', kind: 'close' }]));
      await Promise.all(confirmations);
      await new Promise((resolve) => setImmediate(resolve));
      expect(spawned.lines).toEqual([]);
    } finally { await close(); }
  });
});

describe('exec-server relay summary (#5764)', () => {
  function timedRelay(invoke: RemoteAgentInvoke) {
    const warn = vi.fn();
    const client = new RemoteAgentRunClient('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', new RemoteAgentPoller(invoke), {
      onEvent() {}, onState() {}, onWs() {}, onClosed() {},
      onRequest: async () => ({ type: 'callback' }),
    }, () => 'unused');
    const relay = new ExecServerRelay({
      codexPath: 'codex', cwd: root, workspace: new ExecutorWorkspace({ workingDir: root }),
      authorize: () => ({ ok: true }), log: { warn },
      push: (frames, timing) => client.push(frames, timing),
    });
    return { relay, client, warn };
  }

  it.each([0, 2])('leaves ambiguous request stages unknown with %i samples', async samples => {
    vi.useFakeTimers();
    let reportLate: (() => void) | undefined;
    const { relay, client, warn } = timedRelay(async (_, options) => {
      const report = () => options?.onRequestTiming?.({ outcome: 'ok', admissionMs: 100, elapsedMs: 900,
        firstWriteWaitMs: 0, afterFirstWriteMs: 900, firstWriteToAckMs: 200, lastWritePath: 'relay', writes: 1 });
      for (let i = 0; i < samples; i++) report();
      reportLate = report;
      await new Promise(resolve => setTimeout(resolve, 2000));
      return {};
    });
    try {
      relay.handle({ t: 'ws', connId: 'private', kind: 'open', path: '/invalid' });
      await vi.advanceTimersByTimeAsync(1999);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const stages = expect.objectContaining({ attempts: 1, maxInvokeMs: 2000, requestSamples: samples,
        requestOutcome: 'unknown', requestMs: null, admissionMs: null, afterFirstWriteMs: null,
        firstWriteToAckMs: null, lastWritePath: 'unknown', writes: null });
      expect(warn).toHaveBeenCalledWith('remote agent: exec-server push slow', stages);
      reportLate?.();
      relay.close();
      expect(warn).toHaveBeenLastCalledWith('remote agent: exec-server relay summary', stages);
    } finally {
      relay.close();
      client.abandon('done');
      vi.useRealTimers();
    }
  });

  it('keeps the first slow batch separate from the longest batch and its slowest attempt', async () => {
    vi.useFakeTimers();
    const sequences: number[] = [];
    const { relay, client, warn } = timedRelay(async (args, options) => {
      const request = parseRemoteAgentRequest(args[0]);
      if (request.op !== 'push') throw new Error('unexpected operation');
      sequences.push(request.seq);
      if (sequences.length === 1) throw Object.assign(new Error('busy'), { code: 'BACKPRESSURE' });
      const timeout = sequences.length === 3;
      const elapsedMs = timeout ? 3000 : request.seq === 1 ? 1580 : 400;
      await new Promise(resolve => setTimeout(resolve, elapsedMs));
      options?.onRequestTiming?.({ outcome: timeout ? 'timeout' : 'ok', admissionMs: 0, elapsedMs,
        firstWriteWaitMs: 0, afterFirstWriteMs: elapsedMs, firstWriteToAckMs: timeout ? null : elapsedMs,
        lastWritePath: 'relay', writes: 1 });
      if (timeout) throw Object.assign(new Error('private-error'), { code: 'INVOKE_TIMEOUT' });
      return {};
    });
    try {
      relay.handle({ t: 'ws', connId: 'private-1', kind: 'open', path: '/invalid' });
      await vi.advanceTimersByTimeAsync(100);
      relay.handle({ t: 'ws', connId: 'private-2', kind: 'open', path: '/invalid' });
      await vi.advanceTimersByTimeAsync(1980);
      expect(warn).toHaveBeenCalledWith('remote agent: exec-server push slow', expect.objectContaining({
        pushMs: 2080, frames: 1, queuedFrames: 1, attempts: 2, gateWaitMs: 500, retryWaitMs: 0,
        maxInvokeMs: 1580, requestOutcome: 'ok', afterFirstWriteMs: 1580, firstWriteToAckMs: 1580,
      }));
      await vi.advanceTimersByTimeAsync(3900);
      relay.close();
      expect(sequences).toEqual([1, 1, 2, 2]);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenLastCalledWith('remote agent: exec-server relay summary', expect.objectContaining({
        pushMaxMs: 3900, pushes: 2, slowPushes: 2, queuedFrames: 0, attempts: 2, gateWaitMs: 0, retryWaitMs: 500,
        maxInvokeMs: 3000, requestMs: 3000, requestOutcome: 'timeout', afterFirstWriteMs: 3000, firstWriteToAckMs: null,
      }));
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private-');
    } finally {
      relay.close();
      client.abandon('done');
      vi.useRealTimers();
    }
  });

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

describe('managed Skills in the agent project Skill directory (#13718)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
  function managedSetup() {
    const shadow = '/agent/runs/task-1/workspace';
    const skill = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-skill-'))), 'learn');
    cleanups.push(() => fs.rmSync(path.dirname(skill), { recursive: true, force: true }));
    fs.mkdirSync(path.join(skill, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: learn\n---\n');
    fs.writeFileSync(path.join(skill, 'scripts', 'run.sh'), 'echo hi\n');
    fs.writeFileSync(path.join(skill, 'scripts', '50%41.md'), '');
    const agentDir = `${shadow}/.agents/skills/cindy-learn`;
    const project = root;
    const context = setup(undefined, {
      aliases: [{ from: agentDir, to: skill }, { from: shadow, to: project }],
      overlays: [{ agentDir, localDir: skill }],
    });
    context.workspace.setVirtualRoot('/agent/runs/task-1');
    const reply = async (id: number, line: Record<string, unknown>) => {
      spawned.outputs[0].write(JSON.stringify({ id, ...line }) + '\n');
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

  it('maps fs/getMetadataBatch paths, applies managed Skill overlays, isolates invalid URIs, and gates non-metadata paths arrays', async () => {
    const { relay, send, reply, replies, shadow, project, uri } = managedSetup();
    const expectedSkills = pathToFileURL(path.join(project, '.agents', 'skills')).href;
    const expectedAgents = pathToFileURL(path.join(project, 'AGENTS.md')).href;
    try {
      expect(execServerActions('fs/getMetadataBatch', { paths: [expectedAgents] }, project)).toEqual([]);
      expect(execServerActions('fs/readFile', { paths: [expectedAgents] }, project)).toEqual([
        { kind: 'read', path: path.join(project, 'AGENTS.md') },
      ]);
      expect(execServerActions('fs/removeBatch', { paths: [expectedAgents] }, project)).toEqual([
        { kind: 'write', path: path.join(project, 'AGENTS.md') },
      ]);

      const mapped = mapExecServerParams({
        paths: [uri(`${shadow}/AGENTS.md`), uri(`${shadow}/.agents/skills`)],
        sandbox: null,
      }, new ExecutorWorkspace({ workingDir: project, aliases: [{ from: shadow, to: project }] }), 'fs/getMetadataBatch') as { paths: string[] };
      expect(mapped.paths).toEqual([expectedAgents, expectedSkills]);

      const batchPaths = [
        uri(`${shadow}/AGENTS.md`),
        uri(`${shadow}/.agents/skills`),
        'file:///tmp/%ZZ',
      ];
      send({ id: 10, method: 'fs/getMetadataBatch', params: { paths: batchPaths, sandbox: null } });
      const forwarded = JSON.parse(spawned.lines.at(-1)!) as { id: number; method: string; params: { paths: string[] } };
      expect(forwarded.method).toBe('fs/getMetadataBatch');
      expect(forwarded.params.paths).toEqual([expectedAgents, expectedSkills]);

      const batchReply = await reply(10, {
        result: {
          results: [
            { Ok: { isDirectory: false, isFile: true, isSymlink: false, size: 12, createdAtMs: 1, modifiedAtMs: 1 } },
            { Err: { code: -32004, message: 'No such file or directory (os error 2)' } },
          ],
        },
      });
      const results = (batchReply.result as { results: unknown[] }).results;
      expect(results[0]).toEqual({ Ok: { isDirectory: false, isFile: true, isSymlink: false, size: 12, createdAtMs: 1, modifiedAtMs: 1 } });
      expect(results[1]).toMatchObject({ Ok: { isDirectory: true, isFile: false } });
      expect(results[2]).toMatchObject({ Err: { code: -32602 } });

      const forwardedBeforeAllInvalid = spawned.lines.length;
      send({ id: 11, method: 'fs/getMetadataBatch', params: { paths: ['file:///tmp/%ZZ', 'file:///tmp/%E0%A4%A'], sandbox: null } });
      await vi.waitFor(() => expect(replies.some((item) => item.id === 11)).toBe(true));
      expect(spawned.lines.length).toBe(forwardedBeforeAllInvalid);
      const immediateReply = replies.find((item) => item.id === 11) as { id: number; result: { results: unknown[] } };
      expect(immediateReply.result.results).toHaveLength(2);
      expect(immediateReply.result.results[0]).toMatchObject({ Err: { code: -32602 } });
      expect(immediateReply.result.results[1]).toMatchObject({ Err: { code: -32602 } });
    } finally { relay.close(); }
  });
});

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

  it('tracks stalled metadata lookups with method, phase, and elapsed time without leaking paths', async () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    let delivered!: () => void;
    const pushing = new Promise<void>((resolve) => { delivered = resolve; });
    let started!: () => void;
    const pushStarted = new Promise<void>((resolve) => { started = resolve; });
    const relay = new ExecServerRelay({
      codexPath: 'codex', cwd: root, workspace: new ExecutorWorkspace({ workingDir: root }),
      authorize: () => ({ ok: true }), log: { warn },
      push: async () => { started(); await pushing; },
    });
    const sendMeta = (id: string, method: 'fs/getMetadata' | 'fs/getMetadataBatch', params: Record<string, unknown>) =>
      relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify({ id, method, params }) });
    const reply = (id: string) => spawned.outputs[0].write(JSON.stringify({ id, result: {} }) + '\n');
    try {
      relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
      sendMeta('secret-meta-child', 'fs/getMetadata', { path: path.join(root, 'secret-path') });
      for (let i = 0; i < 20; i += 1) {
        sendMeta(`burst-meta-${i}`, 'fs/getMetadata', { path: path.join(root, `burst-${i}`) });
      }
      relay.handle({
        t: 'ws',
        connId: 'c1',
        kind: 'message',
        data: JSON.stringify({ id: 'secret-read-file', method: 'fs/readFile', params: { path: path.join(root, 'secret-read') } }),
      });
      sendMeta('secret-batch-push', 'fs/getMetadataBatch', { paths: [path.join(root, 'secret-batch')] });
      reply('secret-batch-push');
      await pushStarted;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(warn.mock.calls).toEqual([
        ['remote agent: exec-server fs/read pending', { method: 'fs/getMetadata', phase: 'awaiting-child-reply', elapsedMs: 15_000 }],
        ['remote agent: exec-server fs/readFile pending', { phase: 'awaiting-child-reply', elapsedMs: 15_000 }],
        ['remote agent: exec-server fs/read pending', { method: 'fs/getMetadataBatch', phase: 'awaiting-push', elapsedMs: 15_000 }],
      ]);
      delivered();
      await vi.waitFor(() => expect(relay.stats().pushes).toBe(1));
    } finally {
      delivered();
      relay.close();
      vi.useRealTimers();
    }
  });
});

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  instances: [] as Array<{
    sessionId: string;
    sdkSessionId: string;
    args: string[];
    requests: Array<Record<string, unknown>>;
    closed: boolean;
    onExit?: (info: { code: number | null; signal: string | null }) => void;
  }>,
  catalogs: {} as Record<string, unknown>,
  runtimeFailures: new Set<string>(),
  runtimeFailureMessage: 'provider=/secret/path rejected',
  runtimeDeferred: false,
  runtimeRelease: undefined as (() => void) | undefined,
  rewindStateFailure: false,
  treeResponse: undefined as { success: boolean; data?: unknown; error?: string } | undefined,
  compactUserEntryIds: undefined as string[] | undefined,
}));

vi.mock('../transport.js', () => ({
  createPiStdioTransport: (opts: {
    args: string[];
    env: Record<string, string | undefined>;
    onProcessSpawned?: (pid: number) => void | (() => void);
  }) => {
    const state = {
      sessionId: opts.env.CINDY_PI_SESSION_ID ?? '',
      sdkSessionId: `/mock/${opts.env.CINDY_PI_SESSION_ID || 'fork'}.jsonl`,
      args: [...opts.args],
      requests: [] as Array<Record<string, unknown>>,
      closed: false,
      onExit: undefined as undefined | ((info: { code: number | null; signal: string | null }) => void),
    };
    captured.instances.push(state);
    opts.onProcessSpawned?.(1234);
    return {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 1234,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => {},
}));

vi.mock('../rpc-client.js', () => ({
  PI_RPC_OVERSIZED_FRAME_ERROR: 'RPC response exceeded 16 MiB and was discarded.',
  PiRpcProcess: class {
    private readonly state: (typeof captured.instances)[number];
    private readonly onEvent: (event: unknown) => void;
    isClosed = false;
    constructor(opts: {
      onEvent: (event: unknown) => void;
      onExit?: (info: { code: number | null; signal: string | null }) => void;
    }) {
      this.state = captured.instances[captured.instances.length - 1];
      this.state.onExit = opts.onExit;
      this.onEvent = opts.onEvent;
    }
    async request(command: Record<string, unknown>): Promise<{ type?: string; command?: string; success: boolean; data?: unknown; error?: string }> {
      this.state.requests.push(command);
      if (command.type === 'get_state') {
        if (captured.rewindStateFailure && this.state.requests.some((request) => request.type === 'fork')) {
          return { success: false, error: 'rewind state unavailable' };
        }
        return { success: true, data: { sessionFile: this.state.sdkSessionId, model: { contextWindow: 200_000 } } };
      }
      if (command.type === 'get_commands') {
        if (captured.runtimeFailures.has(this.state.sessionId)) {
          return { type: 'response', command: 'get_commands', success: false, error: captured.runtimeFailureMessage };
        }
        if (captured.runtimeDeferred) {
          await new Promise<void>((resolve) => { captured.runtimeRelease = resolve; });
        }
        const data = captured.catalogs[this.state.sessionId] ?? { commands: [] };
        return { type: 'response', command: 'get_commands', success: true, data };
      }
      if (command.type === 'get_tree') {
        if (captured.treeResponse) return captured.treeResponse;
        return {
          success: true,
          data: {
            leafId: 'rewind-entry',
            tree: [
              {
                entry: { type: 'message', id: 'rewind-entry', parentId: null, message: { role: 'user', content: 'prompt' } },
                children: [],
              },
            ],
          },
        };
      }
      if (command.type === 'prompt' && typeof command.message === 'string' && command.message.startsWith('/cindy-retry-history ')) {
        const payload = JSON.parse(decodeURIComponent(command.message.slice('/cindy-retry-history '.length))) as {
          nonce?: string;
          includeUserEntryIds?: boolean;
        };
        if (payload.nonce && payload.includeUserEntryIds) {
          this.onEvent({
            type: 'extension_ui_request',
            method: 'notify',
            message: `cindy:retry-history:${payload.nonce}:${JSON.stringify({
              leafId: 'rewind-entry',
              activeUserEntryIds: captured.compactUserEntryIds ?? ['rewind-entry'],
            })}`,
          });
        }
        return { success: true, data: {} };
      }
      if (command.type === 'fork') {
        this.state.sdkSessionId = `/mock/${this.state.sessionId || 'fork'}-rewind.jsonl`;
        return { success: true, data: {} };
      }
      if (command.type === 'switch_session') return { success: true, data: {} };
      if (command.type === 'clone') return { success: true, data: {} };
      return { success: true, data: { entries: [] } };
    }
    send(): void {}
    async close(): Promise<void> {
      vi.useRealTimers();
      this.isClosed = true;
      this.state.closed = true;
    }
  },
}));

import { PiAgent } from '../index.js';
import { Session } from '../../../session.js';
import { PINNED_SKILL_INVOCATION } from '../../base-agent.js';
import type { AgentDeps } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => noopLogger,
};

describe('Pi runtime capability lifecycle', () => {
  let home = '';
  let cwd = '';

  beforeEach(() => {
    captured.instances = [];
    captured.catalogs = {};
    captured.runtimeFailures = new Set();
    captured.runtimeFailureMessage = 'provider=/secret/path rejected';
    captured.runtimeDeferred = false;
    captured.runtimeRelease = undefined;
    captured.rewindStateFailure = false;
    captured.treeResponse = undefined;
    captured.compactUserEntryIds = undefined;
    home = mkdtempSync(path.join(tmpdir(), 'pi-runtime-home-'));
    cwd = mkdtempSync(path.join(tmpdir(), 'pi-runtime-cwd-'));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  function deps(): AgentDeps {
    return {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' }, binaryPath: '/mock/pi', logger: noopLogger,
      capabilityAdditions: { availableModels: [{ id: 'm', displayName: 'M', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiAgentHome: () => home,
    };
  }

  function pinnedSkill() {
    const skillFile = path.join(cwd, 'SKILL.md');
    writeFileSync(skillFile, '# Learn');
    captured.catalogs.s1 = { commands: [{
      name: 'skill:learn', source: 'skill', sourceInfo: { path: skillFile },
    }] };
    return { [PINNED_SKILL_INVOCATION]: { name: 'learn', path: skillFile } };
  }

  const catalog = (name: string) => ({ commands: [{ name, source: 'skill', sourceInfo: { source: 'auto', scope: 'user', baseDir: '/tmp' } }] });

  it('captures once after ready, exposes a stable per-session query/event contract, and clears on close', async () => {
    captured.catalogs.s1 = catalog('skill:s1');
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    await vi.waitFor(() => {
      expect(handle.getRuntimeCapabilities?.()).toMatchObject({ status: 'loaded', sessionId: 's1', commands: [{ name: 'skill:s1' }] });
    });
    const changes: unknown[] = [];
    const dispose = handle.onRuntimeCapabilitiesChange?.((manifest) => changes.push(manifest));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ status: 'loaded', commands: [{ name: 'skill:s1' }] });
    expect(captured.instances[0]?.requests.filter((request) => request.type === 'get_commands')).toHaveLength(1);
    const configRoot = path.join(home, 'run-tmp');
    const configHome = path.join(configRoot, readdirSync(configRoot)[0]!);
    const originalRm = fs.rm;
    let lockedOnce = false;
    const remove = vi.spyOn(fs, 'rm').mockImplementation(async (target, options) => {
      if (!lockedOnce && path.resolve(String(target)) === path.resolve(configHome)) {
        lockedOnce = true;
        throw Object.assign(new Error('transient config-home lock'), { code: 'EBUSY' });
      }
      return originalRm(target, options);
    });
    vi.useFakeTimers();
    try {
      await handle.close();
      expect(lockedOnce).toBe(true);
      expect(existsSync(configHome)).toBe(false);
    } finally {
      vi.useRealTimers();
      remove.mockRestore();
    }
    expect(handle.getRuntimeCapabilities?.()).toBeUndefined();
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({ status: 'loaded', commands: [{ name: 'skill:s1' }] });
    expect(changes[1]).toBeUndefined();
    dispose?.();
  });

  it('clears the catalog when the Pi process exits unexpectedly', async () => {
    captured.catalogs.s1 = catalog('skill:s1');
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    const instance = captured.instances[0]!;
    const changes: unknown[] = [];
    handle.onRuntimeCapabilitiesChange?.((manifest) => changes.push(manifest));
    instance.onExit?.({ code: 1, signal: null });
    expect(handle.getRuntimeCapabilities?.()).toBeUndefined();
    expect(changes.at(-1)).toBeUndefined();
    expect(changes.length).toBeGreaterThanOrEqual(1);
    await handle.close();
    expect(instance.closed).toBe(true);
  });

  it.each(['hello', '/skill:learn release flow'])('does not block unpinned %s when get_commands fails', async (content) => {
    captured.runtimeFailures.add('s1');
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    await vi.waitFor(() => {
      expect(handle.getRuntimeCapabilities?.()).toMatchObject({
        status: 'failed',
        error: { code: 'rpc_failed', message: 'Pi runtime command discovery was rejected' },
      });
    });
    await expect(handle.send({ type: 'user', content })).resolves.toBeUndefined();
    expect(captured.instances[0]!.requests.filter((request) => request.type === 'prompt')).toEqual([
      { type: 'prompt', message: content },
    ]);
    await handle.close();
  });

  it.each(['discovery rejected', 'Unknown command: get_commands'])(
    'retries exhausted discovery on user request unless unsupported: %s', async error => {
      vi.useFakeTimers();
      captured.runtimeFailures.add('s1');
      captured.runtimeFailureMessage = error;
      const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
      try {
        const count = () => captured.instances[0]!.requests.filter(r => r.type === 'get_commands').length;
        await vi.waitFor(() => expect(handle.getRuntimeCapabilities?.()?.error).toBeDefined());
        handle.retryFailedRuntimeCapabilityCapture?.();
        await vi.advanceTimersByTimeAsync(34_000);
        expect(count()).toBe(4);
        captured.runtimeFailures.delete('s1');
        handle.retryFailedRuntimeCapabilityCapture?.();
        handle.retryFailedRuntimeCapabilityCapture?.();
        await vi.advanceTimersByTimeAsync(0);
        const unsupported = error.startsWith('Unknown command');
        expect(count()).toBe(unsupported ? 4 : 5);
        expect(handle.getRuntimeCapabilities?.()?.status).toBe(unsupported ? 'unknown' : 'loaded');
      } finally {
        vi.useRealTimers();
        await handle.close();
      }
    },
  );

  it('does not block ready while capability discovery is pending', async () => {
    captured.catalogs.s1 = catalog('skill:s1');
    captured.runtimeDeferred = true;
    const start = new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    const handle = await start;
    expect(handle.getRuntimeCapabilities?.()).toBeUndefined();
    captured.runtimeRelease?.();
    await vi.waitFor(() => {
      expect(handle.getRuntimeCapabilities?.()).toMatchObject({ status: 'loaded', commands: [{ name: 'skill:s1' }] });
    });
    await handle.close();
  });

  it.each([
    { status: 'failed', error: 'discovery rejected' },
    { status: 'unknown', error: 'Unknown command: get_commands' },
  ])('waits for pinned Skill provenance after a $status discovery attempt', async ({ status, error }) => {
    vi.useFakeTimers();
    captured.runtimeFailures.add('s1');
    captured.runtimeFailureMessage = error;
    const sendOptions = pinnedSkill();
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    try {
      await vi.waitFor(() => expect(handle.getRuntimeCapabilities?.()?.status).toBe(status));
      const send = handle.send({ type: 'user', content: '/skill:learn release flow' }, sendOptions)
        .then(() => 'sent', (error: unknown) => error);
      captured.runtimeFailures.delete('s1');
      captured.runtimeDeferred = true;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(captured.runtimeRelease).toBeTypeOf('function');
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'prompt')).toEqual([]);
      captured.runtimeRelease?.();
      expect(await send).toBe('sent');
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'prompt')).toEqual([
        { type: 'prompt', message: '/skill:learn release flow' },
      ]);
    } finally {
      captured.runtimeRelease?.();
      vi.useRealTimers();
      await handle.close();
    }
  });

  it('rejects pinned dispatch after retries are exhausted without starting another discovery chain', async () => {
    vi.useFakeTimers();
    captured.runtimeFailures.add('s1');
    const sendOptions = pinnedSkill();
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    try {
      await vi.waitFor(() => expect(handle.getRuntimeCapabilities?.()?.status).toBe('failed'));
      let settled = false;
      const send = handle.send({ type: 'user', content: '/skill:learn' }, sendOptions)
        .then(() => undefined, (error: unknown) => error)
        .finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(33_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await send).toEqual(new Error('Pi runtime Skill provenance is unavailable'));
      await expect(handle.send({ type: 'user', content: '/skill:learn' }, sendOptions))
        .rejects.toThrow('Pi runtime Skill provenance is unavailable');
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'get_commands')).toHaveLength(4);
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'prompt')).toEqual([]);
    } finally {
      vi.useRealTimers();
      await handle.close();
    }
  });

  it.each([
    { phase: 'retry backoff', elapsed: 0 },
    { phase: 'pending catalog RPC', elapsed: 4_000 },
  ])('releases a cancelled pinned send during $phase without stopping discovery', async ({ elapsed }) => {
    vi.useFakeTimers();
    captured.runtimeFailures.add('s1');
    const sendOptions = pinnedSkill();
    const agent = new PiAgent(deps());
    const handle = await agent.startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    const session = new Session({
      id: 's1', agentKind: 'pi', workDir: cwd, handle,
      capabilities: agent.capabilities, logger: noopLogger, turnStallMs: 0,
    });
    try {
      await vi.waitFor(() => expect(handle.getRuntimeCapabilities?.()?.status).toBe('failed'));
      let outcome: unknown = 'pending';
      const send = session.send('/skill:learn', sendOptions)
        .then((result) => { outcome = result; }, (error: unknown) => { outcome = error; });
      captured.runtimeFailures.delete('s1');
      captured.runtimeDeferred = true;
      await vi.advanceTimersByTimeAsync(elapsed);
      expect(outcome).toBe('pending');
      await expect(session.send('overlapping send')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
      await session.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
      await send;
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'prompt')).toEqual([]);
      await expect(session.send('continue normally')).resolves.toEqual({ accepted: true });

      await vi.advanceTimersByTimeAsync(4_000 - elapsed);
      expect(captured.runtimeRelease).toBeTypeOf('function');
      captured.runtimeRelease?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(handle.getRuntimeCapabilities?.()?.status).toBe('loaded');
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'get_commands')).toHaveLength(2);
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'prompt')).toEqual([
        { type: 'prompt', message: 'continue normally' },
      ]);
    } finally {
      captured.runtimeRelease?.();
      vi.useRealTimers();
      await session.close();
    }
  });

  it('does not dispatch or republish a pinned catalog that arrives after close', async () => {
    vi.useFakeTimers();
    captured.runtimeFailures.add('s1');
    const sendOptions = pinnedSkill();
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    try {
      await vi.waitFor(() => expect(handle.getRuntimeCapabilities?.()?.status).toBe('failed'));
      const send = handle.send({ type: 'user', content: '/skill:learn' }, sendOptions)
        .then(() => undefined, (error: unknown) => error);
      captured.runtimeFailures.delete('s1');
      captured.runtimeDeferred = true;
      await vi.advanceTimersByTimeAsync(4_000);
      expect(captured.runtimeRelease).toBeTypeOf('function');
      vi.useRealTimers();
      await handle.close();
      captured.runtimeRelease?.();
      expect(await send).toBeInstanceOf(Error);
      expect(handle.getRuntimeCapabilities?.()).toBeUndefined();
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'prompt')).toEqual([]);
    } finally {
      captured.runtimeRelease?.();
      vi.useRealTimers();
      await handle.close();
    }
  });

  it('keeps concurrent session catalogs isolated and does not let list calls trigger RPC', async () => {
    captured.catalogs.s1 = catalog('skill:s1');
    captured.catalogs.s2 = catalog('skill:s2');
    const agent = new PiAgent(deps());
    const [first, second] = await Promise.all([
      agent.startSession({ sessionId: 's1', workingDir: cwd, model: 'm' }),
      agent.startSession({ sessionId: 's2', workingDir: cwd, model: 'm' }),
    ]);
    await vi.waitFor(() => {
      expect(first.getRuntimeCapabilities?.()?.commands[0]?.name).toBe('skill:s1');
      expect(second.getRuntimeCapabilities?.()?.commands[0]?.name).toBe('skill:s2');
    });
    const before = captured.instances.map((instance) => instance.requests.length);
    await agent.listAgentSkills({ workingDir: cwd });
    expect(captured.instances.map((instance) => instance.requests.length)).toEqual(before);
    await Promise.all([first.close(), second.close()]);
  });

  it('checks the final rewind dispatch after the tree lookup and before fork', async () => {
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    const commands = () => captured.instances.flatMap(instance => instance.requests.map(request => request.type))
      .filter(type => type === 'get_tree' || type === 'fork');
    try {
      const rewind = (guard: () => void) => handle.commitRewindFiles!('', '', { tailTurnsToDrop: 1 }, guard);
      await expect(rewind(() => {
        expect(commands()).toEqual(['get_tree']);
        throw Error('writer changed');
      })).rejects.toThrow('writer changed');
      expect(commands()).toEqual(['get_tree']);
      const guard = vi.fn();
      await rewind(guard);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(commands()).toEqual(['get_tree', 'get_tree', 'fork']);
    } finally { await handle.close(); }
  });

  it('reads active-branch user entry ids via cindy-retry-history without requesting get_tree and falls back to get_tree', async () => {
    captured.catalogs.s1 = {
      commands: [{ name: 'cindy-retry-history', source: 'extension', sourceInfo: { path: '/mock/bridge.ts' } }],
    };
    captured.compactUserEntryIds = ['u1', 'u2-img'];
    const compactHandle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    try {
      const entryIds = await compactHandle.getActiveBranchUserEntryIds?.();
      expect(entryIds).toEqual(['u1', 'u2-img']);
      const types = captured.instances[0]!.requests.map((request) => request.type);
      expect(types).not.toContain('get_tree');
      expect(types).not.toContain('get_fork_messages');
    } finally { await compactHandle.close(); }

    captured.catalogs.s2 = { commands: [] };
    captured.treeResponse = {
      success: true,
      data: {
        leafId: 'u3-active',
        tree: [
          {
            entry: { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'first' } },
            children: [
              {
                entry: { type: 'message', id: 'u2-abandoned', parentId: 'u1', message: { role: 'user', content: 'failed' } },
                children: [],
              },
              {
                entry: {
                  type: 'message',
                  id: 'u3-active',
                  parentId: 'u1',
                  message: { role: 'user', content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }] },
                },
                children: [],
              },
            ],
          },
        ],
      },
    };
    const fallbackHandle = await new PiAgent(deps()).startSession({ sessionId: 's2', workingDir: cwd, model: 'm' });
    try {
      expect(await fallbackHandle.getActiveBranchUserEntryIds?.()).toEqual(['u1', 'u3-active']);
    } finally { await fallbackHandle.close(); }
  });

  it('prefers compact bridge and local JSONL active-branch readers without requesting get_tree, and falls back to get_tree when unavailable', async () => {
    captured.catalogs.s1 = {
      commands: [{ name: 'cindy-retry-history', source: 'extension', sourceInfo: { path: '/mock/bridge.ts' } }],
    };
    captured.compactUserEntryIds = ['u1', 'u2', 'u3'];
    captured.treeResponse = { success: false, error: 'Maximum call stack size exceeded' };
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    try {
      const result = await handle.commitRewindFiles?.('', '', { tailTurnsToDrop: 2 });
      expect(result?.sdkSessionId).toBe('/mock/s1-rewind.jsonl');
      expect(captured.instances[0]!.requests.map((request) => request.type)).not.toContain('get_tree');
      expect(captured.instances[0]!.requests.filter((request) => request.type === 'fork')).toEqual([
        { type: 'fork', entryId: 'u2' },
      ]);
    } finally { await handle.close(); }

    const sourceFile = path.join(cwd, 'local-scan-fork.jsonl');
    writeFileSync(
      sourceFile,
      [
        '{"type":"session","version":3,"id":"s-local"}',
        '{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"one"}}',
        '{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[]}}',
        '{"type":"message","id":"u2-failed","parentId":"a1","message":{"role":"user","content":"two"}}',
        '{"type":"message","id":"u2-ok","parentId":"a1","message":{"role":"user","content":[{"type":"image","data":"x"}]}}',
        '{"type":"label","id":"lbl1","parentId":"u2-ok","targetId":"u1","label":"pin"}',
      ].join('\n') + '\n',
    );
    const forked = await new PiAgent(deps()).forkSdkSession({
      sourceSdkSessionId: sourceFile,
      upToMessageId: undefined,
      workingDir: cwd,
      tailTurnsToDrop: 1,
      hostedGuestHome: home,
    });
    expect(forked.newSdkSessionId).toBe('/mock/fork-rewind.jsonl');
    expect(captured.instances.at(-1)?.requests.map((request) => request.type)).not.toContain('get_tree');
    expect(captured.instances.at(-1)?.requests.filter((request) => request.type === 'fork')).toEqual([
      { type: 'fork', entryId: 'u2-ok' },
    ]);

    await expect(
      new PiAgent(deps()).forkSdkSession({
        sourceSdkSessionId: sourceFile,
        upToMessageId: undefined,
        workingDir: cwd,
        tailTurnsToDrop: 3,
        hostedGuestHome: home,
      }),
    ).rejects.toThrow('pi fork target unavailable (drop=3, userMessages=2)');
    expect(captured.instances.at(-1)?.requests.map((request) => request.type)).not.toContain('get_tree');
    expect(captured.instances.at(-1)?.requests.filter((request) => request.type === 'clone')).toEqual([]);

    captured.treeResponse = {
      success: true,
      data: {
        leafId: 'u2-tree',
        tree: [
          {
            entry: { type: 'message', id: 'u1-tree', parentId: null, message: { role: 'user', content: 'one' } },
            children: [
              {
                entry: { type: 'message', id: 'u2-tree', parentId: 'u1-tree', message: { role: 'user', content: 'two' } },
                children: [],
              },
            ],
          },
        ],
      },
    };
    const treeFallbackFork = await new PiAgent(deps()).forkSdkSession({
      sourceSdkSessionId: '/mock/unreadable-source.jsonl',
      upToMessageId: undefined,
      workingDir: cwd,
      tailTurnsToDrop: 1,
      hostedGuestHome: home,
    });
    expect(treeFallbackFork.newSdkSessionId).toBe('/mock/fork-rewind.jsonl');
    expect(captured.instances.at(-1)?.requests.map((request) => request.type)).toContain('get_tree');
    expect(captured.instances.at(-1)?.requests.filter((request) => request.type === 'fork')).toEqual([
      { type: 'fork', entryId: 'u2-tree' },
    ]);
  });

  it('clears the old catalog immediately when rewind changes runtime identity', async () => {
    captured.catalogs.s1 = catalog('skill:before-failed-rewind');
    const failedHandle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    await vi.waitFor(() => {
      expect(failedHandle.getRuntimeCapabilities?.()).toMatchObject({ status: 'loaded' });
    });
    const failedChanges: unknown[] = [];
    failedHandle.onRuntimeCapabilitiesChange?.((manifest) => failedChanges.push(manifest));
    captured.rewindStateFailure = true;
    await expect(failedHandle.commitRewindFiles?.('', '', { tailTurnsToDrop: 1 }))
      .rejects.toThrow('pi rewind get_state failed');
    expect(failedHandle.getRuntimeCapabilities?.()).toBeUndefined();
    expect(failedChanges.at(-1)).toBeUndefined();
    await failedHandle.close();

    captured.rewindStateFailure = false;
    captured.catalogs.s1 = catalog('skill:before-rewind');
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm' });
    await vi.waitFor(() => {
      expect(handle.getRuntimeCapabilities?.()).toMatchObject({
        status: 'loaded',
        sdkSessionId: '/mock/s1.jsonl',
        commands: [{ name: 'skill:before-rewind' }],
      });
    });

    const changes: unknown[] = [];
    handle.onRuntimeCapabilitiesChange?.((manifest) => changes.push(manifest));
    captured.runtimeDeferred = true;
    captured.catalogs.s1 = catalog('skill:after-rewind');

    const result = await handle.commitRewindFiles?.('', '', { tailTurnsToDrop: 1 });
    expect(result?.sdkSessionId).toBe('/mock/s1-rewind.jsonl');
    expect(handle.getRuntimeCapabilities?.()).toBeUndefined();
    expect(changes).toHaveLength(2);
    expect(changes[0]).toMatchObject({ sdkSessionId: '/mock/s1.jsonl', status: 'loaded' });
    expect(changes[1]).toBeUndefined();

    captured.runtimeRelease?.();
    await vi.waitFor(() => {
      expect(handle.getRuntimeCapabilities?.()).toMatchObject({
        status: 'loaded',
        sdkSessionId: '/mock/s1-rewind.jsonl',
        commands: [{ name: 'skill:after-rewind' }],
      });
    });
    expect(captured.instances.at(-1)?.requests.filter((request) => request.type === 'get_commands')).toHaveLength(2);
    await handle.close();
  });

  it('refreshes the catalog after switch_session resume and returns a separate fork catalog', async () => {
    captured.catalogs.s1 = catalog('skill:resumed');
    const resumeFile = path.join(cwd, 'resume.jsonl');
    writeFileSync(resumeFile, '{}');
    const handle = await new PiAgent(deps()).startSession({ sessionId: 's1', workingDir: cwd, model: 'm', resumeSessionId: resumeFile });
    const instance = captured.instances[0]!;
    expect(instance.requests.filter((request) => request.type === 'switch_session')).toHaveLength(1);
    expect(instance.requests.filter((request) => request.type === 'get_commands')).toHaveLength(1);
    await vi.waitFor(() => {
      expect(handle.getRuntimeCapabilities?.()).toMatchObject({ status: 'loaded', commands: [{ name: 'skill:resumed' }] });
    });
    await handle.close();

    captured.catalogs[''] = catalog('skill:fork');
    captured.catalogs.forked = catalog('skill:fork');
    const fork = await new PiAgent(deps()).forkSdkSession({
      sourceSdkSessionId: '/mock/source.jsonl', upToMessageId: undefined, workingDir: cwd,
      hostedGuestHome: home,
    });
    expect(fork.runtimeCapabilities).toBeUndefined();
    expect(captured.instances.at(-1)?.args).toEqual(expect.arrayContaining([
      '--no-approve', '--no-extensions', '--no-skills', '--no-prompt-templates',
      '--session-dir', path.join(home, 'pi-sessions'),
    ]));
    expect(captured.instances.at(-1)?.requests.filter((request) => request.type === 'get_commands')).toHaveLength(0);

    const forkedHandle = await new PiAgent(deps()).startSession({
      sessionId: 'forked', workingDir: cwd, model: 'm', resumeSessionId: fork.newSdkSessionId,
    });
    await vi.waitFor(() => {
      expect(forkedHandle.getRuntimeCapabilities?.()).toMatchObject({ status: 'loaded', commands: [{ name: 'skill:fork' }] });
    });
    await forkedHandle.close();
  });
});

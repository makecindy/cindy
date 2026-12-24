import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { GhostPipeDispatcher, toolNotFoundMessage, type PipeDispatcherDeps } from '../pipeDispatcher';
import { isSharedGuestTurnActive, markSharedGuestSteer } from '../../maker-host/sharedGuestTurnRegistry';
import { PluginHostToolPollGuard } from '../hostToolPollGuard.js';
import { ghostInstallApprovalToken, type GhostPipeToolCall, type InstalledGhost } from '../../../shared/ghost';
import { installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { findFeatureRetirement } from '../../../shared/featureRetirements';
import { GhostRuntime, type GhostRuntimeState } from '../runtime/GhostRuntime';
import { GhostManager } from '../GhostManager';
import { runGhostSnapshotWorkerRequest } from '../ghostSnapshotWorkerProcess';
import { PluginInvocations } from '../../plugin-usage/invocations';
import { writeTestCindyPackage } from './cindyPackageFixture';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture';

function fakeGhost(overrides: Partial<InstalledGhost> = {}): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2,
      id: 'art',
      name: '画图',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      tools: [{ name: 'gen_image', description: '生成图片' }],
    },
    dir: '/fake/brain/art',
    enabled: true,
    ...overrides,
  } as InstalledGhost;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

interface Harness {
  dispatcher: GhostPipeDispatcher;
  deps: {
    getGhost: ReturnType<typeof vi.fn>;
    runtimeStateOf: ReturnType<typeof vi.fn>;
    spawn: ReturnType<typeof vi.fn>;
    sendToGhost: ReturnType<typeof vi.fn>;
    log: {
      info: ReturnType<typeof vi.fn>;
      warn: ReturnType<typeof vi.fn>;
    };
  };
  sent: GhostPipeToolCall[];
}

function makeHarness(opts: {
  ghost?: InstalledGhost | null;
  state?: GhostRuntimeState;
  timeoutMs?: number;
  ownerScope?: PipeDispatcherDeps['ownerScope'];
  prepareUsage?: PipeDispatcherDeps['prepareUsage'];
} = {}): Harness {
  const sent: GhostPipeToolCall[] = [];
  const deps = {
    getGhost: vi.fn(() => (opts.ghost === undefined ? fakeGhost() : opts.ghost)),
    runtimeStateOf: vi.fn(() => opts.state ?? 'running'),
    spawn: vi.fn(async () => { deps.runtimeStateOf.mockReturnValue('running'); return { ok: true as const }; }),
    sendToGhost: vi.fn((_id: string, payload: GhostPipeToolCall) => {
      sent.push(payload);
      return true;
    }),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
    },
  };
  const dispatcher = new GhostPipeDispatcher({
    ...deps,
    timeoutMs: opts.timeoutMs,
    ownerScope: opts.ownerScope,
    prepareUsage: opts.prepareUsage,
  } as unknown as PipeDispatcherDeps);
  return { dispatcher, deps, sent };
}

const CALL = { ghostId: 'art', tool: 'gen_image', args: { prompt: '一只猫' } };

describe('tool dispatch while a real sandbox is starting', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function coldHarness() {
    const loads: Array<{ resolve(): void; reject(error: Error): void }> = [];
    const gone: Array<() => void> = [];
    const ghost = fakeGhost();
    const runtime = new GhostRuntime({ adapter: { create: () => ({
      load: () => new Promise<void>((resolve, reject) => loads.push({ resolve, reject })),
      destroy() {}, crashForTest() {}, onGone: cb => { gone.push(() => cb({ reason: 'crashed' })); },
    }) } });
    const sent: GhostPipeToolCall[] = [];
    const dispatcher = new GhostPipeDispatcher({ getGhost: () => ghost,
      runtimeStateOf: id => runtime.stateOf(id), spawn: g => runtime.spawnForTool(g),
      sendToGhost: (_id, payload) => { sent.push(payload); return true; },
    });
    return { runtime, dispatcher, ghost, loads, gone, sent };
  }

  it('holds two overlapping calls until running, then starts their execution timers', async () => {
    const h = coldHarness();
    const startup = h.runtime.spawn(h.ghost);
    const calls = [h.dispatcher.callGhostTool(CALL), h.dispatcher.callGhostTool(CALL)];
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.runtime.stateOf('art')).toBe('starting');
    expect(h.sent).toHaveLength(0);
    h.loads[0].resolve(); await startup; await vi.advanceTimersByTimeAsync(0);
    expect(h.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(329999);
    expect(h.dispatcher.pendingCount()).toBe(2);
    for (const payload of h.sent) h.dispatcher.handleToolResult('art', { callId: payload.callId, ok: true, result: 'done' });
    expect(await Promise.all(calls)).toEqual([{ ok: true, result: 'done' }, { ok: true, result: 'done' }]);
    await vi.advanceTimersByTimeAsync(330000);
    expect(vi.getTimerCount()).toBe(0);
    h.runtime.destroyAll();
  });

  it.each(['load-failure', 'stop', 'crash', 'replace', 'timeout'] as const)(
    'returns without dispatching stale work on %s', async outcome => {
      const h = coldHarness();
      const call = h.dispatcher.callGhostTool(CALL);
      await vi.advanceTimersByTimeAsync(0);
      let replacement: Promise<unknown> | undefined;
      if (outcome === 'load-failure') h.loads[0].reject(new Error('bad entry'));
      if (outcome === 'stop') h.runtime.stop('art');
      if (outcome === 'crash') h.gone[0]();
      if (outcome === 'replace') {
        replacement = h.runtime.spawn({ ...h.ghost, manifest: { ...h.ghost.manifest, version: '2.0.0' } });
      }
      if (outcome === 'timeout') await vi.advanceTimersByTimeAsync(30000);
      expect(await call).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
      expect(h.sent).toHaveLength(0);
      h.loads[0].resolve();
      if (replacement) { h.loads[1].resolve(); await replacement; expect(h.runtime.stateOf('art')).toBe('running'); }
      await vi.advanceTimersByTimeAsync(0);
      expect(h.sent).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      h.runtime.destroyAll();
    });

  it('does not taint a replacement runtime when a guest cold start is replaced while loading, while still tainting a timed-out same-generation cold start', async () => {
    const loads: Array<{ resolve(): void; reject(error: Error): void }> = [];
    const v1 = fakeGhost();
    const v2 = fakeGhost({ manifest: { ...v1.manifest, version: '2.0.0' } });
    let currentGhost: InstalledGhost = v1;
    let dispatcher!: GhostPipeDispatcher;
    const runtime = new GhostRuntime({
      adapter: {
        create: () => ({
          load: () => new Promise<void>((resolve, reject) => loads.push({ resolve, reject })),
          destroy() {},
          crashForTest() {},
          onGone: () => {},
        }),
      },
      isInstallCurrent: ghost => ghost.manifest.version === currentGhost.manifest.version,
      onStateChanged: (id, state) => dispatcher.onRuntimeState(id, state),
    });
    const sent: GhostPipeToolCall[] = [];
    dispatcher = new GhostPipeDispatcher({
      getGhost: () => currentGhost,
      runtimeStateOf: id => runtime.stateOf(id),
      spawn: g => runtime.spawnForTool(g),
      sendToGhost: (_id, payload) => { sent.push(payload); return true; },
    });

    const replacedGuestCall = dispatcher.callGhostTool({
      ...CALL,
      sessionId: 'guest-cold-replace',
      sharedGuest: true,
    });
    expect(runtime.stateOf('art')).toBe('starting');
    expect(dispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(true);

    currentGhost = v2;
    const replacement = runtime.spawn(v2);
    expect(dispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(false);
    expect(await replacedGuestCall).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    loads[1].resolve();
    await replacement;
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.stateOf('art')).toBe('running');
    expect(sent).toHaveLength(0);
    expect(dispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(false);
    runtime.stop('art');

    const ownerStarting = runtime.spawn(v2);
    expect(runtime.stateOf('art')).toBe('starting');
    let getGhostOnce = true;
    const staleDispatcher = new GhostPipeDispatcher({
      getGhost: () => {
        if (getGhostOnce) {
          getGhostOnce = false;
          return v1;
        }
        return v2;
      },
      runtimeStateOf: id => runtime.stateOf(id),
      spawn: g => runtime.spawnForTool(g),
      sendToGhost: (_id, payload) => { sent.push(payload); return true; },
    });
    const refusedStaleGuest = await staleDispatcher.callGhostTool({
      ...CALL,
      sessionId: 'guest-refused-stale-install',
      sharedGuest: true,
    });
    expect(refusedStaleGuest).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    expect(staleDispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(false);
    loads[2].resolve();
    await ownerStarting;
    expect(runtime.stateOf('art')).toBe('running');
    expect(sent).toHaveLength(0);
    expect(staleDispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(false);
    runtime.stop('art');

    const timedOutGuestCall = dispatcher.callGhostTool({
      ...CALL,
      sessionId: 'guest-cold-timeout',
      sharedGuest: true,
    });
    expect(runtime.stateOf('art')).toBe('starting');
    expect(dispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await timedOutGuestCall).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    expect(runtime.stateOf('art')).toBe('starting');
    expect(dispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(true);
    loads[3].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.stateOf('art')).toBe('running');
    expect(dispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(true);
    runtime.stop('art');
    expect(dispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(false);
    runtime.destroyAll();
  });
});

describe('mail reader opening intent', () => {
  it.each([
    { opened: undefined, optIn: true, tool: 'read_mail', expected: false },
    { opened: true, optIn: true, tool: 'read_mail', expected: true },
    { opened: true, optIn: undefined, tool: 'read_mail', expected: false },
    { opened: true, optIn: 'true', tool: 'read_mail', expected: false },
    { opened: true, optIn: false, tool: 'read_mail', expected: false },
    { opened: undefined, optIn: true, tool: 'set_read', expected: true },
  ] as const)('dispatches $tool with opening=$opened, opt-in=$optIn', async ({ opened, optIn, tool, expected }) => {
    const ghost = fakeGhost();
    Object.assign(ghost.manifest, { mail: true, mailReader: { tool: 'read_mail', hosts: ['mail.example.test'], markRead: optIn } });
    ghost.manifest.tools = ['read_mail', 'set_read'].map(name => ({ name, description: name }));
    const h = makeHarness({ ghost });
    const args = { url: 'https://mail.example.test/message/one', markRead: !opened, openDraft: true, mailReaderOpened: true };
    const pending = h.dispatcher.callGhostTool({ ghostId: 'art', tool, args, ...(opened ? { mailReaderOpened: true as const } : {}) });
    expect(h.sent[0].args).toEqual(tool === 'set_read' ? args : {
      url: args.url, mailReaderOpened: true, ...(opened ? { openDraft: true } : {}), ...(expected ? { markRead: true } : {}),
    });
    expect(args.markRead).toBe(!opened);
    h.dispatcher.handleToolResult('art', { callId: h.sent[0].callId, ok: true, result: 'mail' });
    expect(await pending).toEqual({ ok: true, result: 'mail' });
  });
});

describe('images shown to the model', () => {
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString('base64');

  it('accepts top-level images next to result and drops invalid ones', async () => {
    const h = makeHarness();
    const pending = h.dispatcher.callGhostTool({ ghostId: 'art', tool: 'gen_image', args: {} });
    h.dispatcher.handleToolResult('art', { callId: h.sent[0].callId, ok: true, result: { path: '/x.jpg' }, images: [{ data: PNG }, { data: 'nope!' }] });
    expect(await pending).toEqual({ ok: true, result: { path: '/x.jpg' }, images: [{ data: PNG, mimeType: 'image/png' }] });
  });

  it('a result without images, or a failure, is unchanged', async () => {
    const h = makeHarness();
    const plain = h.dispatcher.callGhostTool({ ghostId: 'art', tool: 'gen_image', args: {} });
    h.dispatcher.handleToolResult('art', { callId: h.sent[0].callId, ok: true, result: 'r' });
    expect(await plain).toEqual({ ok: true, result: 'r' });
    const failed = h.dispatcher.callGhostTool({ ghostId: 'art', tool: 'gen_image', args: {} });
    h.dispatcher.handleToolResult('art', { callId: h.sent[1].callId, ok: false, errorCode: 'INVALID_ARGS', message: 'bad', images: [{ data: PNG }] });
    expect(await failed).toEqual({ ok: false, errorCode: 'INVALID_ARGS', message: 'bad' });
  });
});

describe('caller cancellation', () => {
  it('Host Stop affects only opted-in calls in that session, preserving legacy calls', async () => {
    const h = makeHarness();
    const stopped = h.dispatcher.callGhostTool({ ...CALL, callId: 'stopped', sessionId: 'session-a' });
    const kept = h.dispatcher.callGhostTool({ ...CALL, callId: 'kept', sessionId: 'session-b' });
    const legacy = h.dispatcher.callGhostTool({ ...CALL, callId: 'legacy', sessionId: 'session-a' });
    expect(h.dispatcher.getPendingCallSessionId('art', 'legacy')).toBeNull();
    h.dispatcher.getPendingCallSignal('art', 'stopped');
    const keptSignal = h.dispatcher.getPendingCallSignal('art', 'kept')!;
    h.dispatcher.cancelSessionCalls('session-a');
    expect(await stopped).toMatchObject({ ok: false, errorCode: 'CANCELLED', message: 'Plugin tool call cancelled' });
    expect(keptSignal.aborted).toBe(false);
    expect(h.dispatcher.pendingCount()).toBe(2);
    h.dispatcher.handleToolResult('art', { callId: 'legacy', ok: true, result: 'legacy-kept' });
    expect(await legacy).toEqual({ ok: true, result: 'legacy-kept' });
    h.dispatcher.cancelSessionCalls('session-b');
    expect(await kept).toMatchObject({ ok: false });
    expect(h.dispatcher.pendingCount()).toBe(0);
  });

  it('cancels one call without ending another call to the same plugin', async () => {
    const h = makeHarness();
    const a = new AbortController();
    const first = h.dispatcher.callGhostTool({ ...CALL, callId: 'call-1', signal: a.signal });
    const second = h.dispatcher.callGhostTool({ ...CALL, callId: 'call-2' });
    const firstLifetime = h.dispatcher.getPendingCallSignal('art', 'call-1')!;
    const secondLifetime = h.dispatcher.getPendingCallSignal('art', 'call-2')!;
    expect(h.dispatcher.getPendingCallSignal('other-plugin', 'call-1')).toBeNull();
    expect(h.dispatcher.getPendingCallSessionId('other-plugin', 'call-1')).toBeNull();
    expect(h.dispatcher.getPendingCallSessionId('art', 'missing')).toBeNull();
    a.abort();
    expect(await first).toMatchObject({ ok: false, errorCode: 'CANCELLED', message: 'Plugin tool call cancelled' });
    expect(firstLifetime.aborted).toBe(true);
    expect(secondLifetime.aborted).toBe(false);
    expect(h.dispatcher.pendingCount()).toBe(1);
    expect(h.dispatcher.handleToolResult('art', { callId: 'call-1', ok: true, result: 'late' }).accepted).toBe(false);
    h.dispatcher.handleToolResult('art', { callId: 'call-2', ok: true, result: 'kept' });
    expect(await second).toEqual({ ok: true, result: 'kept' });
    expect(secondLifetime.aborted).toBe(true);
  });

  it.each(['before', 'during'] as const)('preserves legacy dispatch when MCP aborts %s startup', async when => {
    const h = makeHarness({ state: 'stopped' as GhostRuntimeState });
    const abort = new AbortController(), gate = deferred();
    if (when === 'before') abort.abort();
    h.deps.spawn.mockImplementation(async () => { await gate.promise; h.deps.runtimeStateOf.mockReturnValue('running'); return { ok: true }; });
    const pending = h.dispatcher.callGhostTool({ ...CALL, callId: 'legacy', signal: abort.signal, sessionId: 'task' });
    abort.abort();
    h.dispatcher.cancelSessionCalls('task');
    gate.resolve();
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.dispatcher.handleToolResult('art', { callId: 'legacy', ok: true, result: 'kept' });
    expect(await pending).toEqual({ ok: true, result: 'kept' });
  });

  it('rejects late opt-in after Host Stop while the sandbox was starting', async () => {
    const h = makeHarness();
    h.deps.runtimeStateOf.mockReturnValue('off');
    let started!: () => void;
    h.deps.spawn.mockImplementation(() => new Promise(resolve => {
      started = () => { h.deps.runtimeStateOf.mockReturnValue('running'); resolve({ ok: true }); };
    }));
    const pending = h.dispatcher.callGhostTool({ ...CALL, callId: 'stopped-before-binding', sessionId: 'stopped' });
    h.dispatcher.cancelSessionCalls('stopped');
    started();
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.dispatcher.getPendingCallSignal('art', 'stopped-before-binding')).toBeNull();
    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'CANCELLED', message: 'Plugin tool call cancelled' });

    h.deps.runtimeStateOf.mockReturnValue('running');
    const next = h.dispatcher.callGhostTool({ ...CALL, callId: 'new-turn', sessionId: 'stopped' });
    expect(h.dispatcher.getPendingCallSignal('art', 'new-turn')?.aborted).toBe(false);
    h.dispatcher.handleToolResult('art', { callId: 'new-turn', ok: true, result: 'done' });
    await expect(next).resolves.toMatchObject({ ok: true });
  });

  it('rejects a new cancellation binding if its original MCP call was already aborted', async () => {
    const h = makeHarness(), abort = new AbortController();
    const pending = h.dispatcher.callGhostTool({ ...CALL, callId: 'late-bind', signal: abort.signal });
    abort.abort();
    expect(h.dispatcher.getPendingCallSignal('art', 'late-bind')).toBeNull();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'CANCELLED', message: 'Plugin tool call cancelled' });
    expect(h.dispatcher.pendingCount()).toBe(0);
  });
});

describe('资格审(结构化错误分类)', () => {
  it('未装入 → GHOST_NOT_FOUND', async () => {
    const h = makeHarness({ ghost: null });
    const r = await h.dispatcher.callGhostTool(CALL);
    expect(r).toMatchObject({ ok: false, errorCode: 'GHOST_NOT_FOUND' });
  });

  it('沉睡 → GHOST_ASLEEP', async () => {
    const h = makeHarness({ ghost: fakeGhost({ enabled: false }) });
    const r = await h.dispatcher.callGhostTool(CALL);
    expect(r).toMatchObject({ ok: false, errorCode: 'GHOST_ASLEEP' });
  });

  it('工具未声明 → TOOL_NOT_FOUND', async () => {
    const h = makeHarness();
    const r = await h.dispatcher.callGhostTool({ ...CALL, tool: 'nope' });
    expect(r).toMatchObject({ ok: false, errorCode: 'TOOL_NOT_FOUND' });
  });

  it('TOOL_NOT_FOUND 自愈文案:普通插件列出可用工具', async () => {
    const h = makeHarness();
    const r = await h.dispatcher.callGhostTool({ ...CALL, tool: 'nope' });
    if (r.ok) throw new Error('应失败');
    expect(r.message).toContain('gen_image');
  });

  it('TOOL_NOT_FOUND 自愈文案:二级分派插件回填 call_tool 正确形态', async () => {
    const base = fakeGhost();
    const dispatchGhost = fakeGhost({
      manifest: {
        ...base.manifest,
        tools: [
          { name: 'list_tools', description: '列操作' },
          { name: 'call_tool', description: '分派' },
        ],
      },
    });
    const h = makeHarness({ ghost: dispatchGhost });
    const r = await h.dispatcher.callGhostTool({ ...CALL, tool: 'create_pull_request_review' });
    if (r.ok) throw new Error('应失败');
    expect(r.errorCode).toBe('TOOL_NOT_FOUND');
    expect(r.message).toContain('call_tool');
    expect(r.message).toContain('create_pull_request_review');
  });

  it('熔断中 → GHOST_CRASHED,不尝试拉起', async () => {
    const h = makeHarness({ state: 'fused' });
    const r = await h.dispatcher.callGhostTool(CALL);
    expect(r).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    expect(h.deps.spawn).not.toHaveBeenCalled();
  });
});

describe('toolNotFoundMessage(纯函数直测)', () => {
  it.each([true, false])('页面工具优先提示开页面入口，无入口时只列模型工具（opener=%s）', opener => {
    const manifest = { tools: ['read_page', 'open_view', 'call_tool', 'list_tools'].map(name => ({ name, description: name })),
      mcpApps: { ui: { resources: [{ uri: 'ui://records', file: 'ui/page.html' }], tools: {
        read_page: { visibility: ['app' as const], resourceUri: 'ui://records' },
        open_view: { visibility: [opener ? 'model' as const : 'app' as const], resourceUri: 'ui://records' },
        call_tool: { visibility: ['app' as const] },
      } } } };
    const message = toolNotFoundMessage('records', 'read_page', manifest, 'model');
    expect(message).toContain('只供插件页面调用');
    expect(message).toContain(opener ? '开页面工具: open_view' : '模型可见的工具: list_tools');
    expect(message).not.toContain('二级分派');
    expect(message).not.toContain('没有工具');
    expect(toolNotFoundMessage('records', 'missing', manifest, 'model')).not.toContain('call_tool');
    expect(toolNotFoundMessage('records', 'list_tools', manifest, 'app')).not.toContain('只供插件页面调用');
  });
  it('分派型插件:回填 agent 想调的名字并给出 call_tool 形态', () => {
    const msg = toolNotFoundMessage('cindy-github', 'create_pull_request', { tools: [
      { name: 'list_tools', description: '' },
      { name: 'call_tool', description: '' },
    ] });
    expect(msg).toContain('cindy-github');
    expect(msg).toContain('create_pull_request');
    expect(msg).toContain('tool:"call_tool"');
    expect(msg).toContain('name:"create_pull_request"');
    expect(msg).toContain('list_tools');
  });

  it('普通插件:列出可用工具名', () => {
    const msg = toolNotFoundMessage('art', 'nope', { tools: [{ name: 'gen_image', description: '' }] });
    expect(msg).toContain('gen_image');
    expect(msg).not.toContain('call_tool');
  });

  it('tools 缺省/空:不崩,提示未声明任何工具', () => {
    expect(toolNotFoundMessage('art', 'nope', {})).toContain('(未声明任何工具)');
    expect(toolNotFoundMessage('art', 'nope', { tools: [] })).toContain('(未声明任何工具)');
  });
});

describe('按需拉起', () => {
  it('off 状态先 spawn 再派发', async () => {
    const h = makeHarness({ state: 'off' });
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.deps.spawn).toHaveBeenCalledTimes(1);
    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: true,
      result: { done: 1 },
    });
    await expect(p).resolves.toMatchObject({ ok: true });
  });

  it('拉起失败 → GHOST_CRASHED', async () => {
    const h = makeHarness({ state: 'off' });
    h.deps.spawn.mockResolvedValue({ ok: false, reason: '入口加载失败' });
    const r = await h.dispatcher.callGhostTool(CALL);
    expect(r).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
  });

  it('电子脑离线(send 失败)→ GHOST_CRASHED 立即收卷', async () => {
    const h = makeHarness();
    h.deps.sendToGhost.mockReturnValue(false);
    const r = await h.dispatcher.callGhostTool(CALL);
    expect(r).toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    expect(h.dispatcher.pendingCount()).toBe(0);
  });

  it('owner changes while spawn is pending: stops the runtime and never dispatches', async () => {
    let generation = 1;
    const invalidated = vi.fn();
    const spawnStarted = deferred();
    const releaseSpawn = deferred();
    const h = makeHarness({
      state: 'off',
      ownerScope: {
        capture: () => generation,
        isCurrent: (scope) => scope === generation,
        isStable: (scope) => scope === generation,
        onInvalidated: invalidated,
      },
    });
    h.deps.spawn.mockImplementation(async () => {
      spawnStarted.resolve();
      await releaseSpawn.promise;
      return { ok: true as const };
    });

    const pending = h.dispatcher.callGhostTool(CALL);
    await spawnStarted.promise;
    generation = 2;
    releaseSpawn.resolve();

    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_ASLEEP' });
    expect(h.deps.sendToGhost).not.toHaveBeenCalled();
    expect(invalidated).toHaveBeenCalledWith('art');
  });

  it('rechecks pinned call authority after the sandbox is ready', async () => {
    const h = makeHarness({ state: 'off' });
    const ready = deferred();
    const started = deferred();
    h.deps.spawn.mockImplementation(async () => {
      started.resolve();
      await ready.promise;
      h.deps.runtimeStateOf.mockReturnValue('running');
      return { ok: true };
    });
    let current = true;
    const call = h.dispatcher.callGhostTool({ ...CALL, isCurrent: () => current });
    await started.promise;
    current = false;
    ready.resolve();
    await expect(call).resolves.toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(h.sent).toHaveLength(0);
  });
});

describe('配对交卷', () => {
  it('happy path:交卷 resolve 原始 result', async () => {
    const h = makeHarness();
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0]).toMatchObject({ type: 'tool-call', tool: 'gen_image', args: { prompt: '一只猫' } });
    const outcome = h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: true,
      result: { url: 'cindy-media://blobs/x.png' },
    });
    expect(outcome.accepted).toBe(true);
    await expect(p).resolves.toEqual({ ok: true, result: { url: 'cindy-media://blobs/x.png' } });
    expect(h.dispatcher.pendingCount()).toBe(0);
  });

  it('rejects a stale result after the owner generation changes', async () => {
    let generation = 1;
    const invalidated = vi.fn();
    const h = makeHarness({
      ownerScope: {
        capture: () => generation,
        isCurrent: (scope) => scope === generation,
        isStable: (scope) => scope === generation,
        onInvalidated: invalidated,
      },
    });
    const pending = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));

    generation = 2;
    const outcome = h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: true,
      result: { stale: true },
    });

    expect(outcome).toMatchObject({ accepted: false });
    await expect(pending).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_ASLEEP' });
    expect(invalidated).toHaveBeenCalledWith('art');
  });

  it('完成日志只含元数据，不记录参数或返回内容', async () => {
    const h = makeHarness();
    const secretArg = 'must-not-log-argument';
    const secretResult = 'must-not-log-result';
    const p = h.dispatcher.callGhostTool({
      ...CALL,
      args: { prompt: secretArg },
      callId: 'observable-call',
    });
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: 'observable-call',
      ok: true,
      result: { value: secretResult },
    });
    await expect(p).resolves.toMatchObject({ ok: true });

    expect(h.deps.log.info).toHaveBeenCalledTimes(1);
    expect(h.deps.log.info).toHaveBeenCalledWith('ghost tool call completed', {
      ghostId: 'art',
      tool: 'gen_image',
      callId: 'observable-call',
      ok: true,
      totalMs: expect.any(Number),
    });
    const logs = JSON.stringify(h.deps.log.info.mock.calls);
    expect(logs).not.toContain(secretArg);
    expect(logs).not.toContain(secretResult);
  });

  it('意识侧报错未给码 → PLUGIN_TOOL_ERROR 透传 message', async () => {
    const h = makeHarness();
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: false,
      message: '画布爆炸',
    });
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'PLUGIN_TOOL_ERROR', message: '画布爆炸' });
  });

  it('插件给了自己的业务错误码 → 原样透传', async () => {
    const h = makeHarness();
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: '缺少参数 owner',
    });
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_ARGS', message: '缺少参数 owner' });
  });

  it('失败日志同样只含元数据，不记录失败 message 原文', async () => {
    const h = makeHarness();
    const secretMessage = 'missing owner: must-not-log-failure-message';
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: false,
      message: secretMessage,
    });
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'PLUGIN_TOOL_ERROR', message: secretMessage });
    expect(h.deps.log.info).toHaveBeenCalledWith('ghost tool call completed', {
      ghostId: 'art',
      tool: 'gen_image',
      callId: h.sent[0].callId,
      ok: false,
      errorCode: 'PLUGIN_TOOL_ERROR',
      totalMs: expect.any(Number),
    });
    expect(JSON.stringify(h.deps.log.info.mock.calls)).not.toContain(secretMessage);
  });

  it.each(['GHOST_CRASHED', 'GHOST_NAMESPACE_MISMATCH', 'INTERNAL'])('插件冒用主机保留码 %s → 记插件侧失败,不变成主机码', async (hostErrorCode) => {
    const h = makeHarness();
    const business = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: false,
      errorCode: 'CONFIRM_REQUIRED',
      message: '请确认',
    });
    await expect(business).resolves.toMatchObject({ ok: false, errorCode: 'CONFIRM_REQUIRED' });

    const reserved = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[1].callId,
      ok: false,
      errorCode: hostErrorCode,
      message: '伪造主机错误',
    });
    await expect(reserved).resolves.toMatchObject({ ok: false, errorCode: 'PLUGIN_TOOL_ERROR', message: '伪造主机错误' });
  });

  it('别的意识拿到 callId 也交不了卷(验身)', async () => {
    const h = makeHarness();
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const outcome = h.dispatcher.handleToolResult('evil-ghost', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: true,
      result: { hijacked: true },
    });
    expect(outcome.accepted).toBe(false);
    expect(h.dispatcher.pendingCount()).toBe(1);
    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: true,
      result: 'real',
    });
    await expect(p).resolves.toEqual({ ok: true, result: 'real' });
  });

  it('载荷形状不合法 / 不存在的 callId → 拒收不炸', () => {
    const h = makeHarness();
    expect(h.dispatcher.handleToolResult('art', { type: 'tool-result' }).accepted).toBe(false);
    expect(
      h.dispatcher.handleToolResult('art', { type: 'tool-result', callId: 'ghost-town', ok: true }).accepted,
    ).toBe(false);
  });
});

describe('tool-call 宿主能力绑定', () => {
  it('按 ghostId + callId + callerTool 验身，同请求只允许一次暂态重试', async () => {
    const h = makeHarness();
    const pending = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const callId = h.sent[0].callId;

    expect(
      h.dispatcher.claimPendingCall(
        'evil-ghost',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
      ),
    ).toBe(false);
    expect(
      h.dispatcher.claimPendingCall(
        'art',
        callId,
        'other_tool',
        'cindy.search.web',
        'request-a',
      ),
    ).toBe(false);
    expect(
      h.dispatcher.claimPendingCall(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
      ),
    ).toBe(true);
    expect(
      h.dispatcher.claimPendingCall(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
      ),
    ).toBe(false);
    expect(
      h.dispatcher.settlePendingCallClaim(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
        true,
      ),
    ).toBe(true);
    expect(
      h.dispatcher.claimPendingCall(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-b',
      ),
    ).toBe(false);
    expect(
      h.dispatcher.claimPendingCall(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
      ),
    ).toBe(true);
    expect(
      h.dispatcher.settlePendingCallClaim(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
        true,
      ),
    ).toBe(true);
    expect(
      h.dispatcher.claimPendingCall(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
      ),
    ).toBe(false);

    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId,
      ok: true,
      result: 'done',
    });
    await expect(pending).resolves.toMatchObject({ ok: true });
  });

  it('成功或不可重试结果会永久消费 binding', async () => {
    const h = makeHarness();
    const pending = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const callId = h.sent[0].callId;

    expect(
      h.dispatcher.claimPendingCall(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
      ),
    ).toBe(true);
    expect(
      h.dispatcher.settlePendingCallClaim(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
        false,
      ),
    ).toBe(true);
    expect(
      h.dispatcher.claimPendingCall(
        'art',
        callId,
        'gen_image',
        'cindy.search.web',
        'request-a',
      ),
    ).toBe(false);

    h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId,
      ok: true,
      result: 'done',
    });
    await expect(pending).resolves.toMatchObject({ ok: true });
  });
});

describe('超时与收卷', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('超时 → TIMEOUT,迟到卷子作废', async () => {
    const h = makeHarness({ timeoutMs: 1000 });
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    vi.advanceTimersByTime(1001);
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
    const late = h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: h.sent[0].callId,
      ok: true,
      result: 'too late',
    });
    expect(late.accepted).toBe(false);
  });

  it('可信宿主可为 UI 查询单独收短超时，不改变普通调用默认档', async () => {
    const h = makeHarness({ timeoutMs: 1000 });
    const short = h.dispatcher.callGhostTool({ ...CALL, timeoutMs: 50 });
    const normal = h.dispatcher.callGhostTool(CALL);
    expect(h.sent).toHaveLength(2);

    vi.advanceTimersByTime(40);
    expect(h.dispatcher.handleToolProgress('art', {
      callId: h.sent[0].callId,
    }).accepted).toBe(true);
    vi.advanceTimersByTime(10);
    await expect(short).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
    expect(h.dispatcher.pendingCount()).toBe(1);

    vi.advanceTimersByTime(950);
    await expect(normal).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
  });

  it('崩溃收卷 → GHOST_CRASHED;熄灯收卷 → GHOST_ASLEEP;只收本意识的', async () => {
    const h = makeHarness();
    const p1 = h.dispatcher.callGhostTool(CALL);
    const p2 = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    expect(h.dispatcher.pendingCount()).toBe(2);

    h.dispatcher.onRuntimeState('other-ghost', 'crashed');
    expect(h.dispatcher.pendingCount()).toBe(2);

    h.dispatcher.onRuntimeState('art', 'crashed');
    await expect(p1).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    await expect(p2).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_CRASHED' });
    expect(h.dispatcher.pendingCount()).toBe(0);

    const p3 = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(3));
    h.dispatcher.onRuntimeState('art', 'off');
    await expect(p3).resolves.toMatchObject({ ok: false, errorCode: 'GHOST_ASLEEP' });
  });
});

describe('长任务续命(hold / release / tool-progress)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('holdCall 把窗口延到代办预算 + 交卷余量;原基础窗口过点不超时', async () => {
    const h = makeHarness({ timeoutMs: 1000 });
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const callId = h.sent[0].callId;

    h.dispatcher.holdCall('art', callId, 5_000);
    vi.advanceTimersByTime(64_999);
    expect(h.dispatcher.pendingCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
  });

  it('releaseCall 收回长 hold(不短于基础窗口 + 交卷余量);多单代办计数归零才收', async () => {
    const h = makeHarness({ timeoutMs: 1000 });
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const callId = h.sent[0].callId;

    h.dispatcher.holdCall('art', callId, 600_000);
    h.dispatcher.holdCall('art', callId, 600_000);
    vi.advanceTimersByTime(10_000);

    h.dispatcher.releaseCall('art', callId);
    vi.advanceTimersByTime(120_000);
    expect(h.dispatcher.pendingCount()).toBe(1);

    h.dispatcher.releaseCall('art', callId);
    vi.advanceTimersByTime(59_999);
    expect(h.dispatcher.pendingCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
  });

  it('tool-progress 心跳每次续满一个基础档;验身与配对同交卷纪律', async () => {
    const h = makeHarness({ timeoutMs: 1000 });
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const callId = h.sent[0].callId;

    vi.advanceTimersByTime(800);
    expect(h.dispatcher.handleToolProgress('evil-ghost', { callId }).accepted).toBe(false);
    expect(h.dispatcher.handleToolProgress('art', {}).accepted).toBe(false);
    expect(h.dispatcher.handleToolProgress('art', { callId: 'ghost-town' }).accepted).toBe(false);

    expect(h.dispatcher.handleToolProgress('art', { callId }).accepted).toBe(true);
    vi.advanceTimersByTime(999);
    expect(h.dispatcher.pendingCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
  });

  it('续命从派发起算不越过 30 分钟天花板;超时后 hold/心跳皆无效', async () => {
    const h = makeHarness({ timeoutMs: 1000 });
    const p = h.dispatcher.callGhostTool(CALL);
    expect(h.sent).toHaveLength(1);
    const callId = h.sent[0].callId;

    h.dispatcher.holdCall('art', callId, 10 * 3600_000);
    vi.advanceTimersByTime(30 * 60_000 - 1);
    expect(h.dispatcher.pendingCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });

    expect(h.dispatcher.handleToolProgress('art', { callId }).accepted).toBe(false);
    h.dispatcher.holdCall('art', callId, 1000);
    expect(h.dispatcher.pendingCount()).toBe(0);
  });

  it('hold 期间正常交卷照常 resolve', async () => {
    const h = makeHarness({ timeoutMs: 1000 });
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const callId = h.sent[0].callId;

    h.dispatcher.holdCall('art', callId, 600_000);
    vi.advanceTimersByTime(200_000);
    const outcome = h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId,
      ok: true,
      result: { url: 'cindy-media://blobs/v.mp4' },
    });
    expect(outcome.accepted).toBe(true);
    await expect(p).resolves.toEqual({ ok: true, result: { url: 'cindy-media://blobs/v.mp4' } });
  });

  it('hold/release 验身:冒用别人在途的 callId 不能续命、不能收短、不污染计数', async () => {
    const h = makeHarness({ timeoutMs: 1000 });
    const p = h.dispatcher.callGhostTool(CALL);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const callId = h.sent[0].callId;

    h.dispatcher.holdCall('evil-ghost', callId, 600_000);
    h.dispatcher.holdCall('art', callId, 600_000);
    h.dispatcher.releaseCall('evil-ghost', callId);
    vi.advanceTimersByTime(200_000);
    expect(h.dispatcher.pendingCount()).toBe(1);

    h.dispatcher.releaseCall('art', callId);
    vi.advanceTimersByTime(60_000);
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
  });

  it('注入超大 timeoutMs 被钳到天花板,初始窗口不越界', async () => {
    const h = makeHarness({ timeoutMs: 2 * 3600_000 });
    const p = h.dispatcher.callGhostTool(CALL);
    expect(h.sent).toHaveLength(1);
    vi.advanceTimersByTime(30 * 60_000 - 1);
    expect(h.dispatcher.pendingCount()).toBe(1);
    vi.advanceTimersByTime(1);
    await expect(p).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
  });
});

describe('预铸 callId(卡槽③贯通)', () => {
  it('传入 callId 时下行载荷使用同一值;交卷按它配对', async () => {
    const h = makeHarness();
    const p = h.dispatcher.callGhostTool({ ...CALL, callId: 'pre-minted-id' });
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0].callId).toBe('pre-minted-id');

    const outcome = h.dispatcher.handleToolResult('art', {
      type: 'tool-result',
      callId: 'pre-minted-id',
      ok: true,
      result: { done: true },
    });
    expect(outcome.accepted).toBe(true);
    await expect(p).resolves.toEqual({ ok: true, result: { done: true } });
  });

  it('空串 callId 回落自铸', async () => {
    const h = makeHarness();
    void h.dispatcher.callGhostTool({ ...CALL, callId: '' });
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0].callId).not.toBe('');
    expect(h.sent[0].callId.length).toBeGreaterThan(10);
  });
});


describe('dispatch usage observation', () => {
  it('captures only trusted call metadata and counts dispatch even when the result fails', async () => {
    const accepted=vi.fn(); const settled=vi.fn(); const prepare=vi.fn(() => ({accepted,settled}));
    const h=makeHarness({prepareUsage:prepare});
    const pending=h.dispatcher.callGhostTool({...CALL,callId:'usage',sessionId:'trusted-session'});
    expect(prepare).toHaveBeenCalledWith(expect.any(Object),'usage','gen_image','trusted-session');
    expect(accepted).toHaveBeenCalledOnce();
    h.dispatcher.handleToolResult('art',{callId:'usage',ok:false,errorCode:'INTERNAL',message:'private result'});
    expect(await pending).toMatchObject({ok:false}); expect(settled).toHaveBeenCalledWith('failed');
    expect(settled).toHaveBeenCalledOnce();
  });
  it('does not count failed dispatch or debug calls', async () => {
    const accepted=vi.fn(); const settled=vi.fn(); const prepare=vi.fn(() => ({accepted,settled}));
    const h=makeHarness({prepareUsage:prepare}); h.deps.sendToGhost.mockReturnValue(false);
    await h.dispatcher.callGhostTool(CALL); expect(accepted).not.toHaveBeenCalled(); expect(settled).not.toHaveBeenCalled();
    prepare.mockClear(); await h.dispatcher.callGhostTool({...CALL,recordUsage:false}); expect(prepare).not.toHaveBeenCalled();
  });
  it('does not prepare usage for unavailable or undeclared tools', async () => {
    const prepare=vi.fn(); const disabled=makeHarness({ghost:fakeGhost({enabled:false}),prepareUsage:prepare});
    await disabled.dispatcher.callGhostTool(CALL);
    const h=makeHarness({prepareUsage:prepare}); await h.dispatcher.callGhostTool({...CALL,tool:'undeclared'});
    expect(prepare).not.toHaveBeenCalled();
  });
  it('counts dispatch when a synchronous transport returns before send completes', async () => {
    const events:string[]=[];
    const h=makeHarness({prepareUsage:() => ({accepted:() => events.push('accepted'),settled:r => events.push(r)})});
    h.deps.sendToGhost.mockImplementation((_id,payload) => {h.dispatcher.handleToolResult('art',{callId:payload.callId,ok:true,result:'private'});return true;});
    expect(await h.dispatcher.callGhostTool(CALL)).toMatchObject({ok:true}); expect(events).toEqual(['accepted','succeeded']);
  });
  it('updates timeout and cancellation outcomes without additional counts', async () => {
    vi.useFakeTimers();
    try {
      const accepted=vi.fn(); const settled=vi.fn(); const h=makeHarness({timeoutMs:25,prepareUsage:() => ({accepted,settled})});
      const timeout=h.dispatcher.callGhostTool({...CALL,callId:'timeout'}); await vi.advanceTimersByTimeAsync(30); await timeout;
      expect(settled).toHaveBeenLastCalledWith('timed-out');
      const signal=new AbortController(); const pending=h.dispatcher.callGhostTool({...CALL,callId:'cancel',signal:signal.signal});
      h.dispatcher.getPendingCallSignal('art','cancel'); signal.abort(); await pending;
      expect(settled).toHaveBeenLastCalledWith('cancelled'); expect(accepted).toHaveBeenCalledTimes(2);
    } finally {vi.useRealTimers();}
  });
  it('preserves tool behavior if statistics observation throws', async () => {
    const h=makeHarness({prepareUsage:() => ({accepted:() => {throw new Error('disk');},settled:() => {throw new Error('disk');}})});
    const pending=h.dispatcher.callGhostTool({...CALL,callId:'no-block'});
    h.dispatcher.handleToolResult('art',{callId:'no-block',ok:true,result:'done'});
    expect(await pending).toMatchObject({ok:true,result:'done'});
  });
});

it('forwards validated progress only within the owning call, retaining heartbeat compatibility', async () => {
  const h = makeHarness(), onProgress = vi.fn();
  const pending = h.dispatcher.callGhostTool({ ...CALL, onProgress });
  const callId = h.sent[0].callId;
  expect(h.dispatcher.handleToolProgress('art', { callId }).accepted).toBe(true);
  expect(onProgress).not.toHaveBeenCalled();
  for (const invalid of [{ progress: NaN }, { progress: -1 }, { progress: 2, total: 1 }, { progress: 1, message: 4 }])
    expect(h.dispatcher.handleToolProgress('art', { callId, ...invalid }).accepted).toBe(false);
  expect(h.dispatcher.handleToolProgress('other', { callId, progress: 1 }).accepted).toBe(false);
  expect(h.dispatcher.handleToolProgress('art', { callId, progress: 1, total: 3, message: 'Importing' }).accepted).toBe(true);
  expect(onProgress).toHaveBeenCalledExactlyOnceWith({ progress: 1, total: 3, message: 'Importing' });
  const transfer = h.dispatcher.createHostProgress('art', callId);
  transfer(3, 3, 'Reading');
  expect(onProgress).toHaveBeenLastCalledWith({ progress: 4, total: 4, message: 'Reading (3 / 3 bytes)' });
  transfer(undefined, undefined, 'Uploading');
  expect(onProgress).toHaveBeenLastCalledWith({ progress: 5, message: 'Uploading' });
  h.dispatcher.handleToolResult('art', { callId, ok: true, result: null });
  await pending;
  transfer(100, 100, 'Reading');
  expect(onProgress).toHaveBeenCalledTimes(3);
  expect(h.dispatcher.handleToolProgress('art', { callId, progress: 3 }).accepted).toBe(false);
});

describe('asynchronous sandbox delivery', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(['false', 'reject', 'throw', 'abort'] as const)('settles immediately when delivery reports %s', async mode => {
    const h = makeHarness();
    const failure = Object.assign(new Error('fake-private-tool-input', {
      cause: Object.assign(new Error('fake-private-response'), { code: 'ECONNRESET' }),
    }), { code: 'PRIVATE_DELIVERY_CODE' });
    h.deps.sendToGhost.mockImplementation(() => {
      if (mode === 'throw') throw failure;
      if (mode === 'reject') return Promise.reject(failure);
      if (mode === 'abort') return Promise.reject(new DOMException('fake-private-abort', 'AbortError'));
      return Promise.resolve(false);
    });
    expect(await h.dispatcher.callGhostTool(CALL)).toEqual({ ok: false, errorCode: 'GHOST_CRASHED', message: '电子脑离线,派发失败' });
    expect(h.dispatcher.pendingCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    if (mode === 'reject' || mode === 'throw') {
      expect(h.deps.log.warn.mock.calls).toEqual([['ghost tool call delivery failed', { code: 'ECONNRESET' }]]);
      expect(h.deps.log.info).not.toHaveBeenCalled();
    } else {
      expect(h.deps.log.warn).not.toHaveBeenCalled();
    }
  });

  it('rejects an owner switch before the acknowledgement without accepting usage', async () => {
    let current = true;
    let acknowledge!: (value: boolean) => void;
    const accepted = vi.fn();
    const h = makeHarness({ ownerScope: { capture: () => 'owner-1', isCurrent: () => current, isStable: () => current },
      prepareUsage: () => ({ accepted, settled: vi.fn() }) });
    h.deps.sendToGhost.mockImplementation(() => new Promise<boolean>(resolve => { acknowledge = resolve; }));
    const result = h.dispatcher.callGhostTool(CALL);
    current = false; acknowledge(true);
    expect(await result).toMatchObject({ ok: false, errorCode: 'GHOST_ASLEEP' });
    expect(accepted).not.toHaveBeenCalled();
    expect(h.dispatcher.pendingCount()).toBe(0);
  });

  it('observes a result that arrives before the transport acknowledgement exactly once', async () => {
    const accepted = vi.fn(), settled = vi.fn();
    const h = makeHarness({ prepareUsage: () => ({ accepted, settled }) });
    h.deps.sendToGhost.mockImplementation((_id, payload) => {
      h.dispatcher.handleToolResult('art', { callId: payload.callId, ok: true, result: 'done' });
      return Promise.resolve(true);
    });
    expect(await h.dispatcher.callGhostTool(CALL)).toEqual({ ok: true, result: 'done' });
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith('succeeded');
    expect(h.dispatcher.pendingCount()).toBe(0);
  });

  it('paces idle history polls during page calls but exempts gestures and live agent calls', async () => {
    let gesture = false;
    let current = true;
    const onInvalidated = vi.fn();
    const { dispatcher } = makeHarness({
      ownerScope: { capture: () => 'owner', isCurrent: () => current, isStable: () => current, onInvalidated },
    });
    const { isPluginPollForegroundActive } = createGhostProductionCallbacks<{ isPluginPollForegroundActive(id: string): boolean }>({
      functions: ['isPluginPollForegroundActive'],
    })({
      getGhostPipeDispatcher: () => dispatcher,
      errandSlotSingleton: { hasActiveUserGesture: () => gesture },
    });
    const guard = new PluginHostToolPollGuard({ isForegroundActive: isPluginPollForegroundActive });
    const poll = () => guard.pace({
      pluginId: 'art', server: 'cindy_helper', tool: 'list_sessions', argsJson: '{}', current: () => true,
    });
    const page = dispatcher.callGhostTool({ ...CALL, sessionId: 'page-session', agentCall: false });
    const background = dispatcher.callGhostTool(CALL);
    expect(dispatcher.hasPendingCallsFor('art')).toBe(true);
    for (let i = 0; i < 5; i++) expect((await poll()).paced).toBe(false);
    const sixth = poll();
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await sixth).toMatchObject({ paced: true, isIdlePoll: true });
    gesture = true;
    expect((await poll()).isIdlePoll).toBe(false);
    gesture = false;
    const controller = new AbortController();
    const agent = dispatcher.callGhostTool({ ...CALL, agentCall: true, signal: controller.signal });
    expect(dispatcher.hasPendingAgentCallsFor('art')).toBe(true);
    expect((await poll()).isIdlePoll).toBe(false);
    expect(dispatcher.hasPendingAgentCallsFor('other')).toBe(false);
    current = false;
    expect(dispatcher.hasPendingAgentCallsFor('art')).toBe(false);
    expect(onInvalidated).not.toHaveBeenCalled();
    current = true;
    controller.abort();
    expect(dispatcher.hasPendingAgentCallsFor('art')).toBe(false);
    expect(dispatcher.hasPendingCallsFor('art')).toBe(true);
    dispatcher.onRuntimeState('art', 'off');
    await Promise.all([page, background, agent]);
    expect(dispatcher.hasPendingCallsFor('art')).toBe(false);
  });

  it('lists only active non-aborted pending call sessionIds under the current owner scope', async () => {
    let ownerCurrent = true;
    const h = makeHarness({
      ownerScope: { capture: () => 'owner-1', isCurrent: () => ownerCurrent, isStable: () => ownerCurrent },
    });
    const sent: string[] = [];
    h.deps.sendToGhost.mockImplementation((_id, payload) => {
      sent.push(payload.callId);
      return true;
    });
    const activeAbort = new AbortController();
    const cancelledAbort = new AbortController();

    const p1 = h.dispatcher.callGhostTool({ ...CALL, sessionId: 'sess-1', signal: activeAbort.signal });
    const p2 = h.dispatcher.callGhostTool({ ...CALL, sessionId: 'sess-2', signal: cancelledAbort.signal });
    const p3 = h.dispatcher.callGhostTool({ ...CALL, sessionId: 'sess-1' });
    const p4 = h.dispatcher.callGhostTool({ ...CALL });
    const guestAbort = new AbortController();
    const p5 = h.dispatcher.callGhostTool({ ...CALL, sessionId: 'page-shared', sharedGuest: true, signal: guestAbort.signal });
    await Promise.resolve();

    expect(h.dispatcher.pendingCallSessionIdsFor('art')).toEqual(['sess-1', 'sess-2', 'page-shared']);
    expect(h.dispatcher.pendingCallSessionIdsFor('other')).toEqual([]);
    expect(h.dispatcher.pendingCallInfoFor('art', sent[0]!)).toEqual({ sessionId: 'sess-1', sharedGuest: false });
    expect(h.dispatcher.pendingCallInfoFor('art', sent[1]!)).toEqual({ sessionId: 'sess-2', sharedGuest: false });
    expect(h.dispatcher.pendingCallInfoFor('art', sent[3]!)).toEqual({ sessionId: null, sharedGuest: false });
    expect(h.dispatcher.pendingCallInfoFor('art', sent[4]!)).toEqual({ sessionId: 'page-shared', sharedGuest: true });
    expect(h.dispatcher.pendingCallInfoFor('other', sent[0]!)).toBeNull();
    expect(h.dispatcher.pendingCallInfoFor('other', sent[3]!)).toBeNull();
    expect(h.dispatcher.pendingCallInfoFor('art', 'forged-call-id')).toBeNull();
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    expect(h.dispatcher.hasPendingSharedGuestCallFor('other')).toBe(false);
    expect(h.dispatcher.pendingCallSessionIdFor('art', sent[0]!)).toBe('sess-1');
    expect(h.dispatcher.pendingCallSessionIdFor('art', sent[1]!)).toBe('sess-2');
    expect(h.dispatcher.pendingCallSessionIdFor('art', sent[3]!)).toBeNull();
    expect(h.dispatcher.pendingCallSessionIdFor('other', sent[0]!)).toBeNull();

    cancelledAbort.abort();
    expect(h.dispatcher.pendingCallSessionIdsFor('art')).toEqual(['sess-1', 'page-shared']);
    expect(h.dispatcher.pendingCallInfoFor('art', sent[1]!)).toBeNull();
    expect(h.dispatcher.pendingCallSessionIdFor('art', sent[1]!)).toBeNull();
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art', sid => sid === 'sess-2')).toBe(true);

    ownerCurrent = false;
    expect(h.dispatcher.pendingCallSessionIdsFor('art')).toEqual([]);
    expect(h.dispatcher.pendingCallInfoFor('art', sent[0]!)).toBeNull();
    expect(h.dispatcher.pendingCallInfoFor('art', sent[3]!)).toBeNull();
    expect(h.dispatcher.pendingCallInfoFor('art', sent[4]!)).toBeNull();
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(false);
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art', sid => sid === 'sess-2')).toBe(false);
    expect(h.dispatcher.pendingCallSessionIdFor('art', sent[0]!)).toBeNull();

    ownerCurrent = true;
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    guestAbort.abort();
    expect(h.dispatcher.pendingCallInfoFor('art', sent[4]!)).toBeNull();
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);

    const boundGuestAbort = new AbortController();
    const p6 = h.dispatcher.callGhostTool({ ...CALL, sessionId: 'page-shared-bound', sharedGuest: true, signal: boundGuestAbort.signal });
    await Promise.resolve();
    const boundGuestCallId = sent[5]!;
    expect(h.dispatcher.getPendingCallSignal('art', boundGuestCallId)).not.toBeNull();

    h.dispatcher.handleToolResult('art', { callId: sent[4]!, ok: true, result: 'ok' });
    await p5;
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);

    boundGuestAbort.abort();
    await expect(p6).resolves.toMatchObject({ ok: false, errorCode: 'CANCELLED' });
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    expect(h.dispatcher.handleToolProgress('art', { callId: boundGuestCallId, progress: 1 }).accepted).toBe(false);
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    expect(h.dispatcher.handleToolResult('art', { callId: boundGuestCallId, ok: true, result: 'late-after-cancel' }).accepted).toBe(false);
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art', sid => sid === 'sess-2')).toBe(true);

    for (const callId of sent.slice(0, 4)) {
      h.dispatcher.handleToolResult('art', { callId, ok: true, result: 'ok' });
    }
    await Promise.all([p1, p2, p3, p4]);
    expect(h.dispatcher.pendingCallSessionIdsFor('art')).toEqual([]);
    expect(h.dispatcher.pendingCallInfoFor('art', sent[0]!)).toBeNull();
    expect(h.dispatcher.pendingCallInfoFor('art', sent[3]!)).toBeNull();
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    h.dispatcher.onRuntimeState('art', 'off');
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(false);
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art', sid => sid === 'sess-2')).toBe(false);
    expect(h.dispatcher.pendingCallSessionIdFor('art', sent[0]!)).toBeNull();
  });

  it('captures shared-guest provenance at admission and keeps it after the guest turn clears', async () => {
    const spawnGate = deferred();
    const h = makeHarness({ state: 'off' });
    h.deps.spawn.mockImplementationOnce(async () => {
      await spawnGate.promise;
      h.deps.runtimeStateOf.mockReturnValue('running');
      return { ok: true as const };
    });

    const releaseGuestTurn = markSharedGuestSteer({ id: 'guest-agent-sess', instanceId: 'inst-guest-1' });
    const sourceAbort = new AbortController();
    const pending = h.dispatcher.callGhostTool({ ...CALL, sessionId: 'guest-agent-sess', signal: sourceAbort.signal });
    releaseGuestTurn();
    expect(isSharedGuestTurnActive('guest-agent-sess')).toBe(false);
    spawnGate.resolve();
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));

    const callId = h.sent[0]!.callId;
    expect(h.dispatcher.pendingCallInfoFor('art', callId)).toEqual({ sessionId: 'guest-agent-sess', sharedGuest: true });
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art', isSharedGuestTurnActive)).toBe(true);

    sourceAbort.abort();
    expect(h.dispatcher.pendingCallInfoFor('art', callId)).toBeNull();
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);

    h.dispatcher.handleToolResult('art', { callId, ok: true, result: 'done' });
    await expect(pending).resolves.toMatchObject({ ok: true, result: 'done' });
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);
    h.dispatcher.onRuntimeState('art', 'off');
    expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(false);
  });

  it('retains shared-guest isolation across successful and timed-out calls until runtime stop', async () => {
    vi.useFakeTimers();
    try {
      const h = makeHarness({ timeoutMs: 100 });
      const timedOut1 = h.dispatcher.callGhostTool({ ...CALL, sessionId: 'guest-timeout-1', sharedGuest: true });
      await vi.waitFor(() => expect(h.sent).toHaveLength(1));
      const callId1 = h.sent[0]!.callId;
      vi.advanceTimersByTime(101);
      await expect(timedOut1).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
      expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);

      expect(h.dispatcher.handleToolProgress('art', { callId: callId1, progress: 1 }).accepted).toBe(false);
      expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);

      expect(h.dispatcher.handleToolResult('other-ghost', { callId: callId1, ok: true, result: 'wrong' }).accepted).toBe(false);
      expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);

      expect(h.dispatcher.handleToolResult('art', { callId: callId1, ok: true, result: 'late' }).accepted).toBe(false);
      expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);

      h.dispatcher.onRuntimeState('art', 'off');
      expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(false);

      const timedOut2 = h.dispatcher.callGhostTool({ ...CALL, sessionId: 'guest-timeout-2', sharedGuest: true });
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
      vi.advanceTimersByTime(101);
      await expect(timedOut2).resolves.toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
      expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(true);

      h.dispatcher.onRuntimeState('art', 'off');
      expect(h.dispatcher.hasPendingSharedGuestCallFor('art')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('production callGhostTool usage hot path and fail-closed boundaries', () => {
  it('avoids full instance projection and ledger scans during usage observation while preserving fail-closed checks', async () => {
    const workDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pipe-usage-')));
    try {
      let sourceCalls = 0;
      let seedCalls = 0;
      const manager = new GhostManager({
        getRootDir: () => path.join(workDir, 'ghosts'),
        mutateSnapshot: async ({ parentDir, ...req }) => {
          await runGhostSnapshotWorkerRequest(req, parentDir);
        },
        sourcesForInstance: () => {
          sourceCalls += 1;
          return {};
        },
        isTrustedBundledId: () => {
          seedCalls += 1;
          return false;
        },
      });
      const pkgV1 = await writeTestCindyPackage(path.join(workDir, 'demo-v1.cindy'), {
        schemaVersion: 3,
        minCindyVersion: '0.1.0',
        id: 'demo',
        name: 'Demo',
        version: '1.0.0',
        kind: 'chip',
        entry: 'main.js',
        tools: [{ name: 'ping', description: 'ping' }],
      }, { 'main.js': '// v1\n' });
      const installed = await manager.install(pkgV1, {
        namespace: 'acme',
        registrySource: 'market',
        pluginId: 'plugin-demo',
      });
      if (!('ghost' in installed)) throw new Error('expected installed ghost');
      const key = installedGhostStoragePart(installed.ghost);
      const relId = installedGhostPhysicalRelId(installed.ghost);
      const initialRevision = installed.ghost.approval.state === 'approved' ? installed.ghost.approval.revision : '';
      manager.list();

      const findSpy = vi.spyOn(manager, 'findInstalledInstance');
      const targetSpy = vi.spyOn(manager, 'readInstalledInstanceTarget');

      let boundaryPending = false;
      let sessionAvailable = true;
      let ownerScope = 'owner-1:1';
      let ownerStamp = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
      let clientEpoch = 1;
      let activeRevision = initialRevision;
      let usageBound = true;
      const acceptedCalls: string[] = [];
      const settledCalls: Array<[string, string]> = [];
      let deliveryMode: 'sync' | 'deferred' = 'sync';
      let resolveDelivery: ((accepted: boolean) => void) | null = null;

      const usageService = {
        captureBound: (id: string, rev: string) =>
          usageBound && id === key && rev === activeRevision ? { subjectId: 'sub-1', historyGeneration: 1 } : null,
        captureReporting: () => null,
        accept: (_handle: unknown, callId: string) => { acceptedCalls.push(callId); },
        settle: (_handle: unknown, callId: string, outcome: string) => { settledCalls.push([callId, outcome]); },
        ensure: async () => ({ subjectId: 'sub-1', historyGeneration: 1 }),
      };

      const prod = createGhostProductionCallbacks<{
        getGhostPipeDispatcher: () => GhostPipeDispatcher;
        preparePluginInvocation: (id: string, opId: string, parentId?: string, op?: string, sessId?: string) => string;
        acceptPluginInvocation: (id: string, invId: string) => void;
        recordAcceptedPluginUsage: (id: string, kind: string, origin: string, sessId?: string | null) => void;
        observePluginEngineTurn: (id: string, sessId?: string) => ((source: string) => void) | undefined;
      }>({
        functions: [
          'hasDisabledMarker',
          'findGhostForInstanceId',
          'availableGhosts',
          'createPluginUsageObserver',
          'readApprovedEnabledUsageTarget',
          'invocationScopeFor',
          'observePluginUsageForTarget',
          'findGhostForUsageInstance',
          'preparePluginInvocation',
          'acceptPluginInvocation',
          'recordAcceptedPluginUsage',
          'observePluginEngineTurn',
          'getGhostPipeDispatcher',
        ],
        variables: ['invocationRuntimeGenerations', 'pluginInvocations'],
        initialize: 'let dispatcherSingleton = null;',
      })({
        fs,
        path,
        findFeatureRetirement,
        getGhostManager: () => manager,
        isAppSessionBoundaryPending: () => boundaryPending,
        isGhostAvailableForActiveSession: () => sessionAvailable,
        activeOwnerScopeKey: () => ownerScope,
        getActiveDataOwnerPushStamp: () => ownerStamp,
        isGhostOwnerStampCurrent: (stamp: typeof ownerStamp) =>
          stamp.dataOwnerId === ownerStamp.dataOwnerId && stamp.ownerGeneration === ownerStamp.ownerGeneration,
        getCurrentDbClientSnapshot: () => ({ clientEpoch }),
        currentPluginUsageService: () => usageService,
        readPluginUsageIdentity: () => null,
        PluginInvocations,
        GhostPipeDispatcher,
        ghostOwnerScope: { capture: () => ownerScope, isCurrent: (s: unknown) => s === ownerScope, isStable: (s: unknown) => !boundaryPending && s === ownerScope },
        getGhostRuntime: () => ({ stateOf: () => 'running', spawnForTool: async () => ({ ok: true }) }),
        sendToGhostLogic: (_id: string, payload: { callId: string }) => {
          if (deliveryMode === 'deferred') {
            return new Promise<boolean>((resolve) => { resolveDelivery = resolve; });
          }
          prod.getGhostPipeDispatcher().handleToolResult(key, { callId: payload.callId, ok: true, result: 'ok' });
          return true;
        },
        noteGhostRuntimeActivity: () => {},
        noteGhostAutonomousActivity: () => {},
        noteGhostInteractiveActivity: () => {},
        log: { info: () => {}, warn: () => {}, error: () => {} },
      });

      const dispatcher = prod.getGhostPipeDispatcher();

      findSpy.mockClear();
      targetSpy.mockClear();
      sourceCalls = 0;
      seedCalls = 0;
      const callCount = 20;
      for (let i = 0; i < callCount; i += 1) {
        const res = await dispatcher.callGhostTool({ ghostId: key, tool: 'ping', args: {}, callId: `hot-${i}` });
        expect(res).toEqual({ ok: true, result: 'ok' });
      }
      expect(acceptedCalls).toHaveLength(callCount);
      expect(settledCalls).toHaveLength(callCount);
      expect(findSpy).toHaveBeenCalledTimes(callCount);
      expect(sourceCalls).toBe(callCount);
      expect(seedCalls).toBe(0);
      expect(targetSpy).toHaveBeenCalledTimes(callCount * 2);

      usageBound = false;
      findSpy.mockClear();
      targetSpy.mockClear();
      sourceCalls = 0;
      const unboundRes = await dispatcher.callGhostTool({ ghostId: key, tool: 'ping', args: {}, callId: 'unbound-1' });
      expect(unboundRes).toEqual({ ok: true, result: 'ok' });
      expect(findSpy).toHaveBeenCalledTimes(1);
      expect(sourceCalls).toBe(1);
      usageBound = true;

      findSpy.mockClear();
      targetSpy.mockClear();
      sourceCalls = 0;
      const execId = prod.preparePluginInvocation(key, 'exec-1', undefined, 'exec', 'sess-1');
      prod.acceptPluginInvocation(key, execId);
      prod.recordAcceptedPluginUsage(key, 'card-action', 'user', 'sess-1');
      const observeTurn = prod.observePluginEngineTurn(key, 'sess-1');
      expect(observeTurn).toBeTypeOf('function');
      observeTurn!('user');
      expect(findSpy).not.toHaveBeenCalled();
      expect(sourceCalls).toBe(0);
      expect(targetSpy).toHaveBeenCalledTimes(6);

      const markerPath = path.join(installed.ghost.dir, '.disabled');
      deliveryMode = 'deferred';
      const disabledCall = dispatcher.callGhostTool({ ghostId: key, tool: 'ping', args: {}, callId: 'mid-disabled' });
      fs.writeFileSync(markerPath, '');
      resolveDelivery!(true);
      await Promise.resolve();
      dispatcher.handleToolResult(key, { callId: 'mid-disabled', ok: true, result: 'ok' });
      await disabledCall;
      expect(acceptedCalls).not.toContain('mid-disabled');
      fs.unlinkSync(markerPath);

      expect(await manager.setEnabled(relId, false)).toEqual({ ok: true });
      if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath);
      const beforeReceiptDisabled = acceptedCalls.length;
      prod.recordAcceptedPluginUsage(key, 'card-action', 'user', 'sess-1');
      expect(acceptedCalls).toHaveLength(beforeReceiptDisabled);
      expect(await manager.setEnabled(relId, true)).toEqual({ ok: true });

      boundaryPending = true;
      const beforeBoundary = acceptedCalls.length;
      prod.recordAcceptedPluginUsage(key, 'card-action', 'user', 'sess-1');
      expect(acceptedCalls).toHaveLength(beforeBoundary);
      boundaryPending = false;

      sessionAvailable = false;
      prod.recordAcceptedPluginUsage(key, 'card-action', 'user', 'sess-1');
      expect(acceptedCalls).toHaveLength(beforeBoundary);
      sessionAvailable = true;

      const epochExec = prod.preparePluginInvocation(key, 'epoch-exec', undefined, 'exec', 'sess-1');
      clientEpoch = 2;
      prod.acceptPluginInvocation(key, epochExec);
      expect(acceptedCalls).not.toContain('epoch-exec');

      const ownerExec = prod.preparePluginInvocation(key, 'owner-exec', undefined, 'exec', 'sess-1');
      ownerStamp = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
      ownerScope = 'owner-2:2';
      prod.acceptPluginInvocation(key, ownerExec);
      expect(acceptedCalls).not.toContain('owner-exec');

      const revExec = prod.preparePluginInvocation(key, 'rev-exec', undefined, 'exec', 'sess-1');
      const pkgV2 = await writeTestCindyPackage(path.join(workDir, 'demo-v2.cindy'), {
        schemaVersion: 3,
        minCindyVersion: '0.1.0',
        id: 'demo',
        name: 'Demo',
        version: '2.0.0',
        kind: 'chip',
        entry: 'main.js',
        tools: [{ name: 'ping', description: 'ping' }],
      }, { 'main.js': '// v2\n' });
      const currentBeforeUpdate = manager.findInstalledInstance(key);
      if (!currentBeforeUpdate) throw new Error('expected current ghost before update');
      const updated = await manager.update(pkgV2, {
        namespace: 'acme',
        expectedInstalledApproval: ghostInstallApprovalToken(currentBeforeUpdate.approval)!,
        expectedInstalledInstanceId: key,
      });
      if (!('ghost' in updated) || updated.ghost.approval.state !== 'approved') {
        throw new Error(`expected updated ghost: ${JSON.stringify(updated)}`);
      }
      activeRevision = updated.ghost.approval.revision;
      prod.acceptPluginInvocation(key, revExec);
      expect(acceptedCalls).not.toContain('rev-exec');

      const receiptPath = path.join(workDir, 'ghosts-install-state', '_ns', 'acme', 'demo.json');
      const rawReceipt = fs.readFileSync(receiptPath, 'utf8');
      const flipped = `${activeRevision.slice(0, -1)}${activeRevision.endsWith('a') ? 'b' : 'a'}`;
      fs.writeFileSync(receiptPath, rawReceipt.replace(activeRevision, flipped), 'utf8');
      const beforeTamper = acceptedCalls.length;
      prod.recordAcceptedPluginUsage(key, 'card-action', 'user', 'sess-1');
      expect(acceptedCalls).toHaveLength(beforeTamper);
    } finally {
      await fs.promises.rm(workDir, { recursive: true, force: true });
    }
  });
});

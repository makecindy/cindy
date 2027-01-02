import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AcpSpeedUnavailableError, type AcpAgentDeps, type Capabilities, type StartSessionOptions } from '@cindy/maker-core';

import {
  getPluginHarnessRegistry,
  hasRunningPluginEngineTurn,
  onPluginEngineTurnActivity,
  onPluginEngineTurnIdle,
  resetPluginEngineSessionsForTests,
  waitForRevokedByokEngineExits,
} from '../../cindy-brain/pluginHarnesses.js';
import {
  _resetCodexProcessRegistryForTests,
  resolveAgentProcessRegistration,
} from '../../process-monitor/codex-process-registry.js';
import { buildAcpAgentCore, installPluginEnginesCore } from '../acpHostCore.js';
import {
  getDesktopMcpToolApprovalEvidence,
  getDesktopMcpToolApprovalPolicy,
} from '../mcp-tool-approval-policy.js';
import {
  createPluginEngineContextWatermarkStore,
  resetPluginEngineContextWatermarkStoreForTests,
} from '../pluginEngineBriefingState.js';
import type { PluginHarnessModelProxyHandle } from '../pluginHarnessModelProxy.js';
import { createPluginEngineRemoteUse } from '../pluginEngineRemoteUseCore.js';
import {
  getCachedPluginHarnessModels,
  getPluginEngineResumeSupport,
  rememberPluginHarnessModels,
  resetPluginHarnessModelCacheForTests,
} from '../pluginEngineModelCache.js';

const capturedDeps = vi.hoisted((): AcpAgentDeps[] => []);
const fakeSessions = vi.hoisted((): Array<{
  isTurnRunning: () => boolean;
  hasActiveBackgroundWork: () => boolean;
  close: () => Promise<void>;
  send: () => Promise<void>;
  events: () => AsyncGenerator<unknown>;
  endEvents: (error?: Error) => void;
  running: boolean;
  backgroundActive: boolean;
}> => []);
const startGate = vi.hoisted((): { wait: Promise<void> | null; failure?: Error } => ({ wait: null }));

vi.mock('@cindy/maker-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cindy/maker-core')>();
  class FakeAcpAgent {
    constructor(deps: AcpAgentDeps) {
      capturedDeps.push(deps);
    }
    async startSession(_options: StartSessionOptions) {
      if (startGate.wait) await startGate.wait;
      if (startGate.failure) throw startGate.failure;
      let endEvents!: (error?: Error) => void;
      const ended = new Promise<Error | undefined>(resolve => { endEvents = resolve; });
      const session = {
        endEvents,
        async *events() {
          yield { type: 'text', data: 'hello' };
          const error = await ended;
          if (error) throw error;
        },
        running: true,
        backgroundActive: false,
        isTurnRunning() { return session.running; },
        hasActiveBackgroundWork() { return session.backgroundActive; },
        async send() {},
        async close() { session.running = false; session.backgroundActive = false; endEvents(); },
      };
      fakeSessions.push(session);
      return session;
    }
  }
  return { ...actual, AcpAgent: FakeAcpAgent };
});

afterEach(() => {
  vi.useRealTimers();
  fakeSessions.length = 0;
  capturedDeps.length = 0;
  startGate.wait = null;
  resetPluginEngineSessionsForTests();
  _resetCodexProcessRegistryForTests();
});

describe('plugin engine turn tracking', () => {
  it('meters prompts written by the exact installed engine with only a normalized source', () => {
    const onTurnStarted = vi.fn();
    const observeEngineTurn = vi.fn(() => onTurnStarted);
    buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn() as never,
      observeEngineTurn,
    });
    const onPromptSent = capturedDeps[0].observeTurnStart?.('_root__engine-plugin:agy', 'task');
    expect(observeEngineTurn).toHaveBeenCalledExactlyOnceWith('_root__engine-plugin', 'task');
    expect(onTurnStarted).not.toHaveBeenCalled();
    onPromptSent?.(undefined, 'desktop');
    onPromptSent?.('scheduler', 'desktop');
    onPromptSent?.();
    expect(onTurnStarted.mock.calls).toEqual([['user'], ['automatic'], ['unspecified']]);
  });
  it('reports a running turn for the plugin instance until the task session closes', async () => {
    const agent = buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn() as never,
    });

    const handle = await agent.startSession({ providerId: 'acp-plugin:_root__engine-plugin:agy' } as StartSessionOptions);
    expect(hasRunningPluginEngineTurn('_root__engine-plugin')).toBe(true);
    expect(hasRunningPluginEngineTurn('other-plugin')).toBe(false);

    fakeSessions[0].running = false;
    fakeSessions[0].backgroundActive = true;
    expect(hasRunningPluginEngineTurn('_root__engine-plugin')).toBe(true);

    fakeSessions[0].backgroundActive = false;
    expect(hasRunningPluginEngineTurn('_root__engine-plugin')).toBe(false);

    fakeSessions[0].running = true;
    await handle.close();
    fakeSessions[0].running = true;
    fakeSessions[0].backgroundActive = true;
    expect(hasRunningPluginEngineTurn('_root__engine-plugin')).toBe(false);
  });

  describe('when the event stream ends', () => {
    const ghostId = '_root__engine-plugin';
    async function streaming() {
      const activity = vi.fn();
      const idle = vi.fn();
      const agent = buildAcpAgentCore({
        logger: { child: () => ({}) } as never,
        appVersion: '0.0.0',
        preparePiExtraSpawnConfig: vi.fn() as never,
        spawnHarness: vi.fn() as never,
      });
      const handle = await agent.startSession({ providerId: `acp-plugin:${ghostId}:agy` } as StartSessionOptions);
      const events = handle.events()[Symbol.asyncIterator]();
      await events.next();
      const offActivity = onPluginEngineTurnActivity(activity);
      const offIdle = onPluginEngineTurnIdle(idle);
      const settle = async () => {
        await new Promise<void>(resolve => { setImmediate(resolve); });
        offActivity();
        offIdle();
      };
      return { activity, idle, handle, events, session: fakeSessions[0], settle };
    }

    it.each([
      { name: 'the engine exits by itself', error: undefined },
      { name: 'the stream fails', error: new Error('stream failed') },
    ])('drops the session once and checks for idle once when $name', async ({ error }) => {
      const f = await streaming();
      expect(hasRunningPluginEngineTurn(ghostId)).toBe(true);
      const next = f.events.next();
      f.session.endEvents(error);
      if (error) await expect(next).rejects.toThrow('stream failed');
      else await expect(next).resolves.toMatchObject({ done: true });
      expect(f.session.running).toBe(true);
      expect(hasRunningPluginEngineTurn(ghostId)).toBe(false);
      await f.handle.close();
      await f.settle();
      expect(f.activity.mock.calls).toEqual([[ghostId]]);
      expect(f.idle.mock.calls).toEqual([[ghostId]]);
    });

    it('does not count a host-initiated close as plugin activity', async () => {
      const f = await streaming();
      const next = f.events.next();
      await f.handle.close();
      await next;
      await f.settle();
      expect(hasRunningPluginEngineTurn(ghostId)).toBe(false);
      expect(f.activity).not.toHaveBeenCalled();
      expect(f.idle).toHaveBeenCalledExactlyOnceWith(ghostId);
    });

    it('keeps a live session tracked when its reader stops early', async () => {
      const f = await streaming();
      await f.events.return?.(undefined);
      expect(hasRunningPluginEngineTurn(ghostId)).toBe(true);
      await f.handle.close();
      expect(hasRunningPluginEngineTurn(ghostId)).toBe(false);
      await f.settle();
    });
  });

  it('counts a message being prepared before the ACP turn begins', async () => {
    const agent = buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn() as never,
    });
    const handle = await agent.startSession({ providerId: 'acp-plugin:_root__engine-plugin:agy' } as StartSessionOptions);
    fakeSessions[0].running = false;
    let accept!: () => void;
    fakeSessions[0].send = () => new Promise<void>((resolve) => { accept = resolve; });

    const sending = handle.send({ type: 'user', content: 'continue' });
    expect(hasRunningPluginEngineTurn('_root__engine-plugin')).toBe(true);
    accept();
    await sending;
    expect(hasRunningPluginEngineTurn('_root__engine-plugin')).toBe(false);
    await handle.close();
  });

  it('counts a session that is still opening', async () => {
    const agent = buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn() as never,
    });
    let finishOpening!: () => void;
    startGate.wait = new Promise<void>((resolve) => { finishOpening = resolve; });
    const starting = agent.startSession({ providerId: 'acp-plugin:_root__engine-plugin:agy' } as StartSessionOptions);
    expect(hasRunningPluginEngineTurn('_root__engine-plugin')).toBe(true);
    finishOpening();
    const handle = await starting;
    fakeSessions[0].running = false;
    expect(hasRunningPluginEngineTurn('_root__engine-plugin')).toBe(false);
    await handle.close();
  });

  it('forwards reviewAutoPermissionAction and MCP approval policy/evidence to AcpAgent', () => {
    const reviewer = vi.fn(async () => ({ verdict: 'allow' as const }));
    const customPolicy = vi.fn(() => 'auto-approve' as const);
    const customEvidence = vi.fn(() => ({ ghost_id: 'g1', tool: 'run', args: {} }));

    buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn() as never,
      reviewAutoPermissionAction: reviewer,
      getMcpToolApprovalPolicy: customPolicy,
      getMcpToolApprovalEvidence: customEvidence,
    });

    expect(capturedDeps).toHaveLength(1);
    expect(capturedDeps[0].reviewAutoPermissionAction).toBe(reviewer);
    expect(capturedDeps[0].getMcpToolApprovalPolicy).toBe(customPolicy);
    expect(capturedDeps[0].getMcpToolApprovalEvidence).toBe(customEvidence);

    const registry = getPluginHarnessRegistry();
    const listSpy = vi.spyOn(registry, 'list').mockReturnValue([{ key: '_root__engine-plugin:agy' } as never]);
    const onChangeSpy = vi.spyOn(registry, 'onChange').mockReturnValue(() => {});
    try {
      const disposeDesktop = installPluginEnginesCore({
        maker: { registerAgent: vi.fn(() => true) },
        logger: { child: () => ({}), info: vi.fn() } as never,
        appVersion: '0.0.0',
        preparePiExtraSpawnConfig: vi.fn() as never,
        reviewAutoPermissionAction: reviewer,
        wrapAgent: (agent) => agent,
      });
      disposeDesktop();

      expect(capturedDeps).toHaveLength(2);
      expect(capturedDeps[1].reviewAutoPermissionAction).toBe(reviewer);
      expect(capturedDeps[1].getMcpToolApprovalPolicy).toBe(getDesktopMcpToolApprovalPolicy);
      expect(capturedDeps[1].getMcpToolApprovalEvidence).toBe(getDesktopMcpToolApprovalEvidence);

      const disposeHost = installPluginEnginesCore({
        maker: { registerAgent: vi.fn(() => true) },
        logger: { child: () => ({}), info: vi.fn() } as never,
        appVersion: '0.0.0',
        preparePiExtraSpawnConfig: vi.fn() as never,
        reviewAutoPermissionAction: reviewer,
        getMcpToolApprovalEvidence: undefined,
        wrapAgent: (agent) => agent,
      });
      disposeHost();

      expect(capturedDeps).toHaveLength(3);
      expect(capturedDeps[2].reviewAutoPermissionAction).toBe(reviewer);
      expect(capturedDeps[2].getMcpToolApprovalEvidence).toBeUndefined();
      expect(capturedDeps[2].contextWatermarkStore).toBeDefined();
    } finally {
      listSpy.mockRestore();
      onChangeSpy.mockRestore();
    }
  });

  it('persists ACP compaction watermarks across reload while gating disk flushes on milestones', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cindy-acp-watermarks-'));
    const file = path.join(dir, 'plugin-engine-briefing-watermarks.json');
    try {
      resetPluginEngineContextWatermarkStoreForTests();
      const store = createPluginEngineContextWatermarkStore({ resolveFilePath: () => file });

      store.write('sess-short', { peakContextTokens: 12_000, contextWindow: 1_000_000, briefingRefreshPending: false });
      expect(store.read('sess-short')).toEqual({ peakContextTokens: 12_000, contextWindow: 1_000_000, briefingRefreshPending: false });
      resetPluginEngineContextWatermarkStoreForTests();
      expect(store.read('sess-short')).toBeUndefined();

      store.write('sess-long', { peakContextTokens: 510_000, contextWindow: 1_000_000, briefingRefreshPending: false });
      store.write('sess-long', { peakContextTokens: 24_000, contextWindow: 1_000_000, briefingRefreshPending: true });
      resetPluginEngineContextWatermarkStoreForTests();
      expect(store.read('sess-long')).toEqual({ peakContextTokens: 24_000, contextWindow: 1_000_000, briefingRefreshPending: true });

      store.write('sess-long', { peakContextTokens: 24_000, contextWindow: 1_000_000, briefingRefreshPending: false });
      resetPluginEngineContextWatermarkStoreForTests();
      expect(store.read('sess-long')).toEqual({ peakContextTokens: 24_000, contextWindow: 1_000_000, briefingRefreshPending: false });

      writeFileSync(file, '{corrupt json', 'utf8');
      resetPluginEngineContextWatermarkStoreForTests();
      expect(store.read('sess-long')).toBeUndefined();
      store.write('sess-recovered', { peakContextTokens: 60_000, contextWindow: 200_000, briefingRefreshPending: false });
      resetPluginEngineContextWatermarkStoreForTests();
      expect(store.read('sess-recovered')).toEqual({ peakContextTokens: 60_000, contextWindow: 200_000, briefingRefreshPending: false });

      store.delete?.('sess-recovered');
      resetPluginEngineContextWatermarkStoreForTests();
      expect(store.read('sess-recovered')).toBeUndefined();
    } finally {
      resetPluginEngineContextWatermarkStoreForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries the same pending watermark after a failed atomic write', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cindy-acp-watermark-retry-'));
    const blocker = path.join(dir, 'blocked');
    const file = path.join(blocker, 'watermarks.json');
    try {
      writeFileSync(blocker, 'not a directory');
      resetPluginEngineContextWatermarkStoreForTests();
      const store = createPluginEngineContextWatermarkStore({ resolveFilePath: () => file });
      const pending = { peakContextTokens: 24_000, contextWindow: 1_000_000, briefingRefreshPending: true };
      store.write('sess', pending);
      rmSync(blocker);
      mkdirSync(blocker);
      store.write('sess', pending);
      resetPluginEngineContextWatermarkStoreForTests();
      expect(store.read('sess')).toEqual(pending);
    } finally {
      resetPluginEngineContextWatermarkStoreForTests();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('opens and tears down a per-session host model proxy around harness spawn and transport close', async () => {
    const closeProxy = vi.fn(async () => {});
    const openHostModelProxy = vi.fn(async (): Promise<PluginHarnessModelProxyHandle> => ({
      url: 'http://127.0.0.1:43210',
      token: 'ephemeral-token',
      protocol: 'openai-responses' as const,
      modelId: 'grok-4.6',
      close: closeProxy,
    }));
    const exitListeners: Array<(code: number | null, signal: string | null) => void> = [];
    const emitExit = () => {
      for (const listener of exitListeners.splice(0)) listener(0, null);
    };
    const child = {
      stdin: { write: vi.fn(() => true), end: vi.fn(() => { emitExit(); }), on: vi.fn(), off: vi.fn() },
      stdout: { on: vi.fn(), once: vi.fn(), off: vi.fn() },
      stderr: { on: vi.fn(), once: vi.fn(), off: vi.fn() },
      on: vi.fn((event: string, listener: (code: number | null, signal: string | null) => void) => {
        if (event === 'exit') exitListeners.push(listener);
      }),
      once: vi.fn((event: string, listener: (code: number | null, signal: string | null) => void) => {
        if (event === 'exit') exitListeners.push(listener);
      }),
      off: vi.fn(),
      sendControl: vi.fn(() => {
        emitExit();
      }),
      kill: vi.fn(() => {
        emitExit();
        return true;
      }),
      killed: false,
      exitCode: null,
    };
    const spawnHarness = vi.fn(async () => child as never);
    buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: spawnHarness as never,
      openHostModelProxy,
    });
    const endpoints = capturedDeps[0]?.endpoints;
    expect(endpoints).toBeDefined();

    const transport = await endpoints!.connect('grok-acp:grok', {
      hostModelRoute: { providerId: 'xai', model: 'grok-4.6' },
      sessionId: 'local-session',
    });
    expect(openHostModelProxy).toHaveBeenCalledWith('grok-acp:grok', {
      providerId: 'xai',
      model: 'grok-4.6',
    }, 'local-session');
    expect(spawnHarness).toHaveBeenCalledWith(
      'grok-acp:grok',
      expect.objectContaining({
        hostModelProxy: {
          url: 'http://127.0.0.1:43210',
          token: 'ephemeral-token',
          protocol: 'openai-responses',
          modelId: 'grok-4.6',
        },
      }),
    );
    expect(closeProxy).not.toHaveBeenCalled();
    await transport.close();

    openHostModelProxy.mockClear();
    spawnHarness.mockClear();
    await expect(endpoints!.connect('grok-acp:grok', {
      remoteWorkspace: true,
      hostModelRoute: { providerId: 'xai', model: 'grok-4.6' },
    })).rejects.toThrow(/local tasks/i);
    await expect(endpoints!.connect('grok-acp:grok', {
      guestWorkspace: true,
      hostModelRoute: { providerId: 'xai', model: 'grok-4.6' },
    })).rejects.toThrow(/local tasks/i);
    expect(openHostModelProxy).not.toHaveBeenCalled();
    expect(spawnHarness).not.toHaveBeenCalled();

    const listSpy = vi.spyOn(getPluginHarnessRegistry(), 'list').mockReturnValue([
      {
        key: 'grok-acp:grok',
        availability: { state: 'available' },
        remoteWorkspace: true,
        guestWorkspace: true,
      } as never,
    ]);
    try {
      const remoteUse = createPluginEngineRemoteUse({
        isRemoteProviderInvocationAllowed: () => true,
        setRemoteProviderInvocationEnabled: async () => {},
      });
      expect(remoteUse.isPluginEngineOfferedRemotely('acp-plugin:grok-acp:grok')).toBe(true);
      expect(remoteUse.isPluginEngineOfferedToGuests('acp-plugin:grok-acp:grok')).toBe(true);
      expect(remoteUse.isPluginEngineOfferedRemotely('acp-plugin:grok-acp:grok@xai')).toBe(false);
      expect(remoteUse.isPluginEngineOfferedToGuests('acp-plugin:grok-acp:grok@xai')).toBe(false);
    } finally {
      listSpy.mockRestore();
    }
    expect(closeProxy).toHaveBeenCalledTimes(1);

    let triggerRevoked: (() => void) | null = null;
    const closeRevokedProxy = vi.fn(async () => {});
    const revokedExitListeners: Array<(code: number | null, signal: string | null) => void> = [];
    const emitRevokedExit = () => {
      for (const listener of revokedExitListeners.splice(0)) listener(0, null);
    };
    const revokedChild = {
      stdin: { write: vi.fn(() => true), end: vi.fn(() => { emitRevokedExit(); }), on: vi.fn(), off: vi.fn() },
      stdout: { on: vi.fn(), once: vi.fn(), off: vi.fn() },
      stderr: { on: vi.fn(), once: vi.fn(), off: vi.fn() },
      on: vi.fn((event: string, listener: (code: number | null, signal: string | null) => void) => {
        if (event === 'exit') revokedExitListeners.push(listener);
      }),
      once: vi.fn((event: string, listener: (code: number | null, signal: string | null) => void) => {
        if (event === 'exit') revokedExitListeners.push(listener);
      }),
      off: vi.fn(),
      sendControl: vi.fn(() => { emitRevokedExit(); }),
      kill: vi.fn(() => { emitRevokedExit(); return true; }),
      killed: false,
      exitCode: null,
    };
    openHostModelProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43212',
      token: 'ephemeral-token-3',
      protocol: 'openai-responses',
      modelId: 'grok-4.6',
      close: closeRevokedProxy,
      onRevoked: (listener: () => void) => {
        triggerRevoked = listener;
        return () => { triggerRevoked = null; };
      },
    });
    spawnHarness.mockResolvedValueOnce(revokedChild as never);
    const revokedTransport = await endpoints!.connect('grok-acp:grok', {
      hostModelRoute: { providerId: 'xai', model: 'grok-4.6' },
    });
    const onTransportClose = vi.fn();
    revokedTransport.onClose(onTransportClose);
    expect(triggerRevoked).not.toBeNull();
    triggerRevoked!();
    await Promise.resolve();
    expect(revokedChild.sendControl).toHaveBeenCalledWith({ type: 'stdin-end' });
    expect(onTransportClose).toHaveBeenCalledTimes(1);

    const closeFailedProxy = vi.fn(async () => {});
    openHostModelProxy.mockResolvedValueOnce({
      url: 'http://127.0.0.1:43211',
      token: 'ephemeral-token-2',
      protocol: 'openai-responses',
      modelId: 'grok-4.6',
      close: closeFailedProxy,
    });
    spawnHarness.mockRejectedValueOnce(new Error('spawn failed'));
    await expect(endpoints!.connect('grok-acp:grok', {
      hostModelRoute: { providerId: 'xai', model: 'grok-4.6' },
    })).rejects.toThrow('spawn failed');
    expect(closeFailedProxy).toHaveBeenCalledTimes(1);
  });

  async function connectHostRouted() {
    const closeProxy = vi.fn(async () => {});
    const revocation: { listener: (() => void) | null } = { listener: null };
    const child = Object.assign(new EventEmitter(), {
      stdin: { destroyed: false, write: vi.fn(() => true) },
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      sendControl: vi.fn(),
      kill: vi.fn(() => true),
    });
    buildAcpAgentCore({
      logger: { child: () => ({ warn: () => {} }) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn(async () => child as never),
      openHostModelProxy: async (): Promise<PluginHarnessModelProxyHandle> => ({
        url: 'http://127.0.0.1:43213',
        token: 'ephemeral-token',
        protocol: 'openai-responses',
        modelId: 'grok-4.6',
        byokRelay: { current: () => true, bindingRemoved: () => false, revoke: () => {} },
        close: closeProxy,
        onRevoked: (listener) => {
          revocation.listener = listener;
          return () => { revocation.listener = null; };
        },
      }),
    });
    const transport = await capturedDeps[0]!.endpoints.connect('grok-acp:grok', {
      hostModelRoute: { providerId: 'xai', model: 'grok-4.6' },
    });
    return { transport, child, closeProxy, revocation };
  }

  it.each(['exits while stopping', 'never exits'] as const)(
    'keeps the host model proxy watched after stdout ends until the stop settles (%s)',
    async (outcome) => {
      vi.useFakeTimers();
      const { transport, child, closeProxy, revocation } = await connectHostRouted();
      const reported = vi.fn();
      transport.onClose(reported);
      child.stdout.emit('end');
      await vi.advanceTimersByTimeAsync(250);
      expect(reported).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: 'protocol-error' }));
      expect(closeProxy).not.toHaveBeenCalled();

      const closing = transport.close().catch((error: unknown) => error);
      expect(revocation.listener).not.toBeNull();
      revocation.listener!();
      const exitConfirmed = vi.fn();
      void waitForRevokedByokEngineExits('grok-acp').then(exitConfirmed);
      await vi.advanceTimersByTimeAsync(0);
      expect(closeProxy).not.toHaveBeenCalled();
      expect(exitConfirmed).not.toHaveBeenCalled();

      if (outcome === 'never exits') {
        await vi.advanceTimersByTimeAsync(9_000);
        expect(await closing).toBeInstanceOf(Error);
        expect(closeProxy).toHaveBeenCalledOnce();
        expect(exitConfirmed).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      }
      child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      await closing;
      expect(exitConfirmed).toHaveBeenCalledOnce();
      expect(closeProxy).toHaveBeenCalledOnce();
      expect(revocation.listener).toBeNull();
      expect(reported).toHaveBeenCalledOnce();
    },
  );

  it('releases the host model proxy when the process exits on its own', async () => {
    const { child, closeProxy, revocation } = await connectHostRouted();
    child.emit('exit', 1, null);
    await Promise.resolve();
    expect(closeProxy).toHaveBeenCalledOnce();
    expect(revocation.listener).toBeNull();
  });

  it('keeps a harness that only pairs with Cindy providers local, even with remote use saved on', async () => {
    const harness = {
      key: 'grok-acp:grok',
      availability: { state: 'available' },
      remoteWorkspace: true,
      guestWorkspace: true,
      hostModelRouting: { protocols: ['openai-responses'] },
    };
    const listSpy = vi.spyOn(getPluginHarnessRegistry(), 'list').mockReturnValue([harness as never]);
    const saved = vi.fn(async () => {});
    try {
      const remoteUse = createPluginEngineRemoteUse({
        isRemoteProviderInvocationAllowed: () => true,
        setRemoteProviderInvocationEnabled: saved,
      });
      expect(remoteUse.pluginEngineRemoteUse(harness as never)).toEqual({ supported: false, enabled: false, shareSupported: false });
      expect(remoteUse.isPluginEngineOfferedRemotely('acp-plugin:grok-acp:grok')).toBe(false);
      expect(remoteUse.isPluginEngineOfferedToGuests('acp-plugin:grok-acp:grok')).toBe(false);
      expect(remoteUse.hasPluginEngineOfferedRemotely()).toBe(false);
      await expect(remoteUse.setPluginEngineRemoteUse('grok-acp:grok', true)).rejects.toThrow('PLUGIN_ENGINE_REMOTE_USE_UNSUPPORTED');
      await remoteUse.setPluginEngineRemoteUse('grok-acp:grok', false);
      expect(saved).toHaveBeenCalledExactlyOnceWith('acp-plugin:grok-acp:grok', false);

      listSpy.mockReturnValue([{ ...harness, models: [{ id: 'grok-4.6', name: 'Grok 4.6' }] } as never]);
      expect(remoteUse.isPluginEngineOfferedRemotely('acp-plugin:grok-acp:grok')).toBe(true);
      expect(remoteUse.isPluginEngineOfferedToGuests('acp-plugin:grok-acp:grok')).toBe(true);
    } finally {
      listSpy.mockRestore();
    }
  });

  it('registers spawned ACP harness PIDs with display name and sessionId and unregisters on exit', async () => {
    const fakeProc = Object.assign(new EventEmitter(), {
      pid: 7788,
      killed: false,
      stdin: { destroyed: false, write: vi.fn(() => true) },
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    });
    const registry = getPluginHarnessRegistry();
    const listSpy = vi.spyOn(registry, 'list').mockReturnValue([
      { key: '_root__engine-plugin:agy', name: 'Antigravity' } as never,
    ]);
    const onChangeSpy = vi.spyOn(registry, 'onChange').mockReturnValue(() => {});
    const spawnSpy = vi.spyOn(registry, 'spawn').mockResolvedValue(fakeProc as never);
    try {
      const dispose = installPluginEnginesCore({
        maker: { registerAgent: vi.fn(() => true) },
        logger: { child: () => ({ warn: vi.fn() }), info: vi.fn() } as never,
        appVersion: '0.0.0',
        preparePiExtraSpawnConfig: vi.fn() as never,
        wrapAgent: (agent) => agent,
      });
      try {
        await capturedDeps[0].endpoints.connect('_root__engine-plugin:agy', {
          sessionId: 'sess-acp-1',
        });
        expect(resolveAgentProcessRegistration(7788)).toMatchObject({
          kind: 'acp',
          role: 'task-host',
          sessionId: 'sess-acp-1',
          label: 'Antigravity',
        });
        fakeProc.emit('exit', 0, null);
        expect(resolveAgentProcessRegistration(7788)).toBeNull();
      } finally {
        dispose();
      }
    } finally {
      listSpy.mockRestore();
      onChangeSpy.mockRestore();
      spawnSpy.mockRestore();
    }
  });

  it('drops a withdrawn speed after it stops a start, so the next start can settle', async () => {
    resetPluginHarnessModelCacheForTests();
    const key = '_root__engine-plugin:agy';
    rememberPluginHarnessModels(key, [{ id: 'm', displayName: 'M', speeds: ['standard', 'fast'] }]);
    const agent = buildAcpAgentCore({
      logger: { child: () => ({}) } as never, appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never, spawnHarness: vi.fn() as never,
    });
    const cause = new AcpSpeedUnavailableError(true, 'not-offered');
    cause.startCapabilities = { availableModels: [{ id: 'm', displayName: 'M' }] } as unknown as Capabilities;
    startGate.failure = new Error('start failed', { cause });
    try {
      await expect(agent.startSession({ providerId: `acp-plugin:${key}` } as StartSessionOptions)).rejects.toThrow('start failed');
    } finally {
      startGate.failure = undefined;
    }
    expect(getCachedPluginHarnessModels(key)).toEqual([{ id: 'm', displayName: 'M' }]);
    resetPluginHarnessModelCacheForTests();
  });

  it('wires observeResumeSupport into buildAcpAgentCore so ACP resume capability is cached', () => {
    resetPluginHarnessModelCacheForTests();
    buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn() as never,
    });
    expect(capturedDeps[0].observeResumeSupport).toBeTypeOf('function');
    capturedDeps[0].observeResumeSupport?.('_root__engine-plugin:agy', true);
    expect(getPluginEngineResumeSupport('acp-plugin:_root__engine-plugin:agy')).toBe(true);
    capturedDeps[0].observeResumeSupport?.('_root__engine-plugin:agy', false);
    expect(getPluginEngineResumeSupport('acp-plugin:_root__engine-plugin:agy')).toBe(false);
    resetPluginHarnessModelCacheForTests();
  });

  it('skips standalone account activity tracking for host-routed hybrid plugin harness sessions', async () => {
    const onActivity = vi.fn();
    const agent = buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn() as never,
      onActivity,
    });

    const hostRouted = await agent.startSession({
      workingDir: '/repo',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy@google-gemini-api',
    });
    await hostRouted.send({ type: 'user', content: 'hi' });
    await hostRouted.close();
    expect(onActivity).not.toHaveBeenCalled();

    const standalone = await agent.startSession({
      workingDir: '/repo',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    });
    await standalone.send({ type: 'user', content: 'hi' });
    await standalone.close();
    expect(onActivity).toHaveBeenCalledWith('_root__cindy-antigravity-acp:agy', undefined);
  });

  it('forwards workingDir to spawnHarness only for local tasks', async () => {
    const child = {
      pid: 4242,
      stdout: { on: vi.fn(), off: vi.fn() },
      stderr: { on: vi.fn(), off: vi.fn() },
      send: vi.fn(),
      once: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      kill: vi.fn(() => true),
      killed: false,
      exitCode: null,
    };
    const spawnHarness = vi.fn(async () => child as never);
    buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: spawnHarness as never,
    });
    const endpoints = capturedDeps[0]!.endpoints;

    await endpoints.connect('agy-plugin:agy', { workingDir: '/local/project' });
    expect(spawnHarness).toHaveBeenLastCalledWith('agy-plugin:agy', { workingDir: '/local/project' });

    await endpoints.connect('agy-plugin:agy', { remoteWorkspace: true, workingDir: '/local/project' });
    expect(spawnHarness).toHaveBeenLastCalledWith('agy-plugin:agy', { remoteWorkspace: true });

    await endpoints.connect('agy-plugin:agy', { remoteWorkspace: true, guestWorkspace: true, workingDir: '/local/project' });
    expect(spawnHarness).toHaveBeenLastCalledWith('agy-plugin:agy', { remoteWorkspace: true, guestWorkspace: true });

    await endpoints.connect('agy-plugin:agy', { remoteWorkspace: true, hostToolsOnly: true, workingDir: '/local/project' });
    expect(spawnHarness).toHaveBeenLastCalledWith('agy-plugin:agy', { remoteWorkspace: true, hostToolsOnly: true });
  });

  it('applies the 16 MiB image prompt guard to every Antigravity plugin and harness alias', () => {
    buildAcpAgentCore({
      logger: { child: () => ({}) } as never,
      appVersion: '0.0.0',
      preparePiExtraSpawnConfig: vi.fn() as never,
      spawnHarness: vi.fn() as never,
    });
    const limit = capturedDeps[0]!.endpoints.imagePromptByteLimit;
    expect(limit).toBeTypeOf('function');
    for (const key of [
      '_root__cindy-antigravity-acp:agy',
      'agy-acp:agy',
      '_root__agy-acp:agy',
      '_root__cindy-antigravity-plugin:agy',
      '_ns__local__agy-acp:agy',
      '_root__antigravity:antigravity',
    ]) {
      expect(limit!(key), key).toBe(16 * 1024 * 1024);
    }
    for (const key of [
      '_root__agy-plugin-preview:agy',
      '_root__cindy-antigravity-acp:other',
      '_root__other-plugin:agy',
      'agy-acp',
    ]) {
      expect(limit!(key), key).toBeUndefined();
    }
  });
});

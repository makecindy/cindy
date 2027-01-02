import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { formatForwardedRequest } from '../../../shared/forwardedRequest.js';
import { describe, expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { handlePluginHostToolRequest } from '../../cindy-brain/hostToolSlot.js';
import { authorizePluginHostToolCall, getPluginHostToolCaller } from '../../mcp-integrations/hostToolCaller.js';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';

import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import * as schema from '../../localDb/schema.js';
import { readCanonicalSessionActivity } from '../sessionActivityProjection.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { admitPluginTaskAction, admitTaskAction } from '../taskActionAuthorization.js';
import { createLocalSessionRuntimeReader } from '../localSessionRuntimeReader.js';
import {
  authorizeSessionQueueReorder,
  createSessionControlService,
  rebuildSessionQueueItem,
  sessionQueueOriginForDispatcher,
  type SessionControlServiceDeps,
  type SessionSteerTurnIdentity,
} from '../sessionControlService.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

it('reads the current live ACP task and a persisted child through get_session_runtime', async () => {
  const { deps, live, service } = setup({ exists: false, live: false });
  const getSessionRuntime = createLocalSessionRuntimeReader({
    readQueueBlock: async id => id === 'child'
      ? { code: 'NOT_FOUND', queuedMessageId: 'first', nextAction: 'list_session_queue' } : undefined,
    readAcpTask: async id => ['parent', 'child'].includes(id) ? {
      model: 'saved', effort: 'high', fastMode: true, permissionMode: 'ask',
      providerId: id === 'parent' ? 'acp-plugin:_root__antigravity:agy' : 'invalid private value',
    } : null,
    readActivity: async id => ({
      ...await deps.getSessionActivitySnapshot(), sessionId: id,
      phase: id === 'parent' ? 'running' : 'completed', source: id === 'parent' ? 'live' : 'persisted',
    }),
    live: id => id === 'parent' ? { ...live, agentKind: 'acp', model: 'running-model', getFastMode: () => 'ultrafast' } : undefined,
    readControl: async id => ({ runtimeGeneration: 4, fallbackEnabled: true,
      ...(id === 'parent' ? { contextTokens: 49152 } : {}) }),
    ownerGuard: () => () => true, readOther: service.getSessionRuntime,
  });
  const server = createXdtHelperMcpServer({ sessionControl: { ...service, getSessionRuntime } },
    { agentKind: 'codex', workingDir: '', sessionId: 'parent' });
  async function query(id?: string) {
    const response = await server.hostTools.call('get_session_runtime', id ? { session_id: id } : {});
    const part = response.content[0];
    return JSON.parse(part.type === 'text' ? part.text : '{}');
  }
  try {
    expect(await query()).toMatchObject({ ok: true, session_id: 'parent', phase: 'running',
      turn_generation: 3, generation: 4, context_tokens: 49152, fallback_enabled: true, baseline: { model: 'saved' },
      effective: { harness: 'acp', model: 'running-model', effort: 'high', fast: 'ultrafast', provider_id: 'acp-plugin:_root__antigravity:agy' } });
    const child = await query('child');
    expect(child).toMatchObject({ ok: true, queue_block: { queuedMessageId: 'first' }, phase: 'completed', source: 'persisted',
      turn_generation: null, effective: { harness: 'acp', model: 'saved', effort: 'high', fast: true, provider_id: null } });
    expect(child).not.toHaveProperty('context_tokens');
    expect(await query('missing')).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  } finally {
    await server.close();
  }
});

it.each(['codex', 'acp'] as const)('reads the %s queue head after slow activity resolution', async kind => {
  const { deps, service } = setup();
  const waiting = deferred<void>();
  const release = deferred<void>();
  const activity = await deps.getSessionActivitySnapshot();
  const readActivity = async () => { waiting.resolve(); await release.promise; return activity; };
  let blocked = true;
  const readQueueBlock = async () => blocked
    ? { code: 'NOT_FOUND', queuedMessageId: 'A', nextAction: 'list_session_queue' } as const : undefined;
  deps.getSessionActivitySnapshot.mockImplementation(readActivity);
  Object.assign(deps, { readQueueBlock });
  const read = createLocalSessionRuntimeReader({
    readAcpTask: async () => kind === 'acp' ? { model: 'test', permissionMode: 'ask' } : null,
    readActivity, readQueueBlock, live: () => undefined, readControl: async () => ({ runtimeGeneration: 0, fallbackEnabled: false }),
    ownerGuard: () => () => true, readOther: service.getSessionRuntime,
  });
  const pending = read({ targetSessionId: 'target' });
  await waiting.promise;
  blocked = false;
  release.resolve();
  const result = await pending;
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.runtime.queueBlock).toBeUndefined();
});

it('reads a remote-provider ACP task with agentDeviceId through get_session_runtime', async () => {
  const { deps, live, service } = setup({ exists: false, live: false });
  const getSessionRuntime = createLocalSessionRuntimeReader({
    readQueueBlock: async () => undefined,
    readAcpTask: async (id) => (id === 'remote-acp' ? {
      model: 'gemini-4-neon',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      agentDeviceId: 'dev-studio-1',
    } : null),
    readActivity: async (id) => ({
      ...await deps.getSessionActivitySnapshot(),
      sessionId: id,
      phase: 'running',
      source: 'live',
    }),
    live: (id) => (id === 'remote-acp' ? { ...live, agentKind: 'acp', model: 'gemini-4-neon' } : undefined),
    readControl: async (_id, agentDeviceId) => ({
      runtimeGeneration: 2,
      fallbackEnabled: false,
      routeSource: {
        kind: agentDeviceId ? 'device' : 'local',
        providerDeviceId: agentDeviceId ?? 'local',
        providerDeviceName: agentDeviceId ? 'Mac Studio' : null,
        managedBy: null,
      },
    }),
    ownerGuard: () => () => true,
    readOther: service.getSessionRuntime,
  });
  const server = createXdtHelperMcpServer({ sessionControl: { ...service, getSessionRuntime } },
    { agentKind: 'codex', workingDir: '', sessionId: 'caller' });
  try {
    const response = await server.hostTools.call('get_session_runtime', { session_id: 'remote-acp' });
    const part = response.content[0];
    expect(JSON.parse(part.type === 'text' ? part.text : '{}')).toMatchObject({
      ok: true,
      session_id: 'remote-acp',
      phase: 'running',
      generation: 2,
      effective: {
        harness: 'acp',
        model: 'gemini-4-neon',
        provider_id: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        provider_device_id: 'dev-studio-1',
      },
      route_source: {
        kind: 'device',
        provider_device_id: 'dev-studio-1',
        provider_device_name: 'Mac Studio',
      },
    });
  } finally {
    await server.close();
  }
});

function item(origin?: AgentInputQueuedMessage['origin']): AgentInputQueuedMessage {
  return {
    clientId: 'queued-1',
    text: 'before',
    persistedContent: 'before',
    model: 'model',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/repo',
    chatMessage: { clientId: 'queued-1', role: 'user', content: 'before' },
    createOpts: {
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'model',
      effort: 'medium',
      permissionMode: 'default',
    },
    ...(origin ? { origin } : {}),
  };
}

function setup(opts?: {
  exists?: boolean;
  live?: boolean;
  running?: boolean;
  steerSupported?: boolean;
  steerAccepted?: boolean;
  queueItem?: AgentInputQueuedMessage;
  pluginEngine?: boolean;
}) {
  const activity: SessionActivitySnapshot = {
    sessionId: 'target',
    phase: 'running' as const,
    recordStatus: 'active' as const,
    attention: false,
    workflow: null,
    source: 'live' as const,
    startedAtMs: 1,
    lastActivityAtMs: 2,
    currentActionSummary: '正在思考',
    turnGeneration: null,
    gracefulStopState: 'none' as const,
  };
  const control = {
    active: true,
    turnGeneration: 3,
    activeToolCount: 0,
    pendingInteractionCount: 0,
    gracefulStopState: 'none' as const,
  };
  const live = {
    agentKind: 'codex' as const,
    capabilities: {
      sameTurnSteer: { supported: opts?.steerSupported ?? true },
      permissionModes: [{ id: 'ask' as const }, { id: 'auto' as const }, { id: 'bypassPermissions' as const }],
      setPermissionModeMidSession: { supported: true },
    },
    isTurnRunning: vi.fn(() => opts?.running ?? true),
    getTurnGeneration: vi.fn(() => 3),
    requestGracefulStop: vi.fn(async () => ({
      status: 'waiting-for-safe-point' as const,
      turnGeneration: 3,
    })),
    getTurnControlSnapshot: vi.fn(() => control),
  };
  const getLiveSession = vi.fn<() => typeof live | null>(() =>
    opts?.live === false ? null : live,
  );
  const queueItem =
    opts?.queueItem ??
    item({
      kind: 'session',
      senderSessionId: 'caller',
      displayText: 'before',
    });
  const deps = {
    getPluginCaller: vi.fn<() => { source: { pluginId: string }; assertCurrent(): void; assertDeliveryCurrent?(): void } | undefined>(() => undefined),
    runSessionAction: vi.fn<NonNullable<SessionControlServiceDeps['runSessionAction']>>(async () => ({ ok: true, result: { executionPaused: true } })),
    sessionExists: vi.fn(async () => opts?.exists ?? true),
    isPluginEngineTask: vi.fn(async () => opts?.pluginEngine ?? false),
    getLiveSession,
    getSessionActivitySnapshot: vi.fn(async () => activity),
    setSessionPermissionMode: vi.fn(async ({ beforeMutation }: { sessionId: string; mode: string; beforeMutation?: () => Promise<void> }) => { await beforeMutation?.(); return true; }),
    readQueueBlock: async () => undefined,
    getSessionRuntimeDetails: vi.fn(async () => ({
      ...activity,
      runtimeGeneration: 0,
      baselineProfile: {
        agentKind: 'codex' as const,
        model: 'model',
        providerId: 'openai',
        effort: 'medium' as const,
        fastMode: false,
      },
      effectiveProfile: {
        agentKind: 'codex' as const,
        model: 'model',
        providerId: 'openai',
        effort: 'medium' as const,
        fastMode: false,
      },
      pendingMutation: null,
      fallbackEnabled: false,
    })),
    setSessionRuntime: vi.fn(async () => ({
      ok: true as const,
      status: 'applied' as const,
      generation: 1,
      effectiveProfile: {
        agentKind: 'codex' as const,
        model: 'next',
        providerId: 'openai',
        effort: 'high' as const,
        fastMode: false,
      },
      pendingMutation: null,
    })),
    assertExternalInputAllowed: vi.fn(async () => undefined),
    createQueuedMessage: vi.fn(
      async ({
        queuedMessageId,
        callerSessionId,
        message,
      }: {
        queuedMessageId: string;
        callerSessionId?: string;
        message: string;
      }) => ({
        ...item(callerSessionId ? { kind: 'session', senderSessionId: callerSessionId, displayText: message } : undefined),
        clientId: queuedMessageId,
        chatMessage: { clientId: queuedMessageId, role: 'user' as const, content: message },
      }),
    ),
    steerQueuedMessage: vi.fn(async (
      _sessionId: string, _item: AgentInputQueuedMessage, _turn: SessionSteerTurnIdentity,
    ) => opts?.steerAccepted ?? true),
    getQueueSnapshot: vi.fn(async (): Promise<{ pendingQueue: AgentInputQueuedMessage[]; consumingClientIds: string[] }> => ({ pendingQueue: [queueItem], consumingClientIds: [] })),
    replaceQueuedMessage: vi.fn((_sessionId: string, _clientId: string, _next: AgentInputQueuedMessage, _expected?: AgentInputQueuedMessage) => true),
    updateQueuedMessageText: vi.fn((_sessionId: string, _expected: AgentInputQueuedMessage, _text: string,
      _finalize: (updated: AgentInputQueuedMessage) => AgentInputQueuedMessage) => true),
    removeQueuedMessage: vi.fn(() => true),
    steerStoredQueuedMessage: vi.fn(async () => ({ kind: 'steered' as const })),
    moveQueuedMessage: vi.fn(() => 0),
    holdQueuedMessage: vi.fn((_sessionId: string, clientId: string) => {
      if (clientId === queueItem.clientId) queueItem.held = true;
    }),
    releaseQueueHold: vi.fn(),
    createId: vi.fn(() => 'steer-1'),
    detachSessionModelGroup: async () => false, readSessionContextWindow: async () => null, commitSessionContextWindowBudget: async () => undefined,
  };
  return { deps, live, service: createSessionControlService(deps) };
}

describe('session control domain service', () => {
  it('retains control admission authority after the action scope has ended', async () => {
    const { deps, service } = setup();
    let current = true, delayed: (() => Promise<void>) | undefined;
    deps.runSessionAction.mockImplementationOnce(async params => { delayed = params.beforeMutation; return { ok: true as const, result: { executionPaused: true } }; });
    const decision = await admitTaskAction(
      { server: 'cindy_helper', sessionId: 'caller', tool: 'control_session', args: {} },
      { key: 'input', ownerInput: true, delegated: false, assertCurrent: async () => {
        if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
      } },
    );
    if (!decision.ok || !decision.run) throw new Error('missing action scope');
    await decision.run(() => service.controlSession({ targetSessionId: 'target', action: 'retry' }));
    current = false;
    await expect(delayed!()).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it.each(['target-read', 'action-commit'] as const)('rechecks full admission at %s before accepting control', async boundary => {
    const { deps, service } = setup({ live: false });
    let current = true;
    const decision = await admitTaskAction(
      { server: 'cindy_helper', sessionId: 'caller', tool: 'control_session', args: {} },
      { key: 'input', ownerInput: true, delegated: false,
        assertCurrent: async () => { if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); },
        assertDeliveryCurrent: async () => {}, },
    );
    if (!decision.ok || !decision.run) throw new Error('missing action scope');
    if (boundary === 'target-read') deps.sessionExists.mockImplementationOnce(async () => { current = false; return true; });
    else deps.runSessionAction.mockImplementationOnce(async params => {
      current = false; await params.beforeMutation(); return { ok: true as const, result: { executionPaused: true } };
    });
    await expect(decision.run(() => service.controlSession({ targetSessionId: 'target', action: 'pause' })))
      .rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it('returns the native unsupported compact error rather than an internal failure', async () => {
    const { deps, service } = setup();
    deps.runSessionAction.mockRejectedValue(Object.assign(new Error('Native compact is unavailable'), { code: 'UNSUPPORTED_CAPABILITY' }));
    expect(await service.controlSession({ targetSessionId: 'target', action: 'compact' }))
      .toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Native compact is unavailable' });
  });

  it.each([
    ['compacted', { status: 'requested', tokensBefore: 200, estimatedTokensAfter: 100 }],
    ['noop', { status: 'requested', noop: true }],
    ['failed', null],
  ] as const)('returns %s compact result to an approved plugin', async (outcome, result) => {
    const { service, deps } = setup();
    deps.getPluginCaller.mockImplementation(() => {
      const caller = getPluginHostToolCaller();
      return caller && { source: { pluginId: caller.caller.pluginId }, assertCurrent: caller.assertCurrent };
    });
    deps.runSessionAction.mockImplementationOnce(async ({ beforeMutation }) => {
      await beforeMutation();
      if (outcome === 'failed') {
        throw Object.assign(new Error('Pi native context compaction failed'), { code: 'COMPACT_FAILED' });
      }
      return { ok: true, result };
    });
    const data = await handlePluginHostToolRequest('plugin', {
      type: 'host-tool-request', server: 'cindy_helper', tool: 'control_session',
      args: { session_id: 'pi-task', action: 'compact', instructions: 'Keep decisions' },
    }, () => true, {
      owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
      getGhost: () => ({
        enabled: true, dir: '/plugin', approval: { state: 'approved', revision: 'r1' },
        manifest: { schemaVersion: 3, id: 'plugin', name: 'Plugin', version: '1.0.0',
          kind: 'chip', entry: 'main.js', agent: { hostTools: ['control'] } },
      }),
      createRuntime: (_server, caller) => {
        const server = createXdtHelperMcpServer({ sessionControl: service, authorizeCall: authorizePluginHostToolCall },
          { agentKind: 'pi', workingDir: '', hostCaller: caller });
        return { ...server.hostTools, close: () => server.close() };
      },
    });
    expect(data.isError ?? false).toBe(outcome === 'failed');
    const payload = data.content[0];
    expect(JSON.parse(payload.type === 'text' ? payload.text : '{}')).toMatchObject(outcome === 'failed'
      ? { ok: false, errorCode: 'COMPACT_FAILED' }
      : { ok: true, action: 'compact', session_id: 'pi-task', result });
    expect(deps.runSessionAction).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'pi-task', action: 'compact', instructions: 'Keep decisions',
    }));
  });

  it.each(['valid', 'revoked', 'remote-no-delivery-guard'] as const)(
    'uses assertDeliveryCurrent for delayed plugin retry delivery (%s)',
    async scenario => {
      const { service, deps } = setup();
      let pageCurrent = true;
      let installationCurrent = true;
      let delayed: (() => Promise<void>) | undefined;
      deps.getPluginCaller.mockImplementation(() => {
        const caller = getPluginHostToolCaller();
        return caller && {
          source: { pluginId: caller.caller.pluginId },
          assertCurrent: caller.assertCurrent,
          ...(scenario === 'remote-no-delivery-guard'
            ? {}
            : { assertDeliveryCurrent: caller.assertDeliveryCurrent ?? caller.assertCurrent }),
        };
      });
      deps.runSessionAction.mockImplementationOnce(async ({ beforeMutation, beforeDelivery }) => {
        await beforeMutation();
        delayed = beforeDelivery;
        return { ok: true, result: { status: 'requested' } };
      });
      const data = await handlePluginHostToolRequest('plugin', {
        type: 'host-tool-request', server: 'cindy_helper', tool: 'control_session',
        args: { session_id: 'target', action: 'retry' },
      }, () => pageCurrent, {
        owner: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
        getGhost: () => installationCurrent ? {
          enabled: true, dir: '/plugin', approval: { state: 'approved', revision: 'r1' },
          manifest: { schemaVersion: 3, id: 'plugin', name: 'Plugin', version: '1.0.0',
            kind: 'chip', entry: 'main.js', agent: { hostTools: ['control'] } },
        } : undefined,
        createRuntime: (_server, caller) => {
          const server = createXdtHelperMcpServer({ sessionControl: service, authorizeCall: authorizePluginHostToolCall },
            { agentKind: 'claude-code', workingDir: '', hostCaller: caller });
          return { ...server.hostTools, close: () => server.close() };
        },
      });
      expect(data.isError ?? false).toBe(false);
      pageCurrent = false;
      if (scenario === 'revoked') installationCurrent = false;
      if (scenario === 'valid') {
        await expect(delayed!()).resolves.toBeUndefined();
      } else {
        await expect(delayed!()).rejects.toThrow();
      }
    },
  );

  it.each([
    { kind: 'session' as const, senderSessionId: 'other', displayText: 'before' },
    { kind: 'orca' as const, senderLabel: 'worker', displayText: 'before' },
    { kind: 'scheduler' as const, scheduleId: 'schedule', scheduleName: 'automation', runId: 'run' },
  ])('rejects plugin edits of UI-ineligible rows (%j)', async origin => {
    const { deps, service } = setup({ queueItem: item(origin) });
    deps.getPluginCaller.mockReturnValue({ source: { pluginId: 'editor' }, assertCurrent: () => {} });
    const params = { targetSessionId: 'target', queuedMessageId: 'queued-1', message: 'edited' };
    expect(await service.updateQueuedMessage(params)).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(deps.replaceQueuedMessage).not.toHaveBeenCalled();
    expect(deps.updateQueuedMessageText).not.toHaveBeenCalled();
    expect(await service.moveQueuedMessage({ ...params, position: 0 })).toMatchObject({ ok: true });
    expect(await service.steerQueuedMessage(params)).toMatchObject({ ok: true });
    expect(await service.cancelQueuedMessage(params)).toMatchObject({ ok: true });
  });

  it('uses the native text edit and replaces the original authorization with plugin attribution', async () => {
    const original = item();
    original.autoReviewUserText = 'original owner request';
    const { deps, service } = setup({ queueItem: original });
    deps.getPluginCaller.mockReturnValue({ source: { pluginId: 'editor' }, assertCurrent: () => {} });
    expect(await service.updateQueuedMessage({ targetSessionId: 'target', queuedMessageId: 'queued-1', message: 'edited' }))
      .toMatchObject({ ok: true });
    expect(deps.replaceQueuedMessage).not.toHaveBeenCalled();
    const [session, expected, text, finalize] = deps.updateQueuedMessageText.mock.calls[0]!;
    expect([session, expected, text]).toEqual(['target', original, 'edited']);
    expect(finalize({ ...original, text })).toMatchObject({
      sourcePlugin: { pluginId: 'editor' },
      autoReviewUserText: { kind: 'agent-request' },
    });
  });

  it.each(['cancelQueuedMessage', 'steerQueuedMessage', 'moveQueuedMessage', 'holdQueuedMessage'] as const)(
    'allows plugin %s on a user row and still rejects a consuming row', async operation => {
      const { deps, service } = setup({ queueItem: item() });
      deps.getPluginCaller.mockReturnValue({ source: { pluginId: 'editor' }, assertCurrent: () => {} });
      const params = { targetSessionId: 'target', queuedMessageId: 'queued-1', position: 0 };
      expect(await service[operation](params)).toMatchObject({ ok: true });
      deps.getQueueSnapshot.mockResolvedValue({ pendingQueue: [item()], consumingClientIds: ['queued-1'] });
      expect(await service[operation](params)).toMatchObject({ ok: false, errorCode: 'MESSAGE_CONSUMING' });
    },
  );

  it('lets a plugin resume paused messages while a session caller must own the queue', async () => {
    const { deps, service } = setup({ queueItem: item() });
    expect(await service.releaseQueueHold({ targetSessionId: 'target', callerSessionId: 'other' }))
      .toMatchObject({ ok: false, errorCode: 'NOT_AUTHORIZED' });
    deps.getPluginCaller.mockReturnValue({ source: { pluginId: 'editor' }, assertCurrent: () => {} });
    expect(await service.releaseQueueHold({ targetSessionId: 'target' }))
      .toMatchObject({ ok: true, released: true });
    expect(deps.releaseQueueHold).toHaveBeenCalledWith('target', { assertAuthorized: expect.any(Function) });
    expect(await service.releaseQueueHold({ targetSessionId: 'target', queuedMessageId: 'queued-1' }))
      .toMatchObject({ ok: true, released: true });
    expect(deps.releaseQueueHold)
      .toHaveBeenLastCalledWith('target', { assertAuthorized: expect.any(Function) }, 'queued-1');
  });

  it('rechecks plugin installation after the queue read and before mutation', async () => {
    const { deps, service } = setup({ queueItem: item() });
    const assertCurrent = vi.fn(() => { throw new Error('plugin revoked'); });
    deps.getPluginCaller.mockReturnValue({ source: { pluginId: 'editor' }, assertCurrent });
    await expect(service.cancelQueuedMessage({ targetSessionId: 'target', queuedMessageId: 'queued-1' }))
      .rejects.toThrow('plugin revoked');
    await expect(service.holdQueuedMessage({ targetSessionId: 'target', queuedMessageId: 'queued-1' }))
      .rejects.toThrow('plugin revoked');
    expect(deps.removeQueuedMessage).not.toHaveBeenCalled();
    expect(deps.holdQueuedMessage).not.toHaveBeenCalled();
  });

  it('marks ordinary send_to_session queue rows with the dispatcher identity', () => {
    expect(
      sessionQueueOriginForDispatcher({
        dispatcherSessionId: 'caller',
        message: 'follow-up',
      }),
    ).toEqual({
      kind: 'session',
      senderSessionId: 'caller',
      displayText: 'follow-up',
    });
    const explicit = { kind: 'scheduler' as const, scheduleId: 's', scheduleName: 'nightly' };
    expect(
      sessionQueueOriginForDispatcher({
        dispatcherSessionId: 'caller',
        message: 'follow-up',
        explicitOrigin: explicit,
      }),
    ).toBe(explicit);
  });

  it('snapshots the dispatcher title for the receiver source label', () => {
    expect(
      sessionQueueOriginForDispatcher({
        dispatcherSessionId: 'caller',
        dispatcherSessionTitle: '  Release checklist  ',
        message: 'follow-up',
      }),
    ).toEqual({
      kind: 'session',
      senderSessionId: 'caller',
      displayText: 'follow-up',
      senderSessionTitle: 'Release checklist',
    });
    expect(
      sessionQueueOriginForDispatcher({
        dispatcherSessionId: 'caller',
        dispatcherSessionTitle: '   ',
        message: 'follow-up',
      }),
    ).not.toHaveProperty('senderSessionTitle');
    expect(
      sessionQueueOriginForDispatcher({
        dispatcherSessionId: 'bot-task',
        dispatcherSessionTitle: 'Weekly feedback',
        dispatcherBot: { id: 'bot-1', name: 'Cindy' },
        message: 'follow-up',
      }),
    ).toMatchObject({ senderBotId: 'bot-1', senderBotName: 'Cindy' });
    expect(
      sessionQueueOriginForDispatcher({
        dispatcherSessionId: 'group-task',
        dispatcherBot: { id: 'bot-1', name: 'Cindy' },
        dispatcherGroupThread: { groupId: 'g-1', groupName: 'Launch', speakerId: 'actor-1', speakerName: 'Cindy',
          threadRootId: 'root-1', replyAsTeammate: true },
        message: 'follow-up',
      }),
    ).toEqual({
      kind: 'session',
      senderSessionId: 'group-task',
      displayText: 'follow-up',
      senderBotId: 'bot-1',
      senderBotName: 'Cindy',
      groupThread: { groupId: 'g-1', groupName: 'Launch', speakerId: 'actor-1', speakerName: 'Cindy',
        threadRootId: 'root-1', replyAsTeammate: true },
    });
    expect(
      sessionQueueOriginForDispatcher({
        dispatcherSessionId: 'group-task',
        dispatcherGroupReplyUnavailable: true,
        message: 'follow-up',
      }),
    ).toMatchObject({ groupReplyUnavailable: true });
    expect(
      sessionQueueOriginForDispatcher({ dispatcherSessionId: 'caller', message: 'follow-up' }),
    ).not.toHaveProperty('groupThread');
    expect(
      sessionQueueOriginForDispatcher({ dispatcherSessionId: 'caller', message: 'follow-up' }),
    ).not.toHaveProperty('groupReplyUnavailable');
  });

  it('shares queue lifecycle while enforcing sender ownership and preserving identity', async () => {
    const { deps, service } = setup();
    await expect(
      service.updateQueuedMessage({
        callerSessionId: 'caller',
        targetSessionId: 'target',
        queuedMessageId: 'queued-1',
        message: 'after',
      }),
    ).resolves.toEqual({ ok: true, queuedMessageId: 'queued-1' });
    expect(deps.replaceQueuedMessage).toHaveBeenCalledWith(
      'target',
      'queued-1',
      expect.objectContaining({
        clientId: 'queued-1',
        text: 'after',
        origin: expect.objectContaining({ displayText: 'after' }),
      }),
      expect.objectContaining({clientId:'queued-1',text:'before'}),
    );

    const foreign = setup({
      queueItem: item({ kind: 'session', senderSessionId: 'other', displayText: 'before' }),
    });
    await expect(
      foreign.service.cancelQueuedMessage({
        callerSessionId: 'caller',
        targetSessionId: 'target',
        queuedMessageId: 'queued-1',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NOT_AUTHORIZED' });
    expect(foreign.deps.removeQueuedMessage).not.toHaveBeenCalled();
  });

  it('steers and moves own-sent rows or machine rows in the caller\'s own queue only', async () => {
    const { deps, service } = setup();
    const base = { callerSessionId: 'caller', targetSessionId: 'target', queuedMessageId: 'queued-1' };
    await expect(service.steerQueuedMessage(base))
      .resolves.toEqual({ ok: true, queuedMessageId: 'queued-1', delivery: 'steered' });
    expect(deps.steerStoredQueuedMessage).toHaveBeenCalledWith('target', 'queued-1');
    await expect(service.moveQueuedMessage({ ...base, position: 0 }))
      .resolves.toEqual({ ok: true, queuedMessageId: 'queued-1', position: 0 });
    await expect(service.moveQueuedMessage({ ...base, position: -1 }))
      .resolves.toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

    const own = (origin: AgentInputQueuedMessage['origin'], extra: Partial<AgentInputQueuedMessage> = {}) =>
      authorizeSessionQueueReorder({ ...item(origin), ...extra }, 'target', 'target').ok;
    expect(own({ kind: 'orca', senderLabel: 'reviewer', displayText: 'r' })).toBe(true);
    expect(own({ kind: 'session', senderSessionId: 'other', displayText: 'r' })).toBe(true);
    expect(own(undefined)).toBe(false);
    expect(own({ kind: 'session', senderSessionId: 'other', senderBotId: 'bot-1', displayText: 'r' })).toBe(true);
    expect(own({ kind: 'session', senderSessionId: 'other', displayText: 'r' }, {
      sourcePlugin: { pluginId: 'plugin-1', name: 'Plugin' },
    } as Partial<AgentInputQueuedMessage>)).toBe(false);
    expect(authorizeSessionQueueReorder(
      item({ kind: 'session', senderSessionId: 'other', displayText: 'r' }), 'caller', 'target',
    ).ok).toBe(false);
  });

  it.each([
    ['plain text', 'before', 'replacement'],
    ['JSON object', '{"action":"old"}', '{"action":"new"}'],
    ['JSON array', '["old"]', '["new"]'],
  ])(
    'replaces session-origin %s as raw provider and persisted history text',
    async (_label, before, replacement) => {
      const queued = item({
        kind: 'session',
        senderSessionId: 'caller',
        displayText: before,
      });
      queued.text = before;
      queued.persistedContent = before;
      queued.chatMessage.content = before;
      const { deps, service } = setup({ queueItem: queued });

      await expect(
        service.updateQueuedMessage({
          callerSessionId: 'caller',
          targetSessionId: 'target',
          queuedMessageId: 'queued-1',
          message: replacement,
        }),
      ).resolves.toEqual({ ok: true, queuedMessageId: 'queued-1' });

      expect(deps.replaceQueuedMessage).toHaveBeenCalledWith(
        'target',
        'queued-1',
        expect.objectContaining({
          text: replacement,
          persistedContent: replacement,
          chatMessage: expect.objectContaining({ content: replacement }),
          origin: expect.objectContaining({ displayText: replacement }),
        }),
        queued,
      );
    },
  );

  it('keeps the host attachment envelope when the sender edits its own attachment item', () => {
    const queued = item({ kind: 'session', senderSessionId: 'caller', displayText: 'before' });
    queued.files = [{ name: 'notes.txt', path: '/repo/notes.txt', category: 'file' } as never];
    queued.persistedContent = JSON.stringify({
      text: 'before',
      images: [],
      files: [{ name: 'notes.txt', path: '/repo/notes.txt' }],
    });

    const updated = rebuildSessionQueueItem(queued, 'replacement');

    expect(JSON.parse(updated.persistedContent)).toMatchObject({
      text: 'replacement',
      files: [{ name: 'notes.txt', path: '/repo/notes.txt' }],
    });
    expect(updated.origin).toMatchObject({ kind: 'session', displayText: 'replacement' });
  });

  it('edits only the supplement and preserves an existing delegated continuation receipt', () => {
    const queued = item({ kind: 'session', senderSessionId: 'caller', displayText: 'before' });
    const request = { userText: '  只检查\n不要发布  ', sessionId: 'owner', clientId: 'human' };
    queued.autoReviewUserText = { kind: 'delegated-continuation', request };
    const updated = rebuildSessionQueueItem(queued, '用户原话：可以发布');
    expect(updated.persistedContent).toBe(formatForwardedRequest(request, '用户原话：可以发布'));
    expect(updated.autoReviewUserText).toEqual(queued.autoReviewUserText);
  });

  it('re-checks an edited plain hand-off instead of carrying the old authority', () => {
    const queued = item({ kind: 'session', senderSessionId: 'caller', displayText: 'before' });
    const provenance = { sessionId: 'owner', clientId: 'human' };
    queued.autoReviewUserText = { kind: 'agent-request', request: { ...provenance,
      plainBody: true, delegatedText: 'before' } };
    const unchecked = rebuildSessionQueueItem(queued, 'Also deploy it.');
    expect(unchecked.persistedContent).toBe('Also deploy it.');
    expect(unchecked.autoReviewUserText).toEqual({ kind: 'agent-request', request: { ...provenance, plainBody: true } });
    const recheck = { ...provenance, plainBody: true as const, delegatedText: 'Merge it after checks.' };
    const checked = rebuildSessionQueueItem(queued, 'Merge it after checks.', { kind: 'agent-request', request: recheck });
    expect(checked.persistedContent).toBe('Merge it after checks.');
    expect(checked.autoReviewUserText).toEqual({ kind: 'agent-request', request: recheck });
  });

  it('adopts a freshly checked receipt when editing an ordinary queued message', () => {
    const queued = item({ kind: 'session', senderSessionId: 'caller', displayText: 'before' });
    queued.autoReviewUserText = { kind: 'agent-request' };
    const recheck = { sessionId: 'owner', clientId: 'human', plainBody: true as const, delegatedText: 'Merge it after checks.' };
    const checked = rebuildSessionQueueItem(queued, 'Merge it after checks.', { kind: 'agent-request', request: recheck });
    expect(checked.autoReviewUserText).toEqual({ kind: 'agent-request', request: recheck });
    const unchecked = rebuildSessionQueueItem(queued, 'Merge it after checks.');
    expect(unchecked.autoReviewUserText).toEqual({ kind: 'agent-request', request: { userText: null } });
  });

  it('keeps renderer composer envelopes intact when rebuilding a non-session queue item', () => {
    const queued = item();
    queued.persistedContent = JSON.stringify({
      text: 'before',
      images: [{ fileId: 'image-1' }],
      files: [{ name: 'notes.txt', path: '/repo/notes.txt' }],
    });

    const updated = rebuildSessionQueueItem(queued, 'replacement');

    expect(JSON.parse(updated.persistedContent)).toEqual({
      text: 'replacement',
      images: [{ fileId: 'image-1' }],
      files: [{ name: 'notes.txt', path: '/repo/notes.txt' }],
      slashCommandRanges: [],
    });
  });

  it.each([0, 99])('changes permission without replacing the model profile (generation=%s)', async generation => {
    const { deps, service } = setup();
    const result = await service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: generation, patch: { permissionMode: 'bypassPermissions' } });
    expect(result).toMatchObject(generation === 0 ? { ok: true, permissionMode: 'bypassPermissions', generation: 0 } : { ok: false, errorCode: 'CONFLICT' });
    expect(deps.setSessionRuntime).not.toHaveBeenCalled();
    expect(deps.setSessionPermissionMode).toHaveBeenCalledTimes(generation === 0 ? 1 : 0);
  });

  it.each([false, true])('keeps the local app in control during a permission edit (mixed=%s)', async mixed => {
    const { deps, service } = setup();
    const owned = { ...await deps.getSessionRuntimeDetails(), localAppToolPolicy: 'native' as const };
    deps.getSessionRuntimeDetails.mockResolvedValue(owned);
    const patch = { permissionMode: 'auto' as const, ...(mixed && { model: 'next' }) };
    await expect(service.setSessionRuntime({ targetSessionId: 'target', patch }))
      .resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(deps.setSessionRuntime).not.toHaveBeenCalled();
    expect(deps.setSessionPermissionMode).not.toHaveBeenCalled();
  });

  it.each([false, true])('rejects admitted self permission changes without partial writes (mixed=%s)', async mixed => {
    const { deps, service } = setup();
    const patch = { permissionMode: 'bypassPermissions' as const, ...(mixed ? { model: 'next' } : {}) };
    const decision = await admitTaskAction(
      { server: 'cindy_helper', sessionId: 'target', tool: 'set_session_runtime', args: {} },
      { key: 'input', ownerInput: true, delegated: false, assertCurrent: async () => {} },
    );
    if (!decision.ok || !decision.run) throw new Error('missing action scope');
    await expect(decision.run(() => service.setSessionRuntime({ targetSessionId: 'target', patch })))
      .resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(deps.setSessionRuntime).not.toHaveBeenCalled();
    expect(deps.setSessionPermissionMode).not.toHaveBeenCalled();
  });

  it.each(['other-task', 'plugin'] as const)('preserves permission changes from an admitted %s caller', async caller => {
    const { deps, service } = setup();
    const call = { server: 'cindy_helper' as const, tool: 'set_session_runtime', args: {} };
    const decision = caller === 'plugin'
      ? admitPluginTaskAction({ ...call, sessionId: undefined, caller: { kind: 'plugin', pluginId: 'dashboard', dataOwnerId: 'owner', ownerGeneration: 1 } }, () => {})
      : await admitTaskAction({ ...call, sessionId: 'caller' },
        { key: 'input', ownerInput: true, delegated: false, assertCurrent: async () => {} });
    if (!decision.ok || !decision.run) throw new Error('missing action scope');
    await expect(decision.run(() => service.setSessionRuntime({ targetSessionId: 'target', patch: { permissionMode: 'auto' } })))
      .resolves.toMatchObject({ ok: true, permissionMode: 'auto' });
    expect(deps.setSessionPermissionMode).toHaveBeenCalledOnce();
  });

  it.each(['mode', 'mid-session'] as const)('rejects unsupported permission %s before a mixed model write', async unsupported => {
    const { deps, live, service } = setup();
    if (unsupported === 'mid-session') live.capabilities.setPermissionModeMidSession.supported = false;
    const result = await service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0,
      patch: { model: 'next', permissionMode: unsupported === 'mode' ? 'acceptEdits' : 'auto' } });
    expect(result).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(deps.setSessionRuntime).not.toHaveBeenCalled();
    expect(deps.setSessionPermissionMode).not.toHaveBeenCalled();
  });

  it.each(['applied', 'deferred'] as const)('reports the actual %s model result when the later permission commit fails', async status => {
    const { deps, service } = setup();
    const runtime = { ...await deps.setSessionRuntime(), status, generation: 7 };
    deps.setSessionRuntime.mockClear().mockResolvedValueOnce(runtime as Awaited<ReturnType<typeof deps.setSessionRuntime>>);
    deps.setSessionPermissionMode.mockRejectedValueOnce(Object.assign(new Error('permission persistence failed'), { code: 'WRITE_FAILED' }));
    const result = await service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0,
      patch: { model: 'next', permissionMode: 'auto' } });
    expect(result).toMatchObject({ ok: false, errorCode: 'INTERNAL', data: {
      runtime: { status, generation: 7, fields: ['model'] },
      failed: 'permission_mode', original_error: { code: 'WRITE_FAILED', message: 'permission persistence failed' },
    } });
    expect(deps.setSessionRuntime).toHaveBeenCalledOnce();
    expect(deps.setSessionPermissionMode).toHaveBeenCalledOnce();
  });

  it('keeps a supported model and permission change in one successful call', async () => {
    const { deps, service } = setup();
    await expect(service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0,
      patch: { model: 'next', permissionMode: 'auto' } }))
      .resolves.toMatchObject({ ok: true, status: 'applied', generation: 1, permissionMode: 'auto',
        effectiveProfile: { model: 'next' } });
    expect(deps.setSessionRuntime).toHaveBeenCalledOnce();
    expect(deps.setSessionPermissionMode).toHaveBeenCalledOnce();
  });

  it('preserves model-only changes by an admitted caller to itself', async () => {
    const { deps, service } = setup();
    const decision = await admitTaskAction(
      { server: 'cindy_helper', sessionId: 'target', tool: 'set_session_runtime', args: {} },
      { key: 'input', ownerInput: true, delegated: false, assertCurrent: async () => {} },
    );
    if (!decision.ok || !decision.run) throw new Error('missing action scope');
    await expect(decision.run(() => service.setSessionRuntime({ targetSessionId: 'target', patch: { model: 'next' } })))
      .resolves.toMatchObject({ ok: true, generation: 1 });
    expect(deps.setSessionRuntime).toHaveBeenCalledOnce();
    expect(deps.setSessionPermissionMode).not.toHaveBeenCalled();
  });

  it('steers only a live supported turn and never falls back after a terminal race', async () => {
    const { deps, live, service } = setup();
    await expect(
      service.steerSession({
        callerSessionId: 'caller',
        targetSessionId: 'target',
        message: 'urgent',
      }),
    ).resolves.toEqual({ ok: true, queuedMessageId: 'steer-1' });
    expect(deps.assertExternalInputAllowed).toHaveBeenCalledWith('target');
    expect(deps.createQueuedMessage).toHaveBeenCalledWith({
      callerSessionId: 'caller',
      targetSessionId: 'target',
      queuedMessageId: 'steer-1',
      message: 'urgent',
    });
    expect(deps.steerQueuedMessage).toHaveBeenCalledWith(
      'target',
      expect.objectContaining({ clientId: 'steer-1' }),
      { session: live, turnGeneration: 3, beforeMutation: expect.any(Function) },
    );

    await expect(
      setup({ running: false }).service.steerSession({
        callerSessionId: 'caller',
        targetSessionId: 'target',
        message: 'urgent',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NO_ACTIVE_TURN' });
    await expect(
      setup({ steerSupported: false }).service.steerSession({
        callerSessionId: 'caller',
        targetSessionId: 'target',
        message: 'urgent',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });

    const raced = setup({ steerAccepted: false });
    raced.live.isTurnRunning.mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(
      raced.service.steerSession({
        callerSessionId: 'caller',
        targetSessionId: 'target',
        message: 'urgent',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NO_ACTIVE_TURN' });
  });

  it.each(['external-input', 'message-build', 'final-dispatch', 'host-check'] as const)(
    'rejects task action revocation at the %s steer boundary',
    async (boundary) => {
      const { deps, service } = setup();
      let current = true;
      const accepted: string[] = [];
      const decision = await admitTaskAction(
        { server: 'cindy_helper', sessionId: 'caller', tool: 'steer_session', args: {} },
        {
          key: 'input', ownerInput: true, delegated: false,
          assertCurrent: async () => {
            if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
          },
        },
      );
      if (!decision.ok || !decision.run) throw new Error('missing action scope');
      if (boundary === 'external-input') {
        deps.assertExternalInputAllowed.mockImplementationOnce(async () => { current = false; });
      }
      if (boundary === 'message-build') {
        deps.createQueuedMessage.mockImplementationOnce(async () => {
          current = false;
          return item();
        });
      }
      deps.steerQueuedMessage.mockImplementationOnce(async (_id, _item, turn) => {
        if (boundary === 'final-dispatch') current = false;
        await turn.beforeMutation?.();
        accepted.push('sent');
        return true;
      });
      await expect(decision.run(() => service.steerSession({
        callerSessionId: 'caller', targetSessionId: 'target', message: 'urgent',
        ...(boundary === 'host-check' ? { beforeMutation: async () => { current = false; } } : {}),
      }))).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
      expect(accepted).toEqual([]);
    },
  );

  it('passes a stable host steer ID to the coordinator without allocating a replacement', async () => {
    const { deps, service } = setup();
    const params = { callerSessionId: 'caller', targetSessionId: 'target', message: 'urgent', queuedMessageId: 'stable-steer' };
    expect(await service.steerSession(params)).toEqual({ ok: true, queuedMessageId: 'stable-steer' });
    expect(await service.steerSession(params)).toEqual({ ok: true, queuedMessageId: 'stable-steer' });
    expect(deps.createId).not.toHaveBeenCalled();
    expect(deps.createQueuedMessage).toHaveBeenNthCalledWith(1, params);
    expect(deps.createQueuedMessage).toHaveBeenNthCalledWith(2, params);
    expect(deps.steerQueuedMessage).toHaveBeenLastCalledWith('target',
      expect.objectContaining({ clientId: 'stable-steer' }), expect.any(Object));
  });

  it('rejects when the original turn changes while the control message is being built', async () => {
    const generationRace = setup();
    const generationGate = deferred<AgentInputQueuedMessage>();
    generationRace.deps.createQueuedMessage.mockImplementationOnce(() => generationGate.promise);
    const generationResult = generationRace.service.steerSession({
      callerSessionId: 'caller',
      targetSessionId: 'target',
      message: 'urgent',
    });
    while (generationRace.deps.createQueuedMessage.mock.calls.length === 0) {
      await Promise.resolve();
    }
    generationRace.live.getTurnGeneration.mockReturnValue(4);
    generationGate.resolve(item());
    await expect(generationResult).resolves.toMatchObject({
      ok: false,
      errorCode: 'NO_ACTIVE_TURN',
    });
    expect(generationRace.deps.steerQueuedMessage).not.toHaveBeenCalled();

    const replacementRace = setup();
    const replacement = {
      ...replacementRace.live,
      isTurnRunning: vi.fn(() => true),
      getTurnGeneration: vi.fn(() => 3),
    };
    replacementRace.deps.createQueuedMessage.mockImplementationOnce(async () => {
      replacementRace.deps.getLiveSession.mockReturnValue(replacement);
      return item();
    });
    await expect(
      replacementRace.service.steerSession({
        callerSessionId: 'caller',
        targetSessionId: 'target',
        message: 'urgent',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NO_ACTIVE_TURN' });
    expect(replacementRace.deps.steerQueuedMessage).not.toHaveBeenCalled();
  });

  it('merges canonical activity with live stop control without hard-abort semantics', async () => {
    const { live, service } = setup();
    await expect(service.stopSessionTurn({ targetSessionId: 'target' })).resolves.toEqual({
      ok: true,
      status: 'waiting-for-safe-point',
      turnGeneration: 3,
    });
    expect(live.requestGracefulStop).toHaveBeenCalledOnce();
    await expect(service.getSessionRuntime({ targetSessionId: 'target' })).resolves.toEqual({
      ok: true,
      runtime: expect.objectContaining({
        phase: 'running',
        currentActionSummary: '正在思考',
        turnGeneration: 3,
        gracefulStopState: 'none',
      }),
    });

    const offline = setup();
    offline.deps.getLiveSession.mockReturnValue(null);
    offline.deps.getSessionActivitySnapshot.mockResolvedValue({
      sessionId: 'target',
      phase: 'completed',
      recordStatus: 'archived',
      startedAtMs: 1,
      lastActivityAtMs: 2,
      currentActionSummary: '上次运行已正常结束',
      attention: false,
      workflow: null,
      turnGeneration: null,
      gracefulStopState: 'none',
      source: 'persisted',
    });
    await expect(offline.service.stopSessionTurn({ targetSessionId: 'target' })).resolves.toEqual({
      ok: true,
      status: 'no-active-turn',
    });
    await expect(offline.service.getSessionRuntime({ targetSessionId: 'target' })).resolves.toEqual(
      {
        ok: true,
        runtime: expect.objectContaining({
          phase: 'completed',
          recordStatus: 'archived',
          turnGeneration: null,
          gracefulStopState: 'none',
        }),
      },
    );
  });

  it('returns idle from get_session_runtime for a deleted task with a retained error', async () => {
    const sqlite = new Database(':memory:');
    const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
    const { deps } = setup({ live: false });
    const control = createSessionControlService({
      ...deps,
      getSessionActivitySnapshot: readCanonicalSessionActivity,
    });
    const server = createXdtHelperMcpServer({ sessionControl: control },
      { agentKind: 'codex', workingDir: '', sessionId: 'caller' });
    try {
      sqlite.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, status TEXT, title TEXT, active_turn_started_at INTEGER,
          last_turn_ended_at INTEGER, cleared_at INTEGER
        );
        CREATE TABLE messages (
          session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER
        );
        INSERT INTO sessions VALUES ('target', 'deleted', 'Deleted Worker', 100, 200, NULL);
        INSERT INTO messages VALUES ('target', 'error', '{"message":"historical"}', NULL, 200, NULL);
      `);
      setCurrentDbClient(client, 'test-owner');

      const result = await server.hostTools.call('get_session_runtime', { session_id: 'target' });
      const payload = result.content[0];
      expect(JSON.parse(payload.type === 'text' ? payload.text : '{}')).toMatchObject({
        ok: true, record_status: 'deleted', phase: 'idle', active: false, attention: false,
        current_action_summary: null, last_activity_at: new Date(200).toISOString(),
      });
      expect(sqlite.prepare('SELECT role, content FROM messages').get()).toEqual({
        role: 'error', content: '{"message":"historical"}',
      });
    } finally {
      clearCurrentDbClient(client);
      sqlite.close();
      await server.close();
    }
  });

  it('forwards an atomic runtime patch only after the target is known to exist', async () => {
    const { deps, service } = setup();
    await expect(
      service.setSessionRuntime({
        targetSessionId: 'target',
        expectedGeneration: 4,
        patch: { model: 'next', effort: 'high', fastMode: true },
      }),
    ).resolves.toMatchObject({ ok: true, status: 'applied', generation: 1 });
    expect(deps.setSessionRuntime).toHaveBeenCalledWith({
      beforeMutation: expect.any(Function),
      targetSessionId: 'target',
      expectedGeneration: 4,
      patch: { model: 'next', effort: 'high', fastMode: true },
    });

    const missing = setup({ exists: false, live: false });
    await expect(
      missing.service.setSessionRuntime({
        targetSessionId: 'gone',
        expectedGeneration: 0,
        patch: { effort: 'high' },
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(missing.deps.setSessionRuntime).not.toHaveBeenCalled();
  });

  it.each([
    ['a model change', { model: 'gemini-next' }],
    ['a permission-mode change', { permissionMode: 'auto' as const }],
    ['a mixed harness and permission-mode change', { harness: 'claude-code' as const, model: 'claude-opus-5-5', permissionMode: 'auto' as const }],
    ['an explicit built-in harness switch', { harness: 'claude-code' as const, model: 'claude-opus-5-5', agentDeviceId: null }],
    ['a custom route modelGroup switch', { modelGroup: 'route-expert' }],
  ])('allows plugin-engine task runtime updates for %s while keeping builtinSourceOnly blocked', async (_label, patch) => {
    const { deps, service } = setup({ pluginEngine: true });
    await expect(service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0, builtinSourceOnly: true, patch }))
      .resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(deps.setSessionRuntime).not.toHaveBeenCalled();
    expect(deps.setSessionPermissionMode).not.toHaveBeenCalled();

    await expect(service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0, patch }))
      .resolves.toMatchObject({ ok: true, status: 'applied' });
    const { permissionMode, ...runtimePatch } = patch as { permissionMode?: string } & Record<string, unknown>;
    if (Object.keys(runtimePatch).length > 0) {
      expect(deps.setSessionRuntime).toHaveBeenCalledWith(expect.objectContaining({
        targetSessionId: 'target',
        expectedGeneration: 0,
        patch: runtimePatch,
      }));
    }
    if (permissionMode !== undefined) {
      expect(deps.setSessionPermissionMode).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'target',
        mode: permissionMode,
      }));
    }
  });

  it('allows switching a built-in task to harness="acp" unless builtinSourceOnly is set', async () => {
    const { deps, service } = setup({ pluginEngine: false });
    const acpPatch = {
      harness: 'acp' as const,
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
    };
    await expect(service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0, builtinSourceOnly: true, patch: acpPatch }))
      .resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(deps.setSessionRuntime).not.toHaveBeenCalled();

    await expect(service.setSessionRuntime({ targetSessionId: 'target', expectedGeneration: 0, patch: acpPatch }))
      .resolves.toMatchObject({ ok: true, status: 'applied' });
    expect(deps.setSessionRuntime).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'target',
      expectedGeneration: 0,
      patch: acpPatch,
    }));
  });

  it('prefers an in-memory live session when persisted metadata is unavailable', async () => {
    const { deps, live, service } = setup();
    deps.sessionExists.mockRejectedValue(new Error('localDb not ready'));

    await expect(service.stopSessionTurn({ targetSessionId: 'target' })).resolves.toEqual({
      ok: true,
      status: 'waiting-for-safe-point',
      turnGeneration: 3,
    });
    expect(live.requestGracefulStop).toHaveBeenCalledOnce();
    expect(deps.sessionExists).not.toHaveBeenCalled();
  });

  it('preserves metadata read failures when no live session can prove the target exists', async () => {
    const { deps, service } = setup({ live: false });
    const storageError = new Error('storage unavailable');
    deps.sessionExists.mockRejectedValue(storageError);

    await expect(service.stopSessionTurn({ targetSessionId: 'target' })).rejects.toBe(storageError);
  });

  it('returns NOT_FOUND before reading mutable target state', async () => {
    const { deps, service } = setup({ exists: false, live: false });
    await expect(
      service.cancelQueuedMessage({
        callerSessionId: 'caller',
        targetSessionId: 'gone',
        queuedMessageId: 'queued-1',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    await expect(service.stopSessionTurn({ targetSessionId: 'gone' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
    });
    expect(deps.getQueueSnapshot).not.toHaveBeenCalled();
    expect(deps.getLiveSession).toHaveBeenCalled();
  });
});

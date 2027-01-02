import { describe, expect, it, vi } from 'vitest';
import { MODEL_REQUEST_CONTROL, type ModelRequestControl } from '@cindy/maker-core';
import { withRuntimePluginDefaults, type RuntimePluginSettings } from '../../../shared/pluginRuntime.js';
import { createRuntimePluginControl, markRuntimePluginResultLogged } from '../../cindy-brain/runtimeControl.js';
import { registerPiModelRequestContinuation } from '../piContinuationModelRequestControl.js';
import { createTaskRuntimePlugins } from '../runtimePlugins.js';
import { SilentStopAutoResumeGuard } from '../silentStopAutoResume.js';
import { SilentStopTurnLeaseGate } from '../sessionTurnLease.js';
import { handleSilentStopTurnEndWithPorts, type SilentStopTurnEndPorts } from '../silentStopTurnEnd.js';
import { surfaceSilentStopFailureWithPorts } from '../silentStopFailure.js';

function makeSyntheticRequest(model = 'm1') {
  const payload = 'synthetic-readonly-tool-output:'.repeat(60);
  return {
    model,
    messages: [
      { role: 'user', content: 'check synthetic history' },
      { role: 'tool', tool_call_id: 'call_1', content: payload },
      { role: 'tool', tool_call_id: 'call_2', content: payload },
    ],
  };
}

function foldOlderToolMessages(request: Record<string, unknown>, tag: string) {
  const messages = Array.isArray(request.messages) ? (request.messages as Array<Record<string, unknown>>) : [];
  const toolIndexes = messages.flatMap((item, index) => (item.role === 'tool' ? [index] : []));
  const toFold = new Set(toolIndexes.slice(0, Math.max(0, toolIndexes.length - 1)));
  let changed = false;
  const next = messages.map((item, index) => {
    if (!toFold.has(index)) return item;
    const folded = `[${tag}:${String(item.tool_call_id ?? index)}]`;
    if (item.content === folded) return item;
    changed = true;
    return { ...item, content: folded };
  });
  return { changed, request: changed ? { ...request, messages: next } : request };
}

function createContinuationHarness(opts: {
  sessionId?: string;
  explicit?: RuntimePluginSettings['will-model-request'];
  defaultOn?: string[];
  companion?: string[];
  isOrdinary?: boolean;
  includeStartTurn?: boolean;
  sendMode?: 'accepted' | 'rejected' | 'throw';
  failOnSelectCall?: 'allow-logged' | 'throw';
  failOnPayloadCall?: { call: number; kind: 'skip-optimization' | 'allow-logged' | 'transform-rejected' };
} = {}) {
  const sessionId = opts.sessionId ?? 'pi-cont-s1';
  let now = 1_000_000;
  let ownerAlive = true;
  let model = 'm1';
  let providerId: string | null = 'xd';
  let generation = 1;
  let payloadSeq = 0;
  let beginTurnCount = 0;
  let sendMode = opts.sendMode ?? 'accepted';
  const approvals = new Map<string, string | null>([
    ['fold-explicit', 'tok-v1'],
    ['fold-default', 'tok-def-v1'],
    ['fold-companion', 'tok-comp-v1'],
    ['fold-extra', 'tok-extra-v1'],
  ]);
  const taskSettingsMap: Record<string, RuntimePluginSettings | undefined> = {};
  if (opts.explicit?.length) {
    taskSettingsMap[sessionId] = {
      ...(opts.includeStartTurn
        ? { 'will-start-turn': opts.explicit.map((item) => ({ pluginId: item.pluginId, onFailure: 'allow' as const })) }
        : {}),
      'will-model-request': opts.explicit.map((item) => ({ ...item })),
    };
  }
  const defaults = (opts.defaultOn ?? []).map((pluginId) => ({
    pluginId,
    points: ['will-model-request' as const],
  }));
  const companionIds = opts.companion ?? [];
  const readTaskSettings = (sid: string) => taskSettingsMap[sid];
  const readSettings = (sid: string) => withRuntimePluginDefaults(readTaskSettings(sid), defaults);

  const pluginCalls = new Map<string, number>();
  const phaseCalls = new Map<string, number>();
  const baseControl = createRuntimePluginControl({
    readSettings,
    readTaskSettings,
    captureOwner: () => {
      const snap = ownerAlive;
      return () => snap && ownerAlive;
    },
    now: () => now,
    screen: async (point, data, target) => {
      now += 5;
      const phaseKey = 'phase' in data ? `${point}:${data.phase}` : point;
      phaseCalls.set(phaseKey, (phaseCalls.get(phaseKey) ?? 0) + 1);
      if (point === 'will-model-request' && 'phase' in data && data.phase === 'select' && opts.failOnSelectCall) {
        if (opts.failOnSelectCall === 'allow-logged') return markRuntimePluginResultLogged({ action: 'allow' });
        throw new Error('synthetic select failure');
      }
      if (point === 'will-model-request' && 'phase' in data && data.phase === 'payload' && data.request) {
        payloadSeq += 1;
        pluginCalls.set(target.pluginId, (pluginCalls.get(target.pluginId) ?? 0) + 1);
        if (opts.failOnPayloadCall && payloadSeq === opts.failOnPayloadCall.call) {
          if (opts.failOnPayloadCall.kind === 'skip-optimization') {
            return { action: 'skip-optimization', ghostId: target.pluginId, ghostName: target.pluginId, reason: '', failure: true };
          }
          if (opts.failOnPayloadCall.kind === 'allow-logged') {
            return markRuntimePluginResultLogged({ action: 'allow' });
          }
          return { action: 'transform', ghostId: target.pluginId, ghostName: target.pluginId, request: { model: '' } };
        }
        const folded = foldOlderToolMessages(data.request, target.pluginId);
        if (folded.changed) {
          return { action: 'transform', ghostId: target.pluginId, ghostName: target.pluginId, request: folded.request };
        }
      }
      return { action: 'allow' };
    },
  });
  const control = {
    ...baseControl,
    beginTurn: (sid: string) => {
      beginTurnCount += 1;
      return baseControl.beginTurn(sid);
    },
    readApprovalToken: (_point: 'will-model-request', pluginId: string) => approvals.get(pluginId) ?? null,
    isOrdinarySession: async () => opts.isOrdinary ?? true,
  };
  const taskPlugins = createTaskRuntimePlugins({
    control,
    readSettings,
    readTaskSettings,
    hasCompanionPayloadPlugins: () => companionIds.length > 0,
    readCompanionPayloadTargets: async (sid) => (sid === sessionId ? companionIds : []).map((pluginId) => ({
      pluginId,
      onFailure: 'allow' as const,
      payloadScope: {
        grant: `grant-${pluginId}`,
        isConversationCurrent: async () => true,
        isGrantCurrent: () => true,
      },
    })),
    readRoute: async () => ({ agentKind: 'pi', providerId: providerId ?? 'xd', model }),
    routeAvailable: async () => true,
    applyRoute: async () => {},
    requestSupported: () => true,
    changed: vi.fn(),
    diagnose: vi.fn(),
  });

  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const guard = new SilentStopAutoResumeGuard({ isEnabled: () => true, now: () => now, log });
  const gate = new SilentStopTurnLeaseGate();
  const broadcast = vi.fn();
  const createDbMessage = vi.fn<SilentStopTurnEndPorts['createDbMessage']>()
    .mockResolvedValue({} as Awaited<ReturnType<SilentStopTurnEndPorts['createDbMessage']>>);
  const coordinator = {
    hasPendingQueuedWork: vi.fn(() => false),
    noteHostTurnContinuation: vi.fn(),
    noteHostTurnContinuationFailed: vi.fn(),
  };
  const undoMarker = vi.fn();
  const continuationControls: Array<ModelRequestControl | undefined> = [];
  type ContinuationSession = Parameters<typeof handleSilentStopTurnEndWithPorts>[0];
  const sendHostTurnContinuation = vi.fn<ContinuationSession['sendHostTurnContinuation']>(async (_message, sendOpts) => {
    generation += 1;
    sendOpts?.onTurnReserved?.(generation);
    await sendOpts?.afterTurnReserved?.();
    continuationControls.push(sendOpts?.[MODEL_REQUEST_CONTROL]);
    if (sendMode === 'rejected') return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    await sendOpts?.onAccepted?.();
    if (sendMode === 'throw') throw new Error('synthetic continuation failure');
    return { accepted: true };
  });
  const session = {
    id: sessionId,
    instanceId: `inst-${sessionId}`,
    agentKind: 'pi',
    remoteHostId: null,
    agentDeviceId: null,
    get model() { return model; },
    getProviderId: () => providerId,
    getTurnGeneration: () => generation,
    sendHostTurnContinuation,
  } as unknown as ContinuationSession;
  const settle = vi.fn<SilentStopTurnEndPorts['settleSilentStopDone']>(async (_sid, _outcome, leaseId) => {
    gate.settle(sessionId, leaseId);
  });
  const ports: SilentStopTurnEndPorts = {
    silentStopTurnLeaseGate: gate,
    agentInputCoordinatorHolder: coordinator,
    silentStopAutoResumeGuard: guard,
    sessionListActivityTracker: { captureContinuation: () => vi.fn() },
    productTurnWallClockTracker: { preserveForContinuation: vi.fn() },
    advanceRuntimeRecoveryNotice: vi.fn(),
    createDbMessage,
    settleSilentStopDone: settle,
    surfaceSilentStopExhaustedBanner: (id, cause) => surfaceSilentStopFailureWithPorts(id, cause, {
      createDbMessage,
      broadcast,
      log,
    }),
    log,
  };
  let leaseSeq = 0;

  async function startAppTurn(register = true) {
    now += 10_000;
    guard.noteUserSend(sessionId);
    const prepared = await taskPlugins.prepare(sessionId, 'user prompt');
    const ctrl = prepared?.[MODEL_REQUEST_CONTROL];
    generation += 1;
    const binding = register ? registerPiModelRequestContinuation(session, generation, ctrl) : undefined;
    guard.noteTurnStarted(sessionId);
    return { control: ctrl, binding };
  }

  async function triggerSilentStopContinuation(withMarker = false) {
    now += 10_000;
    const leaseId = `lease-${++leaseSeq}`;
    gate.schedule(sessionId, {}, leaseId);
    await handleSilentStopTurnEndWithPorts(
      session,
      now,
      leaseId,
      undefined,
      ports,
      withMarker ? async () => undoMarker : undefined,
    );
    guard.noteTurnStarted(sessionId);
    return continuationControls.at(-1);
  }

  async function invokeSelect(ctrl: ModelRequestControl | undefined, override?: { model?: string; providerId?: string }) {
    if (!ctrl) return {};
    return ctrl({
      phase: 'select',
      providerId: override?.providerId ?? providerId ?? 'xd',
      model: override?.model ?? model,
    });
  }

  async function invokePayload(ctrl: ModelRequestControl | undefined, override?: { model?: string; providerId?: string }) {
    const raw = makeSyntheticRequest(override?.model ?? model);
    const rawBytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
    if (!ctrl) return { rawBytes, finalBytes: rawBytes, folded: false };
    const result = await ctrl({
      phase: 'payload',
      providerId: override?.providerId ?? providerId ?? 'xd',
      model: override?.model ?? model,
      request: raw,
    });
    const finalReq = result.request ?? raw;
    const finalBytes = Buffer.byteLength(JSON.stringify(finalReq), 'utf8');
    return { rawBytes, finalBytes, folded: finalBytes < rawBytes, result };
  }

  return {
    session,
    log,
    broadcast,
    settle,
    undoMarker,
    coordinator,
    startAppTurn,
    triggerSilentStopContinuation,
    invokeSelect,
    invokePayload,
    getBeginTurnCount: () => beginTurnCount,
    getPluginCalls: (id: string) => pluginCalls.get(id) ?? 0,
    getPhaseCalls: (key: string) => phaseCalls.get(key) ?? 0,
    advanceGenerationWithoutBinding: () => { generation += 1; },
    setModel: (next: string) => { model = next; },
    setProviderId: (next: string | null) => { providerId = next; },
    setExplicit: (next: RuntimePluginSettings['will-model-request'] | undefined) => {
      if (next) taskSettingsMap[sessionId] = { 'will-model-request': next };
      else delete taskSettingsMap[sessionId];
    },
    setApprovalToken: (pluginId: string, token: string | null) => { approvals.set(pluginId, token); },
    setOwnerAlive: (alive: boolean) => { ownerAlive = alive; },
    setSendMode: (next: 'accepted' | 'rejected' | 'throw') => { sendMode = next; },
  };
}

describe('Pi silent-stop continuation model request control', () => {
  it('keeps existing behavior unchanged when no continuation control is registered', async () => {
    const h = createContinuationHarness({ sessionId: 'plain-unregistered' });
    await h.startAppTurn(false);
    const attached = await h.triggerSilentStopContinuation();
    expect(attached).toBeUndefined();
    expect(h.getPluginCalls('fold-explicit')).toBe(0);
  });

  it('preserves explicit folding across two consecutive continuations without duplicate callbacks, select calls, or budget reset', async () => {
    const h = createContinuationHarness({
      sessionId: 'ordinary-consecutive',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
      includeStartTurn: true,
    });
    const turn1 = await h.startAppTurn();
    const t1 = await h.invokePayload(turn1.control);
    expect(t1.folded).toBe(true);
    expect(h.getPluginCalls('fold-explicit')).toBe(1);
    const beginTurnAfterTurn1 = h.getBeginTurnCount();
    const startTurnAfterTurn1 = h.getPhaseCalls('will-start-turn');

    const cont1 = await h.triggerSilentStopContinuation();
    expect(cont1).toBeTypeOf('function');
    expect(await cont1!({ phase: 'select', providerId: 'xd', model: 'm1' })).toEqual({});
    expect(h.getPhaseCalls('will-model-request:select')).toBe(0);
    const c1r1 = await h.invokePayload(cont1);
    const c1r2 = await h.invokePayload(cont1);
    expect(c1r1.folded).toBe(true);
    expect(c1r2.folded).toBe(true);
    expect(h.getPluginCalls('fold-explicit')).toBe(3);
    expect(h.getBeginTurnCount()).toBe(beginTurnAfterTurn1);
    expect(h.getPhaseCalls('will-start-turn')).toBe(startTurnAfterTurn1);

    const cont2 = await h.triggerSilentStopContinuation();
    expect(cont2).toBeTypeOf('function');
    const c2 = await h.invokePayload(cont2);
    expect(c2.folded).toBe(true);
    expect(h.getPluginCalls('fold-explicit')).toBe(4);
    expect(h.getBeginTurnCount()).toBe(beginTurnAfterTurn1);
  });

  it('rolls back continuation control and completes undoMarker, warn, exhausted banner, and settle when sendHostTurnContinuation throws', async () => {
    const h = createContinuationHarness({
      sessionId: 'throw-rollback',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
      sendMode: 'throw',
    });
    await h.startAppTurn();
    await h.triggerSilentStopContinuation(true);

    expect(h.undoMarker).toHaveBeenCalledOnce();
    expect(h.log.warn).toHaveBeenCalledWith(
      'silent-stop auto-resume send failed',
      expect.objectContaining({ sessionId: 'throw-rollback', error: 'synthetic continuation failure' }),
    );
    expect(h.broadcast).toHaveBeenCalledOnce();
    expect(h.broadcast.mock.calls[0]?.[0]).toMatchObject({
      reason: 'silent-stop-exhausted',
      silentStopFailureCause: 'dispatch-error',
    });
    expect(h.settle).toHaveBeenCalledOnce();

    h.setSendMode('accepted');
    const afterThrow = await h.triggerSilentStopContinuation();
    expect(afterThrow).toBeUndefined();
  });

  it('stops carryover on generation mismatch, model/provider switch, selection change, disabled/expired approval, owner change, or Turn 1 rollback', async () => {
    const hGen = createContinuationHarness({
      sessionId: 'ce-gen',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
    });
    await hGen.startAppTurn();
    hGen.advanceGenerationWithoutBinding();
    expect(await hGen.triggerSilentStopContinuation()).toBeUndefined();

    const hModel = createContinuationHarness({
      sessionId: 'ce-model',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
    });
    await hModel.startAppTurn();
    hModel.setModel('m2');
    expect(await hModel.triggerSilentStopContinuation()).toBeUndefined();

    const hSelection = createContinuationHarness({
      sessionId: 'ce-selection',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
    });
    await hSelection.startAppTurn();
    hSelection.setExplicit([
      { pluginId: 'fold-explicit', onFailure: 'skip-optimization' },
      { pluginId: 'fold-extra', onFailure: 'skip-optimization' },
    ]);
    expect(await hSelection.triggerSilentStopContinuation()).toBeUndefined();

    const hDisabled = createContinuationHarness({
      sessionId: 'ce-disabled',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
    });
    await hDisabled.startAppTurn();
    hDisabled.setApprovalToken('fold-explicit', null);
    expect(await hDisabled.triggerSilentStopContinuation()).toBeUndefined();

    const hRotated = createContinuationHarness({
      sessionId: 'ce-rotated',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
    });
    await hRotated.startAppTurn();
    hRotated.setApprovalToken('fold-explicit', 'tok-v2');
    expect(await hRotated.triggerSilentStopContinuation()).toBeUndefined();

    const hOwner = createContinuationHarness({
      sessionId: 'ce-owner',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
    });
    await hOwner.startAppTurn();
    hOwner.setOwnerAlive(false);
    expect(await hOwner.triggerSilentStopContinuation()).toBeUndefined();

    const hRollback = createContinuationHarness({
      sessionId: 'ce-rollback',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
    });
    const turn1 = await hRollback.startAppTurn();
    turn1.binding?.rollback();
    expect(await hRollback.triggerSilentStopContinuation()).toBeUndefined();
  });

  it('stops carryover after Turn 1 failure or mid-continuation failure across skip-optimization, allow, and transform-rejected', async () => {
    for (const kind of ['skip-optimization', 'allow-logged', 'transform-rejected'] as const) {
      const onFailure = kind === 'allow-logged' ? 'allow' : 'skip-optimization';
      const h = createContinuationHarness({
        sessionId: `fail-t1-${kind}`,
        explicit: [{ pluginId: 'fold-explicit', onFailure }],
        failOnPayloadCall: { call: 1, kind },
      });
      const turn1 = await h.startAppTurn();
      const t1 = await h.invokePayload(turn1.control);
      expect(t1.folded).toBe(false);
      expect(await h.triggerSilentStopContinuation()).toBeUndefined();
      expect(h.getPluginCalls('fold-explicit')).toBe(1);
    }

    const hMid = createContinuationHarness({
      sessionId: 'fail-mid-cont',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
      failOnPayloadCall: { call: 2, kind: 'skip-optimization' },
    });
    const turn1 = await hMid.startAppTurn();
    expect((await hMid.invokePayload(turn1.control)).folded).toBe(true);
    const cont1 = await hMid.triggerSilentStopContinuation();
    expect(cont1).toBeTypeOf('function');
    expect((await hMid.invokePayload(cont1)).folded).toBe(false);
    expect((await hMid.invokePayload(cont1)).folded).toBe(false);
    expect(hMid.getPluginCalls('fold-explicit')).toBe(2);
    expect(await hMid.triggerSilentStopContinuation()).toBeUndefined();
  });

  it('excludes defaultOn plugins and companion sessions from silent-stop continuation', async () => {
    const hDefOnly = createContinuationHarness({
      sessionId: 'scope-def-only',
      defaultOn: ['fold-default'],
    });
    await hDefOnly.startAppTurn();
    expect(await hDefOnly.triggerSilentStopContinuation()).toBeUndefined();
    expect(hDefOnly.getPluginCalls('fold-default')).toBe(0);

    const hMixed = createContinuationHarness({
      sessionId: 'scope-mixed',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
      defaultOn: ['fold-default'],
    });
    const turn1 = await hMixed.startAppTurn();
    await hMixed.invokePayload(turn1.control);
    expect(hMixed.getPluginCalls('fold-explicit')).toBe(1);
    expect(hMixed.getPluginCalls('fold-default')).toBe(1);
    const cont1 = await hMixed.triggerSilentStopContinuation();
    const c1 = await hMixed.invokePayload(cont1);
    expect(c1.folded).toBe(true);
    expect(hMixed.getPluginCalls('fold-explicit')).toBe(2);
    expect(hMixed.getPluginCalls('fold-default')).toBe(1);

    const hComp = createContinuationHarness({
      sessionId: 'scope-companion',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
      companion: ['fold-companion'],
      isOrdinary: false,
    });
    await hComp.startAppTurn();
    expect(await hComp.triggerSilentStopContinuation()).toBeUndefined();
    expect(hComp.getPluginCalls('fold-companion')).toBe(0);
  });

  it('keeps folding when Pi canonicalizes a native model alias and still stops when the model actually switches', async () => {
    const h = createContinuationHarness({
      sessionId: 'native-model-alias',
      explicit: [{ pluginId: 'fold-explicit', onFailure: 'skip-optimization' }],
    });
    h.setModel('grok-4.6');
    h.setProviderId('xai');
    const turn1 = await h.startAppTurn();
    await h.invokeSelect(turn1.control, { model: 'xai/grok-4.6', providerId: 'xai' });
    const t1 = await h.invokePayload(turn1.control, { model: 'xai/grok-4.6', providerId: 'xai' });
    expect(t1.folded).toBe(true);
    expect(h.getPluginCalls('fold-explicit')).toBe(1);

    const cont1 = await h.triggerSilentStopContinuation();
    expect(cont1).toBeTypeOf('function');
    const c1 = await h.invokePayload(cont1, { model: 'xai/grok-4.6', providerId: 'xai' });
    expect(c1.folded).toBe(true);
    expect(h.getPluginCalls('fold-explicit')).toBe(2);

    const switchedPayload = await h.invokePayload(cont1, { model: 'xai/grok-4.7', providerId: 'xai' });
    expect(switchedPayload.folded).toBe(false);
    expect(h.getPluginCalls('fold-explicit')).toBe(2);

    h.setModel('grok-4.7');
    expect(await h.triggerSilentStopContinuation()).toBeUndefined();
  });

  it('stops carryover after fail-open select errors under onFailure allow even when payload succeeds', async () => {
    for (const mode of ['allow-logged', 'throw'] as const) {
      const h = createContinuationHarness({
        sessionId: `fail-select-${mode}`,
        explicit: [{ pluginId: 'fold-explicit', onFailure: 'allow' }],
        failOnSelectCall: mode,
      });
      const turn1 = await h.startAppTurn();
      expect(await h.invokeSelect(turn1.control)).toEqual({});
      const t1 = await h.invokePayload(turn1.control);
      expect(t1.folded).toBe(true);
      expect(h.getPluginCalls('fold-explicit')).toBe(1);
      expect(await h.triggerSilentStopContinuation()).toBeUndefined();
    }
  });
});

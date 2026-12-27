import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROMPT_CACHE_TTL_MS,
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import {
  clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot,
  recordSessionRuntimeRouteChange,
} from '../../maker-ipc/sessionRuntimeControl.js';
import { describeModelGroupTurnSwitchCause, runModelGroupBeforeSend, type RunModelGroupBeforeSendPorts } from '../applyTurnRouting.js';
import type { ModelGroupCandidateFacts } from '../pick.js';
import {
  bindModelGroupSession,
  linkModelGroupManualChoice,
  readModelGroupBindingForDispatch,
  readModelGroupSessionBinding,
} from '../sessionBindings.js';
import type { ModelGroupSourceStatusQuery } from '../sourceStatus.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';

const owner = vi.hoisted(() => ({ file: '' }));
vi.mock(import('../../ownerContext.js'), async (importOriginal) => ({
  ...await importOriginal(),
  activeDataOwnerId: () => 'preflight-failback-owner',
  isOwnerBoundaryPending: () => false,
  ownerScopedPath: () => owner.file,
}));

const PRIMARY: ModelGroupCandidate = { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.3-astra', effort: 'medium' };
const BACKUP: ModelGroupCandidate = { agentKind: 'acp', providerId: 'acp-plugin:agy:agy', model: 'gemini-4-neon', effort: 'medium' };
const TERTIARY: ModelGroupCandidate = { agentKind: 'pi', providerId: 'relay', model: 'fallback-model' };
const PRIMARY_KEY = modelGroupCandidateKey(PRIMARY);
const BACKUP_KEY = modelGroupCandidateKey(BACKUP);
const SELECTION = { type: 'route' as const, id: 'review-route' };
const T0 = 1_800_000_000_000;
const TTL = DEFAULT_PROMPT_CACHE_TTL_MS;

function makeOrderRoute(overrides: Partial<ModelGroupRoute> = {}): ModelGroupRoute {
  return {
    id: SELECTION.id,
    name: 'A/独立审查',
    strategy: 'order',
    candidates: [PRIMARY, BACKUP],
    ...overrides,
  };
}

function makeFact(
  overrides: Partial<ModelGroupCandidateFacts> & Pick<ModelGroupCandidateFacts, 'modelName' | 'sourceName'>,
): ModelGroupCandidateFacts {
  return {
    available: true,
    windows: [],
    contextWindow: 200_000,
    acceptsImage: true,
    ...overrides,
  };
}

function makePorts(params: {
  sessionId: string;
  row: {
    source?: string;
    agentKind: string;
    providerId: string;
    model: string;
    agentDeviceId?: string | null;
    effort?: string | null;
    fastMode?: boolean | 'ultrafast';
    sdkSessionId?: string | null;
    lastTurnEndedAt?: number | null;
    contextTokens?: number | null;
  };
  config: () => ModelGroupsConfig;
  facts: () => ModelGroupCandidateFacts[];
  now: () => number;
  readTaskAccount?: (sessionId: string, providerId: string, nativeSessionId?: string | null) => string | undefined;
  sourceStatus?: ModelGroupSourceStatusQuery;
}) {
  const writeSwitchNote = vi.fn(async () => {});
  const performCrossSwitch = vi.fn<RunModelGroupBeforeSendPorts['performCrossSwitch']>(async (input) => {
    const from = {
      agentKind: (params.row.agentKind === 'cc' ? 'claude-code' : params.row.agentKind) as 'claude-code' | 'codex' | 'pi' | 'acp',
      providerId: params.row.providerId,
      model: params.row.model,
      agentDeviceId: params.row.agentDeviceId ?? null,
    };
    const to = {
      agentKind: input.targetAgentKind,
      providerId: input.providerId,
      model: input.model,
      agentDeviceId: input.agentDeviceId,
    };
    recordSessionRuntimeRouteChange(input.sessionId, {
      ...input.routeChangeAttribution,
      from,
      to,
    });
    params.row.agentKind = input.targetAgentKind === 'claude-code' ? 'cc' : input.targetAgentKind;
    params.row.providerId = input.providerId;
    params.row.model = input.model;
    params.row.agentDeviceId = input.agentDeviceId;
    input.commitLocalRoute?.();
    return { switched: true };
  });
  const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async (input) => {
    const from = {
      agentKind: (params.row.agentKind === 'cc' ? 'claude-code' : params.row.agentKind) as 'claude-code' | 'codex' | 'pi' | 'acp',
      providerId: params.row.providerId,
      model: params.row.model,
      agentDeviceId: params.row.agentDeviceId ?? null,
    };
    recordSessionRuntimeRouteChange(input.sessionId, {
      ...input.routeChangeAttribution,
      from,
      to: { ...from, providerId: input.providerId, model: input.model },
    });
    params.row.providerId = input.providerId;
    params.row.model = input.model;
    return { effectiveModelId: input.model, effectiveProviderId: input.providerId };
  });
  const ports: RunModelGroupBeforeSendPorts = {
    readSession: async () => ({
      source: 'bot',
      agentDeviceId: null,
      effort: 'medium',
      fastMode: false,
      ...params.row,
    }),
    evaluateTurnRouting: (sid, current, turn) => evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch,
      readTaskAccount: params.readTaskAccount,
      sourceStatus: params.sourceStatus,
      config: params.config,
      candidateFacts: async () => params.facts(),
      now: params.now,
    }, sid, current, turn),
    applySameEngineRoute,
    performCrossSwitch,
    writeSwitchNote,
    describeCause: (cause, detail) => describeModelGroupTurnSwitchCause((key) => key, cause, detail),
    commitRoutePick: () => {},
  };
  return { ports, performCrossSwitch, applySameEngineRoute, writeSwitchNote };
}

describe('model-group preflight-unavailable automatic failback', () => {
  let dir: string;
  const sessionIds = ['sess-anchor', 'sess-chain', 'sess-flap', 'sess-recover', 'sess-manual', 'sess-contracts'];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-failback-'));
    owner.file = path.join(dir, 'bindings.json');
  });

  afterEach(() => {
    for (const id of sessionIds) clearSessionRuntimeControlState(id);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('preserves the original preferred anchor across preflight downgrade, cold restart, and chained failover', async () => {
    const sid = 'sess-anchor';
    let now = T0;
    const row = {
      source: 'bot',
      agentKind: PRIMARY.agentKind,
      providerId: PRIMARY.providerId,
      model: PRIMARY.model,
      agentDeviceId: null as string | null,
      lastTurnEndedAt: T0 - 60_000,
      contextTokens: 10_000,
    };
    const config: ModelGroupsConfig = { routes: [makeOrderRoute()] };
    bindModelGroupSession(sid, SELECTION, PRIMARY_KEY, T0 - 120_000);

    const { ports, performCrossSwitch } = makePorts({
      sessionId: sid,
      row,
      config: () => config,
      facts: () => [
        makeFact({ modelName: 'GPT-6.3 Astra', sourceName: 'OpenAI', available: false }),
        makeFact({ modelName: 'Gemini 4 Neon', sourceName: 'AGY', available: true }),
      ],
      now: () => now,
    });

    const downgrade = await runModelGroupBeforeSend(ports, sid);
    expect(downgrade.switched).toBe(true);
    expect(downgrade.decision?.cause).toBe('preflight-unavailable');
    expect(performCrossSwitch).toHaveBeenCalledTimes(1);
    expect(getSessionRuntimeControlSnapshot(sid).lastRouteChange).toMatchObject({
      by: 'model-group',
      reason: 'preflight-unavailable',
      to: { agentKind: 'acp', providerId: BACKUP.providerId, model: BACKUP.model },
    });
    expect(readModelGroupSessionBinding(sid)).toMatchObject({
      pickedKey: BACKUP_KEY,
      preflightFallback: { originKey: PRIMARY_KEY, at: T0, cause: 'preflight-unavailable' },
    });

    // reset-modules: model a cold start without the in-memory dispatch binding index.
    vi.resetModules();
    const reloaded = await import('../sessionBindings.js');
    expect(await reloaded.readModelGroupBindingForDispatch(sid)).toMatchObject({
      pickedKey: BACKUP_KEY,
      preflightFallback: { originKey: PRIMARY_KEY, at: T0, cause: 'preflight-unavailable' },
    });

    const chainId = 'sess-chain';
    now = T0 + 10_000;
    const chainRow = {
      source: 'bot',
      agentKind: BACKUP.agentKind,
      providerId: BACKUP.providerId,
      model: BACKUP.model,
      agentDeviceId: null as string | null,
      lastTurnEndedAt: now - 60_000,
      contextTokens: 10_000,
    };
    const chainConfig: ModelGroupsConfig = { routes: [makeOrderRoute({ candidates: [PRIMARY, BACKUP, TERTIARY] })] };
    bindModelGroupSession(chainId, SELECTION, BACKUP_KEY, T0, {
      preflightFallback: { originKey: PRIMARY_KEY, at: T0, cause: 'preflight-unavailable' },
    });
    const chain = makePorts({
      sessionId: chainId,
      row: chainRow,
      config: () => chainConfig,
      facts: () => [
        makeFact({ modelName: 'GPT-6.3 Astra', sourceName: 'OpenAI', available: false }),
        makeFact({ modelName: 'Gemini 4 Neon', sourceName: 'AGY', available: false }),
        makeFact({ modelName: 'Fallback', sourceName: 'Relay', available: true }),
      ],
      now: () => now,
    });
    const second = await runModelGroupBeforeSend(chain.ports, chainId);
    expect(second.switched).toBe(true);
    expect(readModelGroupSessionBinding(chainId)).toMatchObject({
      pickedKey: modelGroupCandidateKey(TERTIARY),
      preflightFallback: { originKey: PRIMARY_KEY, at: now, cause: 'preflight-unavailable' },
    });
  });

  it('does not flap back while preferred is still unavailable, cooling, limited, disabled, or cache is warm', async () => {
    const sid = 'sess-flap';
    let now = T0;
    const row = {
      source: 'bot',
      agentKind: BACKUP.agentKind,
      providerId: BACKUP.providerId,
      model: BACKUP.model,
      agentDeviceId: null as string | null,
      lastTurnEndedAt: T0 - TTL - 10_000,
      contextTokens: 10_000,
    };
    const config: ModelGroupsConfig = { routes: [makeOrderRoute()] };
    bindModelGroupSession(sid, SELECTION, BACKUP_KEY, T0 - TTL - 10_000, {
      preflightFallback: { originKey: PRIMARY_KEY, at: T0 - TTL - 10_000, cause: 'preflight-unavailable' },
    });

    const evalWith = (primaryFact: ModelGroupCandidateFacts, overrides?: { now?: number; lastTurnEndedAt?: number; disabled?: boolean; hasImages?: boolean }) =>
      evaluateModelGroupBeforeSend({
        readBinding: readModelGroupBindingForDispatch,
        sourceStatus: overrides?.disabled
          ? ((c) => (c.providerId === PRIMARY.providerId
            ? { kind: 'disabled', reason: 'suspended', sourceName: 'OpenAI' }
            : { kind: 'normal' }))
          : undefined,
        config: () => config,
        candidateFacts: async () => [
          primaryFact,
          makeFact({ modelName: 'Gemini 4 Neon', sourceName: 'AGY', available: true }),
        ],
        now: () => overrides?.now ?? now,
      }, sid, {
        ...row,
        lastTurnEndedAt: overrides?.lastTurnEndedAt ?? row.lastTurnEndedAt,
      }, { hasImages: overrides?.hasImages });

    expect(await evalWith(makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: false })))
      .toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await evalWith(makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: true, coolingUntilMs: now + 60_000 })))
      .toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await evalWith(makeFact({
      modelName: 'GPT', sourceName: 'OpenAI', available: true,
      windows: [{ usedPercent: 100, resetAtMs: now + 600_000, windowMs: 3_600_000 }],
    }))).toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await evalWith(makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: true }), { disabled: true }))
      .toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(await evalWith(makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: true }), { lastTurnEndedAt: now - 60_000 }))
      .toEqual({ action: 'keep', reason: 'cache-warm' });
    bindModelGroupSession(sid, SELECTION, BACKUP_KEY, T0 - 60_000, {
      preflightFallback: { originKey: PRIMARY_KEY, at: T0 - 60_000, cause: 'preflight-unavailable' },
    });
    expect(await evalWith(makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: true })))
      .toEqual({ action: 'keep', reason: 'cache-warm' });
    bindModelGroupSession(sid, SELECTION, BACKUP_KEY, T0 - TTL - 10_000, {
      preflightFallback: { originKey: PRIMARY_KEY, at: T0 - TTL - 10_000, cause: 'preflight-unavailable' },
    });
    expect(await evalWith(makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: true, acceptsImage: false }), { hasImages: true }))
      .toEqual({ action: 'keep', reason: 'cache-warm' });
    expect(readModelGroupSessionBinding(sid)?.preflightFallback?.originKey).toBe(PRIMARY_KEY);
  });

  it('fails back automatically with clear attribution once primary recovers and cooldown/cache expire', async () => {
    const sid = 'sess-recover';
    const downgradedAt = T0;
    let now = downgradedAt + TTL + 1_000;
    const row = {
      source: 'bot',
      agentKind: BACKUP.agentKind,
      providerId: BACKUP.providerId,
      model: BACKUP.model,
      agentDeviceId: null as string | null,
      lastTurnEndedAt: downgradedAt,
      contextTokens: 20_000,
    };
    const config: ModelGroupsConfig = { routes: [makeOrderRoute()] };
    bindModelGroupSession(sid, SELECTION, BACKUP_KEY, downgradedAt, {
      preflightFallback: { originKey: PRIMARY_KEY, at: downgradedAt, cause: 'preflight-unavailable' },
    });

    const { ports, performCrossSwitch, writeSwitchNote } = makePorts({
      sessionId: sid,
      row,
      config: () => config,
      facts: () => [
        makeFact({
          modelName: 'GPT-6.3 Astra',
          sourceName: 'OpenAI',
          available: true,
          windows: [{ usedPercent: 8, resetAtMs: now + 86_400_000, windowMs: 604_800_000 }],
        }),
        makeFact({ modelName: 'Gemini 4 Neon', sourceName: 'AGY', available: true }),
      ],
      now: () => now,
    });

    const failback = await runModelGroupBeforeSend(ports, sid);
    expect(failback.switched).toBe(true);
    expect(failback.decision).toMatchObject({
      action: 'switch',
      cause: 'preflight-failback',
      crossEngine: true,
      target: { agentKind: 'codex', providerId: PRIMARY.providerId, model: PRIMARY.model },
    });
    expect(performCrossSwitch).toHaveBeenCalledTimes(1);
    expect(getSessionRuntimeControlSnapshot(sid).lastRouteChange).toMatchObject({
      by: 'model-group',
      reason: 'preflight-failback',
      from: { agentKind: 'acp', providerId: BACKUP.providerId, model: BACKUP.model },
      to: { agentKind: 'codex', providerId: PRIMARY.providerId, model: PRIMARY.model },
    });
    expect(writeSwitchNote).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sid)?.pickedKey).toBe(PRIMARY_KEY);
    expect(readModelGroupSessionBinding(sid)?.preflightFallback).toBeUndefined();

    now += TTL + 1_000;
    const steady = await runModelGroupBeforeSend(ports, sid);
    expect(steady).toEqual({ switched: false });
    expect(performCrossSwitch).toHaveBeenCalledTimes(1);
  });

  it('never auto-fails back when autoSwitch is false, user pinned/switched away, or route strategy is not order', async () => {
    const sid = 'sess-manual';
    const now = T0 + TTL + 10_000;
    const row = {
      source: 'bot',
      agentKind: BACKUP.agentKind,
      providerId: BACKUP.providerId,
      model: BACKUP.model,
      agentDeviceId: null as string | null,
      lastTurnEndedAt: T0,
      contextTokens: 10_000,
    };
    const evalConfig = (route: ModelGroupRoute) => evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch,
      config: () => ({ routes: [route] }),
      candidateFacts: async () => [
        makeFact({ modelName: 'GPT-6.3 Astra', sourceName: 'OpenAI', available: true }),
        makeFact({ modelName: 'Gemini 4 Neon', sourceName: 'AGY', available: true }),
      ],
      now: () => now,
    }, sid, row);

    bindModelGroupSession(sid, SELECTION, BACKUP_KEY, T0, {
      preflightFallback: { originKey: PRIMARY_KEY, at: T0, cause: 'preflight-unavailable' },
    });
    expect(await evalConfig(makeOrderRoute({ autoSwitch: false }))).toEqual({ action: 'keep', reason: 'cache-warm' });

    expect(await evalConfig(makeOrderRoute({ strategy: 'expiring' }))).toEqual({ action: 'keep', reason: 'cache-warm' });

    expect(await evalConfig(makeOrderRoute({ candidates: [BACKUP, PRIMARY] }))).toEqual({ action: 'keep', reason: 'cache-warm' });

    expect(linkModelGroupManualChoice(sid, BACKUP_KEY, 'manual-rev-1')).toBe(true);
    expect(readModelGroupSessionBinding(sid)?.preflightFallback).toBeUndefined();
    expect(await evalConfig(makeOrderRoute())).toEqual({ action: 'keep', reason: 'cache-warm' });

    bindModelGroupSession(sid, SELECTION, BACKUP_KEY, T0, {
      preflightFallback: { originKey: PRIMARY_KEY, at: T0, cause: 'preflight-unavailable' },
    });
    bindModelGroupSession(sid, SELECTION, BACKUP_KEY, T0 + 1_000);
    expect(readModelGroupSessionBinding(sid)?.preflightFallback).toBeUndefined();
    expect(await evalConfig(makeOrderRoute())).toEqual({ action: 'keep', reason: 'cache-warm' });
  });

  it('preserves #18143 closed-source wait, #19989 ACP account mismatch, and #21972 same-turn retry guards', async () => {
    const sid = 'sess-contracts';
    const now = T0 + TTL + 10_000;
    const config: ModelGroupsConfig = { routes: [makeOrderRoute()] };
    bindModelGroupSession(sid, SELECTION, BACKUP_KEY, T0, {
      preflightFallback: { originKey: PRIMARY_KEY, at: T0, cause: 'preflight-unavailable' },
    });

    const autoResumeDecision = await evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch,
      config: () => config,
      candidateFacts: async () => [
        makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: true }),
        makeFact({ modelName: 'Gemini', sourceName: 'AGY', available: true }),
      ],
      now: () => now,
    }, sid, {
      source: 'bot',
      agentKind: BACKUP.agentKind,
      providerId: BACKUP.providerId,
      model: BACKUP.model,
      lastTurnEndedAt: T0,
    }, { autoResume: true });
    expect(autoResumeDecision).toEqual({ action: 'keep', reason: 'cache-warm' });

    const excludedDecision = await evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch,
      config: () => config,
      candidateFacts: async () => [
        makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: true }),
        makeFact({ modelName: 'Gemini', sourceName: 'AGY', available: true }),
      ],
      now: () => now,
    }, sid, {
      source: 'bot',
      agentKind: BACKUP.agentKind,
      providerId: BACKUP.providerId,
      model: BACKUP.model,
      lastTurnEndedAt: T0,
    }, { excludedCandidateKeys: new Set([PRIMARY_KEY]) });
    expect(excludedDecision).toEqual({ action: 'keep', reason: 'cache-warm' });

    const closedA: ModelGroupCandidate = { agentKind: 'codex', providerId: 'a', model: 'm', off: true };
    const openB: ModelGroupCandidate = { agentKind: 'codex', providerId: 'b', model: 'm' };
    bindModelGroupSession(sid, SELECTION, modelGroupCandidateKey(closedA), T0);
    const closedDecision = await evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch,
      config: () => ({ routes: [{ id: SELECTION.id, name: 'Weighted', strategy: 'weighted', candidates: [closedA, openB] }] }),
      candidateFacts: async () => [
        makeFact({ modelName: 'M', sourceName: 'A', available: true }),
        makeFact({ modelName: 'M', sourceName: 'B', available: true }),
      ],
      now: () => now,
    }, sid, {
      source: 'desktop',
      agentKind: 'codex',
      providerId: 'a',
      model: 'm',
      lastTurnEndedAt: T0,
    });
    expect(closedDecision).toEqual({ action: 'keep', reason: 'current-optimal' });

    const acpPrimary: ModelGroupCandidate = { ...BACKUP, accountId: 'acct-1' };
    bindModelGroupSession(sid, SELECTION, modelGroupCandidateKey(acpPrimary), T0, {
      preflightFallback: { originKey: PRIMARY_KEY, at: T0, cause: 'preflight-unavailable' },
    });
    const mismatchDecision = await evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch,
      readTaskAccount: () => 'acct-2',
      config: () => ({ routes: [makeOrderRoute({ candidates: [PRIMARY, acpPrimary] })] }),
      candidateFacts: async () => [
        makeFact({ modelName: 'GPT', sourceName: 'OpenAI', available: true }),
        makeFact({ modelName: 'Gemini', sourceName: 'AGY', available: true }),
      ],
      now: () => now,
    }, sid, {
      source: 'desktop',
      agentKind: 'acp',
      providerId: acpPrimary.providerId,
      model: acpPrimary.model,
      sdkSessionId: 'native-acp-session',
      lastTurnEndedAt: T0,
    });
    expect(mismatchDecision).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      crossAccount: true,
      target: {
        agentKind: 'acp',
        providerId: acpPrimary.providerId,
        model: acpPrimary.model,
        accountId: 'acct-1',
      },
    });
    if (mismatchDecision.action === 'switch') {
      expect(mismatchDecision.preflightFallback).toBeUndefined();
    }
  });
});

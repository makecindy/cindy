import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelGroupCandidateKey, type ModelGroupCandidate, type ModelGroupsConfig } from '../../../shared/modelGroups.js';
import * as sessionBindings from '../sessionBindings.js';
import { createPendingAgentSwitchRegistry } from '../../maker-ipc/sessionAgentSwitchHandler.js';
import { createOrcaInterAgentDispatcher } from '../../maker-ipc/orcaInterAgentDispatcher.js';
import { describeModelGroupTurnSwitchCause, runModelGroupBeforeSend, type RunModelGroupBeforeSendPorts } from '../applyTurnRouting.js';
import { ScheduledModelSelectionBusyError } from '../../maker-ipc/modelSelectionBusyError.js';
import { reconcileAlignmentOptions, reconcileScheduledBindingTarget, recoverScheduledCommittedBinding } from '../scheduledBindingRecovery.js';
import { createModelGroupAlignmentRuntime } from '../alignmentSessionCore.js';
import { evaluateModelGroupBeforeSend, type ModelGroupTurnDecision } from '../turnRouting.js';
import { readModelGroupsConfigForSelected } from '../store.js';
import {
  bindModelGroupSession, claimModelGroupAlignment, clearModelGroupAlignments, markModelGroupRecoveryTarget,
  projectModelGroupSessionBinding, readModelGroupBindingForDispatch, readModelGroupSessionBinding, setModelGroupAlignment,
} from '../sessionBindings.js';

const owner = vi.hoisted(() => ({ file: '', rows: [] as unknown[] }));
const logs = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: logs.warn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({ drizzle: { select: () => ({ from: () => ({ where: async () => owner.rows }) }) } }),
}));
vi.mock('../store.js', async importOriginal => ({
  ...await importOriginal<typeof import('../store.js')>(),
  readModelGroupsConfigForSelected: vi.fn(() => config),
}));
vi.mock(import('../../ownerContext.js'), async importOriginal => ({
  ...await importOriginal(),
  activeDataOwnerId: () => 'fixture-owner',
  isOwnerBoundaryPending: () => false,
  ownerScopedPath: () => owner.file,
}));

const now = 1_800_000_000_000;
const selection = { type: 'route', id: 'route' } as const;
const from: ModelGroupCandidate = { agentKind: 'codex', providerId: 'source-a', model: 'model' };
const to: ModelGroupCandidate = { agentKind: 'codex', providerId: 'source-b', model: 'model' };
const fromKey = modelGroupCandidateKey(from);
const targetKey = modelGroupCandidateKey(to);
const alignment = { id: 'a'.repeat(64), routeId: selection.id, targetKey };
const config: ModelGroupsConfig = { routes: [{
  id: selection.id, name: 'Group', strategy: 'weighted', candidates: [{ ...from, weight: 2 }, { ...to, weight: 6 }],
}] };
const row = { ...from, source: 'desktop', agentDeviceId: null };

function alignmentDecision(target: ModelGroupCandidate = to): ModelGroupTurnDecision {
  return {
    action: 'switch', cause: 'alignment', selection, groupName: 'Group',
    fromLabel: from.providerId, toLabel: target.providerId, crossEngine: false, crossLocation: false,
    target: {
      agentKind: target.agentKind, providerId: target.providerId, model: target.model,
      agentDeviceId: target.agentDeviceId ?? null,
      ...(target.accountId ? { accountId: target.accountId } : {}),
    },
  };
}

function prepare(sessionId = 'session', boundSelection: Parameters<typeof bindModelGroupSession>[1] = selection) {
  expect(bindModelGroupSession(sessionId, boundSelection, fromKey, now - 10)).toBe(true);
  const binding = readModelGroupSessionBinding(sessionId)!;
  expect(setModelGroupAlignment([{ sessionId, from: binding, alignment }])).toBe(true);
}

function beforeSend(quotaAvailable: boolean, failedSwitch = false, remoteHostId?: string, targetWindow = 128_000, targetAcceptsImage = true, source = row.source, sourceAcceptsImage = true) {
  const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>(async () => {
    if (failedSwitch) throw new Error('target unavailable during apply');
    return { effectiveProviderId: to.providerId };
  });
  const writeSwitchNote = vi.fn(async () => {});
  const ports: RunModelGroupBeforeSendPorts = {
    readSession: async () => ({ ...row, source, remoteHostId, contextTokens: 0, contextWindow: 128_000 }),
    evaluateTurnRouting: (id, current, turn) => evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch,
      clearAlignment: (sessionId, expected) => { clearModelGroupAlignments(expected.routeId, expected.id, sessionId); },
      config: () => config,
      now: () => now,
      candidateFacts: async route => route.candidates.map(candidate => ({
        available: true, modelName: candidate.model, sourceName: candidate.providerId, acceptsImage: candidate.providerId === to.providerId ? targetAcceptsImage : sourceAcceptsImage,
        contextWindow: candidate.providerId === to.providerId ? targetWindow : 128_000,
        windows: candidate.providerId === to.providerId && !quotaAvailable ? [
          { usedPercent: 100, resetAtMs: now + 3600_000, windowMs: 24 * 3600_000 },
        ] : null,
      })),
    }, id, current, turn),
    applySameEngineRoute,
    performCrossSwitch: vi.fn(async () => ({ switched: false })),
    commitRoutePick: vi.fn(),
    writeSwitchNote,
    describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(
      () => '按路由比例调整，从 {{from}} 换到 {{to}}', cause, detail,
    ),
  };
  return { applySameEngineRoute, writeSwitchNote, run: (options?: Parameters<typeof runModelGroupBeforeSend>[2]) => runModelGroupBeforeSend(ports, 'session', options) };
}

describe('persisted alignment', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alignment-test-'));
    owner.file = path.join(dir, 'bindings.json');
    owner.rows = [];
    logs.warn.mockClear();
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('reads the pending target after restarting and projects it without replacing the current route', async () => {
    prepare();
    // reset-modules: model a cold start without the in-memory dispatch binding index.
    vi.resetModules();
    const restarted = await import('../sessionBindings.js');
    const binding = await restarted.readModelGroupBindingForDispatch('session');
    expect(binding).toMatchObject({ alignment, pickedKey: fromKey });
    expect(projectModelGroupSessionBinding({ binding, config, current: row, readTaskAccount: () => undefined }))
      .toMatchObject({ alignmentTarget: to, autoSwitch: true });
  });

  it.each(['desktop', 'bot'])('applies the unattended selection and writes the switch reason for %s tasks', async source => {
    prepare();
    const { run, applySameEngineRoute, writeSwitchNote } = beforeSend(true, false, undefined, 128_000, true, source);
    expect(await run()).toMatchObject({ switched: true, decision: { cause: 'alignment', target: to } });
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
      model: to.model, providerId: to.providerId, applyingUnattendedSelection: true,
    }));
    const next = readModelGroupSessionBinding('session');
    expect(next).toMatchObject({ pickedKey: targetKey, alignedAt: expect.any(Number) });
    expect(next?.alignment).toBeUndefined();
    expect(clearModelGroupAlignments(selection.id, alignment.id)).toBe(0);
    expect(writeSwitchNote).toHaveBeenCalledExactlyOnceWith('session', expect.objectContaining({
      outcome: 'routed', reason: '按路由比例调整，从 source-a 换到 source-b', source: 'model-group',
    }), expect.any(String));
  });

  it.each(['alignment', 'image-input'] as const)('dispatches to the selected provider on the resident worker after %s', async cause => {
    if (cause === 'alignment') prepare();
    else expect(bindModelGroupSession('session', selection, fromKey, now - 10)).toBe(true);
    const routing = beforeSend(true, false, undefined, 128_000, true, row.source, cause !== 'image-input');
    const send = vi.fn(async () => {
      expect(readModelGroupSessionBinding('session')).toMatchObject({ pickedKey: targetKey });
      expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
      return { accepted: true } as const;
    });
    const live = { id: 'session', agentKind: 'codex' as const, send, isTurnRunning: () => false };
    const dispatcher = createOrcaInterAgentDispatcher({
      planOrcaRosterNote: async () => null,
      createId: () => 'assignment',
      getSessionMeta: async () => ({}),
      getSessionRowSnapshot: async () => ({ status: 'active', title: 'Worker', userSendAt: null }),
      getLiveSession: () => live,
      hasSendToSessionLock: () => false,
      shouldQueueNewTurn: () => false,
      validateImageAttachments: async () => ({ ok: true, images: [{
        path: '/fixture.png', name: 'fixture.png', ext: 'png', size: 10, mimeType: 'image/png',
      }] }),
      prepareLiveModelGroupRoute: async (_id, hasImages) => {
        expect(await routing.run({ hasImages, bootstrapAfterSwitch: true })).toMatchObject({
          switched: true, decision: { cause },
        });
      },
      buildCreateOptsForQueuedSession: vi.fn(),
      enqueueQueuedMessage: vi.fn(),
      reserveNextQueuedMessage: vi.fn(),
      sendToSessionInternal: vi.fn(),
      createDbMessage: vi.fn(),
      beginDirectTurnChangeSet: vi.fn(),
      abortDirectTurnChangeSet: vi.fn(),
      resolveWorkerSenderLabel: async (_id, fallback) => fallback,
      isSessionRunningError: () => false,
    });
    await expect(dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'session', rawContent: 'Next assignment', source: 'lead', senderLabel: 'Lead',
      meta: { source: 'orca', context: 'alignment' },
      ...(cause === 'image-input' ? { imagePaths: ['/fixture.png'] } : {}),
    })).resolves.toMatchObject({ ok: true, mode: 'dispatched' });
    expect(routing.applySameEngineRoute).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    if (cause === 'alignment') expect(readModelGroupSessionBinding('session')?.alignedAt).toBeGreaterThan(0);
  });

  it.each([
    { savedFastMode: false, movable: true },
    { savedFastMode: true, movable: false },
  ])('plans moves only for a no-op saved schedule baseline (%j)', async ({ savedFastMode, movable }) => {
    const id = 'scheduled-task';
    expect(bindModelGroupSession(id, selection, fromKey, now - 10)).toBe(true);
    expect(bindModelGroupSession('control', selection, fromKey, now - 10)).toBe(true);
    owner.rows = [{
      ...row, id, title: id, lastActivityAt: now, activeTurnStartedAt: null,
      contextTokens: 12, contextWindow: 128_000, remoteHostId: null, pendingChoice: null,
      effort: 'high', fastMode: false, permissionMode: 'ask',
      scheduledBaseline: JSON.stringify({
        ...from, scopeId: 'saved', agentDeviceId: null, effort: 'high', fastMode: savedFastMode, permissionMode: 'ask',
      }),
    }, {
      ...row, id: 'control', title: 'control', lastActivityAt: now, activeTurnStartedAt: null,
      contextTokens: 12, contextWindow: 128_000, remoteHostId: null, pendingChoice: null,
      effort: 'high', fastMode: false, permissionMode: 'ask',
      scheduledBaseline: JSON.stringify({
        ...from, scopeId: 'control-saved', agentDeviceId: null, effort: 'high', fastMode: true, permissionMode: 'ask',
      }),
    }];
    const runtime = createModelGroupAlignmentRuntime({
      scope: () => 'fixture-owner', profileHeld: () => false, now: () => now, refresh: async () => {},
      running: () => new Set(),
      candidateFacts: async route => route.candidates.map(candidate => ({
        available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000, windows: null,
      })),
    });
    const plan = await runtime.plan(selection.id);
    expect(plan.moves.map(move => move.sessionId)).toEqual(movable ? [id] : []);
    expect(plan.blocked).toEqual(movable ? [] : ['pending']);
  });

  it('keeps a merged source in the distribution when only its last member is off', async () => {
    const { createModelGroupAlignmentRuntime } = await import('../alignmentSessionCore.js');
    const parent = { id: 'combined', name: 'Combined', model: from.model };
    const disabledMember = { ...from, providerId: 'disabled-member', off: true };
    const merged = { ...from, merged: { id: parent.id, model: parent.model } };
    vi.mocked(readModelGroupsConfigForSelected).mockReturnValueOnce({
      routes: [
        { id: selection.id, name: 'Group', strategy: 'rotate', candidates: [merged, to] },
        { id: 'child', name: 'Child', parent, strategy: 'order', candidates: [from, disabledMember] },
      ],
      sourceRoutes: [{ ...parent, strategy: 'order', sources: [{ providerId: from.providerId }, { providerId: disabledMember.providerId, off: true }] }],
    });
    const tasks = [{ id: 'merged-task', candidate: from }, { id: 'standalone-task', candidate: to }];
    owner.rows = tasks.map(({ id, candidate }) => {
      expect(bindModelGroupSession(id, selection, modelGroupCandidateKey(candidate), now - 10)).toBe(true);
      return {
        ...row, ...candidate, id, title: id, lastActivityAt: now, activeTurnStartedAt: null,
        contextTokens: 12, contextWindow: 128_000, remoteHostId: null, pendingChoice: null, scheduledBaseline: null,
      };
    });
    const runtime = createModelGroupAlignmentRuntime({
      scope: () => 'fixture-owner', profileHeld: () => false, now: () => now, refresh: async () => {},
      running: () => new Set(),
      candidateFacts: async route => route.candidates.map(candidate => ({
        available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000, windows: null,
      })),
    });
    const plan = await runtime.plan(selection.id);
    expect(plan.moves).toEqual([]);
    expect(plan.details.retiringSources).toEqual([]);
    expect(plan.sources.map(source => [source.actual, source.target])).toEqual([[1, 1], [1, 1]]);
  });

  it('plans and applies moves from local tasks to remote and shared sources, including a running task', async () => {
    const remote = { ...to, agentDeviceId: 'same-account-mac', weight: 1 };
    const share = { ...to, agentDeviceId: 'share:fixture', weight: 1 };
    const local = { ...from, weight: 1 };
    const mixedConfig: ModelGroupsConfig = { routes: [{ ...config.routes[0]!, candidates: [local, remote, share] }] };
    vi.mocked(readModelGroupsConfigForSelected).mockReturnValueOnce(mixedConfig).mockReturnValueOnce(mixedConfig);
    const tasks = [
      { id: 'idle', candidate: local }, { id: 'running', candidate: local }, { id: 'stays', candidate: local },
      { id: 'already-remote', candidate: remote }, { id: 'foreign', candidate: share, remoteHostId: 'foreign-host' },
      { id: 'local-on-share', candidate: share }, { id: 'local-on-remote', candidate: remote },
      { id: 'also-local', candidate: local }, { id: 'idle-two', candidate: local }, { id: 'running-two', candidate: local },
    ];
    owner.rows = tasks.map(({ id, candidate, remoteHostId }) => ({
      ...row, ...candidate, id, title: id, remoteHostId, agentDeviceId: candidate.agentDeviceId ?? null,
      lastActivityAt: now - 1, lastTurnEndedAt: now - 1, activeTurnStartedAt: null,
      contextTokens: id.startsWith('idle') ? 10 : 100, contextWindow: 128_000, pendingChoice: null, scheduledBaseline: null,
    }));
    for (const { id, candidate } of tasks) expect(bindModelGroupSession(id, selection, modelGroupCandidateKey(candidate), now - 10)).toBe(true);
    const candidateFacts = async (route: ModelGroupsConfig['routes'][number]) => route.candidates.map(candidate => ({
      available: true, modelName: candidate.model, sourceName: candidate.agentDeviceId ?? candidate.providerId,
      contextWindow: 128_000, windows: null,
    }));
    const runtime = createModelGroupAlignmentRuntime({
      scope: () => 'fixture-owner', profileHeld: () => false, now: () => now, refresh: async () => {},
      running: () => new Set(['running', 'running-two', 'stays', 'also-local']), candidateFacts,
    });
    const plan = await runtime.plan(selection.id);
    expect(plan).toMatchObject({ total: 9, details: { otherComputers: 1, targetRatio: [1, 1, 1] } });
    expect(plan.sources.map(source => [source.actual, source.projected])).toEqual([[6, 3], [2, 3], [1, 3]]);
    expect(plan.moves.map(move => move.sessionId).slice(0, 2)).toEqual(['idle', 'idle-two']);
    expect(plan.details.proposed.at(-1)?.running).toBe(true);
    expect(plan.details.proposed.map(task => task.destination?.agentDeviceId))
      .toEqual(expect.arrayContaining(['same-account-mac', 'share:fixture']));
    expect(new Set(plan.moves.map(move => move.targetKey))).toEqual(new Set([modelGroupCandidateKey(remote), modelGroupCandidateKey(share)]));
    await expect(runtime.apply(selection.id, plan.planId)).resolves.toMatchObject({ pending: 3 });
    expect(readModelGroupSessionBinding('foreign')?.alignment).toBeUndefined();
    for (const move of plan.moves) {
      const projected = {
        binding: readModelGroupSessionBinding(move.sessionId), config: mixedConfig,
        current: { ...local, agentDeviceId: null }, readTaskAccount: () => undefined,
      };
      expect(projectModelGroupSessionBinding(projected)?.alignmentTarget).toBeUndefined();
      expect(projectModelGroupSessionBinding({ ...projected, includeRemoteAlignmentTarget: true })?.alignmentTarget)
        .toMatchObject({ agentDeviceId: move.targetKey === modelGroupCandidateKey(remote) ? remote.agentDeviceId : share.agentDeviceId });
    }
    const performCrossSwitch = vi.fn<RunModelGroupBeforeSendPorts['performCrossSwitch']>(async () => ({ switched: true }));
    const applySameEngineRoute = vi.fn<RunModelGroupBeforeSendPorts['applySameEngineRoute']>();
    for (const move of plan.moves) {
      const result = await runModelGroupBeforeSend({
        readSession: async () => ({ ...row, contextTokens: 10, contextWindow: 128_000 }),
        evaluateTurnRouting: (id, current, turn) => evaluateModelGroupBeforeSend({
          readBinding: readModelGroupBindingForDispatch, config: () => mixedConfig, now: () => now, candidateFacts,
        }, id, current, turn),
        applySameEngineRoute, performCrossSwitch, commitRoutePick: vi.fn(), writeSwitchNote: vi.fn(async () => {}),
      }, move.sessionId);
      expect(result).toMatchObject({ switched: true, decision: { cause: 'alignment', crossLocation: true } });
    }
    expect(performCrossSwitch.mock.calls.map(([input]) => input.agentDeviceId)).toEqual(expect.arrayContaining(['same-account-mac', 'share:fixture']));
    expect(applySameEngineRoute).not.toHaveBeenCalled();
  });

  it.each([undefined, 'peer-mac', 'share:fixture'])('moves old and scheduled tasks off a closed source (%s) without expiring', async agentDeviceId => {
    const { MODEL_GROUP_ALIGNMENT_WINDOW_MS, modelGroupAlignmentExpired } = await import('../alignmentCore.js');
    const retired = { ...from, agentDeviceId, off: true };
    const active = { ...to, weight: 1 };
    const closedConfig: ModelGroupsConfig = { routes: [{ ...config.routes[0]!, candidates: [retired, active] }] };
    vi.mocked(readModelGroupsConfigForSelected).mockReturnValueOnce(closedConfig).mockReturnValueOnce(closedConfig);
    const prior = { ...retired, agentDeviceId: agentDeviceId ?? null };
    const baseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', model: prior.model, providerId: prior.providerId,
      agentDeviceId: prior.agentDeviceId, effort: null, fastMode: false,
    });
    const oldActivity = now - 8 * MODEL_GROUP_ALIGNMENT_WINDOW_MS;
    for (const id of ['running-old', 'scheduled-old', 'older-open']) {
      expect(bindModelGroupSession(id, selection, modelGroupCandidateKey(id === 'older-open' ? active : retired), now - 10)).toBe(true);
    }
    owner.rows = [
      { ...prior, id: 'running-old', activeTurnStartedAt: now - 1 },
      { ...active, agentDeviceId: null, id: 'scheduled-old', scheduledBaseline: baseline },
      { ...active, agentDeviceId: null, id: 'older-open' },
    ].map(task => ({ title: task.id, source: 'desktop', lastActivityAt: oldActivity, lastTurnEndedAt: oldActivity,
      contextWindow: 128_000, contextTokens: 10, remoteHostId: null, pendingChoice: null, ...task }));
    const candidateFacts = async (route: ModelGroupsConfig['routes'][number]) => route.candidates.map(candidate => ({
      available: true, windows: null, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000,
    }));
    const runtime = createModelGroupAlignmentRuntime({
      scope: () => 'fixture-owner', profileHeld: () => false, now: () => now, refresh: async () => {},
      running: () => new Set(['running-old']), candidateFacts,
    });
    const plan = await runtime.plan(selection.id, '3');
    expect(plan.total).toBe(2);
    expect(plan.details.older).toBe(1);
    expect(plan.details.retiringSources).toEqual([{ key: plan.moves[0]?.from, count: 2 }]);
    expect(plan.details.sources.map(source => source.projected)).toEqual([0, 0]);
    expect(plan.details.proposed.map(task => task.fromDisabledSource)).toEqual([true, true]);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['scheduled-old', 'running-old']);
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: active.providerId }));
    let routingTime = now;
    let lastTurnEndedAt = oldActivity;
    const sendPorts: RunModelGroupBeforeSendPorts = {
      readSession: async () => ({ ...prior, source: 'desktop', lastTurnEndedAt, contextTokens: 10, contextWindow: 128_000 }),
      evaluateTurnRouting: (id, current, turn) => evaluateModelGroupBeforeSend({
        readBinding: readModelGroupBindingForDispatch, config: () => closedConfig, now: () => routingTime, candidateFacts,
      }, id, current, turn),
      performCrossSwitch, applySameEngineRoute, commitRoutePick: vi.fn(),
    };
    const currentTurn = await runModelGroupBeforeSend(sendPorts, 'running-old');
    expect(currentTurn).toMatchObject({ switched: false });
    await expect(runtime.apply(selection.id, plan.planId, '3')).resolves.toMatchObject({ pending: 2 });
    const pending = readModelGroupSessionBinding('running-old')!;
    expect(pending.pickedKey).toBe(modelGroupCandidateKey(retired));
    expect(performCrossSwitch).not.toHaveBeenCalled();
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    lastTurnEndedAt = now;
    routingTime += 30 * MODEL_GROUP_ALIGNMENT_WINDOW_MS;
    expect(modelGroupAlignmentExpired(pending.alignment!, routingTime)).toBe(false);
    const result = await runModelGroupBeforeSend(sendPorts, 'running-old');
    expect(result).toMatchObject({ switched: true, decision: { cause: 'alignment', target: { providerId: active.providerId } } });
    expect(readModelGroupSessionBinding('running-old')).toMatchObject({ pickedKey: modelGroupCandidateKey(active) });
    expect(readModelGroupSessionBinding('running-old')?.alignment).toBeUndefined();
  });

  it('completes a pending alignment when a scheduled override already matches its target', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const retireScheduledBaseline = vi.fn(async () => true);
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: to.providerId }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
      retireScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(retireScheduledBaseline).not.toHaveBeenCalled();
    expect(retargetScheduledBaseline).toHaveBeenCalledWith('session', rawBaseline, {
      agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null,
    });
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(targetKey);
  });

  it('blocks the send when the matching-override shortcut fails to save the binding', async () => {
    prepare('shortcut-bind-fail');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const originalBind = sessionBindings.bindModelGroupSession;
    const bindSpy = vi.spyOn(sessionBindings, 'bindModelGroupSession').mockImplementation((...args) =>
      args[0] === 'shortcut-bind-fail' ? false : originalBind(...args));
    try {
      await expect(runModelGroupBeforeSend({
        readSession: async () => ({
          ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
          scheduledModelBaseline: rawBaseline, permissionMode: 'default',
        }),
        evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
        applySameEngineRoute: vi.fn(),
        performCrossSwitch: vi.fn(async () => ({ switched: false })),
        commitRoutePick: vi.fn(),
        retargetScheduledBaseline: vi.fn(async () => true),
      }, 'shortcut-bind-fail', { scheduled: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(readModelGroupSessionBinding('shortcut-bind-fail')?.alignment).toEqual(alignment);
      expect(readModelGroupSessionBinding('shortcut-bind-fail')?.pickedKey).toBe(fromKey);
    } finally {
      bindSpy.mockRestore();
    }
  });

  it('retargets the baseline for a tuning-only same-model accountless alignment', async () => {
    const sessionId = 'accountless-reset';
    const sourceAccountKey = modelGroupCandidateKey({ ...from, accountId: 'acct-a' });
    const targetAccountlessKey = modelGroupCandidateKey(from);
    const pending = { id: 'e'.repeat(64), routeId: selection.id, targetKey: targetAccountlessKey };
    expect(bindModelGroupSession(sessionId, selection, sourceAccountKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      accountId: 'acct-a', agentDeviceId: null, effort: 'high', fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, effort: 'low', contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-a',
      evaluateTurnRouting: vi.fn(async () => ({ ...alignmentDecision(from), alignment: pending })),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch,
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
      retireScheduledBaseline: vi.fn(async () => true),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(performCrossSwitch).not.toHaveBeenCalled();
    expect(retargetScheduledBaseline).toHaveBeenCalledWith(sessionId, rawBaseline, {
      agentKind: 'codex', providerId: from.providerId, model: from.model, agentDeviceId: null,
    }, expect.any(Function));
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetAccountlessKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toBeUndefined();
  });

  it('fences a pending scheduled alignment retarget and binding with the route guard', async () => {
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const ports = (assertRouteCurrent: () => void, retargetScheduledBaseline: NonNullable<RunModelGroupBeforeSendPorts['retargetScheduledBaseline']>): RunModelGroupBeforeSendPorts => ({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
      assertRouteCurrent,
    });
    prepare('guard-before');
    let stale = true;
    const blockedRetarget = vi.fn(async () => true);
    await expect(runModelGroupBeforeSend(ports(() => { if (stale) throw new Error('stale'); }, blockedRetarget), 'guard-before', { scheduled: true }))
      .resolves.toEqual({ switched: false });
    expect(blockedRetarget).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('guard-before')?.pickedKey).toBe(fromKey);
    prepare('guard-after');
    stale = false;
    const guard = () => { if (stale) throw new Error('stale'); };
    const racingRetarget = vi.fn(async (...args: [string, string, unknown, (() => void)?]) => {
      stale = true;
      args[3]?.();
      return true;
    });
    await expect(runModelGroupBeforeSend(ports(guard, racingRetarget), 'guard-after', { scheduled: true }))
      .resolves.toEqual({ switched: false });
    expect(racingRetarget).toHaveBeenCalledWith('guard-after', rawBaseline, expect.any(Object), guard);
    expect(readModelGroupSessionBinding('guard-after')?.pickedKey).toBe(fromKey);
    prepare('guard-late');
    stale = false;
    const lateGuard = () => { if (stale) throw new Error('stale'); };
    const lateRetarget = vi.fn(async (...args: [string, string, unknown, (() => void)?]) => {
      args[3]?.();
      stale = true;
      return true;
    });
    await expect(runModelGroupBeforeSend(ports(lateGuard, lateRetarget), 'guard-late', { scheduled: true }))
      .resolves.toEqual({ switched: false });
    expect(readModelGroupSessionBinding('guard-late')?.pickedKey).toBe(fromKey);
    expect(readModelGroupSessionBinding('guard-late')?.alignment).toEqual(alignment);
  });

  it('does not retarget a matching scheduled override when the route no longer allows the alignment target', async () => {
    prepare();
    const candidate = config.routes[0].candidates[1] as { off?: boolean };
    const originalOff = candidate.off;
    candidate.off = true;
    try {
      const rawBaseline = JSON.stringify({
        scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
        agentDeviceId: null, effort: null, fastMode: false,
      });
      const retargetScheduledBaseline = vi.fn(async () => true);
      const result = await runModelGroupBeforeSend({
        readSession: async () => ({
          ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
          scheduledModelBaseline: rawBaseline, permissionMode: 'default',
        }),
        evaluateTurnRouting: (id, current, turn) => evaluateModelGroupBeforeSend({
          readBinding: readModelGroupBindingForDispatch,
          clearAlignment: (sessionId, expected) => { clearModelGroupAlignments(expected.routeId, expected.id, sessionId); },
          config: () => config,
          now: () => now,
          candidateFacts: async route => route.candidates.map(item => ({
            available: true, modelName: item.model, sourceName: item.providerId, windows: null, contextWindow: 128_000,
          })),
        }, id, current, turn),
        applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
        performCrossSwitch: vi.fn(async () => ({ switched: false })),
        commitRoutePick: vi.fn(),
        retargetScheduledBaseline,
      }, 'session', { scheduled: true });
      expect(result).toEqual({ switched: false });
      expect(retargetScheduledBaseline).not.toHaveBeenCalled();
      expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
      expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(fromKey);
    } finally {
      if (originalOff === undefined) delete candidate.off;
      else candidate.off = originalOff;
    }
  });

  it('does not retarget a matching scheduled override after the send is aborted', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const controller = new AbortController();
    const retargetScheduledBaseline = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => {
        controller.abort();
        return alignmentDecision();
      }),
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
    }, 'session', { scheduled: true, signal: controller.signal });
    expect(result).toEqual({ switched: false });
    expect(retargetScheduledBaseline).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toEqual(alignment);
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(fromKey);
  });

  it('completes a matching remote scheduled override without a local account pin', async () => {
    const remoteTarget = { ...to, agentDeviceId: 'peer-mac' };
    const remoteTargetKey = modelGroupCandidateKey(remoteTarget);
    const pending = { id: 'e'.repeat(64), routeId: selection.id, targetKey: remoteTargetKey };
    expect(bindModelGroupSession('session', selection, fromKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding('session')!;
    expect(setModelGroupAlignment([{ sessionId: 'session', from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, agentDeviceId: 'peer-mac',
        contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-local',
      evaluateTurnRouting: vi.fn(async () => alignmentDecision(remoteTarget)),
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(retargetScheduledBaseline).toHaveBeenCalledWith('session', rawBaseline, {
      agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: 'peer-mac',
    });
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(remoteTargetKey);
  });

  it('preserves a pending alignment when a scheduled override differs from its target', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const retireScheduledBaseline = vi.fn(async () => true);
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: to.providerId }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: 'override-source', contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(),
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
      retireScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(retireScheduledBaseline).not.toHaveBeenCalled();
    expect(retargetScheduledBaseline).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toEqual(alignment);
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(fromKey);
  });

  it('preserves a pending alignment when a scheduled account override matches neither baseline nor target', async () => {
    const accountA = { ...from, accountId: 'acct-a' };
    const accountB = { ...from, accountId: 'acct-b' };
    const pickedKey = modelGroupCandidateKey(accountA);
    const alignmentTarget = modelGroupCandidateKey(accountB);
    const pending = { id: 'b'.repeat(64), routeId: selection.id, targetKey: alignmentTarget };
    expect(bindModelGroupSession('session', selection, pickedKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding('session')!;
    expect(setModelGroupAlignment([{ sessionId: 'session', from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      accountId: 'acct-a', agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const retireScheduledBaseline = vi.fn(async () => true);
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: to.providerId }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-c',
      evaluateTurnRouting: vi.fn(),
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
      retireScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(retireScheduledBaseline).not.toHaveBeenCalled();
    expect(retargetScheduledBaseline).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toEqual(pending);
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(pickedKey);
  });

  it('preserves a pending alignment when the restoration ledger explicitly records an unpinned account', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
      priorTaskAccounts: { [from.providerId]: null },
    });
    const evaluateTurnRouting = vi.fn();
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-c',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline: vi.fn(async () => true),
      retireScheduledBaseline: vi.fn(async () => true),
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toEqual(alignment);
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(fromKey);
  });

  it('matches a remote scheduled baseline that retains a local restoration account', async () => {
    const remoteTarget = { ...to, agentDeviceId: 'peer-mac' };
    const remoteTargetKey = modelGroupCandidateKey(remoteTarget);
    const pending = { id: 'f'.repeat(64), routeId: selection.id, targetKey: remoteTargetKey };
    expect(bindModelGroupSession('session', selection, fromKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding('session')!;
    expect(setModelGroupAlignment([{ sessionId: 'session', from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: 'peer-mac', effort: null, fastMode: false,
      priorTaskAccounts: { [from.providerId]: 'acct-local' },
    });
    const evaluateTurnRouting = vi.fn(async () => alignmentDecision(remoteTarget));
    const retireScheduledBaseline = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, agentDeviceId: 'peer-mac', contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: true })),
      commitRoutePick: vi.fn(),
      retireScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ switched: true, decision: { cause: 'alignment' } });
    expect(retireScheduledBaseline).toHaveBeenCalledWith('session', rawBaseline, expect.objectContaining({
      providerId: to.providerId, model: to.model, agentDeviceId: 'peer-mac',
    }));
  });

  it('completes an account-only alignment when the scheduled override already matches its target', async () => {
    const accountA = { ...from, accountId: 'acct-a' };
    const accountB = { ...from, accountId: 'acct-b' };
    const pickedKey = modelGroupCandidateKey(accountA);
    const alignmentTarget = modelGroupCandidateKey(accountB);
    const pending = { id: 'c'.repeat(64), routeId: selection.id, targetKey: alignmentTarget };
    expect(bindModelGroupSession('session', selection, pickedKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding('session')!;
    expect(setModelGroupAlignment([{ sessionId: 'session', from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      accountId: 'acct-a', agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const retireScheduledBaseline = vi.fn(async () => true);
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: from.providerId }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      evaluateTurnRouting: vi.fn(async () => alignmentDecision({ ...to, accountId: 'acct-b' })),
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
      retireScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(retireScheduledBaseline).not.toHaveBeenCalled();
    expect(retargetScheduledBaseline).toHaveBeenCalledWith('session', rawBaseline, {
      agentKind: 'codex', providerId: from.providerId, model: from.model, agentDeviceId: null, accountId: 'acct-b',
    });
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(alignmentTarget);
  });

  it('completes an accountless pool alignment when the live task pins an account', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: to.providerId }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-single',
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(retargetScheduledBaseline).toHaveBeenCalledWith('session', rawBaseline, {
      agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null,
    });
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(targetKey);
  });

  it('evaluates a pending alignment from an accountless scheduled baseline with a runtime pin', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const retireScheduledBaseline = vi.fn(async () => true);
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: to.providerId }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-single',
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      retargetScheduledBaseline,
      retireScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toMatchObject({ switched: true, decision: { cause: 'alignment', target: to } });
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({ providerId: to.providerId }));
    expect(retireScheduledBaseline).toHaveBeenCalledWith('session', rawBaseline, {
      agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null,
    });
  });

  it('resolves a saved baseline account by provider slot before treating a live pin as matching', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
      priorTaskAccounts: { 'other-source': 'acct-a' },
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const evaluateTurnRouting = vi.fn(async () => alignmentDecision());
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: to.providerId }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-c',
      providerAccountSlot: (providerId) => providerId === 'other-source' || providerId === from.providerId ? 'sub:openai' : null,
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).not.toHaveBeenCalled();
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(retargetScheduledBaseline).not.toHaveBeenCalled();
  });

  it('rejects an expired alignment before completing a matching scheduled override', async () => {
    const expired = { ...alignment, id: 'd'.repeat(64), expiresAt: 1 };
    expect(bindModelGroupSession('session', selection, fromKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding('session')!;
    expect(setModelGroupAlignment([{ sessionId: 'session', from: bound, alignment: expired }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(retargetScheduledBaseline).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(fromKey);
  });

  it('claims a matching alignment while retargeting the scheduled baseline', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    let undoCount = -1;
    const retargetScheduledBaseline = vi.fn(async () => {
      undoCount = clearModelGroupAlignments(selection.id, alignment.id, 'session');
      return true;
    });
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
    }, 'session', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(retargetScheduledBaseline).toHaveBeenCalledOnce();
    expect(undoCount).toBe(0);
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(targetKey);
  });

  it('applies a pending alignment on a scheduled run whose row still matches the temporary baseline', async () => {
    prepare();
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const retireScheduledBaseline = vi.fn(async () => true);
    const guard = vi.fn();
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: to.providerId }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: (id, current, turn) => evaluateModelGroupBeforeSend({
        readBinding: readModelGroupBindingForDispatch,
        clearAlignment: (sessionId, expected) => { clearModelGroupAlignments(expected.routeId, expected.id, sessionId); },
        config: () => config,
        now: () => now,
        candidateFacts: async route => route.candidates.map(candidate => ({
          available: true, modelName: candidate.model, sourceName: candidate.providerId, windows: null, contextWindow: 128_000,
        })),
      }, id, current, turn),
      applySameEngineRoute,
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
      retireScheduledBaseline,
      assertRouteCurrent: guard,
    }, 'session', { scheduled: true });
    expect(result).toMatchObject({ switched: true, decision: { cause: 'alignment', target: to } });
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({
      model: to.model, providerId: to.providerId, applyingUnattendedSelection: true,
    }));
    expect(retargetScheduledBaseline).not.toHaveBeenCalled();
    expect(retireScheduledBaseline).toHaveBeenCalledWith('session', rawBaseline, {
      agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null,
    }, guard);
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('session')?.pickedKey).toBe(targetKey);
  });

  it('expires old pending moves, preserves recent moves and counts recent tasks on other computers separately', async () => {
    const { createModelGroupAlignmentRuntime } = await import('../alignmentSessionCore.js');
    const { MODEL_GROUP_ALIGNMENT_WINDOW_MS } = await import('../alignmentCore.js');
    const cutoff = now - MODEL_GROUP_ALIGNMENT_WINDOW_MS;
    prepare('expired');
    prepare('recent');
    for (const id of ['other', 'old-other']) {
      bindModelGroupSession(id, selection, modelGroupCandidateKey({ ...from, agentDeviceId: 'another-mac' }), now - 10);
    }
    const entry = (id: string, lastActivityAt: number, agentDeviceId: string | null = null) => ({
      ...row, id, title: id, lastActivityAt, lastTurnEndedAt: null, activeTurnStartedAt: null, contextTokens: 12,
      contextWindow: 128_000, remoteHostId: agentDeviceId ? 'another-host' : null, pendingChoice: null, scheduledBaseline: null, agentDeviceId,
    });
    owner.rows = [
      entry('expired', cutoff), entry('recent', cutoff + 1),
      entry('other', cutoff + 1, 'another-mac'), entry('old-other', cutoff, 'another-mac'),
    ];
    const runtime = createModelGroupAlignmentRuntime({
      scope: () => 'fixture-owner', profileHeld: () => false, now: () => now, refresh: async () => {},
      running: () => new Set(),
      candidateFacts: async route => route.candidates.map(candidate => ({
        available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000, windows: null,
      })),
    });
    const plan = await runtime.plan(selection.id);
    expect(plan).toMatchObject({ total: 1, details: { older: 1, otherComputers: 1, targetRatio: [1, 3] } });
    expect(plan.details.pending.map(task => task.sessionId)).toEqual(['recent']);
    expect(await runtime.pending(selection.id)).toEqual([{ sessionId: 'recent', planId: alignment.id, targetKey }]);
    const current = await import('../sessionBindings.js');
    expect(await current.readModelGroupBindingForDispatch('expired')).toMatchObject({ undoneAlignmentId: alignment.id });
    expect(await current.readModelGroupBindingForDispatch('recent')).toMatchObject({ alignment });
  });

  it.each([['1', 31, 53], ['7', 39, 56]] as const)(
    'keeps both %s-day groups stable after applying the whole plan', async (activityWindow, activeCount, moveCount) => {
      const { MODEL_GROUP_ALIGNMENT_WINDOW_MS: day } = await import('../alignmentCore.js');
      const retired: ModelGroupCandidate = { ...from, providerId: 'disabled', off: true };
      const remote: ModelGroupCandidate = { ...to, agentDeviceId: 'fixture-mbp', weight: 1 };
      const route = { ...config.routes[0]!, candidates: [{ ...from, weight: 2 }, remote, retired] };
      const settings = vi.mocked(readModelGroupsConfigForSelected);
      settings.mockReturnValueOnce({ routes: [route] }).mockReturnValueOnce({ routes: [route] }).mockReturnValueOnce({ routes: [route] });
      const makeRow = (id: string, candidate: ModelGroupCandidate, age: number) => {
        const lastActivityAt = now - age * day;
        expect(bindModelGroupSession(id, selection, modelGroupCandidateKey(candidate), lastActivityAt)).toBe(true);
        return { ...row, ...candidate, id, title: id, lastActivityAt, contextTokens: 10, contextWindow: 128_000 };
      };
      owner.rows = [
        ...Array.from({ length: 39 }, (_, i) => makeRow(`active-${i}`, from, i < 31 ? .5 : i < 35 ? 2 : 5)),
        ...Array.from({ length: 43 }, (_, i) => makeRow(`retiring-${i}`, retired, i === 0 ? .5 : i < 26 ? 5 : 8)),
      ];
      const runtime = createModelGroupAlignmentRuntime({
        scope: () => 'fixture-owner', profileHeld: () => false, now: () => now, refresh: async () => {},
        running: () => new Set(),
        candidateFacts: async effective => effective.candidates.map(candidate => ({
          available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000, windows: null,
        })),
      });
      const plan = await runtime.plan(selection.id, activityWindow);
      expect(plan.moves).toHaveLength(moveCount);
      await expect(runtime.apply(selection.id, plan.planId, activityWindow)).resolves.toMatchObject({ pending: moveCount });
      const next = await runtime.plan(selection.id, activityWindow);
      expect(next.moves).toEqual([]);
      expect(next.blocked).toEqual([]);
      expect(next.details.pending).toHaveLength(moveCount);
      const retiredSource = next.details.sources.find(source => source.retiring)!.key;
      expect(plan.details.proposed.filter(task => task.fromDisabledSource)).toHaveLength(43);
      expect(next.details.pending.filter(task => task.fromDisabledSource).map(task => task.source)).toEqual(Array(43).fill(retiredSource));
      expect(next.details.pending.filter(task => !task.fromDisabledSource).map(task => task.source))
        .toEqual(Array(moveCount - 43).fill(next.details.sources[0]!.key));
      expect(next.details.sources.map(source => source.actual)).toEqual([activeCount, 0, 43]);
      expect(next.details.sources.find(source => source.retiring)?.projected).toBe(0);
    },
  );

  it('keeps a preview applicable after renaming routes but rejects it after a weight change', async () => {
    owner.rows = ['first', 'second'].map(id => {
      expect(bindModelGroupSession(id, selection, fromKey, now - 10)).toBe(true);
      return {
        ...row, id, title: id, lastActivityAt: now, activeTurnStartedAt: null,
        contextTokens: 12, contextWindow: 128_000, remoteHostId: null, pendingChoice: null, scheduledBaseline: null,
      };
    });
    const candidates: ModelGroupCandidate[] = [
      { ...from, weight: 1 },
      { ...to, via: { key: 'group-b', strategy: 'order', name: 'Group B', weight: 1 } },
    ];
    const original: ModelGroupsConfig = { routes: [{ ...config.routes[0]!, candidates }] };
    const renamed = structuredClone(original);
    renamed.routes[0]!.name = 'Renamed route';
    renamed.routes[0]!.candidates[1]!.via!.name = 'Renamed group B';
    const reweighted = structuredClone(renamed);
    reweighted.routes[0]!.candidates[0]!.weight = 2;
    vi.mocked(readModelGroupsConfigForSelected)
      .mockReturnValueOnce(original).mockReturnValueOnce(renamed).mockReturnValueOnce(reweighted).mockReturnValueOnce(renamed);
    const runtime = createModelGroupAlignmentRuntime({
      scope: () => 'fixture-owner', profileHeld: () => false, now: () => now, refresh: async () => {},
      running: () => new Set(),
      candidateFacts: async route => route.candidates.map(candidate => ({
        available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000, windows: null,
      })),
    });

    const plan = await runtime.plan(selection.id);
    expect(plan.moves).toHaveLength(1);
    await expect(runtime.plan(selection.id)).resolves.toMatchObject({ planId: plan.planId });
    await expect(runtime.apply(selection.id, plan.planId)).rejects.toThrow('Alignment plan changed');
    await expect(runtime.apply(selection.id, plan.planId)).resolves.toEqual({ planId: plan.planId, pending: 1 });
  });

  it.each(['1', '3', '7'] as const)('uses the %s-day activity range and keeps applied moves until their own expiry', async activityWindow => {
    const { createModelGroupAlignmentRuntime } = await import('../alignmentSessionCore.js');
    const { MODEL_GROUP_ALIGNMENT_WINDOW_MS: day } = await import('../alignmentCore.js');
    let time = now;
    owner.rows = [0.25, 0.5, 2, 5, 8].map((age, index) => {
      const id = `age-${age}`;
      bindModelGroupSession(id, selection, fromKey, now - age * day);
      return {
        ...row, id, title: id, lastActivityAt: now - age * day, lastTurnEndedAt: null,
        activeTurnStartedAt: null, contextTokens: 100 - index, contextWindow: 128_000,
        remoteHostId: null, pendingChoice: null, scheduledBaseline: null,
      };
    });
    const runtime = createModelGroupAlignmentRuntime({
      scope: () => 'fixture-owner', profileHeld: () => false, now: () => time, refresh: async () => {},
      running: () => new Set(),
      candidateFacts: async route => route.candidates.map(candidate => ({
        available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000, windows: null,
      })),
    });
    const one = await runtime.plan(selection.id);
    const three = await runtime.plan(selection.id, '3');
    const seven = await runtime.plan(selection.id, '7');
    expect(await runtime.plan(selection.id, '1')).toEqual(one);
    expect([one, three, seven].map(plan => [plan.total, plan.moves.length, plan.details.older])).toEqual([
      [2, 1, 3], [3, 2, 2], [4, 3, 1],
    ]);
    const plan = { '1': one, '3': three, '7': seven }[activityWindow];
    const ids = { '1': ['age-0.5'], '3': ['age-2', 'age-0.5'], '7': ['age-5', 'age-2', 'age-0.5'] }[activityWindow];
    expect(plan.moves.map(move => move.sessionId)).toEqual(ids);
    await expect(runtime.apply(selection.id, plan.planId, activityWindow === '7' ? '3' : '7')).rejects.toThrow('Alignment plan changed');
    await expect(runtime.apply(selection.id, plan.planId, activityWindow)).resolves.toEqual({ planId: plan.planId, pending: ids.length });
    const expiry = now + Number(activityWindow) * day;
    const withPending = await runtime.plan(selection.id);
    expect(withPending.details.pending.map(task => task.sessionId).sort()).toEqual(ids.toSorted());
    expect(withPending.details.pending.map(task => task.source)).toEqual(Array(ids.length).fill(one.details.sources[0]!.key));
    expect(withPending.details.pending.some(task => task.fromDisabledSource)).toBe(false);
    expect(readModelGroupSessionBinding(ids[0])?.alignment).toMatchObject({ expiresAt: expiry });
    time = expiry - 1;
    expect(await runtime.pending(selection.id)).toHaveLength(ids.length);
    time = expiry;
    expect((await runtime.plan(selection.id, '7')).details.pending).toEqual([]);
    expect(readModelGroupSessionBinding(ids[0])?.alignment).toBeUndefined();
  });

  it.each(['limited', 'apply-failed'] as const)('clears the pending target and sends normally if it cannot switch (%s)', async reason => {
    prepare();
    const { run, applySameEngineRoute } = beforeSend(reason !== 'limited', reason === 'apply-failed');
    expect(await run()).toEqual({ switched: false });
    expect(applySameEngineRoute).toHaveBeenCalledTimes(reason === 'limited' ? 0 : 1);
    const next = readModelGroupSessionBinding('session');
    expect(next?.pickedKey).toBe(fromKey);
    expect(next?.alignment).toBeUndefined();
    expect(next?.alignedAt).toBeUndefined();
  });

  it('rechecks an unknown context size and drops a previously accepted move to a smaller window', async () => {
    prepare();
    const { run, applySameEngineRoute } = beforeSend(true, false, undefined, 24_000);
    expect(await run()).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')).toMatchObject({ pickedKey: fromKey });
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
  });

  it('does not honor a pending alignment on a device-pinned selection', async () => {
    prepare('session', { ...selection, deviceId: 'selected-device' });
    const { run, applySameEngineRoute } = beforeSend(true);
    expect(await run()).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
  });

  it('clears just the superseded task without marking alignment as applied', async () => {
    prepare();
    prepare('other-session');
    const registry = createPendingAgentSwitchRegistry();
    const intent = { targetAgentKind: 'codex' as const, model: from.model, providerId: from.providerId, sameAgentSelection: true };
    await registry.set('session', { ...intent, configStaged: true });
    expect(readModelGroupSessionBinding('session')?.alignment).toEqual(alignment);
    await registry.set('session', intent);
    expect(registry.get('session')).toEqual(intent);
    const { run, applySameEngineRoute } = beforeSend(true);
    expect(await run()).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('session')?.alignedAt).toBeUndefined();
    expect(readModelGroupSessionBinding('other-session')?.alignment).toEqual(alignment);
  });

  it('does not apply a locally planned alignment on an SSH session', async () => {
    prepare();
    const { run, applySameEngineRoute } = beforeSend(true, false, 'ssh-fixture');
    expect(await run()).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')).toMatchObject({ pickedKey: fromKey });
    expect(readModelGroupSessionBinding('session')?.alignedAt).toBeUndefined();
  });

  it('does not invent an alignment when evaluating an unbound task with a route override', async () => {
    const candidateFacts = vi.fn(async () => [from, to].map(item => ({
      available: true, modelName: item.model, sourceName: item.providerId, windows: null,
    })));
    const clearAlignment = vi.fn();
    expect(await evaluateModelGroupBeforeSend({
      readBinding: () => null, config: () => config, now: () => now, candidateFacts, clearAlignment,
    }, 'unbound', row, { overrideSelection: selection })).toMatchObject({ action: 'keep' });
    expect(candidateFacts).toHaveBeenCalledTimes(1);
    expect(clearAlignment).not.toHaveBeenCalled();
  });

  it.each([
    { storedWindow: undefined, currentWindow: 128_000 },
    { storedWindow: 128_000, currentWindow: undefined },
    { storedWindow: undefined, currentWindow: undefined },
  ])('uses the available window or refuses a move if both are missing (%j)', async ({ storedWindow, currentWindow }) => {
    prepare();
    const clearAlignment = vi.fn();
    const result = await evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch, config: () => config, now: () => now, clearAlignment,
      candidateFacts: async () => [from, to].map(item => ({
        available: true, modelName: item.model, sourceName: item.providerId, windows: null,
        contextWindow: item === from ? currentWindow : 128_000,
      })),
    }, 'session', { ...row, contextTokens: 0, contextWindow: storedWindow });
    if (storedWindow || currentWindow) {
      expect(result).toMatchObject({ action: 'switch', cause: 'alignment', target: to });
      expect(clearAlignment).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ action: 'keep' });
      expect(clearAlignment).toHaveBeenCalledWith('session', alignment);
    }
  });

  it.each(['excluded', 'expiring'] as const)('clears a stale alignment before retrying when the target is %s', async reason => {
    prepare();
    const clearAlignment = vi.fn();
    const route = config.routes[0];
    const replacement = { ...to, providerId: 'replacement' };
    const result = await evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch, clearAlignment, now: () => now,
      config: () => ({ routes: [{
        ...route, strategy: reason === 'expiring' ? 'expiring' : 'weighted',
        candidates: [from, { ...to, tier: 'secondary' }, replacement],
      }] }),
      candidateFacts: async target => target.candidates.map(item => ({
        available: item.providerId !== from.providerId, modelName: item.model, sourceName: item.providerId,
        windows: null, contextWindow: 128_000,
      })),
    }, 'session', { ...row, contextTokens: 100 }, {
      excludedCandidateKeys: reason === 'excluded' ? new Set([targetKey]) : undefined,
    });
    expect(clearAlignment).toHaveBeenCalledWith('session', alignment);
    expect(result).toMatchObject({ action: 'switch', cause: 'preflight-unavailable', target: replacement });
  });

  it('recovers a retargeted scheduled baseline by completing the pending alignment under the guard', async () => {
    prepare('recover');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const guard = vi.fn();
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: guard,
    }, 'recover', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(guard).toHaveBeenCalled();
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding('recover')?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding('recover')?.alignment).toBeUndefined();
  });

  it('recovers a retargeted scheduled baseline with distinct accounts', async () => {
    const sessionId = 'recover-acct';
    const fromKeyAcct = modelGroupCandidateKey({ ...from, accountId: 'acct-a' });
    const targetKeyAcct = modelGroupCandidateKey({ ...to, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromKeyAcct, now - 10)).toBe(true);
    const binding = readModelGroupSessionBinding(sessionId)!;
    expect(setModelGroupAlignment([{ sessionId, from: binding, alignment: { ...alignment, targetKey: targetKeyAcct } }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-b', effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKeyAcct);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toBeUndefined();
  });

  it('recovers a retargeted scheduled baseline despite tuning differences', async () => {
    prepare('recover-tuning');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, effort: 'high', fastMode: true,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, effort: 'low', fastMode: false,
        contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, 'recover-tuning', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('recover-tuning')?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding('recover-tuning')?.alignment).toBeUndefined();
  });

  it('recovers a retargeted binding after baseline cleanup and alignment expiry', async () => {
    const sessionId = 'recover-expired';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    const binding = readModelGroupSessionBinding(sessionId)!;
    expect(setModelGroupAlignment([{
      sessionId, from: binding, alignment: { ...alignment, expiresAt: now - 1 },
    }])).toBe(true);
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        permissionMode: 'default',
      }),
      evaluateTurnRouting,
      resolveDeferredSelection: vi.fn(async () => ({ outcome: 'missing' })) as unknown as NonNullable<RunModelGroupBeforeSendPorts['resolveDeferredSelection']>,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toBeUndefined();
  });

  it('recovers a retargeted binding after its cancellation plan was removed', async () => {
    prepare('recover-canceled');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    expect(clearModelGroupAlignments(alignment.routeId, alignment.id, 'recover-canceled')).toBe(1);
    expect(readModelGroupSessionBinding('recover-canceled')?.alignment).toBeUndefined();
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, 'recover-canceled', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding('recover-canceled')?.pickedKey).toBe(targetKey);
  });

  it('recovers an account-only retarget from the committed baseline account', async () => {
    const sessionId = 'recover-account-only';
    const sameBase = { agentKind: 'codex' as const, providerId: to.providerId, model: to.model };
    const fromKeyAcct = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    const targetKeyAcct = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromKeyAcct, now - 10)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-b', effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    vi.mocked(readModelGroupsConfigForSelected).mockReturnValueOnce({
      routes: [{ ...config.routes[0], candidates: [{ ...to, accountId: 'acct-b' }] }],
    });
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKeyAcct);
  });

  it('recovers a retargeted accountless baseline with its canonical key', async () => {
    const sessionId = 'recover-canonical-retarget';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    const binding = readModelGroupSessionBinding(sessionId)!;
    expect(setModelGroupAlignment([{ sessionId, from: binding, alignment }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-b', effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toBeUndefined();
  });

  it('recovers a canceled accountless retarget with its canonical key', async () => {
    const sessionId = 'recover-canonical-canceled';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    const binding = readModelGroupSessionBinding(sessionId)!;
    expect(setModelGroupAlignment([{ sessionId, from: binding, alignment }])).toBe(true);
    expect(clearModelGroupAlignments(alignment.routeId, alignment.id, sessionId)).toBe(1);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-b', effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toBeUndefined();
  });

  it('recovers a pending alignment when the baseline was already retired', async () => {
    prepare('recover-post-retire');
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, 'recover-post-retire');
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding('recover-post-retire')?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding('recover-post-retire')?.alignment).toBeUndefined();
  });

  it('recovers an explicit account over a stale accountless binding', async () => {
    const sessionId = 'recover-explicit-account';
    const sameBase = { agentKind: 'codex' as const, providerId: to.providerId, model: to.model };
    const targetKeyAcct = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, targetKey, now - 10)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-b', effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    vi.mocked(readModelGroupsConfigForSelected).mockReturnValueOnce({
      routes: [{ ...config.routes[0], candidates: [{ ...to, accountId: 'acct-b' }] }],
    });
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKeyAcct);
  });

  it('recovers a committed unpinned retarget with the accountless key', async () => {
    const sessionId = 'recover-unpinned';
    const sameBase = { agentKind: 'codex' as const, providerId: to.providerId, model: to.model };
    const fromKeyAcct = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    expect(bindModelGroupSession(sessionId, selection, fromKeyAcct, now - 10)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: null, effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKey);
  });

  it('keeps a canonical accountless binding when the baseline carries an implicit pin', async () => {
    prepare('recover-canonical');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-b', effort: null, fastMode: false,
    });
    expect(bindModelGroupSession('recover-canonical', selection, targetKey, now)).toBe(true);
    const binding = readModelGroupSessionBinding('recover-canonical')!;
    expect(setModelGroupAlignment([{
      sessionId: 'recover-canonical', from: binding,
      alignment: { ...alignment, targetKey },
    }])).toBe(true);
    expect(clearModelGroupAlignments(alignment.routeId, alignment.id, 'recover-canonical')).toBe(1);
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, 'recover-canonical', { scheduled: true });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding('recover-canonical')?.pickedKey).toBe(targetKey);
  });

  it('fences evaluator alignment cleanup with the route guard', async () => {
    prepare();
    const clearAlignment = vi.fn();
    const route = config.routes[0];
    const replacement = { ...to, providerId: 'replacement' };
    await expect(evaluateModelGroupBeforeSend({
      readBinding: readModelGroupBindingForDispatch, clearAlignment, now: () => now,
      config: () => ({ routes: [{ ...route, candidates: [from, { ...to, tier: 'secondary' }, replacement] }] }),
      candidateFacts: async target => target.candidates.map(item => ({
        available: item.providerId !== from.providerId, modelName: item.model, sourceName: item.providerId,
        windows: null, contextWindow: 128_000,
      })),
    }, 'session', { ...row, contextTokens: 100 }, {
      excludedCandidateKeys: new Set([targetKey]),
      assertRouteCurrent: () => { throw new Error('stale'); },
    })).rejects.toThrow('stale');
    expect(clearAlignment).not.toHaveBeenCalled();
  });

  it('clears an alignment to a text-only source on an image turn', async () => {
    prepare();
    const { run, applySameEngineRoute } = beforeSend(true, false, undefined, 128_000, false);
    expect(await run({ hasImages: true })).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
  });

  it.each(['autoResume', 'forceCurrentUnavailable'] as const)('leaves alignment alone for %s', async mode => {
    prepare();
    const { run, applySameEngineRoute } = beforeSend(false);
    expect(await run({ [mode]: true })).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('session')?.alignment).toEqual(alignment);
  });

  it('undoes only the requested route and plan', () => {
    prepare();
    const otherRoute = { ...selection, id: 'other-route' };
    for (const [id, choice, marker] of [
      ['other-route', otherRoute, { ...alignment, routeId: otherRoute.id }],
      ['other-plan', selection, { ...alignment, id: 'b'.repeat(64) }],
    ] as const) {
      expect(bindModelGroupSession(id, choice, fromKey, now - 10)).toBe(true);
      expect(setModelGroupAlignment([{ sessionId: id, from: readModelGroupSessionBinding(id)!, alignment: marker }])).toBe(true);
    }
    expect(clearModelGroupAlignments(selection.id, alignment.id)).toBe(1);
    expect(readModelGroupSessionBinding('session')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('other-route')?.alignment?.routeId).toBe(otherRoute.id);
    expect(readModelGroupSessionBinding('other-plan')?.alignment?.id).toBe('b'.repeat(64));
  });

  it('undoes only moves that have not started or completed', async () => {
    prepare();
    prepare('other-session');
    const release = claimModelGroupAlignment('session', alignment)!;
    try {
      expect(clearModelGroupAlignments(selection.id, alignment.id)).toBe(1);
      expect(readModelGroupSessionBinding('other-session')?.alignment).toBeUndefined();
      expect(readModelGroupSessionBinding('session')?.alignment).toEqual(alignment);
    } finally {
      release();
    }
    expect(clearModelGroupAlignments(selection.id, alignment.id)).toBe(1);
    const { run, applySameEngineRoute } = beforeSend(true);
    expect(await run()).toEqual({ switched: false });
    expect(applySameEngineRoute).not.toHaveBeenCalled();
  });
  it('fences pending alignment recovery with abort and the route guard', async () => {
    prepare('recover-abort');
    const controller = new AbortController();
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000, permissionMode: 'default',
      }),
      resolveDeferredSelection: vi.fn(),
      readDeferredChoice: vi.fn(async () => {
        controller.abort();
        return null;
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, 'recover-abort', { signal: controller.signal });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding('recover-abort')?.pickedKey).toBe(fromKey);
    expect(readModelGroupSessionBinding('recover-abort')?.alignment).toEqual(alignment);
  });

  it('fences pending alignment recovery with a throwing route guard', async () => {
    prepare('recover-guard');
    const guard = vi.fn(() => { throw new Error('stale'); });
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: guard,
    }, 'recover-guard');
    expect(result).toEqual({ switched: false });
    expect(guard).toHaveBeenCalled();
    expect(readModelGroupSessionBinding('recover-guard')?.pickedKey).toBe(fromKey);
    expect(readModelGroupSessionBinding('recover-guard')?.alignment).toEqual(alignment);
  });

  it('commits the route binding before deferred cross-switch bootstrap', async () => {
    prepare('defer-bootstrap');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const events: string[] = [];
    let bindingAtBootstrap: string | undefined;
    const retireScheduledBaseline = vi.fn(async () => {
      events.push(readModelGroupSessionBinding('defer-bootstrap')?.pickedKey === fromKey ? 'retire:before-bind' : 'retire:after-bind');
      return true;
    });
    const performCrossSwitch = vi.fn(async (params: { skipBootstrap: boolean }) => {
      events.push(`cross:skip=${params.skipBootstrap}`);
      return { switched: true };
    });
    const bootstrapSwitchedSession = vi.fn(async (sid: string) => {
      events.push('bootstrap');
      bindingAtBootstrap = readModelGroupSessionBinding(sid)?.pickedKey;
    });
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch,
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      usesLocalSubscriptionAccounts: () => true,
      retireScheduledBaseline,
      bootstrapSwitchedSession,
      assertRouteCurrent: vi.fn(),
    }, 'defer-bootstrap', { scheduled: true, bootstrapAfterSwitch: true });
    expect(result).toMatchObject({ switched: true, decision: { cause: 'alignment' } });
    expect(performCrossSwitch).toHaveBeenCalledWith(expect.objectContaining({ skipBootstrap: true }));
    expect(events).toEqual(['cross:skip=true', 'retire:before-bind', 'bootstrap']);
    expect(bindingAtBootstrap).toBe(targetKey);
  });

  it('recovers a retired alignment from its recovery marker after the plan is cleared', async () => {
    prepare('recover-marker');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    let guardCalls = 0;
    const guard = vi.fn(() => {
      guardCalls += 1;
      if (guardCalls >= 2) throw new Error('stale');
    });
    const retireScheduledBaseline = vi.fn(async () => {
      clearModelGroupAlignments(selection.id, alignment.id, 'recover-marker');
      return true;
    });
    const first = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      retireScheduledBaseline,
      assertRouteCurrent: guard,
    }, 'recover-marker', { scheduled: true });
    expect(first).toEqual({ switched: false });
    expect(readModelGroupSessionBinding('recover-marker')?.pickedKey).toBe(fromKey);
    expect(readModelGroupSessionBinding('recover-marker')?.alignment).toBeUndefined();
    expect(readModelGroupSessionBinding('recover-marker')?.recoveryTargetKey).toBe(targetKey);
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, 'recover-marker');
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding('recover-marker')?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding('recover-marker')?.recoveryTargetKey).toBeUndefined();
  });

  it('evaluates image routing after repairing a recovered binding', async () => {
    const sessionId = 'recover-image';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const evaluateTurnRouting = vi.fn(async () => ({
      action: 'switch' as const, cause: 'image-input' as const, selection, groupName: 'Group',
      fromLabel: to.providerId, toLabel: from.providerId, crossEngine: false, crossLocation: false,
      target: { agentKind: from.agentKind, providerId: from.providerId, model: from.model, agentDeviceId: null },
    }));
    const applySameEngineRoute = vi.fn(async () => ({ effectiveProviderId: from.providerId }));
    const performCrossSwitch = vi.fn(async () => ({ switched: false }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute,
      performCrossSwitch,
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { hasImages: true });
    expect(result).toMatchObject({ switched: true, decision: { cause: 'image-input' } });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(applySameEngineRoute).toHaveBeenCalledWith(expect.objectContaining({ providerId: from.providerId }));
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(fromKey);
  });

  it('keeps the alignment retryable when scheduled baseline retirement fails before clearing it', async () => {
    prepare('retire-fail');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retireScheduledBaseline = vi.fn().mockRejectedValueOnce(
      Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }),
    );
    await expect(runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(async () => ({ switched: true })),
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      usesLocalSubscriptionAccounts: () => true,
      retireScheduledBaseline,
      assertRouteCurrent: vi.fn(),
    }, 'retire-fail', { scheduled: true })).rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
    expect(retireScheduledBaseline).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding('retire-fail')?.pickedKey).toBe(fromKey);
    expect(readModelGroupSessionBinding('retire-fail')?.alignment).toEqual(alignment);
    const retargetScheduledBaseline = vi.fn(async () => true);
    const second = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
    }, 'retire-fail', { scheduled: true });
    expect(second).toEqual({ switched: false });
    expect(retargetScheduledBaseline).toHaveBeenCalledWith('retire-fail', rawBaseline, {
      agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null,
    });
    expect(readModelGroupSessionBinding('retire-fail')?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding('retire-fail')?.alignment).toBeUndefined();
  });

  it('rejects an accountless recovery marker while the live account still matches its source baseline', async () => {
    const sessionId = 'recover-accountless-source-unchanged';
    const fromAccountKey = modelGroupCandidateKey({ ...from, accountId: 'acct-a' });
    const accountlessKey = modelGroupCandidateKey(from);
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, accountlessKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, accountId: 'acct-a', effort: null, fastMode: false,
    });
    const retire = vi.fn(async () => true);
    const bind = vi.fn(bindModelGroupSession);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: from.providerId, model: from.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => 'acct-a',
      retire,
      bind,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).resolves.toBe(false);
    expect(retire).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({
      pickedKey: fromAccountKey, recoveryTargetKey: accountlessKey,
    });
  });

  it('keeps an accountless binding when an explicit-account peer is configured', () => {
    const sessionId = 'reconcile-accountless-mixed';
    const accountlessKey = modelGroupCandidateKey(to);
    expect(bindModelGroupSession(sessionId, selection, accountlessKey, now - 10)).toBe(true);
    const binding = readModelGroupSessionBinding(sessionId)!;
    expect(reconcileScheduledBindingTarget({
      binding,
      baseline: {
        agentKind: 'codex', providerId: to.providerId, model: to.model,
        agentDeviceId: null, accountId: 'acct-a',
      },
      profile: { agentDeviceId: null },
      candidates: () => [{ ...to, accountId: 'acct-a' }, to],
    })).toBeNull();
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(accountlessKey);
  });

  it('completes a matching alignment while reconciling and preserves a different target', () => {
    const matching = { alignment: { id: 'g'.repeat(64), routeId: selection.id, targetKey } };
    expect(reconcileAlignmentOptions(matching, targetKey)).toEqual({ completeAlignment: matching.alignment });
    const accountlessTarget = modelGroupCandidateKey(to);
    const accountTarget = modelGroupCandidateKey({ ...to, accountId: 'acct-b' });
    expect(reconcileAlignmentOptions({ alignment: matching.alignment }, accountTarget))
      .toEqual({ preserveAlignment: matching.alignment });
    expect(reconcileAlignmentOptions({ alignment: { ...matching.alignment, targetKey: accountlessTarget } }, accountTarget))
      .toEqual({ preserveAlignment: matching.alignment });
    const otherTarget = modelGroupCandidateKey({ ...to, model: 'other-model' });
    expect(reconcileAlignmentOptions(matching, otherTarget)).toEqual({ preserveAlignment: matching.alignment });
    expect(reconcileAlignmentOptions({}, targetKey)).toEqual({});
  });

  it('preserves a newer alignment added while marker retirement awaits', async () => {
    const sessionId = 'marker-retire-alignment';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const newerAlignment = {
      id: 'd'.repeat(64), routeId: selection.id,
      targetKey: modelGroupCandidateKey({ ...to, model: 'newer-model' }),
    };
    const retireScheduledBaseline = vi.fn(async () => {
      const current = readModelGroupSessionBinding(sessionId)!;
      expect(setModelGroupAlignment([{ sessionId, from: current, alignment: newerAlignment }])).toBe(true);
      return true;
    });
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => undefined,
      evaluateTurnRouting: vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const })),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      retireScheduledBaseline,
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(retireScheduledBaseline).toHaveBeenCalledOnce();
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toEqual(newerAlignment);
  });

  it('reconciles a positively matched marker while preserving an existing newer alignment', async () => {
    const sessionId = 'marker-existing-alignment';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const newerAlignment = {
      id: 'e'.repeat(64), routeId: selection.id,
      targetKey: modelGroupCandidateKey({ ...to, model: 'newer-model' }),
    };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: newerAlignment }])).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        permissionMode: 'default',
      }),
      readTaskAccount: () => undefined,
      evaluateTurnRouting: vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const })),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toEqual(newerAlignment);
  });

  it('reconciles a committed baseline target while keeping a newer alignment plan', () => {
    const sessionId = 'reconcile-preserve-alignment';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const newerAlignment = {
      id: 'f'.repeat(64), routeId: selection.id,
      targetKey: modelGroupCandidateKey({ ...to, model: 'newer-model' }),
    };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: newerAlignment }])).toBe(true);
    const key = reconcileScheduledBindingTarget({
      binding: readModelGroupSessionBinding(sessionId),
      baseline: {
        agentKind: 'codex', providerId: to.providerId, model: to.model,
        agentDeviceId: null, accountId: null,
      },
      profile: { agentDeviceId: null },
      candidates: () => [from, to],
    });
    expect(key).toBe(targetKey);
    const saved = bindModelGroupSession(sessionId, selection, key!, now, {
      preserveAlignment: newerAlignment,
    });
    expect(saved).toBe(true);
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({
      pickedKey: targetKey, alignment: newerAlignment,
    });
  });

  it('recovers the explicit account candidate over an accountless peer', () => {
    const sessionId = 'reconcile-explicit-mixed';
    const fromAccountKey = modelGroupCandidateKey({ ...to, accountId: 'acct-a' });
    const toAccountKey = modelGroupCandidateKey({ ...to, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    const binding = readModelGroupSessionBinding(sessionId)!;
    expect(reconcileScheduledBindingTarget({
      binding,
      baseline: {
        agentKind: 'codex', providerId: to.providerId, model: to.model,
        agentDeviceId: null, accountId: 'acct-b',
      },
      profile: { agentDeviceId: null },
      candidates: () => [{ ...to, accountId: 'acct-b' }, to],
    })).toBe(toAccountKey);
  });

  it('logs the recovery probe failure before retaining the marker', async () => {
    prepare('probe-fail');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    let reads = 0;
    const result = await runModelGroupBeforeSend({
      readSession: async () => {
        reads += 1;
        if (reads === 1) return {
          ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
        };
        throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
      },
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(async () => { throw new Error('switch failed'); }),
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      usesLocalSubscriptionAccounts: () => true,
      assertRouteCurrent: vi.fn(),
    }, 'probe-fail', { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(logs.warn).toHaveBeenCalledWith('model group recovery probe failed', {
      sessionId: 'probe-fail', stage: 'recovery-probe', code: 'SQLITE_BUSY',
    });
    expect(readModelGroupSessionBinding('probe-fail')?.recoveryTargetKey).toBe(targetKey);
  });

  it('blocks bootstrap and keeps recovery state when the final binding save fails', async () => {
    prepare('save-fail');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const bootstrapSwitchedSession = vi.fn(async () => {});
    const originalBind = sessionBindings.bindModelGroupSession;
    const bindSpy = vi.spyOn(sessionBindings, 'bindModelGroupSession').mockImplementation((...args) =>
      args[0] === 'save-fail' ? false : originalBind(...args));
    try {
      await expect(runModelGroupBeforeSend({
        readSession: async () => ({
          ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
        }),
        evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
        applySameEngineRoute: vi.fn(),
        performCrossSwitch: vi.fn(async () => ({ switched: true })),
        commitRoutePick: vi.fn(),
        writeSwitchNote: vi.fn(async () => {}),
        describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
        usesLocalSubscriptionAccounts: () => true,
        retireScheduledBaseline: vi.fn(async () => true),
        bootstrapSwitchedSession,
        assertRouteCurrent: vi.fn(),
      }, 'save-fail', { scheduled: true, bootstrapAfterSwitch: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(bootstrapSwitchedSession).not.toHaveBeenCalled();
      expect(readModelGroupSessionBinding('save-fail')?.recoveryTargetKey).toBe(targetKey);
    } finally {
      bindSpy.mockRestore();
    }
  });

  it('does not recover an accountless alignment while the live route still matches its source baseline', async () => {
    const sessionId = 'recover-accountless-unexecuted';
    const sameBase = { agentKind: 'codex' as const, providerId: to.providerId, model: to.model };
    const accountAKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    expect(bindModelGroupSession(sessionId, selection, accountAKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const pending = { id: 'd'.repeat(64), routeId: selection.id, targetKey };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-a', effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-a',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(accountAKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toEqual(pending);
  });

  it.each([true, false])('does not recover an accountless alignment while its account-reset switch is unexecuted (baseline=%s)', async withBaseline => {
    const sessionId = `recover-accountless-unexecuted-${withBaseline}`;
    const sameBase = { agentKind: 'codex' as const, providerId: to.providerId, model: to.model };
    const accountAKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    expect(bindModelGroupSession(sessionId, selection, accountAKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const pending = { id: 'e'.repeat(64), routeId: selection.id, targetKey };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        ...(withBaseline ? { scheduledModelBaseline: rawBaseline } : {}), permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-a',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(async () => ({ effectiveProviderId: to.providerId })),
      performCrossSwitch: vi.fn(async () => ({ switched: false })),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(accountAKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toEqual(pending);
  });

  it('recovers a marked switch when the old scheduled baseline still exists and the plan is gone', async () => {
    const sessionId = 'recover-marker-baseline';
    prepare(sessionId);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    expect(clearModelGroupAlignments(selection.id, alignment.id, sessionId)).toBe(1);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retireScheduledBaseline = vi.fn(async () => true);
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      retireScheduledBaseline,
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).not.toHaveBeenCalled();
    expect(retireScheduledBaseline).toHaveBeenCalledWith(sessionId, rawBaseline, {
      agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null,
    }, expect.any(Function));
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKey);
    expect(readModelGroupSessionBinding(sessionId)?.recoveryTargetKey).toBeUndefined();
  });

  it('blocks a marker-only send when scheduled baseline retirement fails', async () => {
    const sessionId = 'recover-marker-baseline-retire-fail';
    prepare(sessionId);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    expect(clearModelGroupAlignments(selection.id, alignment.id, sessionId)).toBe(1);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retireScheduledBaseline = vi.fn().mockRejectedValueOnce(
      Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }),
    );
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    await expect(runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      retireScheduledBaseline,
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true })).rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
    expect(retireScheduledBaseline).toHaveBeenCalledTimes(1);
    expect(evaluateTurnRouting).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(fromKey);
    expect(readModelGroupSessionBinding(sessionId)?.recoveryTargetKey).toBe(targetKey);
  });

  it('discards a prepared recovery marker when the switch fails before mutation', async () => {
    const sessionId = 'recover-marker-switch-failed';
    prepare(sessionId);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const performCrossSwitch = vi.fn(async () => { throw new Error('EACCES'); });
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch,
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      usesLocalSubscriptionAccounts: () => true,
      retireScheduledBaseline: vi.fn(async () => true),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(readModelGroupSessionBinding(sessionId)?.recoveryTargetKey).toBeUndefined();
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toEqual(alignment);
  });

  it('keeps a prepared recovery marker when the switch commits before the post-write guard fails', async () => {
    const sessionId = 'recover-marker-committed';
    prepare(sessionId);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    let liveRow = {
      ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
    };
    const performCrossSwitch = vi.fn(async () => {
      liveRow = { ...liveRow, providerId: to.providerId, model: to.model };
      throw new Error('admission revoked');
    });
    const result = await runModelGroupBeforeSend({
      readSession: async () => liveRow,
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch,
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      usesLocalSubscriptionAccounts: () => true,
      retireScheduledBaseline: vi.fn(async () => true),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(readModelGroupSessionBinding(sessionId)?.recoveryTargetKey).toBe(targetKey);
  });

  it('keeps a prepared recovery marker when cleanup is fenced by an owner change', async () => {
    const sessionId = 'recover-marker-fenced';
    prepare(sessionId);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    let guardCalls = 0;
    const guard = vi.fn(() => {
      guardCalls += 1;
      if (guardCalls >= 2) throw new Error('stale owner');
    });
    expect(await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(async () => { throw new Error('EACCES'); }),
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      usesLocalSubscriptionAccounts: () => true,
      retireScheduledBaseline: vi.fn(async () => true),
      assertRouteCurrent: guard,
    }, sessionId, { scheduled: true })).toEqual({ switched: false });
    expect(readModelGroupSessionBinding(sessionId)?.recoveryTargetKey).toBe(targetKey);
  });

  it('refuses a recovery marker whose account differs from the live task account', async () => {
    const sessionId = 'recover-account-mismatch';
    const fromAccountKey = modelGroupCandidateKey({ ...from, accountId: 'acct-a' });
    const toAccountKey = modelGroupCandidateKey({ ...from, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, toAccountKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, accountId: 'acct-a', effort: null, fastMode: false,
    });
    const retire = vi.fn(async () => true);
    const bind = vi.fn(bindModelGroupSession);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: from.providerId, model: from.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => 'acct-a',
      retire,
      bind,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).resolves.toBe(false);
    expect(retire).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({
      pickedKey: fromAccountKey, recoveryTargetKey: toAccountKey,
    });
  });

  it('does not write a recovered binding after the owner changes during retirement', async () => {
    const sessionId = 'recover-owner-changed';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    let currentOwner = 'owner-a';
    const bind = vi.fn(bindModelGroupSession);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => undefined,
      retire: async () => { currentOwner = 'owner-b'; return true; },
      bind,
      captureOwner: () => currentOwner,
      ownerMatches: owner => owner === currentOwner,
      logWarn: vi.fn(),
    })).rejects.toThrow('Account changed during scheduled model selection');
    expect(bind).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({
      pickedKey: fromKey, recoveryTargetKey: targetKey,
    });
  });

  it('does not apply the switch or retire the baseline when the recovery marker cannot be saved', async () => {
    const sessionId = 'recover-marker-unsaved';
    prepare(sessionId);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const retireScheduledBaseline = vi.fn(async () => true);
    const markSpy = vi.spyOn(sessionBindings, 'markModelGroupRecoveryTarget').mockReturnValue(false);
    try {
      const result = await runModelGroupBeforeSend({
        readSession: async () => ({
          ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
        }),
        evaluateTurnRouting: vi.fn(async () => ({ ...alignmentDecision(), alignment })),
        applySameEngineRoute: vi.fn(),
        performCrossSwitch,
        commitRoutePick: vi.fn(),
        writeSwitchNote: vi.fn(async () => {}),
        describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
        usesLocalSubscriptionAccounts: () => true,
        retireScheduledBaseline,
        assertRouteCurrent: vi.fn(),
      }, sessionId, { scheduled: true });
      expect(result).toEqual({ switched: false });
      expect(markSpy).toHaveBeenCalled();
      expect(performCrossSwitch).not.toHaveBeenCalled();
      expect(retireScheduledBaseline).not.toHaveBeenCalled();
      expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(fromKey);
      expect(readModelGroupSessionBinding(sessionId)?.alignment).toEqual(alignment);
    } finally {
      markSpy.mockRestore();
    }
  });

  it('blocks the send when clearing an unmatched recovery marker fails', async () => {
    const sessionId = 'recover-marker-clear-fail';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const clearSpy = vi.spyOn(sessionBindings, 'clearModelGroupRecoveryTarget').mockReturnValue(false);
    try {
      await expect(runModelGroupBeforeSend({
        readSession: async () => ({
          ...row, contextTokens: 0, contextWindow: 128_000,
          permissionMode: 'default',
        }),
        evaluateTurnRouting: vi.fn(),
        applySameEngineRoute: vi.fn(),
        performCrossSwitch: vi.fn(),
        commitRoutePick: vi.fn(),
        assertRouteCurrent: vi.fn(),
      }, sessionId, { scheduled: true })).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
      expect(clearSpy).toHaveBeenCalledWith(sessionId);
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('blocks recovery when saving the recovered binding fails', async () => {
    const sessionId = 'recover-bind-fail';
    prepare(sessionId);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    expect(clearModelGroupAlignments(selection.id, alignment.id, sessionId)).toBe(1);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retireScheduledBaseline = vi.fn(async () => true);
    const originalBind = sessionBindings.bindModelGroupSession;
    const bindSpy = vi.spyOn(sessionBindings, 'bindModelGroupSession').mockImplementation((...args) =>
      args[0] === sessionId ? false : originalBind(...args));
    try {
      await expect(runModelGroupBeforeSend({
        readSession: async () => ({
          ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
          scheduledModelBaseline: rawBaseline, permissionMode: 'default',
        }),
        evaluateTurnRouting: vi.fn(),
        applySameEngineRoute: vi.fn(),
        performCrossSwitch: vi.fn(),
        commitRoutePick: vi.fn(),
        retireScheduledBaseline,
        assertRouteCurrent: vi.fn(),
      }, sessionId, { scheduled: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(readModelGroupSessionBinding(sessionId)).toMatchObject({
        pickedKey: fromKey, recoveryTargetKey: targetKey,
      });
    } finally {
      bindSpy.mockRestore();
    }
  });

  it('recovers the committed explicit account when an accountless peer is also configured', async () => {
    const sessionId = 'recover-explicit-mixed';
    const sameBase = { agentKind: 'codex' as const, providerId: to.providerId, model: to.model };
    const fromKeyAcct = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    const targetKeyAcct = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromKeyAcct, now - 10)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-b', effort: null, fastMode: false,
    });
    vi.mocked(readModelGroupsConfigForSelected).mockReturnValueOnce({
      routes: [{ ...config.routes[0], candidates: [{ ...to, accountId: 'acct-b' }, to] }],
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: to.providerId, model: to.model, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetKeyAcct);
  });

  it('does not recover an account marker while the native session still belongs to the source account', async () => {
    const sessionId = 'recover-native-source';
    const sameBase = { agentKind: 'codex' as const, providerId: from.providerId, model: from.model };
    const fromAccountKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    const toAccountKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, toAccountKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, accountId: 'acct-a', effort: null, fastMode: false,
    });
    const retire = vi.fn(async () => true);
    const bind = vi.fn(bindModelGroupSession);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: from.providerId, model: from.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      nativeSessionId: 'sdk-a',
      readTaskAccount: (_providerId, nativeSessionId) => nativeSessionId === 'sdk-a' ? 'acct-a' : 'acct-b',
      retire,
      bind,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).resolves.toBe(false);
    expect(retire).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({
      pickedKey: fromAccountKey, recoveryTargetKey: toAccountKey,
    });
  });

  it('rolls back an unmatched recovery marker and prepared task account before alignment-only routing', async () => {
    const sessionId = 'recover-unmatched-account';
    const sameBase = { agentKind: 'codex' as const, providerId: from.providerId, model: from.model };
    const fromAccountKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    const toAccountKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, toAccountKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, accountId: 'acct-a', effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'no-alternative' as const }));
    const clearPreparedTaskAccount = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-a',
      clearPreparedTaskAccount,
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledOnce();
    expect(clearPreparedTaskAccount).toHaveBeenCalledWith(sessionId, from.providerId);
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({ pickedKey: fromAccountKey });
    expect(readModelGroupSessionBinding(sessionId)?.recoveryTargetKey).toBeUndefined();
  });

  it('rolls back an unmatched recovery marker and prepared task account on ordinary sends', async () => {
    const sessionId = 'recover-unmatched-account-ordinary';
    const sameBase = { agentKind: 'codex' as const, providerId: from.providerId, model: from.model };
    const fromAccountKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    const toAccountKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, toAccountKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const clearPreparedTaskAccount = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-a',
      clearPreparedTaskAccount,
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId);
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledOnce();
    expect(clearPreparedTaskAccount).toHaveBeenCalledWith(sessionId, from.providerId);
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({ pickedKey: fromAccountKey });
    expect(readModelGroupSessionBinding(sessionId)?.recoveryTargetKey).toBeUndefined();
  });

  it('keeps the send blocked when scheduled recovery cannot retire the baseline', async () => {
    const sessionId = 'recover-retire-throws';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retire = vi.fn(async () => { throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }); });
    const bind = vi.fn(bindModelGroupSession);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => undefined,
      retire,
      bind,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(bind).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({ pickedKey: fromKey, recoveryTargetKey: targetKey });
  });

  it('blocks the send when committed-binding retirement reports no committed baseline', async () => {
    const sessionId = 'recover-retire-false';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retire = vi.fn(async () => false);
    const bind = vi.fn(bindModelGroupSession);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => undefined,
      retire,
      bind,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(bind).not.toHaveBeenCalled();
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({ pickedKey: fromKey, recoveryTargetKey: targetKey });
  });

  it('passes the admission guard through retirement and rechecks it before binding', async () => {
    const sessionId = 'recover-guard';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const steps: string[] = [];
    let guardCalls = 0;
    const assertCurrent = vi.fn(() => {
      guardCalls += 1;
      steps.push(`guard:${guardCalls}`);
      if (guardCalls >= 2) throw new Error('admission revoked');
    });
    const retire = vi.fn(async (_sid: string, _raw: string, _target: unknown, check?: () => void) => {
      steps.push('retire');
      check?.();
      return true;
    });
    const bind = vi.fn(bindModelGroupSession);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => undefined,
      retire,
      bind,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      assertCurrent,
      logWarn: vi.fn(),
    })).rejects.toThrow('admission revoked');
    expect(steps).toEqual(['retire', 'guard:1', 'guard:2']);
    expect(retire.mock.calls[0]?.[3]).toBe(assertCurrent);
    expect(bind).not.toHaveBeenCalled();
  });

  it('does not treat a task pin as native switch completion evidence', async () => {
    const sessionId = 'recover-native-missing';
    const sameBase = { agentKind: 'codex' as const, providerId: from.providerId, model: from.model };
    const fromAccountKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    const toAccountKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, toAccountKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, accountId: 'acct-a', effort: null, fastMode: false,
    });
    const retire = vi.fn(async () => true);
    const bind = vi.fn(bindModelGroupSession);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: from.providerId, model: from.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      nativeSessionId: 'sdk-a',
      readTaskAccount: () => 'acct-b',
      readNativeAccount: () => undefined,
      retire,
      bind,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).resolves.toBe(false);
    expect(retire).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });

  it('preserves a newer alignment while recovering an older marker', async () => {
    const sessionId = 'recover-newer-alignment';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    const newerAlignment = {
      id: 'b'.repeat(64), routeId: selection.id,
      targetKey: modelGroupCandidateKey({ ...to, model: 'newer-model' }),
    };
    const bound = readModelGroupSessionBinding(sessionId)!;
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: newerAlignment }])).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => undefined,
      retire: async () => true,
      bind: bindModelGroupSession,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).resolves.toBe(true);
    const next = readModelGroupSessionBinding(sessionId);
    expect(next?.pickedKey).toBe(targetKey);
    expect(next?.alignment).toEqual(newerAlignment);
  });

  it('blocks the send when the retirement state probe fails', async () => {
    const sessionId = 'recover-probe-fails';
    prepare(sessionId);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    let reads = 0;
    await expect(runModelGroupBeforeSend({
      readSession: async () => {
        reads += 1;
        if (reads === 1) return {
          ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
        };
        throw Object.assign(new Error('busy'), { code: 'SQLITE_BUSY' });
      },
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(async () => ({ switched: true })),
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      usesLocalSubscriptionAccounts: () => true,
      retireScheduledBaseline: vi.fn(async () => false),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true })).rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
  });

  it('re-reads the current alignment after asynchronous retirement', async () => {
    const sessionId = 'recover-alignment-refresh';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment }])).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const newerAlignment = {
      id: 'c'.repeat(64), routeId: selection.id,
      targetKey: modelGroupCandidateKey({ ...to, model: 'replacement-model' }),
    };
    const retire = vi.fn(async () => {
      expect(clearModelGroupAlignments(selection.id, alignment.id, sessionId)).toBe(1);
      const current = readModelGroupSessionBinding(sessionId)!;
      expect(setModelGroupAlignment([{ sessionId, from: current, alignment: newerAlignment }])).toBe(true);
      return true;
    });
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => undefined,
      readBinding: () => readModelGroupSessionBinding(sessionId),
      retire,
      bind: bindModelGroupSession,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).resolves.toBe(true);
    const next = readModelGroupSessionBinding(sessionId);
    expect(next?.pickedKey).toBe(targetKey);
    expect(next?.alignment).toEqual(newerAlignment);
  });

  it('does not complete a retained alignment from a task pin without native evidence', async () => {
    const sessionId = 'recover-task-pin-retained';
    const accountA = { ...from, accountId: 'acct-a' };
    const accountB = { ...from, accountId: 'acct-b' };
    const fromAccountKey = modelGroupCandidateKey(accountA);
    const targetAccountKey = modelGroupCandidateKey(accountB);
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const pending = { id: 'c'.repeat(64), routeId: selection.id, targetKey: targetAccountKey };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: pending }])).toBe(true);
    const evaluateTurnRouting = vi.fn(async () => ({ action: 'keep' as const, reason: 'unbound' as const }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: from.providerId, model: from.model, sdkSessionId: 'sdk-a',
        contextTokens: 0, contextWindow: 128_000, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-b',
      readNativeAccount: () => undefined,
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(evaluateTurnRouting).toHaveBeenCalledTimes(1);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(fromAccountKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toEqual(pending);
  });

  it('records alignment completion when recovering a retained alignment', async () => {
    const sessionId = 'recover-retained-alignment';
    expect(bindModelGroupSession(sessionId, selection, fromKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment }])).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, targetKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retire = vi.fn(async () => true);
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => undefined,
      retire,
      bind: bindModelGroupSession,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).resolves.toBe(true);
    const next = readModelGroupSessionBinding(sessionId);
    expect(next?.pickedKey).toBe(targetKey);
    expect(next?.alignment).toBeUndefined();
    expect(next?.alignedAt).toBeGreaterThan(0);
  });

  it('preserves an accountless newer plan when recovering an explicit account marker', async () => {
    const sessionId = 'recover-accountless-plan';
    const sameBase = { agentKind: 'codex' as const, providerId: to.providerId, model: to.model };
    const accountAKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    const accountBKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    const accountlessKey = modelGroupCandidateKey(sameBase);
    expect(bindModelGroupSession(sessionId, selection, accountAKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const accountlessPlan = { id: 'a'.repeat(64), routeId: selection.id, targetKey: accountlessKey };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: accountlessPlan }])).toBe(true);
    expect(markModelGroupRecoveryTarget(sessionId, accountBKey)).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: to.providerId, model: to.model,
      agentDeviceId: null, accountId: 'acct-a', effort: null, fastMode: false,
    });
    await expect(recoverScheduledCommittedBinding({
      sessionId,
      rawBaseline,
      profile: { agentKind: 'codex', providerId: to.providerId, model: to.model, agentDeviceId: null },
      binding: readModelGroupSessionBinding(sessionId),
      readTaskAccount: () => 'acct-b',
      retire: async () => true,
      bind: bindModelGroupSession,
      captureOwner: () => 'owner-a',
      ownerMatches: () => true,
      logWarn: vi.fn(),
    })).resolves.toBe(true);
    const next = readModelGroupSessionBinding(sessionId);
    expect(next?.pickedKey).toBe(accountBKey);
    expect(next?.alignment).toEqual(accountlessPlan);
  });

  it('keeps the alignment retryable when scheduled baseline retirement returns false', async () => {
    prepare('retire-false');
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const retireScheduledBaseline = vi.fn().mockResolvedValueOnce(false);
    await expect(runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      evaluateTurnRouting: vi.fn(async () => alignmentDecision()),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(async () => ({ switched: true })),
      commitRoutePick: vi.fn(),
      writeSwitchNote: vi.fn(async () => {}),
      describeCause: (cause, detail) => describeModelGroupTurnSwitchCause(() => '', cause, detail),
      usesLocalSubscriptionAccounts: () => true,
      retireScheduledBaseline,
      assertRouteCurrent: vi.fn(),
    }, 'retire-false', { scheduled: true })).rejects.toMatchObject({ code: 'HARNESS_SWITCH_NOT_READY' });
    expect(readModelGroupSessionBinding('retire-false')?.pickedKey).toBe(fromKey);
    expect(readModelGroupSessionBinding('retire-false')?.alignment).toEqual(alignment);
  });

  it('retargets an accountless alignment with tuning override without retiring the override', async () => {
    const sessionId = 'accountless-tuning-override';
    const sameBase = { agentKind: 'codex' as const, providerId: from.providerId, model: from.model };
    const accountAKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    expect(bindModelGroupSession(sessionId, selection, accountAKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const pending = { id: 'f'.repeat(64), routeId: selection.id, targetKey: fromKey };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, accountId: 'acct-a', effort: 'high', fastMode: false,
    });
    const retargetScheduledBaseline = vi.fn(async () => true);
    const evaluateTurnRouting = vi.fn(async () => alignmentDecision({ ...from }));
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, effort: 'low', fastMode: true, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-a',
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline,
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true });
    expect(result).toEqual({ switched: false });
    expect(retargetScheduledBaseline).toHaveBeenCalledWith(sessionId, rawBaseline, {
      agentKind: 'codex', providerId: from.providerId, model: from.model, agentDeviceId: null,
    }, expect.any(Function));
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(fromKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toBeUndefined();
  });

  it('blocks the send and keeps the plan when scheduled baseline retarget fails', async () => {
    const sessionId = 'accountless-retarget-false';
    const sameBase = { agentKind: 'codex' as const, providerId: from.providerId, model: from.model };
    const accountAKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    expect(bindModelGroupSession(sessionId, selection, accountAKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const pending = { id: '9'.repeat(64), routeId: selection.id, targetKey: fromKey };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, accountId: 'acct-a', effort: 'high', fastMode: false,
    });
    await expect(runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, effort: 'low', fastMode: true, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-a',
      evaluateTurnRouting: vi.fn(async () => alignmentDecision({ ...from })),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline: vi.fn(async () => false),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({ pickedKey: accountAKey, alignment: pending });
  });

  it('reconciles a retained accountless binding to an explicit baseline account', () => {
    const sameBase = { agentKind: 'codex' as const, providerId: from.providerId, model: from.model };
    const accountBKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-b' });
    expect(reconcileScheduledBindingTarget({
      binding: {
        selection, pickedKey: fromKey, at: now, undoneAlignmentId: '9'.repeat(64),
      },
      baseline: {
        agentKind: 'codex', providerId: from.providerId, model: from.model,
        agentDeviceId: null, accountId: 'acct-b',
      },
      profile: { agentDeviceId: null },
      candidates: () => [{ ...from, accountId: 'acct-b' }, from],
    })).toBe(accountBKey);
  });

  it('blocks the send and keeps the plan when scheduled baseline retarget rejects', async () => {
    const sessionId = 'accountless-retarget-reject';
    const sameBase = { agentKind: 'codex' as const, providerId: from.providerId, model: from.model };
    const accountAKey = modelGroupCandidateKey({ ...sameBase, accountId: 'acct-a' });
    expect(bindModelGroupSession(sessionId, selection, accountAKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const pending = { id: '8'.repeat(64), routeId: selection.id, targetKey: fromKey };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, accountId: 'acct-a', effort: 'high', fastMode: false,
    });
    await expect(runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, effort: 'low', fastMode: true, contextTokens: 0, contextWindow: 128_000,
        scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount: () => 'acct-a',
      evaluateTurnRouting: vi.fn(async () => alignmentDecision({ ...from })),
      applySameEngineRoute: vi.fn(),
      performCrossSwitch: vi.fn(),
      commitRoutePick: vi.fn(),
      retargetScheduledBaseline: vi.fn(async () => { throw Object.assign(new Error('locked'), { code: 'SQLITE_BUSY' }); }),
      assertRouteCurrent: vi.fn(),
    }, sessionId, { scheduled: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(readModelGroupSessionBinding(sessionId)).toMatchObject({ pickedKey: accountAKey, alignment: pending });
  });

  it('applies a retained account alignment on an ordinary send when the prepared task account matches the target', async () => {
    const sessionId = 'ordinary-account-alignment';
    const accountA = { ...from, accountId: 'acct-a' };
    const accountB = { ...from, accountId: 'acct-b' };
    const fromAccountKey = modelGroupCandidateKey(accountA);
    const targetAccountKey = modelGroupCandidateKey(accountB);
    expect(bindModelGroupSession(sessionId, selection, fromAccountKey, now - 10)).toBe(true);
    const bound = readModelGroupSessionBinding(sessionId)!;
    const pending = { id: 'b'.repeat(64), routeId: selection.id, targetKey: targetAccountKey };
    expect(setModelGroupAlignment([{ sessionId, from: bound, alignment: pending }])).toBe(true);
    const rawBaseline = JSON.stringify({
      scopeId: 'schedule', agentKind: 'codex', providerId: from.providerId, model: from.model,
      agentDeviceId: null, effort: null, fastMode: false,
    });
    const accountConfig: ModelGroupsConfig = {
      routes: [{ ...config.routes[0]!, candidates: [{ ...accountA, weight: 2 }, { ...accountB, weight: 6 }] }],
    };
    const readTaskAccount = (_sid: string, _providerId: string, nativeSessionId?: string | null) =>
      nativeSessionId === 'sdk-a' ? 'acct-a' : 'acct-b';
    const evaluateTurnRouting = vi.fn<RunModelGroupBeforeSendPorts['evaluateTurnRouting']>((id, current, turn) =>
      evaluateModelGroupBeforeSend({
        readBinding: readModelGroupBindingForDispatch,
        clearAlignment: (sid, expected) => { clearModelGroupAlignments(expected.routeId, expected.id, sid); },
        config: () => accountConfig,
        now: () => now,
        readTaskAccount,
        candidateFacts: async route => route.candidates.map(candidate => ({
          available: true, modelName: candidate.model, sourceName: candidate.providerId, contextWindow: 128_000, windows: null,
        })),
      }, id, current, turn));
    const performCrossSwitch = vi.fn(async () => ({ switched: true }));
    const retireScheduledBaseline = vi.fn(async () => true);
    const result = await runModelGroupBeforeSend({
      readSession: async () => ({
        ...row, providerId: from.providerId, model: from.model, sdkSessionId: 'sdk-a',
        contextTokens: 0, contextWindow: 128_000, scheduledModelBaseline: rawBaseline, permissionMode: 'default',
      }),
      readTaskAccount,
      evaluateTurnRouting,
      applySameEngineRoute: vi.fn(),
      performCrossSwitch,
      commitRoutePick: vi.fn(),
      retireScheduledBaseline,
      assertRouteCurrent: vi.fn(),
      usesLocalSubscriptionAccounts: () => true,
    }, sessionId);
    expect(result).toMatchObject({ switched: true, decision: { cause: 'alignment', target: { accountId: 'acct-b' } } });
    expect(performCrossSwitch).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acct-b', accountChanges: true }));
    expect(retireScheduledBaseline).toHaveBeenCalledOnce();
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(targetAccountKey);
    expect(readModelGroupSessionBinding(sessionId)?.alignment).toBeUndefined();
  });
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { parseGoalCommand } from '@cindy/maker-shared/goal-command';
import { createGhostCardTaskAutoArchive } from '@cindy/maker-shared/ghost-card-task-archive';
import { executeMobileGoalCommand, parseMobileDesktopCommand } from '@/session/desktopSlashCommands';
import { formatRemoteError, humanizeRemoteError } from '@/device-link/remoteStatus';
import { buildPeerAttachmentRef } from '@cindy/device-link';
import { attachmentPreparationFailureMessage, attachmentSendFailureCode } from '@/session/attachmentUploadFailure';
import { durableOutboxUploadUri, outboxAttachmentNeedsLocalBytes, removeOutboxFiles, retainOutboxFile } from '@/session/durableOutboxFiles';
import { evictDeviceProviders, fetchDeviceProviders, retainedProviderModelKey, type RetainedProviderCatalog } from '@/device-link/deviceProvidersCache';
import { blockedSessionModelAtSend } from '@/session/sessionModelAtSend';
import { beginOutboxBackgroundSend, endOutboxBackgroundSend, hasOutboxBackgroundSend, isPendingPlainText } from '@/session/outboxBackgroundSend';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { lateVoiceRefinementPatch, trackLateVoiceRefinement, type LateVoiceRefinement } from '@/session/lateVoiceRefinement';
import { createComposerVoiceDictationMarks } from '@/session/composerVoiceDictation';
import { captureOutboxTimelineAnchor, createDurableOutbox, isDurableOutboxHandedOff, type DurableOutboxRecord } from '@/session/durableOutbox';
import { incomingShareSlotOrder } from '@/session/mobileLocalAttachmentUpload';
import { composerDocumentProjectedText, emptyComposerDocument, normalizeComposerDocument, reconcileComposerProjectedText, serializeComposerDocument, slashCommandTextNode, textComposerDocument } from '@/session/composerDocument';
import { captureNewSessionOwner } from '@/session/newSessionForm';
import { reconcileNewSessionSubmitDraft } from '@/session/newSessionRuntimeReconciliation';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { deviceDisplayName, knownMobileDeviceName } from '@/device-link/deviceName';
import {
  applyHostModelGroupResult, applyHostModelGroupRoute, bindHostModelGroupSession, buildHostModelGroupRouteNote, hostModelGroupUnavailableText, isHostModelGroupFallbackBlocked,
  resolveHostModelGroup,
} from '@/session/hostModelGroups';
import { mobileSourceRouteForModel, type HostModelGroupsPayload } from '@/session/sourceRouteProviders';
import { applyPluginEnginePick, applyRemoteAgentPick, buildRemoteCreateSessionOptions, isExpandedModelGroupId } from '@/session/newSession';
import { nextHostModelGroupSyncKey } from '@/session/useNewSessionHostDefaults';
import { newSessionDraft } from './fixtures/newSession';
import { replaceCreatedSessionRoute } from '@/session/sessionDrawerNavigation';

const newSessionPath = 'app/sessions/new.tsx';
const newSessionSource = ts.createSourceFile(newSessionPath, readFileSync(resolve(process.cwd(), newSessionPath), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function callback(name: string, effect = false) {
  const source = newSessionSource;
  let body = '';
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name && node.initializer && ts.isCallExpression(node.initializer)) {
      body = node.initializer.arguments[0].getText(source);
    }
    if (effect && ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect' && node.arguments[0]?.getText(source).includes(name)) {
      body = node.arguments[0].getText(source);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!body) throw new Error(`Missing page callback ${name}`);
  return (bindings: Record<string, unknown>) => new Function(...Object.keys(bindings), ts.transpileModule(`return (${body});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(bindings));
}
const newCreate = callback('create');
const goalCreate = callback('createGoalSession');
const draftRoute = callback('activeDraftSourceRoute');
const restoreRoute = callback('modelGroupRestoreDeviceRef.current', true);
const syncRoute = callback('hostModelGroupSyncKeyRef.current', true);
const sessionSource = ts.createSourceFile('session.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let sendSource = '';
let readRouteParamSource = '';
function findSend(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'send') sendSource = node.getText(sessionSource);
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'readRouteParam') readRouteParamSource = node.getText(sessionSource);
  ts.forEachChild(node, findSend);
}
findSend(sessionSource);
if (!sendSource) throw new Error('Missing complete SessionScreen.send entry');
if (!readRouteParamSource) throw new Error('Missing SessionScreen.readRouteParam helper');
const compiledExisting = ts.transpileModule(`${readRouteParamSource}\n${sendSource}\nreturn send;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function newHarness(text = '/goal target', overrides: (bindings: Record<string, unknown>) => void = () => {}) {
  setMobileAuthOwner('test-user');
  const noop = vi.fn();
  const draft = { agentKind: 'pi', model: 'test-model', providerId: 'test-provider', workspaceKind: 'dialogue', workingDir: '', firstMessage: text, agentDeviceId: 'agent-device' };
  const bindings = {
    boundByokNeedsReselection: false, deviceDisplayName, knownMobileDeviceName,
    parseGoalCommand, parseMobileDesktopCommand,
    firstMessageRef: { current: text }, slashCommands: [], pendingGoalSkillRef: { current: null as string | null },
    creatingRef: { current: false }, mainCheckoutBusyRef: { current: false }, voiceIsBusy: false, attachmentsRef: { current: [] as unknown[] }, pendingUploads: [] as unknown[],
    createMessageSession: vi.fn(), createGoalSession: vi.fn(), hasAttachmentInput: vi.fn(() => false),
    setError: vi.fn(), setGoalError: vi.fn(), setContextSheetView: vi.fn(), setContextSheetOpen: vi.fn(), t: (key: string) => key,
    leaveForeignOutboxRecovery: () => false, goalBusy: false, runtimePendingRef: { current: false },
    selectedDeviceId: 'host', selectedDeviceName: 'Host', selectedDeviceRef: { current: 'host' },
    draft, remoteAgentPick: {}, deviceProvidersRef: { current: { ready: false } },
    prepareWorktreeCreateIntent: () => ({ applicable: false, enabled: false }), isWorktreeCreateIntentCurrent: () => true,
    setCreating: noop, setGoalBusy: noop, auth: { user: { id: 'test-user' } },
    setComposerVoiceHoldArmed: noop, firstMessageInputRef: { current: { blur: vi.fn() } }, Keyboard: { dismiss: vi.fn() },
    getMobileAuthOwner, isMobileAuthOwnerCurrent, captureNewSessionOwner,
    agentAuthVerdict: 'ready', applyRemoteAgentPick: (value: unknown) => value,
    pluginEnginePick: null, applyPluginEnginePick: (value: unknown) => value,
    createNewSessionId: () => 'new-goal-task', saveNewSessionPreferences: noop,
    beginSessionStart: noop, cancelSessionStart: noop, goalStartId: (id: string) => `goal:${id}`,
    getDeviceProvidersGen: () => 1, reconcileNewSessionSubmitDraft, targetAgentHasFast: () => false,
    withTransientRemoteRetry: (fn: () => Promise<unknown>) => fn(), openLink: noop, subscribe: vi.fn(async () => {}),
    buildRemoteCreateSessionOptions: (value: unknown) => value, normalizeCreateSessionResult: (value: unknown) => value,
    maker: { createSession: vi.fn(async () => ({ sessionId: 'new-goal-task' })),
      goal: { set: vi.fn(async () => {}) }, getSession: vi.fn(async () => ({ id: 'new-goal-task', title: 'Goal task' })) },
    collabDraft: null, remoteSessionStore: { upsertDeviceSession: noop, setPendingTitlePreview: noop },
    isDefaultDraftSessionTitle: () => false, waitForPendingUploads: noop,
    setAttachments: vi.fn(), setMediaAssetAttachments: noop, setAttachmentPreviews: noop, composerAnnotationsRef: { current: null },
    discardMobileUploadedAttachment: vi.fn(),
    patchDraft: vi.fn(), router: { replace: vi.fn() }, humanizeRemoteError,
    navigation: { isFocused: () => true }, replaceCreatedSessionRoute,
    modelGroupDraftEffort: null,
    effectiveModelGroupId: null as string | null,
    effectiveModelGroupName: null as string | null,
    activeDraftSourceRouteId: null as string | null,
    sourcePinned: false,
    hostModelGroupsPayload: null,
    attachedSourceRouteChoice: null, mobileSourceRouteForModel,
    basePillModelSummary: 'test-model',
    resolveHostModelGroup, applyHostModelGroupRoute, applyHostModelGroupResult, bindHostModelGroupSession, buildHostModelGroupRouteNote,
    hostModelGroupUnavailableText, isHostModelGroupFallbackBlocked,
    remoteAgentCatalogs: [], i18nInstance: { language: 'en' },
    confirmAgentUnauthenticated: vi.fn(async () => ({ unauthenticated: false, fresh: null })),
  };
  overrides(bindings);
  bindings.activeDraftSourceRouteId = draftRoute(bindings)()?.id ?? null;
  const submitGoal = vi.fn(goalCreate(bindings) as (input: { objective: string }) => Promise<void>);
  bindings.createGoalSession = submitGoal;
  return { bindings, run: newCreate(bindings) as () => Promise<void>, submitGoal };
}

function existingHarness(args = 'target') {
  const initial = textComposerDocument(`/goal ${args}`);
  const release = vi.fn();
  const noop = vi.fn();
  const session = { id: 'existing-task', agentKind: 'pi', model: 'test-model', permissionMode: 'ask', workingDir: '/test-workdir' };
  const bindings = {
    setError: vi.fn(), setGoalError: vi.fn(), t: (key: string) => key,
    isRemoteSessionMissing: () => false, readSessionRowNow: () => session, goalBusy: false, setGoalBusy: vi.fn(),
    executeMobileGoalCommand, unarchiveSessionAfterSend: vi.fn(), sessionId: 'existing-task', deviceId: 'host', deviceIdRef: { current: 'host' },
    taskAutoArchive: createGhostCardTaskAutoArchive(),
    params: {} as Record<string, string | string[] | undefined>,
    outboxSessionAliveRef: { current: 'existing-task' }, getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: () => true,
    maker: { goal: { set: vi.fn(async () => {}), clear: vi.fn(async () => {}), getStatus: vi.fn(async () => ({ status: 'active', objective: 'target' })) } },
    remoteSessionStore: {
      setGoalStatus: vi.fn(), acquireSessionMessageWork: vi.fn(() => ({ release })), getSessionDeviceId: () => 'host',
      getInputProjection: () => ({ pendingQueue: [], steeringQueueClientIds: [], queueAbortPending: false }),
      isSessionRunning: () => false, getPendingInteractions: () => [], isCurrentReplyStreaming: () => false,
    }, setContextSheetView: vi.fn(), setContextSheetOpen: vi.fn(),
    getCurrentMobileOutboxRecords: () => [], isDurableOutboxHandedOff, sideChatBoundary: null, messageHandoffActive: false,
    captureOutboxTimelineAnchor, latestMessagesRef: { current: [] }, historyView: { view: { getSnapshot: () => null } },
    setGoalRestore: vi.fn(), router: { setParams: vi.fn() }, composerDocumentRef: { current: initial },
    composerInputRef: { current: { blur: vi.fn() } },
    setComposerVoiceHoldArmed: vi.fn(),
    Keyboard: { dismiss: vi.fn() },
    Platform: { OS: 'android' },
    composerDocumentsEqual: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
    applyComposerDocument: vi.fn(), normalizeComposerDocument, humanizeRemoteError,
    voiceDictationMarks: createComposerVoiceDictationMarks(), voiceDictationScope: () => 'existing-task',
    boundByokNeedsReselection: false, composerDraftHydrated: true, voiceState: 'idle', slashCommandsRef: { current: [] }, queueEditingRef: { current: null }, messageEditingRef: { current: null }, messageEditSubmittingRef: { current: false },
    composerDocumentProjectedText, serializeComposerDocument, reconcileComposerProjectedText, emptyComposerDocument,
    canUseComposer: true, canConfigureSessionModel: true, attachments: [] as unknown[], attachmentsRef: { current: [] as unknown[] }, pendingUploads: [],
    sendInFlightRef: { current: false }, sending: false, setSending: vi.fn((_sending: boolean) => {}), currentSession: session,
    beginSendHandoff: () => () => false,
    invalidateHistoryRecoveryNavigation: vi.fn(),
    outboxConnectionBlockedNow: () => false, getPendingUploadCount: () => 0,
    outboxRef: { current: [] }, remoteSessionRunning: false, currentTurnStreaming: false,
    offerMobileSessionRebalance: vi.fn(async () => {}), askMobileSessionRebalance: vi.fn(), invoke: vi.fn(),
    parseMobileLocalSystemCommand: () => null, parseMobileDesktopCommand, pendingSkillSelectionRef: { current: null },
    blockedSessionModelAtSend, remoteRetainedCatalog: undefined, remotePendingCatalog: undefined as RetainedProviderCatalog | undefined,
    composerDeviceProviders: { retainedCatalog: undefined as RetainedProviderCatalog | undefined },
    setModelSheetAgentKind: vi.fn(), setModelSheetOpen: vi.fn(),
    commandNeedsRemoteSession: () => false, extractMobileSessionReferences: () => [], selectMobileSessionRefsForHydration: () => [], outboxDispatchBlockedNow: () => false,
    runtimeOptions: { planModeSupported: true }, permissionModeOrAsk: (mode: string) => mode,
    dismissPromptRecommendation: noop, hydrateComposerMessageReferenceBodies: async (doc: unknown) => doc,
    resolvePastedSessionLinkLabel: noop, requestMessageListFollowLatest: noop, exitQuestionReading: noop, cancelRouteFocusJump: noop, noteLocalSend: noop, hasPastePlaceholders: () => false,
    beginOutboxAttachmentHandoff: async () => ({ prepare: async () => [], release: noop }),
    attachmentPreviews: {}, incomingShareSlotOrder, buildOutboxItem, trackLateVoiceRefinement, createOutboxClientId: () => 'ordinary-message',
    status: 'online', holdBackgroundConnection: () => noop, beginBackgroundWork: noop,
    isPendingPlainText, hasOutboxBackgroundSend: () => true, beginOutboxBackgroundSend: vi.fn(() => noop), mobileDebugLog: noop,
    persistComposerDraftBeforeDetach: vi.fn(async () => () => {}), persistDetachedComposerSend: vi.fn(async () => {}),
    mobileDurableOutbox: { add: vi.fn(async (_record: unknown) => {}), showLocalSave: vi.fn(), dismissLocalSave: vi.fn(), noteLocalSaveFailure: vi.fn(), getLocalSaves: () => [], getSnapshot: () => [] }, rememberSentAttachmentPreviews: noop,
    releaseUploadedSources: noop, setMediaAssetAttachments: noop, setAttachmentPreviews: noop,
    composerAnnotationsRef: { current: null }, setAttachments: noop, setAttachmentError: noop,
    voiceDictionaryLearningTrackerRef: { current: null }, formatRemoteError: String,
    pendingReplyScope: 'test-reply-scope',
    getPendingCompanionReplyQuote: () => null, clearSentCompanionReplyQuote: noop,
  };
  Object.assign(bindings.composerInputRef.current, {
    detachDraftForSend: vi.fn(async () => {
      bindings.applyComposerDocument(emptyComposerDocument());
      return true;
    }),
  });
  bindings.setSending = vi.fn((value: boolean) => { bindings.sending = value; });
  bindings.applyComposerDocument = vi.fn((doc: typeof initial) => { bindings.composerDocumentRef.current = doc; });
  return { bindings, release, run: (options?: { lateRefinement?: LateVoiceRefinement }) =>
    new Function(...Object.keys(bindings), compiledExisting)(...Object.values(bindings))(options) as Promise<void> };
}

describe('new task /goal page callback', () => {
  it.each(['restore', 'push'])('keeps the selected remote model after a stale route %s and late catalog', async (origin) => {
    const resolveModelGroup = vi.fn();
    const h = newHarness('/goal target', (bindings) => {
      const id = 'src:pool:A';
      const selection = { type: 'route', id };
      const pick = { agentKind: 'pi', providerId: 'p', model: 'B', deviceId: 'remote', effort: '', fastMode: false };
      Object.assign(bindings, {
        draft: newSessionDraft({ agentKind: 'pi', providerId: 'p', model: 'A', workspaceKind: 'dialogue' }),
        remoteAgentPick: pick, applyRemoteAgentPick, applyPluginEnginePick, buildRemoteCreateSessionOptions,
        newSessionPreferencesLoaded: true, isSharedTaskPeer: () => false, isExpandedModelGroupId,
        userTouchedRuntimeRef: { current: false }, modelGroupRestoreDeviceRef: { current: null },
        newSessionPreferences: origin === 'restore' ? { modelGroupByDevice: { host: { id } } } : {},
        hostModelGroupSyncKeyRef: { current: null }, nextHostModelGroupSyncKey,
        hostLiveModelGroup: { deviceId: 'host', pushed: true, selection },
        setAttachedSourceRouteChoice: (choice: unknown) => { bindings.attachedSourceRouteChoice = choice; },
        setPinnedSourceDeviceId: vi.fn(), setModelGroupChoice: vi.fn(), persistModelPreferences: vi.fn(),
      });
      Object.assign(bindings.maker as object, { resolveModelGroup });
      (origin === 'restore' ? restoreRoute : syncRoute)(bindings)();
      expect(bindings.attachedSourceRouteChoice).toEqual({ controlledDeviceId: 'host', id });
      expect(draftRoute(bindings)()).toBeNull();
      bindings.hostModelGroupsPayload = {
        groups: [], sourceRoutes: [], expandedRoutes: [{
          id, name: 'A', parent: { id: 'pool', name: 'Pool' },
          candidates: [{ agentKind: 'pi', providerId: 'p', model: 'A' }],
        }],
      } satisfies HostModelGroupsPayload;
    });
    await h.run();
    expect(h.bindings.setGoalError).toHaveBeenLastCalledWith(null);
    expect(resolveModelGroup).not.toHaveBeenCalled();
    expect(h.bindings.maker.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      agentKind: 'pi', model: 'B', providerId: 'p', agentDeviceId: 'remote',
    }));
  });

  it('creates one actual task and sets its Goal exactly once, preserving the handoff lock', async () => {
    const h = newHarness();
    await h.run();
    await h.run();
    expect(h.bindings.setGoalError).toHaveBeenLastCalledWith(null);
    expect(h.bindings.maker.createSession).toHaveBeenCalledOnce();
    expect(h.bindings.maker.goal.set).toHaveBeenCalledExactlyOnceWith({ sessionId: 'new-goal-task', objective: 'target' });
    expect(h.bindings.router.replace).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ sessionId: 'new-goal-task' }) }));
    expect(h.bindings.createMessageSession).not.toHaveBeenCalled();
  });
  it('preserves the diagnostic source when handing off a Goal task', async () => {
    const dispatch = vi.fn();
    const h = newHarness('/goal target', (bindings) => {
      bindings.navigation = {
        isFocused: () => true,
        dispatch,
        getState: () => ({
          type: 'stack',
          index: 2,
          routes: [
            { key: 'home', name: 'index' },
            { key: 'source', name: 'sessions/[sessionId]' },
            { key: 'editor', name: 'sessions/new', params: { sessionEntry: 'drillDown' } },
          ],
        }),
      };
    });
    await h.run();
    expect(dispatch).not.toHaveBeenCalled();
    expect(h.bindings.router.replace).toHaveBeenCalledExactlyOnceWith({
      pathname: '/sessions/[sessionId]',
      params: { sessionId: 'new-goal-task', deviceId: 'host', deviceName: 'Host', sessionEntry: 'drillDown' },
    });
  });
  it('lets a selected mode create the goal on its own source when the draft\'s agent is signed out', async () => {
    const h = newHarness('/goal target', (bindings) => {
      Object.assign(bindings, {
        remoteAgentPick: null,
        effectiveModelGroupId: 'daily',
        effectiveModelGroupName: 'Daily',
        confirmAgentUnauthenticated: vi.fn(async () => ({ unauthenticated: true, fresh: null })),
      });
      Object.assign(bindings.maker as object, {
        resolveModelGroup: vi.fn(async () => ({ outcome: 'routed', groupName: 'Daily', decisionId: 'd1', modelName: 'GPT', sourceName: 'Work',
          route: { agentKind: 'codex', providerId: 'openai-work', model: 'gpt-6', agentDeviceId: 'agent-device' }, why: 'order', trace: [] })),
        commitModelGroupDecision: vi.fn(async () => {}), bindModelGroupSession: vi.fn(async () => {}),
        writeModelGroupRouteNote: vi.fn(async () => {}),
      });
    });
    await h.run();
    expect(h.bindings.confirmAgentUnauthenticated).not.toHaveBeenCalled();
    expect(h.bindings.maker.createSession).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'codex', model: 'gpt-6', providerId: 'openai-work' }));
    const bind = (h.bindings.maker as unknown as { bindModelGroupSession: ReturnType<typeof vi.fn> }).bindModelGroupSession;
    expect(bind).toHaveBeenCalledOnce();
    expect(bind.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(h.bindings.maker.createSession).mock.invocationCallOrder[0]);
  });
  it('keeps a cold-start Goal draft retryable after a route lookup loses the link', async () => {
    const resolveModelGroup = vi.fn()
      .mockRejectedValueOnce(new Error('socket disconnected'))
      .mockResolvedValueOnce({ outcome: 'missing' });
    const harness = newHarness('/goal target', (bindings) => {
      Object.assign(bindings.draft as object, { model: '' });
      Object.assign(bindings, { remoteAgentPick: null, effectiveModelGroupId: 'daily', effectiveModelGroupName: 'Daily' });
      Object.assign(bindings.maker as object, { resolveModelGroup });
    });
    await harness.run();
    expect(harness.bindings.setGoalError).toHaveBeenLastCalledWith(expect.stringContaining('Try again'));
    expect(harness.bindings.firstMessageRef.current).toBe('/goal target');
    expect(harness.bindings.maker.createSession).not.toHaveBeenCalled();
    expect(harness.bindings.creatingRef.current).toBe(false);
    await harness.run();
    expect(resolveModelGroup).toHaveBeenCalledTimes(2);
    expect(harness.bindings.maker.createSession).not.toHaveBeenCalled();
    expect(harness.bindings.setGoalError).not.toHaveBeenLastCalledWith(expect.stringContaining('Try again'));
  });
  it.each(['openai', null])('blocks a goal when the draft would reuse an excluded credits provider (%s)', async providerId => {
    const harness = newHarness('/goal target', (bindings) => {
      Object.assign(bindings, { remoteAgentPick: null, effectiveModelGroupId: 'daily', effectiveModelGroupName: 'Daily' });
      Object.assign(bindings.draft as object, { agentDeviceId: undefined, agentKind: 'codex', providerId, model: 'gpt-5' });
      Object.assign(bindings.maker as object, { resolveModelGroup: async () => ({
        outcome: 'unavailable', groupName: 'Daily', blockedFallbackProviderIds: ['openai'],
        trace: [{ state: 'skipped', why: 'limited', providerId: 'openai', model: 'gpt-5' }],
      }) });
    });
    await harness.run();
    expect(harness.bindings.maker.createSession).not.toHaveBeenCalled();
    expect(harness.bindings.setGoalError).toHaveBeenLastCalledWith('models.modelGroups.picker.switchUnavailableWhy');
  });
  it('hard-stops mobile Goal creation instead of falling back when smart route hits belowReserve', async () => {
    const resolveModelGroup = vi.fn().mockResolvedValueOnce({
      outcome: 'unavailable',
      groupName: 'Daily',
      trace: [{
        agentKind: 'cc',
        providerId: 'claude',
        model: 'claude-opus-4-6',
        modelName: 'Claude Opus',
        sourceName: 'Main',
        state: 'skipped',
        why: 'limited',
        pickWhy: 'belowReserve',
        reservePercent: 10,
        quota: null,
      }],
    });
    const harness = newHarness('/goal target', (bindings) => {
      Object.assign(bindings, { remoteAgentPick: null, effectiveModelGroupId: 'daily', effectiveModelGroupName: 'Daily' });
      Object.assign(bindings.maker as object, { resolveModelGroup });
    });
    await harness.run();
    expect(harness.bindings.maker.createSession).not.toHaveBeenCalled();
    expect(harness.bindings.setGoalError).toHaveBeenLastCalledWith('models.modelGroups.picker.switchUnavailableWhy');
  });
  it('opens the existing panel for bare /goal without creating a task', async () => {
    const h = newHarness('/goal'); await h.run();
    expect(h.bindings.setContextSheetView).toHaveBeenCalledWith('goal');
    expect(h.bindings.maker.createSession).not.toHaveBeenCalled();
  });
  it.each(['clear', 'stop', 'off', 'cancel', 'reset', 'none'])('rejects %s without an existing task', async alias => {
    const h = newHarness(`/goal ${alias}`); await h.run();
    expect(h.bindings.setError).toHaveBeenCalledWith('session.new.goalCommandNeedsSession');
    expect(h.bindings.maker.createSession).not.toHaveBeenCalled();
  });
  it('hands a failed Goal set back to the created task with its objective, without replay', async () => {
    const h = newHarness(); h.bindings.maker.goal.set.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old host'));
    await h.run(); await h.run();
    expect(h.bindings.maker.createSession).toHaveBeenCalledOnce();
    expect(h.bindings.maker.goal.set).toHaveBeenCalledOnce();
    expect(h.bindings.router.replace).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ sessionId: 'new-goal-task', goalObjective: 'target', goalError: expect.any(String) }) }));
  });
  it('keeps attachments and the command draft instead of creating a task', async () => {
    const h = newHarness(); h.bindings.attachmentsRef.current = [{}]; await h.run();
    expect(h.bindings.firstMessageRef.current).toBe('/goal target');
    expect(h.bindings.setError).toHaveBeenCalledWith('session.screen.goalCommandAttachments');
    expect(h.bindings.maker.createSession).not.toHaveBeenCalled();
  });
  it('keeps the first-message draft and its ready attachment when the Goal sheet submits', async () => {
    const h = newHarness('Ordinary draft');
    const draft = { id: 'draft-file', name: 'draft.txt', category: 'file' };
    h.bindings.attachmentsRef.current = [draft];

    await h.submitGoal({ objective: 'Separate goal' });

    expect(h.bindings.discardMobileUploadedAttachment).not.toHaveBeenCalled();
    expect(h.bindings.maker.createSession).not.toHaveBeenCalled();
    expect(h.bindings.maker.goal.set).not.toHaveBeenCalled();
    expect(h.bindings.setGoalError).toHaveBeenLastCalledWith('session.screen.goalCommandAttachments');
    expect(h.bindings.setAttachments).not.toHaveBeenCalled();
    expect(h.bindings.patchDraft).not.toHaveBeenCalled();
    expect(h.bindings.router.replace).not.toHaveBeenCalled();
    expect(h.bindings.attachmentsRef.current).toEqual([draft]);
    expect(h.bindings.firstMessageRef.current).toBe('Ordinary draft');

    h.bindings.attachmentsRef.current = [];
    await h.submitGoal({ objective: 'Separate goal' });

    expect(h.bindings.maker.createSession).toHaveBeenCalledOnce();
    expect(h.bindings.maker.goal.set).toHaveBeenCalledExactlyOnceWith({ sessionId: 'new-goal-task', objective: 'Separate goal' });
    expect(h.bindings.discardMobileUploadedAttachment).not.toHaveBeenCalled();
  });
  it('keeps the Goal sheet from creating a task while the latest attachment input is still pending', async () => {
    const h = newHarness('Ordinary draft');
    h.bindings.hasAttachmentInput.mockReturnValue(true);

    await h.submitGoal({ objective: 'Separate goal' });

    expect(h.bindings.maker.createSession).not.toHaveBeenCalled();
    expect(h.bindings.waitForPendingUploads).not.toHaveBeenCalled();
    expect(h.bindings.setGoalError).toHaveBeenLastCalledWith('session.screen.goalCommandAttachments');
    expect(h.bindings.firstMessageRef.current).toBe('Ordinary draft');
  });
  it('creates a text-only Goal once for two quick form submissions', async () => {
    const h = newHarness('Ordinary draft');
    const first = h.submitGoal({ objective: 'Intentional goal' });
    const repeated = h.submitGoal({ objective: 'Intentional goal' });
    await Promise.all([first, repeated]);

    expect(h.bindings.maker.createSession).toHaveBeenCalledOnce();
    expect(h.bindings.maker.goal.set).toHaveBeenCalledExactlyOnceWith({ sessionId: 'new-goal-task', objective: 'Intentional goal' });
    expect(h.bindings.discardMobileUploadedAttachment).not.toHaveBeenCalled();
    expect(h.bindings.router.replace).toHaveBeenCalledOnce();
  });
  it('keeps /goal from sending while native attachment input precedes a visible upload', async () => {
    const h = newHarness();
    h.bindings.hasAttachmentInput.mockReturnValue(true);

    await h.run();

    expect(h.bindings.setError).toHaveBeenLastCalledWith('session.screen.goalCommandAttachments');
    expect(h.submitGoal).not.toHaveBeenCalled();
    expect(h.bindings.setContextSheetOpen).not.toHaveBeenCalled();
    expect(h.bindings.firstMessageRef.current).toBe('/goal target');
  });
  it('preserves an explicit same-name Skill selection', async () => {
    const h = newHarness(); h.bindings.pendingGoalSkillRef.current = 'goal'; await h.run();
    expect(h.bindings.createMessageSession).toHaveBeenCalledOnce();
    expect(h.bindings.maker.goal.set).not.toHaveBeenCalled();
  });
});

const attachmentFs = vi.hoisted(() => ({
  documentDirectory: 'file:///documents/',
  makeDirectoryAsync: async () => {},
  deleteAsync: async () => {},
  copyAsync: vi.fn(async () => {}),
  getInfoAsync: vi.fn(async () => ({ exists: false, size: 0 })),
}));
vi.mock('expo-file-system/legacy', () => attachmentFs);
vi.mock('expo-file-system', () => ({ Directory: class {} }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getAllKeys: async () => [] } }));

describe('existing task attachment send boundary', () => {
  it.each(['ATTACHMENT_HANDOFF_BUSY', 'ATTACHMENT_DELIVERING'])('reports %s as a busy attachment', async code => {
    const h = existingHarness();
    h.bindings.composerDocumentRef.current = textComposerDocument('draft');
    const setAttachmentError = vi.fn();
    const mobileDebugLog = vi.fn();
    Object.assign(h.bindings, {
      pendingUploads: [{ localId: 'upload' }], getPendingUploadCount: () => 1,
      beginOutboxAttachmentHandoff: async () => { throw new Error(code); },
      setAttachmentError, mobileDebugLog, attachmentPreparationFailureMessage, attachmentSendFailureCode,
    });
    await h.run();
    expect(h.bindings.mobileDurableOutbox.add).not.toHaveBeenCalled();
    expect(setAttachmentError).toHaveBeenCalledExactlyOnceWith('composer.upload.preparing');
    expect(mobileDebugLog).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', 'send attempt failed', {
      client: 'ordinary-message'.slice(-8), phase: 'attachment-prepare', reason: 'UPLOAD_FAILED',
    });
  });

  it.each([
    ['ready', 'attachment-retain', 'composer.upload.copyFailed'],
    ['pending', 'attachment-retain', 'composer.upload.copyFailed'],
    ['ready', 'attachment-source', 'session.screen.attachmentsNotCarriedBack'],
    ['pending', 'attachment-prepare', 'composer.upload.noImageRead'],
    ['pending', 'attachment-prepare', 'interaction.contextSheet.photoNotReadable'],
    ['pending', 'attachment-prepare', 'interaction.contextSheet.icloudTimeout'],
    ['pending', 'attachment-prepare', 'composer.upload.prepareFailed'],
    ['late', 'attachment-prepare', 'composer.upload.prepareFailed'],
    ['ready', 'outbox-save', 'session.outbox.saveFailed'],
    ['ready', 'attachment-retain', 'composer.upload.copyFailed', 'ENOSPC', 'UPLOAD_STORAGE_REJECTED'],
    ['ready', 'attachment-retain', 'composer.upload.copyFailed', 'EACCES', 'UPLOAD_UNAUTHORIZED'],
    ['ready', 'outbox-save', 'session.outbox.saveFailed', 'ENOSPC', 'UPLOAD_STORAGE_REJECTED'],
    ['ready', 'outbox-save', 'session.outbox.saveFailed', 'EACCES', 'UPLOAD_UNAUTHORIZED'],
  ] as const)('keeps the %s attachment and reports a safe %s failure before retry', async (state, phase, message, code = undefined, reason = undefined) => {
    const h = existingHarness();
    const ready = state === 'ready';
    const size = (ready ? 313 : 450) * 1024;
    const name = ready ? 'private.pdf' : 'private.png';
    const mimeType = ready ? 'application/pdf' : 'image/png';
    const source = { uri: 'file:///stage/' + name, name, size, mimeType, kind: ready ? 'file' : 'image' };
    const path = buildPeerAttachmentRef({ ticket: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sha256: 'a'.repeat(64), size, mimeType });
    const files = ready ? [{ id: 'attached', path, name, size, mimeType, category: 'document', ext: '.pdf' }] : [];
    const storage = { getAllKeys: async () => [], getItem: async () => null, setItem: vi.fn(async () => {}), removeItem: async () => {} };
    const store = createDurableOutbox(storage);
    await store.activate('owner');
    const mobileDebugLog = vi.fn();
    const setAttachmentError = vi.fn();
    const release = vi.fn();
    const prepare = vi.fn(async () => ready ? [] : [{ source, localId: 'upload' }]);
    let sourceAvailable = phase !== 'attachment-source';
    let awaitingPaste = state === 'late';
    h.bindings.composerDocumentRef.current = awaitingPaste ? textComposerDocument('draft') : emptyComposerDocument();
    Object.assign(h.bindings, {
      Platform: { OS: 'ios' }, getMobileAuthOwner: () => ({ accountKey: 'owner' }),
      attachments: files, attachmentsRef: { current: files }, getUploadedSource: () => sourceAvailable ? source : undefined,
      pendingUploads: ready || awaitingPaste ? [] : [{ localId: 'upload' }],
      getPendingUploadCount: () => ready || awaitingPaste ? 0 : 1,
      hasPastePlaceholders: () => awaitingPaste,
      waitForPastePlaceholdersSettled: async () => { awaitingPaste = false; },
      beginOutboxAttachmentHandoff: async () => ({ prepare, release }),
      formatRemoteError, mobileDebugLog, mobileDurableOutbox: store, setAttachmentError, attachmentPreparationFailureMessage, attachmentSendFailureCode,
      retainOutboxFile, removeOutboxFiles, durableOutboxUploadUri, outboxAttachmentNeedsLocalBytes,
    });
    attachmentFs.getInfoAsync.mockResolvedValue({ exists: true, size });
    const failure = Object.assign(new Error('Cannot write ' + source.uri), code ? { code } : {});
    if (phase === 'outbox-save') storage.setItem.mockRejectedValueOnce(failure);
    if (phase === 'attachment-retain') attachmentFs.copyAsync.mockRejectedValueOnce(failure);
    if (phase === 'attachment-prepare') prepare.mockRejectedValueOnce(
      message === 'composer.upload.prepareFailed' ? failure : new Error(message),
    );
    await h.run();
    expect(store.getSnapshot()).toHaveLength(0);
    expect(release).toHaveBeenCalledWith(false);
    expect(h.bindings.attachmentsRef.current).toEqual(files);
    expect(h.bindings.applyComposerDocument).not.toHaveBeenCalled();
    expect.soft(h.bindings.setError).toHaveBeenCalledExactlyOnceWith(null);
    expect.soft(setAttachmentError).toHaveBeenLastCalledWith(message);
    expect(mobileDebugLog).toHaveBeenCalledExactlyOnceWith('warn', 'device-link', 'send attempt failed', {
      client: 'ordinary-message'.slice(-8), phase, reason: reason ?? 'UPLOAD_FAILED',
    });
    sourceAvailable = true;
    await h.run();
    expect(store.getSnapshot()).toMatchObject([{ item: { sessionId: 'existing-task' }, uploads: [{ name, size }] }]);
    expect(setAttachmentError).toHaveBeenLastCalledWith(null);
    expect(mobileDebugLog).toHaveBeenLastCalledWith('debug', 'device-link', 'send saved on phone', expect.anything());
  });
});

describe('existing task /goal send boundary', () => {
  it('preserves the follow-up and opens reselection when only the retained catalog marks the model hidden', async () => {
    const h = existingHarness();
    const base = await fetchDeviceProviders('host', async () => ({ providers: [], deferredProviderIds: ['off'] }));
    try {
      h.bindings.composerDeviceProviders.retainedCatalog = {
        base, key: retainedProviderModelKey({ agent: 'pi', modelId: 'test-model', providerId: null }),
        payload: { providers: [], modelVisibilityOverrides: { 'pi:off:test-model': false } },
      };
      await h.run();
      expect(h.bindings.maker.goal.set).toHaveBeenCalledOnce();
      const draft = textComposerDocument('ordinary follow-up');
      h.bindings.composerDocumentRef.current = draft;
      await h.run();
      expect(h.bindings.setModelSheetAgentKind).toHaveBeenCalledWith('pi');
      expect(h.bindings.setModelSheetOpen).toHaveBeenCalledWith(true);
      expect(h.bindings.composerDocumentRef.current).toEqual(draft);
      expect(h.bindings.mobileDurableOutbox.add).not.toHaveBeenCalled();
    } finally {
      evictDeviceProviders('host');
    }
  });

  it.each([false, true])('preserves a normal draft while checking a pending hidden model (connection blocked: %s)', async blocked => {
    const h = existingHarness();
    h.bindings.outboxConnectionBlockedNow = () => blocked;
    const intent = { targetAgentKind: 'codex', model: 'next', providerId: 'off', agentDeviceId: 'executor' };
    Object.assign(h.bindings.currentSession, { agentSwitchIntent: intent });
    const draft = textComposerDocument('next message');
    h.bindings.composerDocumentRef.current = draft;
    const base = await fetchDeviceProviders('executor', async () => ({ providers: [], deferredProviderIds: ['off'] }));
    try {
      await h.run();
      expect(h.bindings.setError).toHaveBeenCalledWith('models.picker.loadingDefault');
      h.bindings.remotePendingCatalog = { base, key: retainedProviderModelKey({ agent: 'codex', modelId: 'next', providerId: 'off' }),
        payload: { providers: [], modelVisibilityOverrides: { 'codex:off:next': false } } };
      await h.run();
      expect(h.bindings.setError).toHaveBeenCalledWith('session.common.modelHiddenReselect');
      expect(h.bindings.setModelSheetAgentKind).toHaveBeenCalledWith('codex');
      expect(h.bindings.composerDocumentRef.current).toEqual(draft);
      expect(h.bindings.mobileDurableOutbox.add).not.toHaveBeenCalled();
    } finally {
      evictDeviceProviders('executor');
    }
  });

  it('does not trap a shared-task guest in a blocked hidden-model sheet loop at send time', async () => {
    const h = existingHarness();
    h.bindings.canConfigureSessionModel = false;
    h.bindings.composerDocumentRef.current = textComposerDocument('hello guest');
    Object.assign(h.bindings.currentSession, { agentKind: 'codex', model: 'old', providerId: 'off' });
    await fetchDeviceProviders('host', async () => ({
      providers: [], modelVisibilityOverrides: { 'codex:off:old': false },
    }));
    try {
      await h.run();
      expect(h.bindings.setModelSheetOpen).not.toHaveBeenCalled();
      expect(h.bindings.setError).not.toHaveBeenCalledWith('session.common.modelHiddenReselect');
      expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledOnce();
    } finally {
      evictDeviceProviders('host');
    }
  });

  it('hands the visible text to its own outbox before an immediate Back can remove the editor', async () => {
    const h = existingHarness();
    const visible = textComposerDocument('final text from the IME');
    h.bindings.composerDocumentRef.current = textComposerDocument('older text');
    let finishSnapshot!: () => void;
    let holding = false;
    let onLeave: (() => void) | undefined;
    Object.assign(h.bindings, {
      beginSendHandoff: () => {
        holding = true;
        return () => { holding = false; onLeave?.(); onLeave = undefined; };
      },
    });
    Object.assign(h.bindings.composerInputRef.current, {
      flushDocument: (current: () => boolean) => new Promise((resolve, reject) => {
        finishSnapshot = () => current() ? resolve(visible) : reject(new Error('unmounted editor'));
      }),
    });
    const send = h.run();
    const leave = () => { h.bindings.outboxSessionAliveRef.current = 'task-b'; };
    if (holding) onLeave = leave;
    else leave();
    finishSnapshot();
    await send;
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: 'host', item: expect.objectContaining({ sessionId: 'existing-task', text: 'final text from the IME' }),
    }));
    expect(h.bindings.outboxSessionAliveRef.current).toBe('task-b');
  });

  it('keeps the polished words on their way to the message it saves', async () => {
    const h = existingHarness();
    h.bindings.composerDocumentRef.current = textComposerDocument('spoken words');
    const refinedText = Promise.resolve('Polished words');
    await h.run({ lateRefinement: { submittedText: 'spoken words', refinedText } });
    const saved = h.bindings.mobileDurableOutbox.add.mock.calls[0]![0] as DurableOutboxRecord;
    expect(saved.item.text).toBe('spoken words');
    expect(lateVoiceRefinementPatch(saved)).toMatchObject({ item: { clientId: saved.item.clientId, text: 'Polished words' } });
  });

  it('leaves the new account draft intact when the old send commits during an account switch', async () => {
    const h = existingHarness();
    const draft = textComposerDocument('identical draft');
    h.bindings.composerDocumentRef.current = draft;
    let stored = draft;
    Object.assign(h.bindings, {
      readComposerDocumentDraftSync: () => stored,
      saveComposerDraft: vi.fn(), clearQuotes: vi.fn(),
      saveComposerDocumentDraft: (_id: string, value: typeof draft) => { stored = value; },
    });
    let currentOwner = true;
    h.bindings.isMobileAuthOwnerCurrent = () => currentOwner;
    h.bindings.mobileDurableOutbox.add.mockImplementationOnce(async () => { currentOwner = false; });
    await h.run();
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledOnce();
    expect(stored).toEqual(draft);
  });

  it.each(['ios', 'android'])('dismisses the ordinary task keyboard just once on %s', async (platform) => {
    const harness = existingHarness();
    harness.bindings.Platform.OS = platform;
    const draft = textComposerDocument('outbox message');
    harness.bindings.composerDocumentRef.current = draft;
    harness.bindings.mobileDurableOutbox.add.mockImplementationOnce(async () => {
      expect(harness.bindings.Keyboard.dismiss).toHaveBeenCalledOnce();
    });

    await harness.run();

    expect(harness.bindings.mobileDurableOutbox.add).toHaveBeenCalledOnce();
    expect(harness.bindings.applyComposerDocument).toHaveBeenCalledWith(emptyComposerDocument());
    expect(harness.bindings.composerInputRef.current.blur).toHaveBeenCalledOnce();
    expect(harness.bindings.Keyboard.dismiss).toHaveBeenCalledOnce();
  });

  it('keeps the iOS keyboard available while plain teammate text waits for delivery', async () => {
    const h = existingHarness();
    const draft = textComposerDocument('first teammate message');
    h.bindings.composerDocumentRef.current = draft;
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    h.bindings.outboxDispatchBlockedNow = () => true;
    await expect(h.run()).resolves.toBe(true);
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      state: 'queued',
      resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
      item: expect.objectContaining({ text: 'first teammate message', clientId: 'ordinary-message' }),
    }));
    expect(h.bindings.composerDocumentRef.current).toEqual(emptyComposerDocument());
    expect(h.bindings.composerInputRef.current.blur).not.toHaveBeenCalled();
    expect(h.bindings.Keyboard.dismiss).not.toHaveBeenCalled();
  });

  it('uses the normal post-save clear on iOS builds without draft detachment', async () => {
    const h = existingHarness();
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    h.bindings.composerDocumentRef.current = textComposerDocument('older iOS build');
    h.bindings.outboxDispatchBlockedNow = () => true;
    Object.assign(h.bindings.composerInputRef.current, { detachDraftForSend: undefined });

    await expect(h.run()).resolves.toBe(true);
    expect(h.bindings.persistComposerDraftBeforeDetach).not.toHaveBeenCalled();
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ text: 'older iOS build' }),
    }));
    expect(h.bindings.composerDocumentRef.current).toEqual(emptyComposerDocument());
  });

  it('saves a teammate skill selected in the WebView slash palette with its command range', async () => {
    const h = existingHarness();
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    h.bindings.outboxDispatchBlockedNow = () => true;
    h.bindings.composerDocumentRef.current = normalizeComposerDocument({
      version: 1,
      nodes: [slashCommandTextNode('visual-check'), { type: 'text', text: ' review argument' }],
    });
    const captureDraftDetachForSend = vi.fn(() => async () => false);
    Object.assign(h.bindings.composerInputRef.current, { captureDraftDetachForSend });

    await expect(h.run()).resolves.toBe(true);
    expect(captureDraftDetachForSend).not.toHaveBeenCalled();
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({
        text: '/visual-check review argument',
        slashCommandRanges: [{ start: 0, end: 13 }],
      }),
    }));
    expect(h.bindings.composerDocumentRef.current).toEqual(emptyComposerDocument());
  });

  it('follows the saving message and preserves a newer teammate draft', async () => {
    const h = existingHarness();
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    h.bindings.composerDocumentRef.current = textComposerDocument('message A');
    h.bindings.outboxDispatchBlockedNow = () => true;
    h.bindings.requestMessageListFollowLatest = vi.fn();
    let completeSave!: () => void;
    const saved = new Promise<void>(resolve => { completeSave = resolve; });
    h.bindings.mobileDurableOutbox.add.mockReturnValueOnce(saved);
    const send = h.run();
    const nextDraft = textComposerDocument('draft B');
    try {
      await vi.waitFor(() => expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        item: expect.objectContaining({ text: 'message A' }),
      })));

      expect(h.bindings.requestMessageListFollowLatest).toHaveBeenCalledOnce();
      h.bindings.composerDocumentRef.current = nextDraft;
    } finally {
      completeSave();
      await send;
    }
    await expect(send).resolves.toBe(true);
    expect(h.bindings.requestMessageListFollowLatest).toHaveBeenCalledOnce();
    expect(h.bindings.composerDocumentRef.current).toEqual(nextDraft);
  });

  it('sends only the continuation typed while a teammate message is being saved', async () => {
    const h = existingHarness();
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    h.bindings.composerDocumentRef.current = textComposerDocument('message A');
    h.bindings.outboxDispatchBlockedNow = () => true;
    let finish!: () => void;
    h.bindings.mobileDurableOutbox.add.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const sending = h.run();
    await vi.waitFor(() => expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledOnce());
    const current = composerDocumentProjectedText(h.bindings.composerDocumentRef.current);
    h.bindings.composerDocumentRef.current = textComposerDocument(current + 'message B');
    finish();
    await expect(sending).resolves.toBe(true);
    await expect(h.run()).resolves.toBe(true);
    expect(h.bindings.mobileDurableOutbox.add.mock.calls.map(([record]) => (record as DurableOutboxRecord).item.text))
      .toEqual(['message A', 'message B']);
  });

  it.each(['最新 B', ''])('queues the captured WebView message once and keeps its continuation (%j)', async (continuation) => {
    const h = existingHarness();
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    h.bindings.composerDocumentRef.current = textComposerDocument('少一');
    h.bindings.outboxDispatchBlockedNow = () => true;
    const first = textComposerDocument('少一字');
    const next = textComposerDocument(continuation);
    const detach = vi.fn(async () => {
      h.bindings.composerDocumentRef.current = next;
      return true;
    });
    const captureDraftForSend = vi.fn(async (_clickedAt: number, isCurrent: () => boolean) => {
      expect(isCurrent()).toBe(true);
      return { document: first, detach };
    });
    const flushDocument = vi.fn();
    Object.assign(h.bindings.composerInputRef.current, { captureDraftForSend, flushDocument });
    await expect(h.run()).resolves.toBe(true);
    expect(captureDraftForSend).toHaveBeenCalledOnce();
    expect(flushDocument).not.toHaveBeenCalled();
    expect(h.bindings.persistComposerDraftBeforeDetach).toHaveBeenCalledExactlyOnceWith('existing-task', first, expect.any(Function));
    expect(detach).toHaveBeenCalledOnce();
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ text: '少一字', clientId: 'ordinary-message' }),
    }));
    expect(h.bindings.composerDocumentRef.current).toEqual(next);
  });

  it('captures the iOS draft boundary before rebalance so edits before detachment belong to the next message', async () => {
    const h = existingHarness();
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    const first = textComposerDocument('甲');
    const next = textComposerDocument('你好');
    h.bindings.composerDocumentRef.current = first;
    const capture = vi.fn((expected: ReturnType<typeof textComposerDocument>) => {
      expect(h.bindings.composerDocumentRef.current).toEqual(expected);
      return async () => {
        h.bindings.composerDocumentRef.current = expected === first ? next : emptyComposerDocument();
        return true;
      };
    });
    Object.assign(h.bindings.composerInputRef.current, { captureDraftDetachForSend: capture });
    h.bindings.offerMobileSessionRebalance = vi.fn().mockImplementationOnce(async () => {
      expect(capture).toHaveBeenCalledExactlyOnceWith(first, expect.any(Number));
      h.bindings.composerDocumentRef.current = textComposerDocument('甲你好');
    });

    await expect(h.run()).resolves.toBe(true);
    expect(h.bindings.composerDocumentRef.current).toEqual(next);
    await expect(h.run()).resolves.toBe(true);
    expect(h.bindings.mobileDurableOutbox.add.mock.calls.map(([record]) => (record as DurableOutboxRecord).item.text))
      .toEqual(['甲', '你好']);
  });

  it('keeps the active draft when the recovery seed cannot be written', async () => {
    const h = existingHarness();
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    const draft = textComposerDocument('message A');
    h.bindings.composerDocumentRef.current = draft;
    h.bindings.outboxDispatchBlockedNow = () => true;
    Object.assign(h.bindings, { removeOutboxFiles: vi.fn(async () => {}) });
    const detach = vi.fn();
    Object.assign(h.bindings.composerInputRef.current, { detachDraftForSend: detach });
    h.bindings.persistComposerDraftBeforeDetach.mockRejectedValueOnce(new Error('disk busy'));
    await expect(h.run()).resolves.toBe(false);
    expect(detach).not.toHaveBeenCalled();
    expect(h.bindings.composerDocumentRef.current).toEqual(draft);
    expect(h.bindings.mobileDurableOutbox.add).not.toHaveBeenCalled();
    expect(h.bindings.setError).toHaveBeenCalledWith('Error: disk busy');
  });

  it.each(['message B', 'message A', ''])('keeps a failed first message separate from the next draft (%j)', async (nextText) => {
    const h = existingHarness();
    h.bindings.Platform.OS = 'ios';
    h.bindings.params = { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' };
    h.bindings.composerDocumentRef.current = textComposerDocument('message A');
    h.bindings.outboxDispatchBlockedNow = () => true;
    Object.assign(h.bindings, { removeOutboxFiles: vi.fn(async () => {}) });
    let fail!: (error: Error) => void;
    h.bindings.mobileDurableOutbox.add.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    const sending = h.run();
    await vi.waitFor(() => expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledOnce());
    const nextDraft = textComposerDocument(nextText);
    h.bindings.composerDocumentRef.current = nextDraft;
    fail(new Error('outbox write failed'));
    await expect(sending).resolves.toBe(false);
    expect(h.bindings.composerDocumentRef.current).toEqual(nextDraft);
    expect(h.bindings.mobileDurableOutbox.noteLocalSaveFailure).toHaveBeenCalledWith(expect.objectContaining({
      item: expect.objectContaining({ text: 'message A', clientId: 'ordinary-message' }),
    }), expect.any(String));
  });

  it('holds the background connection before the native input read and saves the confirmed companion text before returning', async () => {
    const h = existingHarness();
    const draft = textComposerDocument('latest companion message');
    const end = vi.fn();
    const flushDocument = vi.fn(async () => {
      h.bindings.composerDocumentRef.current = draft;
      return draft;
    });
    const replayBack = vi.fn(() => { h.bindings.outboxSessionAliveRef.current = 'another-task'; });
    const attachmentHandoff = vi.fn(h.bindings.beginOutboxAttachmentHandoff);
    Object.assign(h.bindings, {
      params: { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' },
      offerMobileSessionRebalance: () => undefined,
      beginSendHandoff: () => () => { replayBack(); return true; },
      beginOutboxAttachmentHandoff: attachmentHandoff,
    });
    Object.assign(h.bindings.composerInputRef.current, { flushDocument });
    h.bindings.beginOutboxBackgroundSend.mockReturnValue(end);
    let finishSave!: () => void;
    const saved = new Promise<void>(resolve => { finishSave = resolve; });
    let didWrite!: (record: unknown) => void;
    const writing = new Promise<unknown>(resolve => { didWrite = resolve; });
    h.bindings.mobileDurableOutbox.add.mockImplementationOnce(async record => { didWrite(record); await saved; });

    const sending = h.run();
    try {
      expect(flushDocument).toHaveBeenCalledOnce();
      expect(h.bindings.beginOutboxBackgroundSend).toHaveBeenCalledOnce();
      expect(h.bindings.beginOutboxBackgroundSend.mock.invocationCallOrder[0]).toBeLessThan(flushDocument.mock.invocationCallOrder[0]);
      expect(await Promise.race([writing, sending])).toMatchObject({
        resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
        item: { text: 'latest companion message', clientId: 'ordinary-message' },
      });
      expect(attachmentHandoff).not.toHaveBeenCalled();
      expect(replayBack).not.toHaveBeenCalled();
    } finally {
      finishSave();
      await sending;
    }
    await expect(sending).resolves.toBe(true);
    expect(replayBack).toHaveBeenCalledOnce();
    expect(end).not.toHaveBeenCalled();
  });

  it('renews a short companion background hold that expires while reading the visible draft', async () => {
    vi.useFakeTimers();
    const h = existingHarness();
    const draft = textComposerDocument('latest companion message after input read');
    const endInitialWork = vi.fn();
    const endRenewedWork = vi.fn();
    const releaseInitialConnection = vi.fn();
    const releaseRenewedConnection = vi.fn();
    const requestWork = vi.fn()
      .mockResolvedValueOnce({ budgetMs: 100, end: endInitialWork })
      .mockResolvedValueOnce({ budgetMs: 8_000, end: endRenewedWork });
    const holdConnection = vi.fn()
      .mockReturnValueOnce(releaseInitialConnection)
      .mockReturnValueOnce(releaseRenewedConnection);
    const beginSend = vi.fn(beginOutboxBackgroundSend);
    let savedRecord: DurableOutboxRecord | undefined;
    let leaseWasActiveAtWrite = false;
    const flushDocument = vi.fn(async () => {
      await vi.advanceTimersByTimeAsync(101);
      expect(releaseInitialConnection).toHaveBeenCalledOnce();
      expect(endInitialWork).toHaveBeenCalledOnce();
      h.bindings.composerDocumentRef.current = draft;
      return draft;
    });
    Object.assign(h.bindings, {
      params: { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' },
      getMobileAuthOwner: () => ({ accountKey: 'test-user' }),
      offerMobileSessionRebalance: () => undefined,
      beginOutboxBackgroundSend: beginSend, hasOutboxBackgroundSend,
      holdBackgroundConnection: holdConnection, beginBackgroundWork: requestWork,
    });
    Object.assign(h.bindings.composerInputRef.current, { flushDocument });
    h.bindings.mobileDurableOutbox.add.mockImplementationOnce(async record => {
      savedRecord = record as DurableOutboxRecord;
      leaseWasActiveAtWrite = hasOutboxBackgroundSend(savedRecord);
    });

    try {
      await expect(h.run()).resolves.toBe(true);
      expect(flushDocument).toHaveBeenCalledOnce();
      expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        item: expect.objectContaining({ clientId: 'ordinary-message', text: 'latest companion message after input read' }),
      }));
      expect(beginSend).toHaveBeenCalledTimes(2);
      expect(beginSend.mock.calls.map(([identity]) => identity.item.clientId)).toEqual(['ordinary-message', 'ordinary-message']);
      expect(requestWork).toHaveBeenCalledTimes(2);
      expect(leaseWasActiveAtWrite).toBe(true);
      expect(releaseRenewedConnection).not.toHaveBeenCalled();
      expect(endRenewedWork).not.toHaveBeenCalled();
    } finally {
      if (savedRecord) endOutboxBackgroundSend(savedRecord);
      vi.useRealTimers();
    }
  });

  it('releases the companion background hold and keeps the draft when the outbox write fails', async () => {
    const h = existingHarness();
    const draft = textComposerDocument('keep this companion draft');
    h.bindings.composerDocumentRef.current = draft;
    const replayBack = vi.fn();
    const end = vi.fn();
    Object.assign(h.bindings, {
      params: { resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'writer' },
      beginSendHandoff: () => (replay: boolean) => { if (replay) replayBack(); return false; },
      removeOutboxFiles: vi.fn(async () => {}),
    });
    h.bindings.beginOutboxBackgroundSend.mockReturnValue(end);
    h.bindings.mobileDurableOutbox.add.mockRejectedValueOnce(new Error('outbox write failed'));

    await expect(h.run()).resolves.toBe(false);
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledOnce();
    expect(h.bindings.applyComposerDocument).not.toHaveBeenCalled();
    expect(h.bindings.composerDocumentRef.current).toEqual(draft);
    expect(h.bindings.setError).toHaveBeenLastCalledWith('Error: outbox write failed');
    expect(replayBack).not.toHaveBeenCalled();
  });

  it('releases the navigation guard before remote rebalance RPCs and cancels the send if the user leaves', async () => {
    const h = existingHarness();
    h.bindings.composerDocumentRef.current = textComposerDocument('ordinary message');
    let holding = false;
    let finishRebalanceRpc!: () => void;
    Object.assign(h.bindings, {
      beginSendHandoff: () => {
        holding = true;
        return () => { holding = false; return false; };
      },
      offerMobileSessionRebalance: vi.fn(async (input: { beforeWait?: () => boolean }) => {
        expect(holding).toBe(true);
        expect(input.beforeWait?.()).toBe(true);
        expect(holding).toBe(false);
        await new Promise<void>((resolve) => { finishRebalanceRpc = resolve; });
      }),
    });
    const send = h.run();
    await vi.waitFor(() => expect(finishRebalanceRpc).toBeTypeOf('function'));
    expect(holding).toBe(false);
    h.bindings.outboxSessionAliveRef.current = 'task-b';
    finishRebalanceRpc();
    await send;
    expect(holding).toBe(false);
    expect(h.bindings.mobileDurableOutbox.add).not.toHaveBeenCalled();
  });

  it.each([
    ['pending-upload', 'rebalance'],
    ['pending-upload', 'reference-hydration'],
    ['paste-placeholder', 'rebalance'],
    ['paste-placeholder', 'reference-hydration'],
  ] as const)(
    'does not re-arm navigation guard for %s sends after %s',
    async (attachmentKind, remoteWaitKind) => {
      const h = existingHarness();
      h.bindings.composerDocumentRef.current = remoteWaitKind === 'reference-hydration'
        ? {
            version: 1,
            nodes: [
              { type: 'text', text: 'check ' },
              {
                type: 'session-link',
                href: 'xdt-maker://session/other-task?message=msg-1',
                label: 'other-task',
                titled: false,
                sessionId: 'other-task',
                messageClientId: 'msg-1',
              },
            ],
          } as unknown as ReturnType<typeof textComposerDocument>
        : textComposerDocument('message with attachment');
      let holding = false;
      let armCount = 0;
      let finishAttachmentWait!: () => void;
      Object.assign(h.bindings, {
        beginSendHandoff: () => {
          armCount += 1;
          holding = true;
          return () => { holding = false; return false; };
        },
        ...(attachmentKind === 'pending-upload'
          ? { getPendingUploadCount: () => 1 }
          : {
              hasPastePlaceholders: () => true,
              waitForPastePlaceholdersSettled: vi.fn(async () => {
                expect(holding).toBe(false);
              }),
            }),
        ...(remoteWaitKind === 'rebalance'
          ? {
              offerMobileSessionRebalance: vi.fn(async (input: { beforeWait?: () => boolean }) => {
                expect(holding).toBe(false);
                expect(input.beforeWait?.()).toBe(true);
                expect(holding).toBe(false);
              }),
            }
          : {}),
        beginOutboxAttachmentHandoff: vi.fn(async () => {
          expect(holding).toBe(false);
          await new Promise<void>((resolve) => { finishAttachmentWait = resolve; });
          return { prepare: async () => [], release: vi.fn() };
        }),
      });
      const send = h.run();
      await vi.waitFor(() => expect(finishAttachmentWait).toBeTypeOf('function'));
      expect(holding).toBe(false);
      expect(armCount).toBe(1);
      h.bindings.outboxSessionAliveRef.current = 'task-b';
      finishAttachmentWait();
      await send;
      expect(holding).toBe(false);
      expect(armCount).toBe(1);
      expect(h.bindings.mobileDurableOutbox.add).not.toHaveBeenCalled();
    },
  );

  it('sets the associated task Goal and projects its real status', async () => {
    const h = existingHarness(); await h.run();
    expect(h.bindings.maker.goal.set).toHaveBeenCalledExactlyOnceWith({ sessionId: 'existing-task', objective: 'target' });
    expect(h.bindings.remoteSessionStore.setGoalStatus).toHaveBeenCalledWith('existing-task', { status: 'active', objective: 'target' });
    expect(h.bindings.applyComposerDocument).toHaveBeenCalledWith(emptyComposerDocument());
    expect(h.bindings.invalidateHistoryRecoveryNavigation).toHaveBeenCalledOnce();
  });
  it('bare /goal opens the existing panel', async () => {
    const h = existingHarness(''); await h.run();
    expect(h.bindings.setContextSheetOpen).toHaveBeenCalledWith(true);
    expect(h.bindings.maker.goal.set).not.toHaveBeenCalled();
  });
  it('keeps bare /goal when the host cannot read Goal status', async () => {
    const h = existingHarness('');
    h.bindings.maker.goal.getStatus.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old host'));
    await h.run();
    expect(h.bindings.applyComposerDocument).not.toHaveBeenCalled();
    expect(h.bindings.setContextSheetOpen).not.toHaveBeenCalled();
    expect(h.bindings.setError).toHaveBeenCalledWith(humanizeRemoteError(new Error('[CHANNEL_NOT_ALLOWED] old host')));
  });
  it.each(['[CHANNEL_NOT_ALLOWED] old host', '[NOT_CONNECTED] offline'])('retains the draft on %s', async error => {
    const h = existingHarness(); h.bindings.maker.goal.set.mockRejectedValueOnce(new Error(error)); await h.run();
    expect(h.bindings.applyComposerDocument).not.toHaveBeenCalled();
    expect(h.bindings.setError).toHaveBeenCalledWith(humanizeRemoteError(new Error(error)));
  });
  it('does not consume newer input while Goal is being set', async () => {
    const h = existingHarness(); h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.bindings.composerDocumentRef.current = textComposerDocument('new input'); }); await h.run();
    expect(h.bindings.applyComposerDocument).not.toHaveBeenCalled();
  });
  it('rejects attachments and retains the command', async () => {
    const h = existingHarness(); h.bindings.attachmentsRef.current = [{}]; await h.run();
    expect(h.bindings.setError).toHaveBeenCalledWith('session.screen.goalCommandAttachments');
    expect(h.bindings.maker.goal.set).not.toHaveBeenCalled();
    expect(h.bindings.applyComposerDocument).not.toHaveBeenCalled();
  });
  it('ignores a late result after switching tasks', async () => {
    const h = existingHarness(); h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.bindings.outboxSessionAliveRef.current = 'other-task'; }); await h.run();
    expect(h.bindings.remoteSessionStore.setGoalStatus).not.toHaveBeenCalled();
    expect(h.bindings.applyComposerDocument).not.toHaveBeenCalled();
    expect(h.bindings.sendInFlightRef.current).toBe(false);
    expect(h.release).toHaveBeenCalledOnce();
  });
  it('keeps the send lock while Goal is in flight and rejects a duplicate submission', async () => {
    const h = existingHarness();
    let finish!: () => void;
    h.bindings.maker.goal.set.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = h.run();
    expect(h.bindings.sendInFlightRef.current).toBe(true);
    await h.run();
    expect(h.bindings.maker.goal.set).toHaveBeenCalledOnce();
    expect(h.bindings.invalidateHistoryRecoveryNavigation).toHaveBeenCalledOnce();
    expect(h.release).not.toHaveBeenCalled();
    finish();
    await first;
    expect(h.bindings.sendInFlightRef.current).toBe(false);
    expect(h.bindings.sending).toBe(false);
    expect(h.release).toHaveBeenCalledOnce();
  });
  it.each(['set', 'clear', 'bare', 'failure', 'attachments', 'busy'] as const)('releases the complete send boundary after Goal %s so an ordinary message can follow', async scenario => {
    const h = existingHarness(scenario === 'clear' ? 'clear' : scenario === 'bare' ? '' : 'target');
    const releaseGoalBackgroundSend = vi.fn();
    h.bindings.beginOutboxBackgroundSend.mockReturnValueOnce(releaseGoalBackgroundSend);
    if (scenario === 'failure') h.bindings.maker.goal.set.mockRejectedValueOnce(new Error('[NOT_CONNECTED] offline'));
    if (scenario === 'attachments') h.bindings.attachmentsRef.current = [{}];
    if (scenario === 'busy') h.bindings.goalBusy = true;
    await h.run();
    const goalDismissCount = scenario === 'attachments' || scenario === 'busy' ? 0 : 1;
    expect(h.bindings.Keyboard.dismiss).toHaveBeenCalledTimes(goalDismissCount);
    expect(h.bindings.beginOutboxBackgroundSend).toHaveBeenCalledOnce();
    expect(releaseGoalBackgroundSend).toHaveBeenCalledOnce();
    expect(h.bindings.mobileDurableOutbox.add).not.toHaveBeenCalled();
    expect(h.bindings.sendInFlightRef.current).toBe(false);
    expect(h.bindings.sending).toBe(false);
    expect(h.release).toHaveBeenCalledOnce();
    h.bindings.goalBusy = false;
    h.bindings.attachmentsRef.current = [];
    h.bindings.composerDocumentRef.current = textComposerDocument('ordinary follow-up');
    h.bindings.setError.mockClear();
    await h.run();
    expect(h.bindings.setError).toHaveBeenCalledExactlyOnceWith(null);
    expect(h.bindings.beginOutboxBackgroundSend).toHaveBeenCalledTimes(2);
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ sessionId: 'existing-task', text: 'ordinary follow-up' }),
    }));
    expect(h.bindings.composerInputRef.current.blur).toHaveBeenCalledTimes(goalDismissCount + 1);
    expect(h.bindings.setComposerVoiceHoldArmed).toHaveBeenCalledTimes(goalDismissCount + 1);
    expect(h.bindings.Keyboard.dismiss).toHaveBeenCalledTimes(goalDismissCount + 1);
    expect(h.bindings.sendInFlightRef.current).toBe(false);
    expect(h.bindings.sending).toBe(false);
    expect(h.release).toHaveBeenCalledTimes(2);
    expect(h.bindings.invalidateHistoryRecoveryNavigation).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('preserves the bot resource on a follow-up after Goal, array route params=%s', async arrayParams => {
    const h = existingHarness();
    const routeValue = (value: string) => arrayParams ? [value] : value;
    h.bindings.params = {
      resourceKind: routeValue('bot'),
      resourceCollectionId: routeValue('companions'),
      resourceId: routeValue('bot-1'),
    };
    await h.run();
    h.bindings.composerDocumentRef.current = textComposerDocument('ordinary follow-up');
    await h.run();
    expect(h.bindings.setError).toHaveBeenLastCalledWith(null);
    expect(h.bindings.mobileDurableOutbox.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      item: expect.objectContaining({ sessionId: 'existing-task', text: 'ordinary follow-up' }),
      resourceRef: { collectionId: 'companions', kind: 'bot', id: 'bot-1' },
    }));
  });
});

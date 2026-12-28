// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { COMPOSER_DRAFT_GET_CHANNEL, type ComposerDraftChangedEvent } from '@cindy/device-link';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { resetUseSyncedComposerDraftForTest, useSyncedComposerDraft } from '@/session/useSyncedComposerDraft';
const draftEvents = vi.hoisted(() => new Set<(device: string, event: ComposerDraftChangedEvent) => void>());
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteComposerDraftChanged: (listener: (device: string, event: ComposerDraftChangedEvent) => void) => {
    draftEvents.add(listener);
    return () => draftEvents.delete(listener);
  },
}));
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseGoalCommand } from '@cindy/maker-shared/goal-command';
import { createGhostCardTaskAutoArchive } from '@cindy/maker-shared/ghost-card-task-archive';
import { executeMobileGoalCommand, parseMobileDesktopCommand } from '@/session/desktopSlashCommands';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { evictDeviceProviders, fetchDeviceProviders, retainedProviderModelKey, type RetainedProviderCatalog } from '@/device-link/deviceProvidersCache';
import { blockedSessionModelAtSend } from '@/session/sessionModelAtSend';
import { beginOutboxBackgroundSend, endOutboxBackgroundSend, hasOutboxBackgroundSend, isPendingPlainText } from '@/session/outboxBackgroundSend';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { lateVoiceRefinementPatch, trackLateVoiceRefinement, type LateVoiceRefinement } from '@/session/lateVoiceRefinement';
import { createComposerVoiceDictationMarks } from '@/session/composerVoiceDictation';
import { captureOutboxTimelineAnchor, isDurableOutboxHandedOff, type DurableOutboxRecord } from '@/session/durableOutbox';
import { incomingShareSlotOrder } from '@/session/mobileLocalAttachmentUpload';
import { composerDocumentProjectedText, emptyComposerDocument, normalizeComposerDocument, reconcileComposerProjectedText, serializeComposerDocument, slashCommandTextNode, textComposerDocument } from '@/session/composerDocument';
import { captureNewSessionOwner } from '@/session/newSessionForm';
import { reconcileNewSessionSubmitDraft } from '@/session/newSessionRuntimeReconciliation';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { deviceDisplayName, knownMobileDeviceName } from '@/device-link/deviceName';
import {
  applyHostModelGroupResult, applyHostModelGroupRoute, bindHostModelGroupSession, buildHostModelGroupRouteNote, hostModelGroupUnavailableText,
  resolveHostModelGroup,
} from '@/session/hostModelGroups';
import { implicitMobileSourceRouteSelection } from '@/session/sourceRouteProviders';
import { replaceCreatedSessionRoute } from '@/session/sessionDrawerNavigation';
import { readComposerDocumentDraftSync, saveComposerDocumentDraft, saveComposerDraft } from '@/session/composerDraftStore';
import { readSyncedComposerDraftSync, writeSyncedComposerDraft } from '@/session/syncedComposerDraftStore';
import { hasLiveComposerAttachments, registerComposerAttachmentPresence } from '@/session/composerAttachmentPresence';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => undefined, removeItem: async () => undefined },
}));

function callback(path: string, name: string) {
  const source = ts.createSourceFile(path, readFileSync(resolve(process.cwd(), path), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let body = '';
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name && node.initializer && ts.isCallExpression(node.initializer)) {
      body = node.initializer.arguments[0].getText(source);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!body) throw new Error(`Missing page callback ${name}`);
  return (bindings: Record<string, unknown>) => new Function(...Object.keys(bindings), ts.transpileModule(`return (${body});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(...Object.values(bindings));
}
const newCreate = callback('app/sessions/new.tsx', 'create');
const goalCreate = callback('app/sessions/new.tsx', 'createGoalSession');
const clearDraftAfterLeaving = callback('app/sessions/[sessionId].tsx', 'clearDraftAfterLeaving');
const setGoalFromSheet = callback('app/sessions/[sessionId].tsx', 'handleSetGoal');
const noteDraftAttachmentsAtLeave = callback('app/sessions/[sessionId].tsx', 'noteDraftAttachmentsAtLeave');
const leaveSessionComposerAttachments = callback('app/sessions/[sessionId].tsx', 'leaveSessionComposerAttachments');
const discardBeforeSessionSwitch = callback('app/sessions/[sessionId].tsx', 'discardBeforeSessionSwitch');
const drawerSelectSession = callback('app/sessions/[sessionId].tsx', 'handleDrawerSelectSession');
const hasStashedEditingAttachments = callback('app/sessions/[sessionId].tsx', 'hasStashedEditingAttachments');
const hasLocalComposerAttachmentInput = callback('app/sessions/[sessionId].tsx', 'hasLocalComposerAttachmentInput');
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
    activeAttachedSourceRouteId: null as string | null,
    activeDraftSourceRouteId: null as string | null,
    sourcePinned: false,
    hostModelGroupsPayload: null,
    implicitMobileSourceRouteSelection,
    basePillModelSummary: 'test-model',
    resolveHostModelGroup, applyHostModelGroupRoute, applyHostModelGroupResult, bindHostModelGroupSession, buildHostModelGroupRouteNote,
    hostModelGroupUnavailableText,
    remoteAgentCatalogs: [], i18nInstance: { language: 'en' },
    confirmAgentUnauthenticated: vi.fn(async () => ({ unauthenticated: false, fresh: null })),
  };
  overrides(bindings);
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
    resolvePastedSessionLinkLabel: noop, requestMessageListFollowLatest: noop, exitQuestionReading: noop, noteLocalSend: noop, hasPastePlaceholders: () => false,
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
    readComposerDocumentDraftSync, readSyncedComposerDraftSync, hasLiveComposerAttachments,
    draftAttachmentsAtLeaveRef: { current: new Map<string, { deviceId: string; any: boolean }>() },
    saveComposerDocumentDraft, saveComposerDraft, syncedComposerDraftRef: { current: { clearSyncedDraft: vi.fn() } },
    clearDraftAfterLeaving: (document: typeof initial, submittedAt: number, target: unknown): void => clearDraftAfterLeaving(bindings)(document, submittedAt, target),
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
  it('records a late Goal under its own task without touching the task on screen', async () => {
    const h = existingHarness(); h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.bindings.outboxSessionAliveRef.current = 'other-task'; }); await h.run();
    expect(h.bindings.remoteSessionStore.setGoalStatus).toHaveBeenCalledExactlyOnceWith('existing-task', { status: 'active', objective: 'target' });
    expect(h.bindings.setGoalRestore).not.toHaveBeenCalled();
    expect(h.bindings.router.setParams).not.toHaveBeenCalled();
    expect(h.bindings.setGoalBusy).toHaveBeenCalledExactlyOnceWith(true);
    expect(h.bindings.applyComposerDocument).not.toHaveBeenCalled();
    expect(h.bindings.sendInFlightRef.current).toBe(false);
    expect(h.release).toHaveBeenCalledOnce();
  });
  describe('when the user leaves before the Goal request returns', () => {
    const newer = textComposerDocument('written after coming back');
    const withQuote = normalizeComposerDocument({ version: 1, nodes: [
      { type: 'quote', quote: { text: 'quoted reply' } }, ...textComposerDocument('/goal target').nodes,
    ] });
    afterEach(() => {
      writeSyncedComposerDraft('host', 'existing-task', null);
      setMobileAuthOwner(null);
    });
    function leavingHarness(args?: string, submitted = textComposerDocument(`/goal ${args ?? 'target'}`)) {
      const h = existingHarness(args);
      h.bindings.composerDocumentRef.current = submitted;
      saveComposerDocumentDraft('existing-task', submitted);
      h.bindings.applyComposerDocument = vi.fn((doc: typeof submitted) => { saveComposerDocumentDraft('existing-task', doc); });
      setMobileAuthOwner('goal-leaving-owner', 'global');
      writeSyncedComposerDraft('host', 'existing-task', {
        deviceId: 'host', sessionKey: 'existing-task', text: `/goal ${args ?? 'target'}`, revision: 1, updatedAt: 1_000,
        attachments: [],
      });
      h.bindings.draftAttachmentsAtLeaveRef.current.set('existing-task', { deviceId: 'host', any: false });
      const leave = () => { h.bindings.outboxSessionAliveRef.current = 'other-task'; };
      return { ...h, submitted, leave };
    }
    it('clears the submitted command so it cannot be sent twice', async () => {
      const h = leavingHarness();
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      try {
        h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); now.mockReturnValue(9_000); });
        await h.run();
      } finally { now.mockRestore(); }
      expect(readComposerDocumentDraftSync('existing-task')).toBeNull();
      expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).toHaveBeenCalledExactlyOnceWith('sent', 1_000,
        expect.objectContaining({ deviceId: 'host', sessionKey: 'existing-task', revision: 1 }));
    });
    it('keeps text written after coming back', async () => {
      const h = leavingHarness();
      h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); saveComposerDocumentDraft('existing-task', newer); });
      await h.run();
      expect(readComposerDocumentDraftSync('existing-task')).toEqual(newer);
    });
    it('keeps the command for another try when the request fails', async () => {
      const h = leavingHarness();
      h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); throw new Error('[NOT_CONNECTED] offline'); });
      await h.run();
      expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
      expect(h.bindings.setError).toHaveBeenCalledExactlyOnceWith(null);
    });
    it('writes nothing after the account changes', async () => {
      const h = leavingHarness();
      let accountCurrent = true;
      h.bindings.isMobileAuthOwnerCurrent = () => accountCurrent;
      h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); accountCurrent = false; });
      await h.run();
      expect(h.bindings.remoteSessionStore.setGoalStatus).not.toHaveBeenCalled();
      expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
    });
    it('does not open the Goal panel over another task', async () => {
      const h = leavingHarness('');
      h.bindings.maker.goal.getStatus.mockImplementationOnce(async () => { h.leave(); return { status: 'active', objective: 'target' }; });
      await h.run();
      expect(h.bindings.setContextSheetOpen).not.toHaveBeenCalled();
      expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
    });
    describe.each(['command', 'Goal panel'] as const)('from the %s', source => {
      const submit = async (h: ReturnType<typeof leavingHarness>) => {
        if (source === 'command') { await h.run(); return; }
        setGoalFromSheet({ ...h.bindings, goalStatus: null, setComposerDraft: vi.fn() })({ objective: 'target' });
        await vi.waitFor(() => expect(h.bindings.setGoalBusy).toHaveBeenLastCalledWith(false));
      };
      it.each([
        'flush-before-leave', 'flush-pending', 'resave', 'desktop', 'not-applied',
        'late-GET', 'reconnect-GET', 'clean-echo', 'flush-echo-before', 'flush-echo-after',
        'local-resave', 'pending-write', 'echo-without-ack', 'different-time', 'new-revision',
      ] as const)(
        'tracks the submitted local edit through %s',
        async step => {
          vi.useFakeTimers();
          const h = leavingHarness();
          const key = 'existing-task';
          const text = '/goal target';
          const clean = ['late-GET', 'reconnect-GET', 'clean-echo', 'different-time', 'new-revision'].includes(step);
          const initial = {
            deviceId: 'host', sessionKey: key, text: clean ? text : '/goal tar', revision: 7, updatedAt: Date.now() - 100, attachments: [],
          };
          writeSyncedComposerDraft('host', key, initial);
          let remote: typeof initial | null = initial;
          const echo = (draft: typeof initial, sourceDeviceId = 'phone') => {
            for (const listener of draftEvents) listener('host', {
              sessionKey: key, op: 'setText', revision: draft.revision, updatedAt: draft.updatedAt,
              sourceDeviceId, draft: { ...draft, sourceDeviceId },
            });
          };
          let release!: () => void;
          const delayed = new Promise<void>(resolve => { release = resolve; });
          let reads = 0;
          const writes: [string, number][] = [];
          const invoke = async (_device: string, channel: string, [input]: { op: string; baseRevision: number; text: string }[]) => {
            if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
              reads++;
              if (step === 'late-GET') await delayed;
              return { sessionKey: key, draft: remote, revision: 7 };
            }
            writes.push([input.op, input.baseRevision]);
            const revision = (remote?.revision ?? 0) + 1;
            remote = input.op === 'clear' ? null : { ...initial, text: input.text, revision, updatedAt: Date.now() };
            if (remote && (step === 'flush-echo-before' || step === 'echo-without-ack')) echo(remote);
            if (remote && (step === 'pending-write' || step === 'echo-without-ack')) await delayed;
            return { applied: step !== 'not-applied', draft: remote, revision };
          };
          let current = initial.text;
          const hook = renderHook((connected: boolean) => useSyncedComposerDraft({
            deviceId: 'host', localDeviceId: 'phone', sessionKey: key, connected, invoke: invoke as unknown as RemoteInvoke,
            getCurrentText: () => current, getCurrentAttachments: () => [],
            onApplyRemoteText: value => { current = value; }, onApplyRemoteAttachments: vi.fn(), onRemoteCleared: vi.fn(),
          }), { initialProps: true });
          try {
            const tick = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
            await tick(0);
            Object.assign(h.bindings.syncedComposerDraftRef, { current: hook.result.current });
            current = text;
            if (!clean) act(() => hook.result.current.syncText(text));
            let finish!: () => void;
            const gate = new Promise<void>(resolve => { finish = resolve; });
            h.bindings.maker.goal.set.mockImplementationOnce(async () => { await gate; });
            const request = source === 'command' ? h.run()
              : setGoalFromSheet({ ...h.bindings, goalStatus: null, setComposerDraft: vi.fn() })({ objective: 'target' });
            await tick(1);
            expect(h.bindings.maker.goal.set).toHaveBeenCalledOnce();
            expect(readSyncedComposerDraftSync('host', key)?.revision).toBe(7);
            if (step === 'late-GET') release();
            if (step === 'reconnect-GET') {
              hook.rerender(false);
              await tick(0);
              hook.rerender(true);
            }
            if (step !== 'flush-pending') await tick(490);
            expect(reads).toBe(step === 'reconnect-GET' ? 2 : 1);
            if (step === 'clean-echo' || step === 'flush-echo-after') act(() => echo(remote!));
            if (step === 'different-time' || step === 'new-revision') {
              remote = { ...initial, ...(step === 'different-time' ? { updatedAt: Date.now() } : { revision: 8 }) };
              act(() => echo(remote!, 'desktop'));
            }
            if (step === 'local-resave') {
              act(() => hook.result.current.syncText('changed'));
              await tick(5);
              act(() => hook.result.current.syncText(text));
              await tick(490);
            }
            h.leave();
            hook.unmount();
            await tick(5);
            const revision = step === 'pending-write' ? 7 : remote!.revision;
            expect(readSyncedComposerDraftSync('host', key)?.revision).toBe(revision);
            expect(writes).toEqual(clean ? [] : step === 'local-resave' ? [['setText', 7], ['setText', 8]] : [['setText', 7]]);
            if (step === 'resave' || step === 'desktop') {
              remote = { ...initial, text: step === 'desktop' ? 'desktop edit' : text, revision: 9, updatedAt: Date.now() };
              writeSyncedComposerDraft('host', key, remote);
              saveComposerDocumentDraft(key, textComposerDocument(remote.text));
            }
            finish();
            await request;
            await tick(500);
            if (step.startsWith('flush-') || ['late-GET', 'reconnect-GET', 'clean-echo'].includes(step)) {
              expect(writes).toEqual(clean ? [['clear', 7]] : [['setText', 7], ['clear', 8]]);
              expect(remote).toBeNull();
              expect(readComposerDocumentDraftSync(key)).toBeNull();
            } else {
              expect(writes.some(([op]) => op === 'clear')).toBe(false);
              expect(readComposerDocumentDraftSync(key)).toEqual(textComposerDocument(remote.text));
            }
          } finally {
            release();
            await vi.advanceTimersByTimeAsync(0);
            hook.unmount();
            vi.useRealTimers();
            resetUseSyncedComposerDraftForTest();
          }
        },
      );
      it('keeps the draft when setting the goal fails after leaving', async () => {
        const h = leavingHarness();
        h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); throw new Error('offline'); });
        await submit(h);
        expect(h.bindings.maker.goal.set).toHaveBeenCalledOnce();
        expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
        expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).not.toHaveBeenCalled();
      });
      it('keeps the same command saved again at a later revision after leaving', async () => {
        const h = leavingHarness();
        h.bindings.maker.goal.set.mockImplementationOnce(async () => {
          h.leave();
          writeSyncedComposerDraft('host', 'existing-task', {
            deviceId: 'host', sessionKey: 'existing-task', text: '/goal target', revision: 2, updatedAt: 2_000, attachments: [],
          });
        });
        await submit(h);
        expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
        expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).not.toHaveBeenCalled();
      });
      it('leaves everything in place when a file was added after coming back', async () => {
        const h = leavingHarness();
        setMobileAuthOwner('goal-attachment-owner', 'global');
        try {
          h.bindings.maker.goal.set.mockImplementationOnce(async () => {
            h.leave();
            writeSyncedComposerDraft('host', 'existing-task', {
              deviceId: 'host', sessionKey: 'existing-task', text: '/goal target', revision: 2, updatedAt: 2_000,
              attachments: [{ id: 'file', name: 'a.txt', mimeType: 'text/plain', size: 1, ext: '.txt', category: 'text', addedAt: 2_000 }],
            });
          });
          await submit(h);
        } finally { writeSyncedComposerDraft('host', 'existing-task', null); setMobileAuthOwner(null); }
        expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
        expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).not.toHaveBeenCalled();
      });
      it('leaves everything in place when the submitted draft carries a quote', async () => {
        const h = leavingHarness('target', withQuote);
        h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); });
        await submit(h);
        expect(h.bindings.maker.goal.set).toHaveBeenCalledOnce();
        expect(readComposerDocumentDraftSync('existing-task')).toEqual(withQuote);
        expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).not.toHaveBeenCalled();
      });
      it('leaves everything in place when the task still had an attachment that was never synced', async () => {
        const h = leavingHarness();
        h.bindings.draftAttachmentsAtLeaveRef.current.set('existing-task', { deviceId: 'host', any: true });
        h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); });
        await submit(h);
        expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
        expect(readSyncedComposerDraftSync('host', 'existing-task')?.attachments).toEqual([]);
        expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).not.toHaveBeenCalled();
      });
      it('leaves everything in place when the page did not record the task attachments at leaving', async () => {
        const h = leavingHarness();
        h.bindings.draftAttachmentsAtLeaveRef.current.delete('existing-task');
        h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); });
        await submit(h);
        expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
        expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).not.toHaveBeenCalled();
      });
      it('leaves everything in place when there is no synced draft on record to read', async () => {
        const h = leavingHarness();
        writeSyncedComposerDraft('host', 'existing-task', null);
        h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); });
        await submit(h);
        expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
        expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).not.toHaveBeenCalled();
      });
      it('leaves everything in place when the task is open again on a page that still holds an attachment', async () => {
        const h = leavingHarness();
        const unregister = registerComposerAttachmentPresence('host', 'existing-task', () => true);
        try {
          h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); });
          await submit(h);
        } finally { unregister(); }
        expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
        expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).not.toHaveBeenCalled();
      });
    });
    it('finishes normally when the same page moves to a replacement id for its computer', async () => {
      const h = leavingHarness();
      h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.bindings.deviceIdRef.current = 'host-replacement'; });
      await h.run();
      expect(h.bindings.applyComposerDocument).toHaveBeenCalledExactlyOnceWith(emptyComposerDocument());
      expect(h.bindings.setGoalBusy).toHaveBeenLastCalledWith(false);
    });
    it.each([true, false])('lets the Goal panel clear only the draft it was submitted with (rewritten: %s)', async rewritten => {
      const h = leavingHarness();
      const setComposerDraft = vi.fn();
      h.bindings.maker.goal.set.mockImplementationOnce(async () => { h.leave(); if (rewritten) saveComposerDocumentDraft('existing-task', newer); });
      setGoalFromSheet({ ...h.bindings, goalStatus: null, setComposerDraft })({ objective: 'target' });
      await vi.waitFor(() => expect(h.bindings.setGoalBusy).toHaveBeenLastCalledWith(false));
      expect(readComposerDocumentDraftSync('existing-task')).toEqual(rewritten ? newer : null);
      expect(h.bindings.syncedComposerDraftRef.current.clearSyncedDraft).toHaveBeenCalledTimes(rewritten ? 0 : 1);
      expect(setComposerDraft).not.toHaveBeenCalled();
      expect(h.bindings.router.setParams).not.toHaveBeenCalled();
    });
    it.each(['reading the current Goal', 'setting the Goal'])('writes nothing from the Goal panel when the account changes while %s', async stage => {
      const h = leavingHarness();
      let accountCurrent = true;
      h.bindings.isMobileAuthOwnerCurrent = () => accountCurrent;
      const switchAccount = async (): Promise<never> => { h.leave(); accountCurrent = false; return null as never; };
      if (stage === 'setting the Goal') h.bindings.maker.goal.set.mockImplementationOnce(switchAccount);
      else h.bindings.maker.goal.getStatus.mockImplementationOnce(switchAccount);
      setGoalFromSheet({ ...h.bindings, goalStatus: stage === 'setting the Goal' ? null : undefined, setComposerDraft: vi.fn() })({ objective: 'target' });
      await vi.waitFor(() => expect(h.bindings.setGoalBusy).toHaveBeenLastCalledWith(false));
      expect(h.bindings.remoteSessionStore.setGoalStatus).not.toHaveBeenCalled();
      expect(readComposerDocumentDraftSync('existing-task')).toEqual(h.submitted);
    });
  });
  describe('recording a task attachments at the moment its page is left', () => {
    afterEach(() => { setMobileAuthOwner(null); });
    type RecordBindings = {
      sessionId: string;
      deviceId: string;
      draftAttachmentsAtLeaveRef: { current: Map<string, { deviceId: string; any: boolean }> };
      attachmentsRef: { current: unknown[] };
      localAttachmentInputSeenRef: { current: { uploads: boolean; placeholders: boolean } };
      hasAttachmentInputRef: { current: () => boolean };
      queueEditingRef: { current: { stashedAttachments: unknown[] } | null };
      messageEditingRef: { current: { stashedAttachments: unknown[] } | null };
      hasStashedEditingAttachments: () => boolean;
      hasLocalComposerAttachmentInput: () => boolean;
      discardAllPendingUploadsForScopeChange: () => void;
      discardSessionComposerAttachmentStateRef: { current: () => void };
      cancelPendingAttachmentCreation: () => void;
      noteDraftAttachmentsAtLeave: (leftSessionId: string, leftDeviceId: string) => void;
      leaveSessionComposerAttachments: (leftSessionId: string, leftDeviceId: string) => void;
      closeSessionListDrawer: () => void;
      taskListSessionTarget: (item: { session: { id: string } }) => unknown;
      remoteSessionStore: { getSessionDeviceId: (id: string) => string };
      Alert: { alert: (message: string) => void };
      t: (key: string) => string;
      queueDrawerNavigation: (action: () => void) => void;
      switchDrawerSessionInPlace: (navigation: unknown, destination: unknown) => void;
      navigation: unknown;
      deferSendNavigation: (action: () => void) => boolean;
    };
    function recordHarness() {
      const order: string[] = [];
      setMobileAuthOwner('goal-record-owner', 'global');
      const bindings: RecordBindings = {
        sessionId: 'existing-task',
        deviceId: 'host',
        draftAttachmentsAtLeaveRef: { current: new Map() },
        attachmentsRef: { current: [] },
        localAttachmentInputSeenRef: { current: { uploads: false, placeholders: false } },
        hasAttachmentInputRef: { current: () => false },
        queueEditingRef: { current: null },
        messageEditingRef: { current: null },
        hasStashedEditingAttachments: () => hasStashedEditingAttachments(bindings)(),
        hasLocalComposerAttachmentInput: () => hasLocalComposerAttachmentInput(bindings)(),
        discardAllPendingUploadsForScopeChange: () => { order.push('discard-uploads'); },
        discardSessionComposerAttachmentStateRef: { current: () => { order.push('discard-state'); bindings.attachmentsRef.current = []; } },
        cancelPendingAttachmentCreation: () => { order.push('cancel'); },
        noteDraftAttachmentsAtLeave: (leftSessionId, leftDeviceId) => {
          order.push('record');
          noteDraftAttachmentsAtLeave(bindings)(leftSessionId, leftDeviceId);
        },
        leaveSessionComposerAttachments: (leftSessionId, leftDeviceId) => {
          leaveSessionComposerAttachments(bindings)(leftSessionId, leftDeviceId);
        },
        closeSessionListDrawer: () => { order.push('close-drawer'); },
        taskListSessionTarget: (item) => ({ sessionId: item.session.id }),
        remoteSessionStore: { getSessionDeviceId: () => 'host' },
        Alert: { alert: () => { order.push('alert'); } },
        t: (key) => key,
        queueDrawerNavigation: (action) => { action(); },
        switchDrawerSessionInPlace: () => { order.push('switch'); },
        navigation: {},
        deferSendNavigation: () => false,
      };
      return {
        bindings,
        order,
        record: () => bindings.draftAttachmentsAtLeaveRef.current.get('existing-task'),
        goBack: () => { bindings.leaveSessionComposerAttachments('existing-task', 'host'); },
        sidebar: () => { discardBeforeSessionSwitch(bindings)(); },
        drawer: () => { drawerSelectSession(bindings)({ session: { id: 'other-task' } }); },
      };
    }
    const states: [string, (bindings: RecordBindings) => void][] = [
      ['an attachment in the composer', (b) => { b.attachmentsRef.current = [{ id: 'a' }]; }],
      ['an upload still in progress', (b) => { b.localAttachmentInputSeenRef.current = { uploads: true, placeholders: false }; }],
      ['a paste placeholder', (b) => { b.localAttachmentInputSeenRef.current = { uploads: false, placeholders: true }; }],
      ['a file picker still open', (b) => { b.hasAttachmentInputRef.current = () => true; }],
      ['attachments stashed for a queued edit', (b) => { b.queueEditingRef.current = { stashedAttachments: [{ id: 's' }] }; }],
      ['attachments stashed for a message edit', (b) => { b.messageEditingRef.current = { stashedAttachments: [{ id: 'm' }] }; }],
    ];
    const ways: [string, (h: ReturnType<typeof recordHarness>) => void][] = [
      ['going back', (h) => { h.goBack(); }],
      ['the sidebar', (h) => { h.sidebar(); }],
      ['the in-page drawer', (h) => { h.drawer(); }],
    ];
    it.each(states)('records %s whichever way the page leaves', (_label, withState) => {
      for (const [way, leaveBy] of ways) {
        const h = recordHarness();
        withState(h.bindings);
        leaveBy(h);
        expect(h.record(), way).toEqual({ deviceId: 'host', any: true });
      }
    });
    it('records the attachments before the in-page drawer discards them and switches', () => {
      const h = recordHarness();
      h.bindings.attachmentsRef.current = [{ id: 'a' }];
      h.drawer();
      expect(h.order).toEqual(['record', 'discard-uploads', 'discard-state', 'switch']);
    });
    it('keeps what the discard recorded when the page is cleaned up afterwards', () => {
      const withAttachment = recordHarness();
      withAttachment.bindings.attachmentsRef.current = [{ id: 'a' }];
      withAttachment.goBack();
      withAttachment.goBack();
      expect(withAttachment.record()?.any).toBe(true);

      const empty = recordHarness();
      empty.goBack();
      empty.goBack();
      expect(empty.record()?.any).toBe(false);
    });
    it('records no attachments when the page leaves an empty composer', () => {
      const h = recordHarness();
      h.sidebar();
      expect(h.record()).toEqual({ deviceId: 'host', any: false });
    });
    it('uses the picker state of the latest render when the attachment scope changed', () => {
      const h = recordHarness();
      const firstRender = h.bindings.hasAttachmentInputRef.current;
      h.bindings.hasAttachmentInputRef.current = () => true;
      h.goBack();
      expect(firstRender()).toBe(false);
      expect(h.record()?.any).toBe(true);
    });
    it('reports attachments stashed for a message edit to the live check of the open page', () => {
      const h = recordHarness();
      const unregister = registerComposerAttachmentPresence(
        'host', 'existing-task', () => h.bindings.hasLocalComposerAttachmentInput(),
      );
      try {
        expect(hasLiveComposerAttachments('existing-task')).toBe(false);
        h.bindings.messageEditingRef.current = { stashedAttachments: [{ id: 'm' }] };
        expect(hasLiveComposerAttachments('existing-task')).toBe(true);
      } finally { unregister(); }
    });
    it('cleans up through the same leave path when the page unmounts', () => {
      const source = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
      expect(source).toContain('return () => { leaveSessionComposerAttachments(boundSessionId, boundDeviceId); };');
    });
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

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __testing as authOwnerTesting,
  getMobileAuthOwner,
  invalidateMobileAuthOwnerForSwitch,
  isMobileAuthOwnerCurrent,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { createComposerDraftSource } from '@/session/composerDraftSource';
import {
  composerDocumentHasContent,
  composerDocumentProjectedText,
  composerDocumentsEqual,
  normalizeComposerDocument,
  serializeComposerDocument,
  textComposerDocument,
  type ComposerDocument,
} from '@/session/composerDocument';
import { createComposerVoiceDictationMarks } from '@/session/composerVoiceDictation';
import {
  buildQueuedMessageForEngine,
  buildQueuedTextMessage,
  buildQueueRowPresentation,
  createQueueEditTextState,
  EMPTY_INPUT_PROJECTION,
  queueEditConfirmedRemovals,
  queueEditMessageFileIds,
  queuedMessageHasEncodedQuotes,
  queuedMessageReplyQuote,
  resolveQueueEditTextSubmission,
} from '@/session/inputProjection';
import { buildPendingSendItems } from '@/session/pendingSendItems';
import { createQueueEditDraftScope } from '@/session/queueEditDraft';
import {
  discardComposerAnnotationSnapshot,
  type ComposerAnnotationAttachmentSnapshot,
} from '@/session/composerAnnotationSnapshot';
import { acquireQueueEditLock, commitQueueEdit, releaseQueueEditLockAfter } from '@/session/queueEditLifecycle';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { createSessionStopRequests } from '@/session/sessionStopRequest';
import type { InputProjection, QueuedRemoteMessage, RemoteSerializedAttachment, RemoteSession } from '@/session/types';

const pageSource = ts.createSourceFile(
  'session.tsx',
  readFileSync('app/sessions/[sessionId].tsx', 'utf8').replaceAll('\r\n', '\n'),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

const extracted = new Map<string, string>();
const namedCallbacks = new Set([
  'voiceDictationScope',
  'discardQueueEditTransientAttachmentResources',
  'discardQueueEditTransientAttachments',
  'exitQueueEdit',
  'cancelQueueEdit',
  'finishQueueEditSave',
  'beginQueueEdit',
  'removeRemoteFileAttachment',
]);

function keep(name: string, node: ts.Node): void {
  extracted.set(
    name,
    ts.transpileModule(`(${node.getText(pageSource)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
  );
}

function collect(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'send') keep('send', node);
  if (
    ts.isVariableDeclaration(node)
    && namedCallbacks.has(node.name.getText(pageSource))
    && node.initializer
    && ts.isCallExpression(node.initializer)
  ) {
    keep(node.name.getText(pageSource), node.initializer.arguments[0]!);
  }
  if (
    ts.isVariableDeclaration(node)
    && node.name.getText(pageSource) === 'queueEditDraftScope'
    && node.initializer
    && ts.isCallExpression(node.initializer)
  ) {
    keep('queueEditDraftScope', node.initializer.arguments[0]!);
  }
  if (
    ts.isBinaryExpression(node)
    && node.left.getText(pageSource) === 'currentSessionRef.current'
  ) {
    keep('syncCurrentSessionRef', node);
  }
  if (
    ts.isBinaryExpression(node)
    && ts.isArrowFunction(node.right)
    && node.left.getText(pageSource) === 'discardSessionComposerAttachmentStateRef.current'
  ) {
    keep('leaveComposer', node.right);
  }
  if (ts.isCallExpression(node) && node.expression.getText(pageSource) === 'useLayoutEffect') {
    const text = node.arguments[0]?.getText(pageSource) ?? '';
    if (text.includes('deviceIdRef.current = deviceId')) {
      keep('deviceIdLayoutEffect', node.arguments[0]!);
    }
  }
  if (ts.isCallExpression(node) && node.expression.getText(pageSource) === 'useEffect') {
    const text = node.arguments[0]?.getText(pageSource) ?? '';
    if (text.startsWith('() => () => {\n    const editing = queueEditingRef.current;')) {
      keep('leaveQueueEdit', node.arguments[0]!);
    } else if (text.includes('activeComposerDraftSourceRef.current = composerDraftSource')) {
      keep('activeComposerDraftSourceEffect', node.arguments[0]!);
    } else if (text.includes('queueEditSessionMetaRef.current =')) {
      keep('queueEditSessionMetaEffect', node.arguments[0]!);
    } else if (text.includes('discardQueueEditTransientAttachmentResourcesRef.current =')) {
      keep('discardQueueEditTransientAttachmentResourcesEffect', node.arguments[0]!);
    } else if (text.includes('queueEditDraftScope.take(')) {
      keep('resumeQueueEdit', node.arguments[0]!);
    } else if (text.includes('remoteSessionStore.onSessionRemoved?.(')) {
      keep('onSessionRemovedEffect', node.arguments[0]!);
    } else if (text.includes('queueEditDraftScope?.discard()')) {
      keep('sessionStatusEffect', node.arguments[0]!);
    }
  }
  ts.forEachChild(node, collect);
}

collect(pageSource);

const image = (id: string): RemoteSerializedAttachment => ({
  id,
  name: `${id}.png`,
  ext: 'png',
  size: 128,
  category: 'image',
  mimeType: 'image/png',
  path: `cindy-oss-attach://${id}`,
});

function makeSession(sessionId: string, deviceId = 'device-1'): RemoteSession {
  return {
    id: sessionId,
    title: sessionId,
    source: 'desktop',
    status: 'active',
    agentKind: 'cc',
    model: 'claude-sonnet',
    workingDir: '/repo',
    permissionMode: 'ask',
    deviceLinkDeviceId: deviceId,
    canonicalDeviceId: deviceId,
  } as RemoteSession;
}

function makeQueued(
  session: RemoteSession,
  clientId: string,
  text: string,
  files: RemoteSerializedAttachment[] = [],
): QueuedRemoteMessage {
  return {
    ...buildQueuedTextMessage(session, text, new Date('2026-12-29T00:00:00Z'), clientId),
    ...(files.length > 0 ? { files } : {}),
  };
}

function pendingRowsFor(projection: InputProjection) {
  const presentationByClientId = new Map(
    projection.pendingQueue.map((item, originalIndex) => [
      item.clientId,
      buildQueueRowPresentation({
        item,
        originalIndex,
        projection,
        queueLength: projection.pendingQueue.length,
      }),
    ]),
  );
  return buildPendingSendItems({
    queue: projection.pendingQueue,
    settling: [],
    outbox: [],
    editingClientId: null,
    hiddenClientIds: new Set(),
    sendingClientIds: new Set(),
    steeringClientIds: new Set(projection.steeringQueueClientIds),
    presentationByClientId,
  });
}

const mockPlatform = { OS: 'ios' as 'ios' | 'android' };

function mountScreen(opts: {
  session: RemoteSession;
  deviceId?: string;
  stashedDocument?: ComposerDocument;
  stashedAttachments?: RemoteSerializedAttachment[];
  readSyncedComposerDraftSync?: (deviceId: string, sessionId: string) => {
    localAttachments: Array<{ attachment: RemoteSerializedAttachment }>;
  } | undefined;
  lockCalls: Array<[string, boolean]>;
  deletedUploads: string[];
}) {
  let currentDeviceId = opts.deviceId ?? 'device-1';
  let currentSessionId = opts.session.id;
  const owner = getMobileAuthOwner();
  const initialDocument = opts.stashedDocument ?? textComposerDocument('ordinary draft');
  let composerDraftSource = createComposerDraftSource(initialDocument);
  const composerDocumentRef = { current: initialDocument };
  const draftRef = { current: composerDocumentProjectedText(initialDocument) };
  const attachmentsRef = { current: [...(opts.stashedAttachments ?? [])] };
  let attachmentPreviews: Record<string, string> = {};
  let mediaAssetAttachments: Record<string, string> = {};
  const attachmentPreviewsRef = { current: attachmentPreviews };
  const mediaAssetAttachmentsRef = { current: mediaAssetAttachments };
  const voiceDictationMarks = createComposerVoiceDictationMarks();
  const noop = () => undefined;

  const setAttachmentPreviews = (
    updater: Record<string, string> | ((current: Record<string, string>) => Record<string, string>),
  ) => {
    attachmentPreviews = typeof updater === 'function' ? updater(attachmentPreviews) : updater;
    attachmentPreviewsRef.current = attachmentPreviews;
  };
  const setMediaAssetAttachments = (
    updater: Record<string, string> | ((current: Record<string, string>) => Record<string, string>),
  ) => {
    mediaAssetAttachments = typeof updater === 'function' ? updater(mediaAssetAttachments) : updater;
    mediaAssetAttachmentsRef.current = mediaAssetAttachments;
  };
  const applyComposerDocument = (value: ComposerDocument) => {
    composerDocumentRef.current = value;
    draftRef.current = composerDocumentProjectedText(value);
    composerDraftSource.setDocument(value);
  };

  const makeLockCallbackFor = (boundSessionId: string) => async (clientId: string, locked: boolean) => {
    opts.lockCalls.push([clientId, locked]);
    const current = remoteSessionStore.getInputProjection(boundSessionId);
    if (current.sessionId === boundSessionId) {
      const nextLocks = locked
        ? Array.from(new Set([...current.queueEditLocks, clientId]))
        : current.queueEditLocks.filter((id) => id !== clientId);
      remoteSessionStore.setInputProjection(boundSessionId, { ...current, queueEditLocks: nextLocks });
    }
  };

  const bindings: Record<string, unknown> = {
    Platform: mockPlatform,
    sessionId: currentSessionId,
    deviceId: currentDeviceId,
    deviceIdRef: { current: currentDeviceId },
    outboxOwner: owner,
    currentSession: opts.session,
    currentSessionRef: { current: opts.session },
    queueEditSessionMetaRef: {
      current: {
        sessionId: currentSessionId,
        deviceId: currentDeviceId,
        status: opts.session.status,
      },
    },
    sessionRemovedKeyRef: { current: null },
    companionChat: false,
    insideSideChat: false,
    isScheduleDetail: false,
    isSharedTaskPeer: () => false,
    createQueueEditDraftScope,
    composerDraftSource,
    activeComposerDraftSourceRef: { current: composerDraftSource },
    composerDocumentRef,
    draftRef,
    attachmentsRef,
    uploadsBeforeHydration: { current: new Set<string>() },
    attachmentPreviewsRef,
    mediaAssetAttachmentsRef,
    messageEditingRef: { current: null },
    queueEditingRef: { current: null },
    queueEditLockOwnerRef: { current: null },
    queueEditSaveOwnerRef: { current: null },
    queueEditSaveInFlightRef: { current: null },
    queueEditScopeExitAttachmentsRef: { current: null },
    discardQueueEditTransientAttachmentResourcesRef: { current: null },
    composerAnnotationsRef: { current: null },
    discardComposerAnnotationSnapshot,
    syncedComposerDraftRef: { current: null },
    voiceDictionaryLearningTrackerRef: { current: null },
    composerInputRef: {
      current: {
        blur: noop,
        applyDocumentAndSetSelection: noop,
        applyDocumentAndSetSelectionToEnd: noop,
      },
    },
    pendingSkillSelectionRef: { current: null },
    sendInFlightRef: { current: false },
    voiceDictationMarks,
    applyComposerDocument,
    composerDocumentHasContent,
    composerDocumentProjectedText,
    composerDocumentsEqual,
    normalizeComposerDocument,
    serializeComposerDocument,
    createQueueEditTextState,
    resolveQueueEditTextSubmission,
    buildQueuedMessageForEngine,
    queuedMessageReplyQuote,
    queuedMessageHasEncodedQuotes,
    queueEditConfirmedRemovals,
    queueEditMessageFileIds,
    acquireQueueEditLock,
    commitQueueEdit,
    releaseQueueEditLockAfter,
    makeQueueEditLockCallback: () => makeLockCallbackFor(currentSessionId),
    queueAvailabilityReason: null,
    queueBusy: false,
    pendingUploads: [],
    auth: { getAccessToken: async () => 'token' },
    releaseUploadedSources: noop,
    discardAllPendingUploads: noop,
    readSyncedComposerDraftSync: opts.readSyncedComposerDraftSync ?? noop,
    discardMobileUploadedAttachment: (attachment: RemoteSerializedAttachment) => {
      opts.deletedUploads.push(attachment.id);
    },
    remoteSessionStore,
    setError: vi.fn(),
    setQueueEditing: vi.fn(),
    setQueueSelectedClientId: vi.fn(),
    setAttachments: vi.fn(),
    setAttachmentError: vi.fn(),
    setAttachmentPreviews,
    setMediaAssetAttachments,
    setComposerPreviewAttachmentId: vi.fn(),
    setSending: vi.fn(),
    sendingClientIdRef: { current: null }, setSendingMessage: vi.fn(), sessionStopRequests: createSessionStopRequests(), createOutboxClientId: () => 'edited-send',
    t: (key: string) => key,
  };

  const run = (name: string, extra: Record<string, unknown> = {}) => {
    const code = extracted.get(name);
    if (!code) throw new Error(`Missing extracted callback: ${name}`);
    return runInNewContext(code, {
      attachments: attachmentsRef.current,
      attachmentPreviews,
      mediaAssetAttachments,
      boundByokNeedsReselection: false,
      ...bindings,
      ...extra,
    });
  };

  const syncCallbacksForCurrentRender = () => {
    bindings.queueEditDraftScope = run('queueEditDraftScope')();
    for (const name of namedCallbacks) bindings[name] = run(name);
  };

  syncCallbacksForCurrentRender();
  run('syncCurrentSessionRef');
  run('deviceIdLayoutEffect')();
  run('activeComposerDraftSourceEffect')();
  if (extracted.has('queueEditSessionMetaEffect')) run('queueEditSessionMetaEffect')();
  run('discardQueueEditTransientAttachmentResourcesEffect')();

  let stopSessionRemoved = extracted.has('onSessionRemovedEffect')
    ? (run('onSessionRemovedEffect')() as (() => void) | undefined)
    : undefined;
  let cleanupLeaveQueueEdit = run('leaveQueueEdit')() as () => void;

  return {
    bindings,
    composerDocumentRef,
    draftRef,
    attachmentsRef,
    getAttachmentPreviews: () => attachmentPreviews,
    getMediaAssetAttachments: () => mediaAssetAttachments,
    begin: (item: QueuedRemoteMessage) => (bindings.beginQueueEdit as (value: QueuedRemoteMessage) => void)(item),
    editDocument: (doc: ComposerDocument) => applyComposerDocument(doc),
    addImage: (id: string, previewUri = `file://${id}.png`, assetId?: string) => {
      attachmentsRef.current = [...attachmentsRef.current, image(id)];
      setAttachmentPreviews((current) => ({ ...current, [id]: previewUri }));
      if (assetId) setMediaAssetAttachments((current) => ({ ...current, [assetId]: id }));
    },
    removeImage: (id: string) => (run('removeRemoteFileAttachment') as (value: string) => void)(id),
    cancel: () => (bindings.cancelQueueEdit as () => void)(),
    rerender: (next: { session?: RemoteSession; deviceId?: string }) => {
      if (next.session) {
        bindings.currentSession = next.session;
      }
      if (next.deviceId !== undefined) {
        currentDeviceId = next.deviceId;
        bindings.deviceId = currentDeviceId;
      }
      syncCallbacksForCurrentRender();
      run('syncCurrentSessionRef');
      run('deviceIdLayoutEffect')();
      stopSessionRemoved?.();
      if (extracted.has('queueEditSessionMetaEffect')) run('queueEditSessionMetaEffect')();
      run('discardQueueEditTransientAttachmentResourcesEffect')();
      run('sessionStatusEffect')();
      stopSessionRemoved = extracted.has('onSessionRemovedEffect')
        ? (run('onSessionRemovedEffect')() as (() => void) | undefined)
        : undefined;
    },
    switchInPlace: (next: {
      session: RemoteSession;
      deviceId?: string;
      stashedDocument?: ComposerDocument;
    }) => {
      run('leaveComposer')();

      const nextDeviceId = next.deviceId ?? currentDeviceId;
      const nextSessionId = next.session.id;
      const nextDocument = next.stashedDocument ?? textComposerDocument('ordinary draft');
      const nextDraftSource = createComposerDraftSource(nextDocument);

      currentDeviceId = nextDeviceId;
      currentSessionId = nextSessionId;
      composerDraftSource = nextDraftSource;
      bindings.sessionId = nextSessionId;
      bindings.deviceId = nextDeviceId;
      bindings.currentSession = next.session;
      bindings.composerDraftSource = nextDraftSource;
      composerDocumentRef.current = nextDocument;
      draftRef.current = composerDocumentProjectedText(nextDocument);
      run('syncCurrentSessionRef');

      run('deviceIdLayoutEffect')();

      stopSessionRemoved?.();
      run('leaveComposer')();
      cleanupLeaveQueueEdit();

      syncCallbacksForCurrentRender();
      run('activeComposerDraftSourceEffect')();
      if (extracted.has('queueEditSessionMetaEffect')) run('queueEditSessionMetaEffect')();
      run('discardQueueEditTransientAttachmentResourcesEffect')();
      run('sessionStatusEffect')();
      stopSessionRemoved = extracted.has('onSessionRemovedEffect')
        ? (run('onSessionRemovedEffect')() as (() => void) | undefined)
        : undefined;
      cleanupLeaveQueueEdit = run('leaveQueueEdit')() as () => void;
    },
    syncSessionStatus: (nextSession: RemoteSession) => {
      bindings.currentSession = nextSession;
      run('syncCurrentSessionRef');
      if (extracted.has('queueEditSessionMetaEffect')) run('queueEditSessionMetaEffect')();
      run('sessionStatusEffect')();
    },
    leave: (kind: 'back' | 'switch-drawer' = 'back') => {
      stopSessionRemoved?.();
      if (kind === 'switch-drawer') {
        run('leaveComposer')();
      }
      run('leaveComposer')();
      cleanupLeaveQueueEdit();
    },
    resume: () => {
      const projection = remoteSessionStore.getInputProjection(currentSessionId);
      run('resumeQueueEdit', {
        liveScreensFocused: true,
        composerDraftHydrated: true,
        canUseComposer: true,
        routeDraft: undefined,
        sending: false,
        inputProjection: projection,
        pendingSendItems: pendingRowsFor(projection),
      })();
    },
    save: (updateContent: (item: QueuedRemoteMessage) => Promise<InputProjection>) =>
      run('send', {
        maker: {
          input: {
            updateContent: (_sid: string, _cid: string, item: QueuedRemoteMessage) => updateContent(item),
          },
        },
        getCurrentMobileOutboxRecords: () => [],
        hasUncreatedHostSession: () => false,
        messageEditSubmittingRef: { current: false },
        composerDraftHydrated: true,
        voiceState: 'idle',
        sending: false,
        getMobileAuthOwner,
        isMobileAuthOwnerCurrent,
        beginSendHandoff: noop,
        params: {},
        readRouteParam: noop,
        slashCommandsRef: { current: [] },
        canUseComposer: true,
        deviceIdRef: { current: currentDeviceId },
        outboxSessionAliveRef: { current: currentSessionId },
        outboxConnectionBlockedNow: () => false,
        invalidateHistoryRecoveryNavigation: noop,
        parseMobileLocalSystemCommand: () => null,
        parseMobileDesktopCommand: () => null,
        canConfigureSessionModel: false,
        readSessionRowNow: () => bindings.currentSession,
        commandNeedsRemoteSession: () => false,
        outboxDispatchBlockedNow: () => false,
        runtimeOptions: { planModeSupported: true },
        outboxRef: { current: [] },
        setComposerVoiceHoldArmed: noop,
        Keyboard: { dismiss: noop },
        dismissPromptRecommendation: noop,
        emptyComposerDocument: () => textComposerDocument(''),
        requestMessageListFollowLatest: noop,
        exitQuestionReading: noop,
        cancelRouteFocusJump: noop,
        waitForPendingUploads: async () => ({ failedCount: 0 }),
        prepareMobileQueuedSessionReferences: async (value: unknown) => value,
        invoke: noop,
        rememberSentAttachmentPreviews: noop,
        applyProjectionIfCurrent: (reply: InputProjection) => {
          remoteSessionStore.setInputProjection(currentSessionId, reply);
        },
        formatRemoteError: String,
      })() as Promise<unknown>,
  };
}

afterEach(() => {
  mockPlatform.OS = 'ios';
  invalidateMobileAuthOwnerForSwitch();
  authOwnerTesting.reset();
  revokedDevicesStore.clearAll();
  remoteSessionStore.clear();
});

it('keeps a completed upload referenced by the original task draft when leaving', () => {
  setMobileAuthOwner('user-1');
  const retained = image('retained');
  const discarded = image('transient');
  const deletedUploads: string[] = [];
  const session = makeSession('task-1');
  remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
  const screen = mountScreen({
    session,
    lockCalls: [],
    deletedUploads,
    stashedAttachments: [retained, discarded],
    readSyncedComposerDraftSync: (deviceId, sessionId) => deviceId === 'device-1' && sessionId === session.id
      ? { localAttachments: [{ attachment: retained }] }
      : undefined,
  });

  screen.leave('switch-drawer');

  expect(screen.attachmentsRef.current).toEqual([]);
  expect(deletedUploads).toEqual([discarded.id]);
});

describe('mobile queued message edit preservation across navigation', () => {
  it.each([
    ['ios', 'back'],
    ['ios', 'switch-drawer'],
    ['android', 'back'],
    ['android', 'switch-drawer'],
  ] as const)(
    'keeps text, rich nodes, attachments and edit lock on leave and resumes cleanly (%s, %s)',
    async (os, leaveKind) => {
      mockPlatform.OS = os;
      setMobileAuthOwner('user-1');
      const session = makeSession('task-1');
      const queued = makeQueued(session, 'q-1', 'Delete old config', [image('orig-1')]);
      remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
      remoteSessionStore.setInputProjection('task-1', {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: 'task-1',
        pendingQueue: [queued],
      });

      const lockCalls: Array<[string, boolean]> = [];
      const deletedUploads: string[] = [];
      const firstMount = mountScreen({ session, lockCalls, deletedUploads });

      firstMount.begin(queued);
      await (firstMount.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
      expect(lockCalls).toEqual([['q-1', true]]);
      expect(remoteSessionStore.getInputProjection('task-1').queueEditLocks).toEqual(['q-1']);

      const editedDoc: ComposerDocument = {
        version: 1,
        nodes: [
          { type: 'text', text: 'Back up first, then delete old config' },
          { type: 'quote', quote: { text: 'config.yaml' } },
        ],
      };
      firstMount.editDocument(editedDoc);
      firstMount.removeImage('orig-1');
      firstMount.addImage('added-2', 'file://added-2.png', 'asset-2');

      firstMount.leave(leaveKind);
      await Promise.resolve();
      await Promise.resolve();

      expect(lockCalls).toEqual([['q-1', true]]);
      expect(remoteSessionStore.getInputProjection('task-1').queueEditLocks).toEqual(['q-1']);
      expect(deletedUploads).toEqual([]);

      const secondMount = mountScreen({ session, lockCalls, deletedUploads });
      secondMount.resume();

      expect(secondMount.composerDocumentRef.current).toEqual(editedDoc);
      expect(secondMount.attachmentsRef.current.map((file) => file.id)).toEqual(['added-2']);
      expect(secondMount.getAttachmentPreviews()).toEqual({ 'added-2': 'file://added-2.png' });
      expect(secondMount.getMediaAssetAttachments()).toEqual({ 'asset-2': 'added-2' });
      expect(lockCalls).toEqual([['q-1', true]]);

      const savedPayloads: QueuedRemoteMessage[] = [];
      await secondMount.save(async (updated) => {
        savedPayloads.push(updated);
        return {
          ...EMPTY_INPUT_PROJECTION,
          sessionId: 'task-1',
          pendingQueue: [updated],
          queueEditLocks: ['q-1'],
        };
      });

      expect(savedPayloads).toHaveLength(1);
      expect(savedPayloads[0]!.text).toContain('Back up first, then delete old config');
      expect(savedPayloads[0]!.files?.map((file) => file.id)).toEqual(['added-2']);
      expect(deletedUploads).toEqual(['orig-1']);
      expect(lockCalls).toEqual([['q-1', true], ['q-1', false]]);
      expect(remoteSessionStore.getInputProjection('task-1').queueEditLocks).toEqual([]);
      expect(secondMount.draftRef.current).toBe('ordinary draft');
    },
  );

  it('releases the held lock and deletes only newly uploaded attachments when cancelling after return', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const session = makeSession('task-cancel');
    const queued = makeQueued(session, 'q-cancel', 'original', [image('orig-img')]);
    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
    remoteSessionStore.setInputProjection('task-cancel', {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-cancel',
      pendingQueue: [queued],
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const first = mountScreen({ session, lockCalls, deletedUploads });
    first.begin(queued);
    await (first.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    first.editDocument(textComposerDocument('halfway change'));
    first.removeImage('orig-img');
    first.addImage('new-img');
    first.leave('back');

    expect(lockCalls).toEqual([['q-cancel', true]]);
    expect(deletedUploads).toEqual([]);

    const second = mountScreen({ session, lockCalls, deletedUploads });
    second.resume();
    expect(second.draftRef.current).toBe('halfway change');
    expect(second.attachmentsRef.current.map((file) => file.id)).toEqual(['new-img']);

    second.cancel();
    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['q-cancel', true], ['q-cancel', false]]);
    });
    expect(deletedUploads).toEqual(['new-img']);
    expect(second.draftRef.current).toBe('ordinary draft');
  });

  it('keeps independent paused edits across two tasks when switching back and forth', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const sessionA = makeSession('task-a');
    const sessionB = makeSession('task-b');
    const qA = makeQueued(sessionA, 'q-a', 'original A');
    const qB = makeQueued(sessionB, 'q-b', 'original B');
    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [sessionA, sessionB]);
    remoteSessionStore.setInputProjection('task-a', { ...EMPTY_INPUT_PROJECTION, sessionId: 'task-a', pendingQueue: [qA] });
    remoteSessionStore.setInputProjection('task-b', { ...EMPTY_INPUT_PROJECTION, sessionId: 'task-b', pendingQueue: [qB] });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];

    const screenA1 = mountScreen({ session: sessionA, lockCalls, deletedUploads });
    screenA1.begin(qA);
    await (screenA1.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screenA1.editDocument(textComposerDocument('draft A'));
    screenA1.leave('switch-drawer');

    const screenB1 = mountScreen({ session: sessionB, lockCalls, deletedUploads });
    screenB1.begin(qB);
    await (screenB1.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screenB1.editDocument(textComposerDocument('draft B'));
    screenB1.leave('switch-drawer');

    expect(lockCalls).toEqual([['q-a', true], ['q-b', true]]);

    const screenA2 = mountScreen({ session: sessionA, lockCalls, deletedUploads });
    screenA2.resume();
    expect(screenA2.draftRef.current).toBe('draft A');
    screenA2.leave('switch-drawer');

    const screenB2 = mountScreen({ session: sessionB, lockCalls, deletedUploads });
    screenB2.resume();
    expect(screenB2.draftRef.current).toBe('draft B');
    expect(lockCalls).toEqual([['q-a', true], ['q-b', true]]);
  });

  it.each(['archived', 'deleted'] as const)(
    'releases the held lock and discards transient attachments when a suspended task is %s',
    async (status) => {
      mockPlatform.OS = 'ios';
      setMobileAuthOwner('user-1');
      const session = makeSession(`task-${status}`);
      const queued = makeQueued(session, `q-${status}`, 'original', [image('orig-1')]);
      remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
      remoteSessionStore.setInputProjection(session.id, {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: session.id,
        pendingQueue: [queued],
      });

      const lockCalls: Array<[string, boolean]> = [];
      const deletedUploads: string[] = [];
      const screen = mountScreen({ session, lockCalls, deletedUploads });
      screen.begin(queued);
      await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
      screen.editDocument(textComposerDocument('unsaved'));
      screen.addImage('temp-upload');
      screen.leave('back');

      expect(lockCalls).toEqual([[queued.clientId, true]]);
      expect(deletedUploads).toEqual([]);

      remoteSessionStore.applySessionPatch('device-1', session.id, { status });

      await vi.waitFor(() => {
        expect(lockCalls).toEqual([[queued.clientId, true], [queued.clientId, false]]);
      });
      expect(deletedUploads).toEqual(['temp-upload']);

      remoteSessionStore.setInputProjection(session.id, {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: session.id,
        pendingQueue: [queued],
      });
      const reopened = mountScreen({ session, lockCalls, deletedUploads });
      reopened.resume();
      expect(reopened.draftRef.current).toBe('ordinary draft');
    },
  );

  it.each(['archived', 'deleted'] as const)(
    'releases the held lock immediately without suspending when the current open task is %s',
    async (status) => {
      mockPlatform.OS = 'ios';
      setMobileAuthOwner('user-1');
      const session = makeSession(`task-open-${status}`);
      const queued = makeQueued(session, `q-open-${status}`, 'original', [image('orig-1')]);
      remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
      remoteSessionStore.setInputProjection(session.id, {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: session.id,
        pendingQueue: [queued],
      });

      const lockCalls: Array<[string, boolean]> = [];
      const deletedUploads: string[] = [];
      const screen = mountScreen({ session, lockCalls, deletedUploads });
      screen.begin(queued);
      await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
      screen.editDocument(textComposerDocument('unsaved'));
      screen.addImage('temp-open-upload');

      remoteSessionStore.applySessionPatch('device-1', session.id, { status });
      screen.leave('back');

      await vi.waitFor(() => {
        expect(lockCalls).toEqual([[queued.clientId, true], [queued.clientId, false]]);
      });
      expect(deletedUploads).toEqual(['temp-open-upload']);
    },
  );

  it('cleans up suspended edits when the queued message disappears from pendingQueue while away', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const session = makeSession('task-gone');
    const queued = makeQueued(session, 'q-gone', 'original', [image('orig-1')]);
    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
    remoteSessionStore.setInputProjection('task-gone', {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-gone',
      pendingQueue: [queued],
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const screen = mountScreen({ session, lockCalls, deletedUploads });
    screen.begin(queued);
    await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screen.editDocument(textComposerDocument('unsaved'));
    screen.addImage('temp-gone-upload');
    screen.leave('back');

    remoteSessionStore.setInputProjection('task-gone', {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-gone',
      pendingQueue: [],
      queueEditLocks: ['q-gone'],
    });

    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['q-gone', true], ['q-gone', false]]);
    });
    expect(deletedUploads).toEqual(['temp-gone-upload']);
  });

  it('preserves edits, attachments and single lock across multiple leave and return cycles', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const session = makeSession('task-multi');
    const queued = makeQueued(session, 'q-multi', 'step 0', [image('orig-1')]);
    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
    remoteSessionStore.setInputProjection('task-multi', {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-multi',
      pendingQueue: [queued],
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];

    const m1 = mountScreen({ session, lockCalls, deletedUploads });
    m1.begin(queued);
    await (m1.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    m1.editDocument(textComposerDocument('step 1'));
    m1.addImage('added-1');
    m1.leave('back');
    await Promise.resolve();

    const m2 = mountScreen({ session, lockCalls, deletedUploads });
    m2.resume();
    expect(m2.draftRef.current).toBe('step 1');
    expect(m2.attachmentsRef.current.map((file) => file.id)).toEqual(['orig-1', 'added-1']);
    m2.editDocument(textComposerDocument('step 2'));
    m2.removeImage('orig-1');
    m2.leave('switch-drawer');
    await Promise.resolve();

    expect(lockCalls).toEqual([['q-multi', true]]);
    expect(deletedUploads).toEqual([]);

    const m3 = mountScreen({ session, lockCalls, deletedUploads });
    m3.resume();
    expect(m3.draftRef.current).toBe('step 2');
    expect(m3.attachmentsRef.current.map((file) => file.id)).toEqual(['added-1']);

    await m3.save(async (updated) => ({
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-multi',
      pendingQueue: [updated],
      queueEditLocks: ['q-multi'],
    }));

    expect(deletedUploads).toEqual(['orig-1']);
    expect(lockCalls).toEqual([['q-multi', true], ['q-multi', false]]);
  });

  it('keeps the leave cleanup effect scoped to sessionId and preserves edits across deviceId alias rebind', async () => {
    const rawPage = readFileSync('app/sessions/[sessionId].tsx', 'utf8').replaceAll('\r\n', '\n');
    const effectStart = rawPage.indexOf('useEffect(() => () => {\n    const editing = queueEditingRef.current;');
    const effectEnd = rawPage.indexOf('}, [sessionId]);', effectStart);
    expect(effectStart).toBeGreaterThan(-1);
    expect(effectEnd).toBeGreaterThan(effectStart);
    expect(rawPage.slice(effectStart, effectEnd + '}, [sessionId]);'.length)).toMatch(/\}, \[sessionId\]\);$/);

    const resolveSpy = vi.spyOn(remoteSessionStore, 'resolveCanonicalDeviceId').mockImplementation((id) => (
      id === 'alias-dev' || id === 'canon-dev' ? 'canon-dev' : (id ?? null)
    ));
    try {
      mockPlatform.OS = 'ios';
      setMobileAuthOwner('user-1');
      const session = makeSession('task-rebind', 'alias-dev');
      const queued = makeQueued(session, 'q-rebind', 'original');
      remoteSessionStore.setDeviceSessions('canon-dev', 'Mac', [session]);
      remoteSessionStore.setInputProjection('task-rebind', {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: 'task-rebind',
        pendingQueue: [queued],
      });

      const lockCalls: Array<[string, boolean]> = [];
      const deletedUploads: string[] = [];
      const screen = mountScreen({ session, deviceId: 'alias-dev', lockCalls, deletedUploads });
      screen.begin(queued);
      await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
      screen.editDocument(textComposerDocument('edited after rebind'));
      screen.rerender({ deviceId: 'canon-dev' });
      screen.leave('back');

      const reopened = mountScreen({ session, deviceId: 'canon-dev', lockCalls, deletedUploads });
      reopened.resume();
      expect(reopened.draftRef.current).toBe('edited after rebind');
      expect(lockCalls).toEqual([['q-rebind', true]]);
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('re-acquires the edit lock on return when the desktop host restarted and cleared queueEditLocks', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const session = makeSession('task-restart');
    const queued = makeQueued(session, 'q-restart', 'original');
    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
    remoteSessionStore.setInputProjection('task-restart', {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-restart',
      pendingQueue: [queued],
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const first = mountScreen({ session, lockCalls, deletedUploads });
    first.begin(queued);
    await (first.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    first.editDocument(textComposerDocument('edit surviving restart'));
    first.leave('back');

    remoteSessionStore.setInputProjection('task-restart', {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-restart',
      pendingQueue: [queued],
      queueEditLocks: [],
    });

    const second = mountScreen({ session, lockCalls, deletedUploads });
    second.resume();
    await (second.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    expect(second.draftRef.current).toBe('edit surviving restart');
    expect(remoteSessionStore.getInputProjection('task-restart').queueEditLocks).toEqual(['q-restart']);
    expect(lockCalls.filter(([id, locked]) => id === 'q-restart' && locked)).toHaveLength(2);
  });

  it('detaches annotation metadata and files on leave and restores them on return without forgetting them', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const session = makeSession('task-annot');
    const queued = makeQueued(session, 'q-annot', 'original');
    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
    remoteSessionStore.setInputProjection('task-annot', {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-annot',
      pendingQueue: [queued],
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const first = mountScreen({ session, lockCalls, deletedUploads });
    const snapshot: ComposerAnnotationAttachmentSnapshot = {
      meta: {
        'annot-1': {
          strokes: [{ points: [{ x: 0.1, y: 0.1 }] }],
          sourceUri: 'file:///cache/annotation-src/src-1.jpg',
          sourceMimeType: 'image/jpeg',
        },
      },
      generatedFiles: {
        'annot-1': ['file:///cache/annotation-burned/burned-1.jpg', 'file:///cache/annotation-src/src-1.jpg'],
      },
    };
    const detachAttachments = vi.fn(() => snapshot);
    const forgetAllAttachments = vi.fn();
    const forgetAttachment = vi.fn();
    (first.bindings.composerAnnotationsRef as { current: unknown }).current = {
      detachAttachments,
      forgetAllAttachments,
      forgetAttachment,
      restoreAttachments: vi.fn(),
    };

    first.begin(queued);
    await (first.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    first.addImage('annot-1', 'file:///cache/annotation-burned/burned-1.jpg');
    first.leave('back');

    expect(detachAttachments).toHaveBeenCalledTimes(1);
    expect(forgetAllAttachments).toHaveBeenCalledTimes(1);

    const second = mountScreen({ session, lockCalls, deletedUploads });
    const restoreAttachments = vi.fn();
    const forgetOnCancel = vi.fn();
    (second.bindings.composerAnnotationsRef as { current: unknown }).current = {
      detachAttachments: vi.fn(),
      forgetAllAttachments: vi.fn(),
      forgetAttachment: forgetOnCancel,
      restoreAttachments,
    };
    second.resume();
    expect(restoreAttachments).toHaveBeenCalledWith(snapshot);
    expect(second.getAttachmentPreviews()).toEqual({ 'annot-1': 'file:///cache/annotation-burned/burned-1.jpg' });

    second.cancel();
    expect(forgetOnCancel).toHaveBeenCalledWith('annot-1');
  });

  it('finalizes instead of suspending when leaving a shared task removes the device before navigation', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const sharedPeer = 'shared-host-1';
    const session = makeSession('task-shared-leave', sharedPeer);
    const queued = makeQueued(session, 'q-shared-leave', 'original', [image('orig-1')]);
    remoteSessionStore.setDeviceSessions(sharedPeer, 'Shared Task', [session]);
    remoteSessionStore.setInputProjection(session.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: session.id,
      pendingQueue: [queued],
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const screen = mountScreen({ session, deviceId: sharedPeer, lockCalls, deletedUploads });
    const forgetAttachment = vi.fn();
    const detachAttachments = vi.fn();
    (screen.bindings.composerAnnotationsRef as { current: unknown }).current = {
      detachAttachments,
      forgetAllAttachments: vi.fn(),
      forgetAttachment,
      restoreAttachments: vi.fn(),
    };

    screen.begin(queued);
    await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screen.editDocument(textComposerDocument('unsaved shared edit'));
    screen.addImage('temp-shared-upload', 'file:///cache/annotation-burned/shared.jpg');

    revokedDevicesStore.markRevoked(sharedPeer);
    remoteSessionStore.removeDevice(sharedPeer);
    screen.leave('back');

    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['q-shared-leave', true], ['q-shared-leave', false]]);
    });
    expect(deletedUploads).toEqual(['temp-shared-upload']);
    expect(forgetAttachment).toHaveBeenCalledWith('temp-shared-upload');
    expect(detachAttachments).not.toHaveBeenCalled();

    revokedDevicesStore.clearAll();
    remoteSessionStore.setDeviceSessions(sharedPeer, 'Shared Task', [session]);
    remoteSessionStore.setInputProjection(session.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: session.id,
      pendingQueue: [queued],
    });
    const rejoined = mountScreen({ session, deviceId: sharedPeer, lockCalls, deletedUploads });
    rejoined.resume();
    expect(rejoined.draftRef.current).toBe('ordinary draft');
  });

  it('invalidates a suspended edit when reconnect refreshes archived status through setDeviceSessions', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const session = makeSession('task-reconnect-archived');
    const queued = makeQueued(session, 'q-reconnect-archived', 'original', [image('orig-1')]);
    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
    remoteSessionStore.setInputProjection(session.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: session.id,
      pendingQueue: [queued],
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const screen = mountScreen({ session, lockCalls, deletedUploads });
    screen.begin(queued);
    await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screen.editDocument(textComposerDocument('unsaved before disconnect'));
    screen.addImage('temp-reconnect-upload');
    screen.leave('back');

    expect(lockCalls).toEqual([['q-reconnect-archived', true]]);
    expect(deletedUploads).toEqual([]);

    remoteSessionStore.setDeviceSessions(
      'device-1',
      'Mac',
      [{ ...session, status: 'archived' }],
      { status: 'all', subscription: 1 },
    );

    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['q-reconnect-archived', true], ['q-reconnect-archived', false]]);
    });
    expect(deletedUploads).toEqual(['temp-reconnect-upload']);

    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session], { status: 'all', subscription: 2 });
    const reopened = mountScreen({ session, lockCalls, deletedUploads });
    reopened.resume();
    expect(reopened.draftRef.current).toBe('ordinary draft');
  });

  it('clears the removal marker after restoring an archived open task so later queue edits survive navigation', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const session = makeSession('task-restore');
    const queued = makeQueued(session, 'q-restore', 'original', [image('orig-1')]);
    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [session]);
    remoteSessionStore.setInputProjection(session.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: session.id,
      pendingQueue: [queued],
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const screen = mountScreen({ session, lockCalls, deletedUploads });

    remoteSessionStore.applySessionPatch('device-1', session.id, { status: 'archived' });
    screen.syncSessionStatus({ ...session, status: 'archived' });
    expect((screen.bindings.sessionRemovedKeyRef as { current: string | null }).current).toBe('task-restore');

    screen.syncSessionStatus({ ...session, status: 'active', cacheSeeded: true });
    expect((screen.bindings.sessionRemovedKeyRef as { current: string | null }).current).toBe('task-restore');

    remoteSessionStore.setDeviceSessions('device-1', 'Mac', [{ ...session, status: 'active' }]);
    remoteSessionStore.setInputProjection(session.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: session.id,
      pendingQueue: [queued],
    });
    screen.syncSessionStatus({ ...session, status: 'active' });
    expect((screen.bindings.sessionRemovedKeyRef as { current: string | null }).current).toBeNull();

    screen.begin(queued);
    await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screen.editDocument(textComposerDocument('edited after restore'));
    screen.leave('back');

    expect(lockCalls).toEqual([['q-restore', true]]);

    const reopened = mountScreen({ session, lockCalls, deletedUploads });
    reopened.resume();
    expect(reopened.draftRef.current).toBe('edited after restore');
  });

  it('preserves queue edit draft, attachments and lock when switching in place to a loaded task on another computer', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const sessionA = makeSession('task-device-a', 'device-a');
    const sessionB = makeSession('task-device-b', 'device-b');
    const queuedA = makeQueued(sessionA, 'q-device-a', 'original A', [image('orig-a')]);
    remoteSessionStore.setDeviceSessions(
      'device-a',
      'Mac A',
      [sessionA],
      { status: 'active', subscription: 1 },
      { filter: 'active', cursors: [], legacy: false },
    );
    remoteSessionStore.setDeviceSessions(
      'device-b',
      'Mac B',
      [sessionB],
      { status: 'active', subscription: 1 },
      { filter: 'active', cursors: [], legacy: false },
    );
    remoteSessionStore.setInputProjection(sessionA.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionA.id,
      pendingQueue: [queuedA],
    });
    remoteSessionStore.setInputProjection(sessionB.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionB.id,
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const screen = mountScreen({ session: sessionA, deviceId: 'device-a', lockCalls, deletedUploads });
    screen.begin(queuedA);
    await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screen.editDocument(textComposerDocument('unsaved edit on device A'));
    screen.addImage('added-a', 'file://added-a.png', 'asset-a');

    screen.switchInPlace({
      session: sessionB,
      deviceId: 'device-b',
      stashedDocument: textComposerDocument('ordinary draft on device B'),
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(lockCalls).toEqual([['q-device-a', true]]);
    expect(remoteSessionStore.getInputProjection(sessionA.id).queueEditLocks).toEqual(['q-device-a']);
    expect(deletedUploads).toEqual([]);

    screen.switchInPlace({ session: sessionA, deviceId: 'device-a' });
    screen.resume();
    expect(screen.draftRef.current).toBe('unsaved edit on device A');
    expect(screen.attachmentsRef.current.map((file) => file.id)).toEqual(['orig-a', 'added-a']);
    expect(screen.getAttachmentPreviews()).toEqual({ 'added-a': 'file://added-a.png' });
    expect(screen.getMediaAssetAttachments()).toEqual({ 'asset-a': 'added-a' });
    expect(lockCalls).toEqual([['q-device-a', true]]);
  });

  it('preserves queue edit and restores it on return when switching in place to another computer whose task list is not loaded yet', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const sessionA = makeSession('task-unloaded-a', 'device-a');
    const sessionB = makeSession('task-unloaded-b', 'device-b');
    const queuedA = makeQueued(sessionA, 'q-unloaded-a', 'original A', [image('orig-a')]);
    remoteSessionStore.setDeviceSessions(
      'device-a',
      'Mac A',
      [sessionA],
      { status: 'active', subscription: 1 },
      { filter: 'active', cursors: [], legacy: false },
    );
    remoteSessionStore.setInputProjection(sessionA.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionA.id,
      pendingQueue: [queuedA],
    });
    remoteSessionStore.setInputProjection(sessionB.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionB.id,
    });
    expect(remoteSessionStore.hasLoadedDeviceSessions('device-b')).toBe(false);

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const screen = mountScreen({ session: sessionA, deviceId: 'device-a', lockCalls, deletedUploads });
    screen.begin(queuedA);
    await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screen.editDocument(textComposerDocument('unsaved while device B unloaded'));
    screen.addImage('added-unloaded-a', 'file://added-unloaded-a.png');

    screen.switchInPlace({
      session: sessionB,
      deviceId: 'device-b',
      stashedDocument: textComposerDocument('ordinary draft on device B'),
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(lockCalls).toEqual([['q-unloaded-a', true]]);
    expect(deletedUploads).toEqual([]);

    screen.switchInPlace({ session: sessionA, deviceId: 'device-a' });
    screen.resume();
    expect(screen.draftRef.current).toBe('unsaved while device B unloaded');
    expect(screen.attachmentsRef.current.map((file) => file.id)).toEqual(['orig-a', 'added-unloaded-a']);
    expect(lockCalls).toEqual([['q-unloaded-a', true]]);
  });

  it('preserves queue edit draft and lock when switching in place to an archived task', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const sessionA = makeSession('task-active-a', 'device-a');
    const sessionB: RemoteSession = {
      ...makeSession('task-archived-b', 'device-a'),
      status: 'archived',
    };
    const queuedA = makeQueued(sessionA, 'q-active-a', 'original A', [image('orig-a')]);
    remoteSessionStore.setDeviceSessions('device-a', 'Mac A', [sessionA, sessionB]);
    remoteSessionStore.setInputProjection(sessionA.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionA.id,
      pendingQueue: [queuedA],
    });
    remoteSessionStore.setInputProjection(sessionB.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionB.id,
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const screen = mountScreen({ session: sessionA, deviceId: 'device-a', lockCalls, deletedUploads });
    screen.begin(queuedA);
    await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screen.editDocument(textComposerDocument('keep across archived task switch'));
    screen.addImage('added-active-a', 'file://added-active-a.png');

    screen.switchInPlace({
      session: sessionB,
      deviceId: 'device-a',
      stashedDocument: textComposerDocument('archived task draft'),
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(lockCalls).toEqual([['q-active-a', true]]);
    expect(remoteSessionStore.getInputProjection(sessionA.id).queueEditLocks).toEqual(['q-active-a']);
    expect(deletedUploads).toEqual([]);

    screen.switchInPlace({ session: sessionA, deviceId: 'device-a' });
    screen.resume();
    expect(screen.draftRef.current).toBe('keep across archived task switch');
    expect(screen.attachmentsRef.current.map((file) => file.id)).toEqual(['orig-a', 'added-active-a']);
    expect(lockCalls).toEqual([['q-active-a', true]]);
  });

  it.each(['archived', 'deleted'] as const)(
    'releases lock and cleans up transient attachments when the leaving task itself is %s before switching in place',
    async (status) => {
      mockPlatform.OS = 'ios';
      setMobileAuthOwner('user-1');
      const sessionA = makeSession(`task-leaving-${status}`, 'device-a');
      const sessionB = makeSession('task-target-active', 'device-b');
      const queuedA = makeQueued(sessionA, `q-leaving-${status}`, 'original A', [image('orig-a')]);
      remoteSessionStore.setDeviceSessions('device-a', 'Mac A', [sessionA]);
      remoteSessionStore.setDeviceSessions(
        'device-b',
        'Mac B',
        [sessionB],
        { status: 'active', subscription: 1 },
        { filter: 'active', cursors: [], legacy: false },
      );
      remoteSessionStore.setInputProjection(sessionA.id, {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: sessionA.id,
        pendingQueue: [queuedA],
      });
      remoteSessionStore.setInputProjection(sessionB.id, {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: sessionB.id,
      });

      const lockCalls: Array<[string, boolean]> = [];
      const deletedUploads: string[] = [];
      const screen = mountScreen({ session: sessionA, deviceId: 'device-a', lockCalls, deletedUploads });
      screen.begin(queuedA);
      await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
      screen.editDocument(textComposerDocument('should be cleaned up'));
      screen.addImage('temp-leaving-upload');

      remoteSessionStore.applySessionPatch('device-a', sessionA.id, { status });
      screen.switchInPlace({ session: sessionB, deviceId: 'device-b' });

      await vi.waitFor(() => {
        expect(lockCalls).toEqual([[queuedA.clientId, true], [queuedA.clientId, false]]);
      });
      expect(deletedUploads).toEqual(['temp-leaving-upload']);

      remoteSessionStore.applySessionPatch('device-a', sessionA.id, { status: 'active' });
      screen.switchInPlace({ session: sessionA, deviceId: 'device-a' });
      screen.resume();
      expect(screen.draftRef.current).toBe('ordinary draft');
    },
  );

  it('uses the resolved deviceId when initial mount had empty deviceId and later switches in place to another computer', async () => {
    mockPlatform.OS = 'ios';
    setMobileAuthOwner('user-1');
    const sessionA = makeSession('task-late-device', 'device-a');
    const sessionB = makeSession('task-other-device', 'device-b');
    const queuedA = makeQueued(sessionA, 'q-late-device', 'original A');
    remoteSessionStore.setDeviceSessions(
      'device-a',
      'Mac A',
      [sessionA],
      { status: 'active', subscription: 1 },
      { filter: 'active', cursors: [], legacy: false },
    );
    remoteSessionStore.setDeviceSessions(
      'device-b',
      'Mac B',
      [sessionB],
      { status: 'active', subscription: 1 },
      { filter: 'active', cursors: [], legacy: false },
    );
    remoteSessionStore.setInputProjection(sessionA.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionA.id,
      pendingQueue: [queuedA],
    });
    remoteSessionStore.setInputProjection(sessionB.id, {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionB.id,
    });

    const lockCalls: Array<[string, boolean]> = [];
    const deletedUploads: string[] = [];
    const screen = mountScreen({ session: sessionA, deviceId: '', lockCalls, deletedUploads });
    screen.rerender({ deviceId: 'device-a' });
    screen.begin(queuedA);
    await (screen.bindings.queueEditLockOwnerRef as { current: { ready: Promise<void> } }).current.ready;
    screen.editDocument(textComposerDocument('edited after device resolved'));

    screen.switchInPlace({ session: sessionB, deviceId: 'device-b' });
    await Promise.resolve();
    await Promise.resolve();

    expect(lockCalls).toEqual([['q-late-device', true]]);

    screen.switchInPlace({ session: sessionA, deviceId: 'device-a' });
    screen.resume();
    expect(screen.draftRef.current).toBe('edited after device resolved');
  });
});

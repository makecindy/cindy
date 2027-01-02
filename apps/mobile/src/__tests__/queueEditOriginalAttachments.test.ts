import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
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
import {
  buildQueuedMessageForEngine,
  buildQueuedTextMessage,
  createQueueEditTextState,
  queueEditConfirmedRemovals,
  queueEditMessageFileIds,
  queuedMessageHasEncodedQuotes,
  queuedMessageReplyQuote,
  resolveQueueEditTextSubmission,
} from '@/session/inputProjection';
import { createQueueEditDraftScope } from '@/session/queueEditDraft';
import { discardComposerAnnotationSnapshot } from '@/session/composerAnnotationSnapshot';
import { createSessionStopRequests } from '@/session/sessionStopRequest';
import { acquireQueueEditLock, commitQueueEdit, releaseQueueEditLockAfter } from '@/session/queueEditLifecycle';
import type { QueuedRemoteMessage, RemoteSerializedAttachment, RemoteSession } from '@/session/types';

const page = ts.createSourceFile(
  'session.tsx', readFileSync('app/sessions/[sessionId].tsx', 'utf8').replaceAll('\r\n', '\n'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX,
);
const callbacks = new Map<string, string>();
const names = new Set([
  'discardQueueEditTransientAttachmentResources', 'discardQueueEditTransientAttachments',
  'exitQueueEdit', 'cancelQueueEdit', 'finishQueueEditSave', 'beginQueueEdit', 'removeRemoteFileAttachment',
]);
const keep = (name: string, node: ts.Node) => callbacks.set(name, ts.transpileModule(`(${node.getText(page)})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText);
const collect = (node: ts.Node): void => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'send') keep('send', node);
  if (ts.isVariableDeclaration(node) && names.has(node.name.getText(page))
    && node.initializer && ts.isCallExpression(node.initializer)) {
    keep(node.name.getText(page), node.initializer.arguments[0]!);
  }
  if (ts.isBinaryExpression(node) && ts.isArrowFunction(node.right)
    && node.left.getText(page) === 'discardSessionComposerAttachmentStateRef.current') keep('leaveComposer', node.right);
  if (ts.isCallExpression(node) && node.expression.getText(page) === 'useEffect'
    && node.arguments[0]!.getText(page).startsWith('() => () => {\n    const editing = queueEditingRef.current;')) {
    keep('leaveQueueEdit', node.arguments[0]!);
  }
  ts.forEachChild(node, collect);
};
collect(page);

const image = (id: string) => ({
  id, name: `${id}.png`, ext: 'png', size: 1, category: 'image', mimeType: 'image/png', path: `cindy-oss-attach://${id}`,
}) as RemoteSerializedAttachment;

function editPage() {
  const session = { id: 'task', agentKind: 'cc', workingDir: '/repo', permissionMode: 'ask' } as RemoteSession;
  const row = (clientId: string, files: RemoteSerializedAttachment[]) => (
    { ...buildQueuedTextMessage(session, clientId, new Date(), clientId), files }
  );
  const original = row('queued', [image('original')]);
  const other = row('other', [image('other-original')]);
  let queue: QueuedRemoteMessage[] = [original, other];
  let queueVersion = 1;
  const store = {
    get pendingQueue() { return queue; },
    set pendingQueue(next: QueuedRemoteMessage[]) { queue = next; queueVersion += 1; },
  };
  const watchers = new Set<(projection: typeof store) => void>();
  const deleted: string[] = [];
  const released: string[] = [];
  const draft = textComposerDocument('');
  const composerDraftSource = createComposerDraftSource(draft);
  const composerDocumentRef = { current: draft };
  const attachmentsRef = { current: [image('draft')] };
  const noop = () => undefined;
  const bindings: Record<string, unknown> = {
    sessionId: 'task', deviceId: 'device', deviceIdRef: { current: 'device' }, currentSession: session, currentSessionRef: { current: session },
    queueEditSessionMetaRef: { current: { sessionId: 'task', deviceId: 'device', status: session.status } },
    sessionRemovedKeyRef: { current: null }, t: (key: string) => key,
    queueEditDraftScope: createQueueEditDraftScope({ accountKey: 'account', accountId: 'account', generation: 1 }, 'device', 'task'),
    composerDraftSource, activeComposerDraftSourceRef: { current: composerDraftSource }, composerDocumentRef, attachmentsRef,
    uploadsBeforeHydration: { current: new Set<string>() },
    attachmentPreviewsRef: { current: {} }, mediaAssetAttachmentsRef: { current: {} },
    discardComposerAnnotationSnapshot,
    draftRef: { current: '' }, messageEditingRef: { current: null },
    queueEditingRef: { current: null }, queueEditLockOwnerRef: { current: null }, queueEditSaveOwnerRef: { current: null },
    queueEditSaveInFlightRef: { current: null }, queueEditScopeExitAttachmentsRef: { current: null },
    discardQueueEditTransientAttachmentResourcesRef: { current: null },
    composerAnnotationsRef: { current: null }, syncedComposerDraftRef: { current: null }, voiceDictionaryLearningTrackerRef: { current: null },
    composerInputRef: { current: { blur: noop, applyDocumentAndSetSelection: noop, applyDocumentAndSetSelectionToEnd: noop } },
    pendingSkillSelectionRef: { current: null }, sendInFlightRef: { current: false },
    sendingClientIdRef: { current: null }, setSendingMessage: vi.fn(), createOutboxClientId: () => 'edit-send',
    sessionStopRequests: createSessionStopRequests(),
    voiceDictationMarks: { clear: noop, has: () => false, mark: noop }, voiceDictationScope: () => 'task',
    applyComposerDocument: (value: ComposerDocument) => { composerDocumentRef.current = value; },
    composerDocumentHasContent, composerDocumentProjectedText, composerDocumentsEqual, normalizeComposerDocument,
    serializeComposerDocument, createQueueEditTextState, resolveQueueEditTextSubmission, buildQueuedMessageForEngine,
    queuedMessageReplyQuote, queuedMessageHasEncodedQuotes, queueEditConfirmedRemovals, queueEditMessageFileIds, acquireQueueEditLock, commitQueueEdit, releaseQueueEditLockAfter,
    makeQueueEditLockCallback: () => noop, queueAvailabilityReason: null, queueBusy: false, pendingUploads: [],
    retainUnsyncedAttachments: () => new Set<string>(),
    auth: { getAccessToken: async () => 'token' }, releaseUploadedSources: (ids: string[]) => { released.push(...ids); }, discardAllPendingUploads: noop,
    discardMobileUploadedAttachment: (attachment: RemoteSerializedAttachment) => { deleted.push(attachment.id); },
    remoteSessionStore: {
      getInputProjection: () => store,
      subscribeInputProjection: (_session: string, watch: (projection: typeof store) => void) => {
        watchers.add(watch);
        return () => watchers.delete(watch);
      },
      captureInputProjectionAuthorityEpoch: () => queueVersion, getSessions: () => [session],
      acquireSessionMessageWork: () => ({ release: noop }),
    },
    ...Object.fromEntries([
      'setError', 'setQueueEditing', 'setQueueSelectedClientId', 'setAttachments', 'setAttachmentError',
      'setAttachmentPreviews', 'setMediaAssetAttachments', 'setComposerPreviewAttachmentId', 'setSending',
    ].map(name => [name, noop])),
  };
  const callback = (name: string, extra: Record<string, unknown> = {}) => {
    const compiled = callbacks.get(name);
    if (!compiled) throw new Error(`Missing page callback: ${name}`);
    return runInNewContext(compiled, {
      boundByokNeedsReselection: false, attachments: attachmentsRef.current, ...bindings, ...extra,
    });
  };
  for (const name of names) bindings[name] = callback(name);
  bindings.discardQueueEditTransientAttachmentResourcesRef = {
    current: bindings.discardQueueEditTransientAttachmentResources,
  };
  const begin = (item: QueuedRemoteMessage) => (bindings.beginQueueEdit as (value: QueuedRemoteMessage) => void)(item);
  return {
    original, other, store, deleted, released, begin, watchers,
    addImage: (id: string) => { attachmentsRef.current = [...attachmentsRef.current, image(id)]; },
    removeImage: (id: string) => (callback('removeRemoteFileAttachment') as (value: string) => void)(id),
    push: (pendingQueue: QueuedRemoteMessage[]) => {
      store.pendingQueue = pendingQueue;
      for (const watch of [...watchers]) watch(store);
    },
    cancel: () => (bindings.cancelQueueEdit as () => void)(),
    leavePage: () => { callback('leaveComposer')(); callback('leaveQueueEdit')()(); },
    save: (updateContent: (item: QueuedRemoteMessage) => Promise<{ pendingQueue: QueuedRemoteMessage[] }>) => callback('send', {
      maker: { input: { updateContent: (_session: string, _client: string, item: QueuedRemoteMessage) => updateContent(item) } },
      getCurrentMobileOutboxRecords: () => [], hasUncreatedHostSession: () => false,
      messageEditSubmittingRef: { current: false }, composerDraftHydrated: true, voiceState: 'idle', sending: false,
      getMobileAuthOwner: () => ({ accountKey: 'account' }), isMobileAuthOwnerCurrent: () => true,
      beginSendHandoff: noop, params: {}, readRouteParam: noop, slashCommandsRef: { current: [] },
      canUseComposer: true, deviceIdRef: { current: 'device' }, outboxSessionAliveRef: { current: 'task' },
      outboxConnectionBlockedNow: () => false, invalidateHistoryRecoveryNavigation: noop,
      parseMobileLocalSystemCommand: () => null, parseMobileDesktopCommand: () => null,
      canConfigureSessionModel: false, readSessionRowNow: () => session, commandNeedsRemoteSession: () => false,
      outboxDispatchBlockedNow: () => false, runtimeOptions: { planModeSupported: true }, outboxRef: { current: [] },
      setComposerVoiceHoldArmed: noop, Keyboard: { dismiss: noop }, dismissPromptRecommendation: noop,
      emptyComposerDocument: () => textComposerDocument(''), requestMessageListFollowLatest: noop, exitQuestionReading: noop, cancelRouteFocusJump: noop,
      waitForPendingUploads: async () => ({ failedCount: 0 }), prepareMobileQueuedSessionReferences: async (value: unknown) => value,
      invoke: noop, rememberSentAttachmentPreviews: noop, attachmentPreviews: {},
      applyProjectionIfCurrent: (reply: { pendingQueue: QueuedRemoteMessage[] }, version: number) => {
        if (version === queueVersion) queue = reply.pendingQueue;
      },
      attachments: attachmentsRef.current, formatRemoteError: String,
    })() as Promise<unknown>,
  };
}

const departures = {
  queued: (edit: ReturnType<typeof editPage>) => [edit.original, edit.other],
  sent: (edit: ReturnType<typeof editPage>) => [edit.other],
  merged: (edit: ReturnType<typeof editPage>) => [
    { ...edit.other, files: [...(edit.other.files ?? []), ...(edit.original.files ?? [])] },
  ],
  deleted: () => [],
};

it.each((['cancel', 'switch', 'leave'] as const).flatMap(exit => (
  (Object.keys(departures) as Array<keyof typeof departures>).map(state => [exit, state] as const)
)))('keeps the original image and removes only the new upload (%s, %s)', (exit, state) => {
  const edit = editPage();
  edit.begin(edit.original);
  edit.addImage('new-upload');
  edit.store.pendingQueue = departures[state](edit);
  if (exit === 'cancel') edit.cancel();
  else if (exit === 'switch') edit.begin(edit.other);
  else edit.leavePage();
  expect(edit.deleted).not.toContain('original');
  if (exit === 'leave' && state === 'queued') {
    expect(edit.deleted).not.toContain('new-upload');
  } else {
    expect(edit.deleted).toContain('new-upload');
    expect(edit.released).toContain('new-upload');
    expect(edit.released.includes('original')).toBe(exit === 'leave' || state !== 'queued');
  }
});

it.each(['finish', 'leave'] as const)('keeps a new image that the computer accepted before the message left (%s)', async (exit) => {
  const edit = editPage();
  edit.begin(edit.original);
  edit.addImage('new-upload');
  await edit.save(async (item) => {
    const accepted = { pendingQueue: [item, edit.other] };
    edit.store.pendingQueue = [edit.other];
    if (exit === 'leave') edit.leavePage();
    return accepted;
  });
  await vi.waitFor(() => {
    expect(edit.deleted).toEqual(exit === 'leave' ? ['draft'] : []);
    expect(edit.released).toEqual(expect.arrayContaining(['original', 'new-upload']));
  });
});

it('removes a new upload when the message left before the computer applied the edit', async () => {
  const edit = editPage();
  edit.begin(edit.original);
  edit.addImage('new-upload');
  await edit.save(async () => {
    edit.store.pendingQueue = [edit.other];
    return { pendingQueue: [edit.other] };
  });
  expect(edit.deleted).toEqual(['new-upload']);
});

describe('taking an original image off a queued message', () => {
  const change = (edit: ReturnType<typeof editPage>, how: 'removed' | 'replaced') => {
    edit.begin(edit.original);
    edit.removeImage('original');
    if (how === 'replaced') edit.addImage('annotated');
    expect(edit.deleted).toEqual([]);
  };

  it.each(['removed', 'replaced'] as const)('deletes it only after the computer confirms the save (%s)', async (how) => {
    const edit = editPage();
    change(edit, how);
    await edit.save(async (item) => {
      expect(edit.deleted).toEqual([]);
      edit.push([item, edit.other]);
      return { pendingQueue: [item, edit.other] };
    });
    expect(edit.deleted).toEqual(['original']);
  });

  it.each((['cancel', 'switch', 'leave'] as const).flatMap(exit => (
    (['removed', 'replaced'] as const).map(how => [exit, how] as const)
  )))('keeps it when the edit is abandoned (%s, %s)', (exit, how) => {
    const edit = editPage();
    change(edit, how);
    if (exit === 'cancel') edit.cancel();
    else if (exit === 'switch') edit.begin(edit.other);
    else edit.leavePage();
    expect(edit.deleted).not.toContain('original');
    expect(edit.deleted.includes('annotated')).toBe(how === 'replaced' && exit !== 'leave');
  });

  it('keeps it when the save fails, and deletes it once a later save is confirmed', async () => {
    const edit = editPage();
    change(edit, 'removed');
    await edit.save(async () => { throw new Error('connection lost'); }).catch(() => undefined);
    expect(edit.deleted).toEqual([]);
    await edit.save(async item => ({ pendingQueue: [item, edit.other] }));
    expect(edit.deleted).toEqual(['original']);
  });

  it.each(['unchanged', 'gone', 'merged'] as const)('keeps it when the computer did not apply the edit (%s)', async (state) => {
    const edit = editPage();
    change(edit, 'removed');
    await edit.save(async (item) => {
      const pendingQueue = state === 'unchanged' ? [edit.original, edit.other]
        : state === 'gone' ? [edit.other]
          : [item, { ...edit.other, files: [...(edit.other.files ?? []), ...(edit.original.files ?? [])] }];
      edit.store.pendingQueue = pendingQueue;
      return { pendingQueue };
    });
    expect(edit.deleted).not.toContain('original');
  });

  it.each(['the same message', 'another message'] as const)('keeps it when a newer update shows %s using it again', async (where) => {
    const edit = editPage();
    change(edit, 'removed');
    await edit.save(async (item) => {
      edit.push([item, edit.other]);
      edit.push(where === 'the same message' ? [edit.original, edit.other]
        : [item, { ...edit.other, files: edit.original.files }]);
      return { pendingQueue: [item, edit.other] };
    });
    expect(edit.deleted).toEqual([]);
  });

  it('still deletes a new upload as soon as it is taken off', () => {
    const edit = editPage();
    edit.begin(edit.original);
    edit.addImage('new-upload');
    edit.removeImage('new-upload');
    expect(edit.deleted).toEqual(['new-upload']);
  });
});

describe('a new image whose save reply was lost', () => {
  const loseReply = async (edit: ReturnType<typeof editPage>, during: (item: QueuedRemoteMessage) => void) => {
    edit.begin(edit.original);
    edit.addImage('new-upload');
    let sent: QueuedRemoteMessage | undefined;
    await edit.save(async (item) => {
      sent = item;
      during(item);
      throw new Error('connection lost');
    }).catch(() => undefined);
    return sent!;
  };

  it.each(['cancel', 'switch', 'leave'] as const)('is kept once the computer showed the message using it (%s)', async (exit) => {
    const edit = editPage();
    const sent = await loseReply(edit, () => undefined);
    edit.push([sent, edit.other]);
    edit.push([edit.other]);
    if (exit === 'cancel') edit.cancel();
    else if (exit === 'switch') edit.begin(edit.other);
    else edit.leavePage();
    expect(edit.deleted).not.toContain('new-upload');
    expect(edit.deleted).not.toContain('original');
    expect(edit.watchers.size).toBe(exit === 'switch' ? 1 : 0);
  });

  it.each(['cancel', 'switch', 'leave'] as const)('is kept when only the merged message was seen using it (%s)', async (exit) => {
    const edit = editPage();
    const sent = await loseReply(edit, () => undefined);
    edit.push([{ ...edit.other, files: [...(edit.other.files ?? []), ...(sent.files ?? [])] }]);
    if (exit === 'cancel') edit.cancel();
    else if (exit === 'switch') edit.begin(edit.other);
    else edit.leavePage();
    expect(edit.deleted).not.toContain('new-upload');
  });

  it('ignores unreadable attachment lists in queue updates', async () => {
    const edit = editPage();
    const sent = await loseReply(edit, () => undefined);
    for (const files of [[null], {}] as unknown[]) {
      expect(() => edit.push([{ ...sent, files } as QueuedRemoteMessage, edit.other])).not.toThrow();
    }
    edit.push([sent, edit.other]);
    edit.push([edit.other]);
    edit.cancel();
    expect(edit.deleted).toEqual([]);
  });

  it('is kept when the edit was left before the save settled', async () => {
    const edit = editPage();
    await loseReply(edit, (item) => {
      edit.leavePage();
      edit.push([item, edit.other]);
      edit.push([edit.other]);
    });
    await vi.waitFor(() => expect(edit.released).toContain('new-upload'));
    expect(edit.deleted).toEqual(['draft']);
    expect(edit.watchers.size).toBe(0);
  });

  it('is still deleted when the computer never used it', async () => {
    const edit = editPage();
    await loseReply(edit, () => undefined);
    edit.push([edit.original, edit.other]);
    edit.push([edit.other]);
    edit.cancel();
    expect(edit.deleted).toEqual(['new-upload']);
  });
});

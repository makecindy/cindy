import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __testing as authOwnerTesting,
  getMobileAuthOwner,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { textComposerDocument, type ComposerDocument } from '@/session/composerDocument';
import {
  buildQueuedTextMessage,
  buildQueueRowPresentation,
  createQueueEditTextState,
  EMPTY_INPUT_PROJECTION,
} from '@/session/inputProjection';
import { buildPendingSendItems } from '@/session/pendingSendItems';
import { createQueueEditDraftScope } from '@/session/queueEditDraft';
import { acquireQueueEditLock } from '@/session/queueEditLifecycle';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { InputProjection, RemoteSerializedAttachment, RemoteSession } from '@/session/types';

const image = (id: string): RemoteSerializedAttachment => ({
  id,
  name: `${id}.png`,
  ext: 'png',
  size: 64,
  category: 'image',
  mimeType: 'image/png',
  path: `cindy-oss-attach://${id}`,
});

function fixture(options: {
  draft?: ComposerDocument;
  withLock?: boolean;
  attachments?: RemoteSerializedAttachment[];
  originalFiles?: RemoteSerializedAttachment[];
} = {}) {
  const owner = { accountKey: 'account', accountId: 'user', generation: 1 };
  const scope = createQueueEditDraftScope(owner, 'device', 'task');
  const session = { id: 'task', model: 'claude-sonnet', workingDir: '/repo' } as RemoteSession;
  const baseItem = buildQueuedTextMessage(session, 'original', new Date('2026-12-29T00:00:00Z'), 'queued');
  const item = options.originalFiles?.length ? { ...baseItem, files: options.originalFiles } : baseItem;
  const lockCalls: Array<[string, boolean]> = [];
  const lockOwner = options.withLock === false
    ? null
    : acquireQueueEditLock(null, item.clientId, (clientId, locked) => {
        lockCalls.push([clientId, locked]);
      });
  const discardedAttachments: string[][] = [];
  const projection: InputProjection = {
    ...EMPTY_INPUT_PROJECTION,
    sessionId: 'task',
    pendingQueue: [item],
    queueEditLocks: lockOwner ? [item.clientId] : [],
  };
  const target = scope.begin(item);
  const textState = createQueueEditTextState(item);
  const draft = options.draft ?? textComposerDocument('changed');
  const attachments = options.attachments ?? [];
  const suspended = target.suspend({
    document: draft,
    attachments,
    attachmentPreviews: Object.fromEntries(attachments.map((file) => [file.id, `file://${file.id}.png`])),
    mediaAssetAttachments: Object.fromEntries(attachments.map((file) => [`asset-${file.id}`, file.id])),
    messageFileIds: new Set((item.files ?? []).map((file) => file.id)),
    removedMessageFiles: [],
    textState,
    lockOwner,
    projection,
    discardTransientAttachments: (_editing, files) => {
      discardedAttachments.push(files.map((file) => file.id));
    },
  });
  expect(suspended).toBe(true);
  const rows = buildPendingSendItems({
    queue: [item],
    settling: [],
    outbox: [],
    editingClientId: null,
    hiddenClientIds: new Set(),
    sendingClientIds: new Set(),
    steeringClientIds: new Set(),
    presentationByClientId: new Map([[item.clientId, buildQueueRowPresentation({
      item, projection, originalIndex: 0, queueLength: 1,
    })]]),
  });
  return { owner, scope, item, projection, rows, lockOwner, lockCalls, discardedAttachments, textState, draft };
}

afterEach(() => {
  authOwnerTesting.reset();
  remoteSessionStore.clear();
});

describe('queue edit drafts across task screens', () => {
  it('resumes rich text, attachments and held lock while isolating accounts, sign-ins, devices and tasks', async () => {
    const richDoc: ComposerDocument = {
      version: 1,
      nodes: [{ type: 'text', text: '' }, { type: 'quote', quote: { text: 'quoted' } }],
    };
    const { owner, item, projection, rows, lockOwner, lockCalls } = fixture({
      draft: richDoc,
      originalFiles: [image('orig-1')],
      attachments: [image('orig-1'), image('new-2')],
    });
    await lockOwner!.ready;
    for (const other of [
      createQueueEditDraftScope({ ...owner, accountKey: 'other' }, 'device', 'task'),
      createQueueEditDraftScope({ ...owner, generation: 2 }, 'device', 'task'),
      createQueueEditDraftScope(owner, 'other-device', 'task'),
    ]) expect(other.take(projection, rows)).toBeUndefined();
    const otherTask = createQueueEditDraftScope(owner, 'device', 'other-task');
    expect(otherTask.take({ ...projection, sessionId: 'other-task' }, rows)).toBeUndefined();
    const reopened = createQueueEditDraftScope(owner, 'device', 'task');
    expect(reopened.take(EMPTY_INPUT_PROJECTION, [])).toBeUndefined();
    const resumed = reopened.take(projection, rows);
    expect(resumed).toBeDefined();
    expect(resumed!.item).toEqual(item);
    expect(resumed!.document).toEqual(richDoc);
    expect(resumed!.attachments.map((file) => file.id)).toEqual(['orig-1', 'new-2']);
    expect(resumed!.attachmentPreviews).toEqual({
      'orig-1': 'file://orig-1.png',
      'new-2': 'file://new-2.png',
    });
    expect(resumed!.mediaAssetAttachments).toEqual({
      'asset-orig-1': 'orig-1',
      'asset-new-2': 'new-2',
    });
    expect(resumed!.lockOwner).toBe(lockOwner);
    expect(lockCalls).toEqual([['queued', true]]);
    expect(reopened.take(projection, rows)).toBeUndefined();
  });

  it('waits when another device holds the edit lock and no local lockOwner is held', () => {
    const { owner, item, projection, rows } = fixture({ withLock: false });
    const reopened = createQueueEditDraftScope(owner, 'device', 'task');
    expect(reopened.take({ ...projection, queueEditLocks: [item.clientId] }, rows)).toBeUndefined();
    expect(reopened.take(projection, rows)?.document).toEqual(textComposerDocument('changed'));
  });

  it.each(['consumed', 'different message', 'changed text', 'changed metadata', 'changed files', 'sending', 'steering', 'hidden', 'read-only'] as const)(
    'discards the suspended edit and releases lock if the original can no longer be edited (%s)',
    async (scenario) => {
      const withLock = scenario !== 'read-only';
      const { scope, item, projection, rows, lockCalls, discardedAttachments } = fixture({
        withLock,
        originalFiles: [image('orig-1')],
        attachments: [image('orig-1'), image('new-2')],
      });
      const next: InputProjection = { ...projection };
      if (scenario === 'consumed') next.pendingQueue = [];
      if (scenario === 'different message') next.pendingQueue = [{ ...item, clientId: 'other' }];
      if (scenario === 'changed text') next.pendingQueue = [{ ...item, text: 'changed on computer' }];
      if (scenario === 'changed metadata') next.pendingQueue = [{ ...item, persistedContent: 'other content' }];
      if (scenario === 'changed files') next.pendingQueue = [{ ...item, files: [image('other-file')] }];
      if (scenario === 'sending') rows[0].phase = 'sending';
      if (scenario === 'steering') next.steeringQueueClientIds = [item.clientId];
      if (scenario === 'hidden') rows.pop();
      if (scenario === 'read-only') rows[0].actions!.edit.disabled = true;

      expect(scope.take(next, rows)).toBeUndefined();
      expect(discardedAttachments).toEqual([['orig-1', 'new-2']]);
      if (withLock) {
        await vi.waitFor(() => {
          expect(lockCalls).toEqual([['queued', true], ['queued', false]]);
        });
      }
      expect(scope.take(projection, fixture().rows)).toBeUndefined();
    },
  );

  it('releases the previous suspended edit lock when beginning an edit on another message or removing the device', async () => {
    setMobileAuthOwner('user-dev');
    const owner = getMobileAuthOwner();
    const scope = createQueueEditDraftScope(owner, 'device-x', 'task-x');
    const session = { id: 'task-x', model: 'claude-sonnet', workingDir: '/repo' } as RemoteSession;
    const first = buildQueuedTextMessage(session, 'first', new Date('2026-12-29T00:00:00Z'), 'q-1');
    const second = buildQueuedTextMessage(session, 'second', new Date('2026-12-29T00:00:00Z'), 'q-2');
    const lockCalls: Array<[string, boolean]> = [];
    const firstLock = acquireQueueEditLock(null, 'q-1', (id, locked) => { lockCalls.push([id, locked]); });
    const target1 = scope.begin(first);
    expect(target1.suspend({
      document: textComposerDocument('edited first'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(first),
      lockOwner: firstLock,
    })).toBe(true);

    const target2 = scope.begin(second);
    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['q-1', true], ['q-1', false]]);
    });

    const secondLock = acquireQueueEditLock(null, 'q-2', (id, locked) => { lockCalls.push([id, locked]); });
    expect(target2.suspend({
      document: textComposerDocument('edited second'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(second),
      lockOwner: secondLock,
    })).toBe(true);

    remoteSessionStore.removeDevice('device-x');
    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['q-1', true], ['q-1', false], ['q-2', true], ['q-2', false]]);
    });
  });

  it('clears suspended edits across account switch without unlocking across accounts', async () => {
    setMobileAuthOwner('user-a');
    const ownerA = getMobileAuthOwner();
    const scopeA = createQueueEditDraftScope(ownerA, 'device-a', 'task-a');
    const session = { id: 'task-a', model: 'claude-sonnet', workingDir: '/repo' } as RemoteSession;
    const item = buildQueuedTextMessage(session, 'original', new Date('2026-12-29T00:00:00Z'), 'q-a');
    const lockCalls: Array<[string, boolean]> = [];
    const lockA = acquireQueueEditLock(null, 'q-a', (id, locked) => { lockCalls.push([id, locked]); });
    await lockA.ready;
    scopeA.begin(item).suspend({
      document: textComposerDocument('draft a'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(item),
      lockOwner: lockA,
    });

    setMobileAuthOwner('user-b');
    const projection: InputProjection = {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-a',
      pendingQueue: [item],
      queueEditLocks: ['q-a'],
    };
    const rows = buildPendingSendItems({
      queue: [item],
      settling: [],
      outbox: [],
      editingClientId: null,
      hiddenClientIds: new Set(),
      sendingClientIds: new Set(),
      steeringClientIds: new Set(),
      presentationByClientId: new Map([[item.clientId, buildQueueRowPresentation({
        item, projection, originalIndex: 0, queueLength: 1,
      })]]),
    });
    expect(scopeA.take(projection, rows)).toBeUndefined();
    expect(lockCalls).toEqual([['q-a', true]]);
  });

  it('drops the stale lockOwner when the desktop host restarted without queueEditLocks so resume re-locks', async () => {
    const { owner, item, projection, lockOwner, lockCalls } = fixture();
    await lockOwner!.ready;
    const restartedProjection: InputProjection = { ...projection, queueEditLocks: [] };
    const rows = buildPendingSendItems({
      queue: [item],
      settling: [],
      outbox: [],
      editingClientId: null,
      hiddenClientIds: new Set(),
      sendingClientIds: new Set(),
      steeringClientIds: new Set(),
      presentationByClientId: new Map([[item.clientId, buildQueueRowPresentation({
        item, projection: restartedProjection, originalIndex: 0, queueLength: 1,
      })]]),
    });
    const reopened = createQueueEditDraftScope(owner, 'device', 'task');
    const resumed = reopened.take(restartedProjection, rows);
    expect(resumed).toBeDefined();
    expect(resumed!.lockOwner).toBeNull();
    expect(resumed!.document).toEqual(textComposerDocument('changed'));
    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['queued', true], ['queued', false]]);
    });
  });

  it('matches suspended edits across alias and canonical device IDs', async () => {
    const resolveSpy = vi.spyOn(remoteSessionStore, 'resolveCanonicalDeviceId').mockImplementation((id) => (
      id === 'alias-dev' || id === 'canon-dev' ? 'canon-dev' : (id ?? null)
    ));
    try {
      const owner = { accountKey: 'account', accountId: 'user', generation: 1 };
      const aliasScope = createQueueEditDraftScope(owner, 'alias-dev', 'task-rebind');
      const session = { id: 'task-rebind', model: 'claude-sonnet', workingDir: '/repo' } as RemoteSession;
      const item = buildQueuedTextMessage(session, 'original', new Date('2026-12-29T00:00:00Z'), 'q-rebind');
      const lockOwner = acquireQueueEditLock(null, item.clientId, () => undefined);
      await lockOwner.ready;
      const projection: InputProjection = {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: 'task-rebind',
        pendingQueue: [item],
        queueEditLocks: [item.clientId],
      };
      expect(aliasScope.begin(item).suspend({
        document: textComposerDocument('edited via alias'),
        attachments: [],
        messageFileIds: new Set(),
        removedMessageFiles: [],
        textState: createQueueEditTextState(item),
        lockOwner,
        projection,
      })).toBe(true);
      const rows = buildPendingSendItems({
        queue: [item],
        settling: [],
        outbox: [],
        editingClientId: null,
        hiddenClientIds: new Set(),
        sendingClientIds: new Set(),
        steeringClientIds: new Set(),
        presentationByClientId: new Map([[item.clientId, buildQueueRowPresentation({
          item, projection, originalIndex: 0, queueLength: 1,
        })]]),
      });
      const canonicalScope = createQueueEditDraftScope(owner, 'canon-dev', 'task-rebind');
      const resumed = canonicalScope.take(projection, rows);
      expect(resumed?.document).toEqual(textComposerDocument('edited via alias'));
      expect(resumed?.lockOwner).toBe(lockOwner);
    } finally {
      resolveSpy.mockRestore();
    }
  });
});

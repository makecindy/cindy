import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __testing as authOwnerTesting,
  getMobileAuthOwner,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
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
  revokedDevicesStore.clearAll();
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

  it('releases an in-flight local lock when another client updates the row before queueEditLocks includes it', async () => {
    setMobileAuthOwner('user-inflight');
    const owner = getMobileAuthOwner();
    const scope = createQueueEditDraftScope(owner, 'device-inflight', 'task-inflight');
    const session = { id: 'task-inflight', model: 'claude-sonnet', workingDir: '/repo' } as RemoteSession;
    const item = buildQueuedTextMessage(session, 'original', new Date('2026-12-29T00:00:00Z'), 'q-inflight');
    const lockCalls: Array<[string, boolean]> = [];
    let resolveAcquire: (() => void) | undefined;
    const lockOwner = acquireQueueEditLock(null, item.clientId, async (clientId, locked) => {
      lockCalls.push([clientId, locked]);
      if (locked) {
        await new Promise<void>((resolve) => { resolveAcquire = resolve; });
      }
    });
    const projection: InputProjection = {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: 'task-inflight',
      pendingQueue: [item],
      queueEditLocks: [],
    };
    remoteSessionStore.setInputProjection('task-inflight', projection);
    expect(scope.begin(item).suspend({
      document: textComposerDocument('local edit'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(item),
      lockOwner,
      projection,
    })).toBe(true);

    remoteSessionStore.setInputProjection('task-inflight', {
      ...projection,
      pendingQueue: [{ ...item, text: 'updated by desktop' }],
      queueEditLocks: [],
    });

    await vi.waitFor(() => {
      expect(resolveAcquire).toBeDefined();
    });
    resolveAcquire!();

    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['q-inflight', true], ['q-inflight', false]]);
    });
  });

  it('rejects suspension when the device is revoked or projection is empty after device removal', () => {
    setMobileAuthOwner('user-revoked');
    const owner = getMobileAuthOwner();
    const scope = createQueueEditDraftScope(owner, 'shared-peer', 'task-shared');
    const session = { id: 'task-shared', model: 'claude-sonnet', workingDir: '/repo' } as RemoteSession;
    const item = buildQueuedTextMessage(session, 'original', new Date('2026-12-29T00:00:00Z'), 'q-shared');
    const target = scope.begin(item);

    expect(target.suspend({
      document: textComposerDocument('draft'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(item),
      lockOwner: null,
      projection: EMPTY_INPUT_PROJECTION,
    })).toBe(false);

    revokedDevicesStore.markRevoked('shared-peer');
    expect(target.suspend({
      document: textComposerDocument('draft'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(item),
      lockOwner: null,
      projection: {
        ...EMPTY_INPUT_PROJECTION,
        sessionId: 'task-shared',
        pendingQueue: [item],
      },
    })).toBe(false);
  });

  it('invalidates suspended edits on authoritative setDeviceSessions archive/drop while preserving paginated active tasks', async () => {
    setMobileAuthOwner('user-cat');
    const owner = getMobileAuthOwner();
    const makeRow = (id: string, status: RemoteSession['status'] = 'active') => ({
      id,
      title: id,
      status,
      model: 'claude-sonnet',
      workingDir: '/repo',
    } as RemoteSession);

    const sessionArchived = makeRow('task-cat-archived');
    const itemArchived = buildQueuedTextMessage(sessionArchived, 'original', new Date('2026-12-29T00:00:00Z'), 'q-cat-1');
    const lockCalls1: Array<[string, boolean]> = [];
    const discarded1: string[][] = [];
    const lock1 = acquireQueueEditLock(null, itemArchived.clientId, (id, locked) => { lockCalls1.push([id, locked]); });
    await lock1.ready;
    remoteSessionStore.setDeviceSessions('device-cat-1', 'Mac', [sessionArchived]);
    const scope1 = createQueueEditDraftScope(owner, 'device-cat-1', sessionArchived.id);
    expect(scope1.begin(itemArchived).suspend({
      document: textComposerDocument('unsaved'),
      attachments: [image('temp-1')],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(itemArchived),
      lockOwner: lock1,
      discardTransientAttachments: (_editing, files) => { discarded1.push(files.map((file) => file.id)); },
    })).toBe(true);

    remoteSessionStore.setDeviceSessions(
      'device-cat-1',
      'Mac',
      [makeRow('task-cat-archived', 'archived')],
      { status: 'all', subscription: 1 },
    );
    await vi.waitFor(() => {
      expect(lockCalls1).toEqual([['q-cat-1', true], ['q-cat-1', false]]);
    });
    expect(discarded1).toEqual([['temp-1']]);

    const sessionDropped = makeRow('task-cat-dropped');
    const itemDropped = buildQueuedTextMessage(sessionDropped, 'original', new Date('2026-12-29T00:00:00Z'), 'q-cat-2');
    const lockCalls2: Array<[string, boolean]> = [];
    const lock2 = acquireQueueEditLock(null, itemDropped.clientId, (id, locked) => { lockCalls2.push([id, locked]); });
    await lock2.ready;
    remoteSessionStore.setDeviceSessions('device-cat-2', 'Mac', [sessionDropped]);
    const scope2 = createQueueEditDraftScope(owner, 'device-cat-2', sessionDropped.id);
    expect(scope2.begin(itemDropped).suspend({
      document: textComposerDocument('unsaved'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(itemDropped),
      lockOwner: lock2,
    })).toBe(true);

    remoteSessionStore.setDeviceSessions(
      'device-cat-2',
      'Mac',
      [],
      { status: 'active', subscription: 2 },
      { filter: 'active', cursors: [], legacy: false },
    );
    await vi.waitFor(() => {
      expect(lockCalls2).toEqual([['q-cat-2', true], ['q-cat-2', false]]);
    });

    const sessionPaged = makeRow('task-cat-paged');
    const itemPaged = buildQueuedTextMessage(sessionPaged, 'original', new Date('2026-12-29T00:00:00Z'), 'q-cat-3');
    const lockCalls3: Array<[string, boolean]> = [];
    const lock3 = acquireQueueEditLock(null, itemPaged.clientId, (id, locked) => { lockCalls3.push([id, locked]); });
    await lock3.ready;
    remoteSessionStore.setDeviceSessions('device-cat-3', 'Mac', [sessionPaged]);
    const scope3 = createQueueEditDraftScope(owner, 'device-cat-3', sessionPaged.id);
    expect(scope3.begin(itemPaged).suspend({
      document: textComposerDocument('still active on page 2'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(itemPaged),
      lockOwner: lock3,
    })).toBe(true);

    remoteSessionStore.setDeviceSessions(
      'device-cat-3',
      'Mac',
      [],
      { status: 'active', subscription: 3 },
      { filter: 'active', cursors: [{ status: 'active', before: { id: 'newer', updatedAt: 100 } }], legacy: false },
    );
    await Promise.resolve();
    expect(lockCalls3).toEqual([['q-cat-3', true]]);
  });

  it('preserves suspended edits when a legacy truncated setDeviceSessions response omits the task', async () => {
    setMobileAuthOwner('user-legacy');
    const owner = getMobileAuthOwner();
    const makeRow = (id: string, status: RemoteSession['status'] = 'active') => ({
      id,
      title: id,
      status,
      model: 'claude-sonnet',
      workingDir: '/repo',
    } as RemoteSession);

    const sessionLegacy = makeRow('task-cat-legacy');
    const itemLegacy = buildQueuedTextMessage(sessionLegacy, 'original', new Date('2026-12-29T00:00:00Z'), 'q-cat-legacy');
    const lockCalls: Array<[string, boolean]> = [];
    const discarded: string[][] = [];
    const lockOwner = acquireQueueEditLock(null, itemLegacy.clientId, (id, locked) => { lockCalls.push([id, locked]); });
    await lockOwner.ready;
    remoteSessionStore.setDeviceSessions('device-cat-legacy', 'Mac', [sessionLegacy]);
    const projection: InputProjection = {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: sessionLegacy.id,
      pendingQueue: [itemLegacy],
      queueEditLocks: [itemLegacy.clientId],
    };
    const scope = createQueueEditDraftScope(owner, 'device-cat-legacy', sessionLegacy.id);
    expect(scope.begin(itemLegacy).suspend({
      document: textComposerDocument('still active outside legacy window'),
      attachments: [image('temp-legacy')],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(itemLegacy),
      lockOwner,
      projection,
      discardTransientAttachments: (_editing, files) => { discarded.push(files.map((file) => file.id)); },
    })).toBe(true);

    remoteSessionStore.setDeviceSessions(
      'device-cat-legacy',
      'Mac',
      [],
      { status: 'active', subscription: 4 },
      { filter: 'active', cursors: [], legacy: true },
    );
    await Promise.resolve();
    expect(lockCalls).toEqual([['q-cat-legacy', true]]);
    expect(discarded).toEqual([]);

    const rows = buildPendingSendItems({
      queue: [itemLegacy],
      settling: [],
      outbox: [],
      editingClientId: null,
      hiddenClientIds: new Set(),
      sendingClientIds: new Set(),
      steeringClientIds: new Set(),
      presentationByClientId: new Map([[itemLegacy.clientId, buildQueueRowPresentation({
        item: itemLegacy, projection, originalIndex: 0, queueLength: 1,
      })]]),
    });
    const resumed = scope.take(projection, rows);
    expect(resumed?.document).toEqual(textComposerDocument('still active outside legacy window'));
    expect(resumed?.lockOwner).toBe(lockOwner);

    const sessionLegacyArchived = makeRow('task-cat-legacy-archived');
    const itemArchived = buildQueuedTextMessage(sessionLegacyArchived, 'original', new Date('2026-12-29T00:00:00Z'), 'q-cat-legacy-archived');
    const archivedLockCalls: Array<[string, boolean]> = [];
    const archivedLock = acquireQueueEditLock(null, itemArchived.clientId, (id, locked) => { archivedLockCalls.push([id, locked]); });
    await archivedLock.ready;
    remoteSessionStore.setDeviceSessions('device-cat-legacy-2', 'Mac', [sessionLegacyArchived]);
    const archivedScope = createQueueEditDraftScope(owner, 'device-cat-legacy-2', sessionLegacyArchived.id);
    expect(archivedScope.begin(itemArchived).suspend({
      document: textComposerDocument('unsaved'),
      attachments: [],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(itemArchived),
      lockOwner: archivedLock,
    })).toBe(true);

    remoteSessionStore.setDeviceSessions(
      'device-cat-legacy-2',
      'Mac',
      [makeRow('task-cat-legacy-archived', 'archived')],
      { status: 'all', subscription: 5 },
      { filter: 'all', cursors: [], legacy: true },
    );
    await vi.waitFor(() => {
      expect(archivedLockCalls).toEqual([['q-cat-legacy-archived', true], ['q-cat-legacy-archived', false]]);
    });
  });

  it('preserves suspended edits across preliminary setDeviceSessions without pages and invalidates only after complete pages confirm removal', async () => {
    setMobileAuthOwner('user-preliminary');
    const owner = getMobileAuthOwner();
    const session = {
      id: 'task-cat-preliminary',
      title: 'task-cat-preliminary',
      status: 'active',
      model: 'claude-sonnet',
      workingDir: '/repo',
    } as RemoteSession;
    const item = buildQueuedTextMessage(session, 'original', new Date('2026-12-29T00:00:00Z'), 'q-cat-preliminary');
    const lockCalls: Array<[string, boolean]> = [];
    const discarded: string[][] = [];
    const lockOwner = acquireQueueEditLock(null, item.clientId, (id, locked) => { lockCalls.push([id, locked]); });
    await lockOwner.ready;
    remoteSessionStore.setDeviceSessions('device-cat-preliminary', 'Mac', [session]);
    const projection: InputProjection = {
      ...EMPTY_INPUT_PROJECTION,
      sessionId: session.id,
      pendingQueue: [item],
      queueEditLocks: [item.clientId],
    };
    const scope = createQueueEditDraftScope(owner, 'device-cat-preliminary', session.id);
    expect(scope.begin(item).suspend({
      document: textComposerDocument('edited during preliminary publish'),
      attachments: [image('temp-preliminary')],
      messageFileIds: new Set(),
      removedMessageFiles: [],
      textState: createQueueEditTextState(item),
      lockOwner,
      projection,
      discardTransientAttachments: (_editing, files) => { discarded.push(files.map((file) => file.id)); },
    })).toBe(true);

    remoteSessionStore.setDeviceSessions(
      'device-cat-preliminary',
      'Mac',
      [],
      { status: 'active', subscription: 6 },
    );
    await Promise.resolve();
    expect(lockCalls).toEqual([['q-cat-preliminary', true]]);
    expect(discarded).toEqual([]);

    remoteSessionStore.setDeviceSessions(
      'device-cat-preliminary',
      'Mac',
      [],
      { status: 'active', subscription: 6 },
      { filter: 'active', cursors: [], legacy: false },
    );
    await vi.waitFor(() => {
      expect(lockCalls).toEqual([['q-cat-preliminary', true], ['q-cat-preliminary', false]]);
    });
    expect(discarded).toEqual([['temp-preliminary']]);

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
    expect(scope.take(projection, rows)).toBeUndefined();
  });
});

import { createElement, type Dispatch, type SetStateAction } from 'react';
import { Alert } from 'react-native';
import { renderToStaticMarkup } from 'react-dom/server';
import { DeviceLinkError } from '@cindy/device-link';
import { isAutoRecoveringRemoteError } from '../device-link/remoteStatus';
import { EMPTY_INPUT_PROJECTION } from '../session/inputProjection';
import { usePendingOutboxActions } from '../session/usePendingSendActions';
import { i18n } from '../i18n';
import { reserveNewSessionCreation, prepareNewSessionCreation, newSessionCreationPreparationServices } from '@/session/prepareNewSessionCreation';
import type { NewSessionDraft } from '@/session/newSession';
import type { WorktreeCreateRequest } from '@/session/newSessionWorktree';
import { newSessionAttachment, newSessionDraft } from './fixtures/newSession';
import { beforeEach, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '../auth/authOwnerGeneration';
import type { MobileMakerTransport, MobileWorktreeCreateResult } from '../device-link/mobileMakerTransport';
import { isDurableCreationDraft, isInterruptedCreationDraft, needsHostCreation, type DurableOutboxRecord } from '../session/durableOutbox';
import type { MobileLocalAttachmentUploadCandidate } from '../session/mobileLocalAttachmentUpload';
import { retainOutboxFile, durableOutboxUploadUri, removeRetainedOutboxFiles } from '../session/durableOutboxFiles';
import { cancelledCreationDraft, deletedSessionCreationDraft, outboxCreationRetryIdentity } from '../session/cancelledCreationDraft';
import { buildOutboxItem } from '../session/sessionOutbox';
import { persistNewSessionCreationDraft, persistNewSessionDraftEdit } from '../session/persistNewSessionCreationDraft';
import { returnNewSessionToEdit } from '../session/returnNewSessionToEdit';
import { mergeNewSessionEditFollowUps } from '../session/mergeNewSessionEditFollowUps';
import { MOBILE_MAX_ATTACHMENTS } from '../session/attachments';
import { discardMobileUploadedAttachment } from '../session/mobileAttachmentUpload';
import { createDurableOutboxDelivery } from '../session/durableOutboxDelivery';
import type { InputProjection, QueuedRemoteMessage, RemoteSession } from '../session/types';
import { closeMobileSideChat } from '../session/sideChatClose';

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
const disk = vi.hoisted(() => ({
  data: new Map<string, string>(),
  fail: false,
  failRemove: false,
  onSetItem: undefined as undefined | ((key: string, value: string) => Promise<void>),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getAllKeys: async () => [...disk.data.keys()],
  getItem: async (key: string) => disk.data.get(key) ?? null,
  multiGet: async (keys: string[]) => keys.map(key => [key, disk.data.get(key) ?? null]),
  multiSet: async (entries: [string, string][]) => {
    for (const [key, value] of entries) disk.data.set(key, value);
  },
  setItem: async (key: string, value: string) => {
    if (disk.onSetItem) await disk.onSetItem(key, value);
    if (disk.fail) throw new Error('disk unavailable');
    disk.data.set(key, value);
  },
  removeItem: async (key: string) => {
    if (disk.failRemove) throw new Error('remove unavailable');
    disk.data.delete(key);
  },
} }));
const files = vi.hoisted(() => ({ retained: new Map<string, string>(), sequence: 0, beforeCopy: async () => {} }));
vi.mock('../session/durableOutboxFiles', () => {
  const uri = (record: DurableOutboxRecord, upload: { fileName: string }) => `file:///outbox/${record.item.clientId}/${upload.fileName}`;
  return {
    durableOutboxUploadUri: uri, removeOutboxFiles: vi.fn(async () => {}),
    outboxAttachmentNeedsLocalBytes: (file: { path: string }) => file.path.startsWith('cindy-oss-attach://') || file.path.startsWith('cindy-peer-attach://'),
    retainOutboxFile: vi.fn(async (record: DurableOutboxRecord, slot: number, source: MobileLocalAttachmentUploadCandidate) => {
      await files.beforeCopy();
      const upload = { slot, fileName: `slot-${slot}-${++files.sequence}.png`, name: source.name, size: source.size, kind: source.kind };
      files.retained.set(uri(record, upload), source.uri);
      return upload;
    }),
    removeRetainedOutboxFiles: vi.fn(async (record: DurableOutboxRecord) => {
      for (const upload of record.uploads) files.retained.delete(uri(record, upload));
    }),
  };
});
vi.mock('../session/mobileAttachmentUpload', () => ({ discardMobileUploadedAttachment: vi.fn() }));
vi.mock('expo-crypto', () => ({ getRandomBytes: (n: number) => new Uint8Array(n).fill(7) }));
import {
  cancelSideChatOutboxRecords,
  getCurrentMobileOutboxRecords,
  isDurableOutboxCreationHeld,
  mobileDurableOutbox,
  persistCancelledCreationDraft,
  retractSubmittedDialogueCreation,
} from '../session/mobileDurableOutbox';
import { createOutboxMessageLeases, createOutboxSessionAccess } from '../session/mobileOutboxSessionAdapter';
import { completeNewSessionDurableEdit, dismissRecoveredPrecreatedSession, getNewSessionCreationTask, hasLiveNewSessionCreation, holdNewSessionCreationDraft, prepareNewSessionCreationForEdit, restoreNewSessionDurableEdit, startNewSessionCreation } from '../session/newSessionCreation';
import { remoteSessionStore } from '../session/remoteSessionStore';
import { listPendingPrecreatedWorktrees, recoverPendingPrecreatedWorktrees, registerPendingPrecreatedWorktree } from '../session/precreatedWorktreeRecovery';
import { completePrecreatedWorktreeRecovery } from '../session/completePrecreatedWorktreeRecovery';
import { __testing as composerKeys } from '../session/composerDraftStore';
import { appendNewSessionEditComposer, findNewSessionEditDraft, recoverSavedCreationComposer, withNewSessionCreationRemoval } from '../session/newSessionCreation';

function worktreeCreatedResult(request: WorktreeCreateRequest): MobileWorktreeCreateResult {
  return { ok: true, meta: { ...request, path: '/repo/.cindy-worktrees/new', branch: 'cindy/new',
    createdAt: '2026-10-23T00:00:00.000Z' } };
}

it('reclaims a preview reseeded during host cancellation only after confirmation settles', async () => {
  const { run } = harness();
  await run();
  let record = mobileDurableOutbox.getSnapshot()[0];
  record = await mobileDurableOutbox.update(record, { state: 'confirming', cancelRequested: true,
    creation: { ...record.creation!, needsHostCreation: undefined } });
  const manager = createOutboxMessageLeases({
    isCurrent: () => true, getRecords: () => mobileDurableOutbox.getSnapshot(),
    hidden: () => false, needsReconciliation: () => false, restoreEditable: () => false,
    dismissCancelled: dismissRecoveredPrecreatedSession, store: remoteSessionStore,
  });
  try {
    manager.refresh();
    expect(remoteSessionStore.getSessions()).toEqual([expect.objectContaining({
      id: record.item.sessionId, creationPreviewOnly: true,
    })]);
    remoteSessionStore.applySessionPatch(record.deviceId, record.item.sessionId, { status: 'deleted' });
    manager.refresh();
    expect(remoteSessionStore.getSessions()).toHaveLength(1);
    await mobileDurableOutbox.update(record, { cleanupOutcome: 'cancelled', state: 'host-owned' });
    manager.refresh();
    expect(remoteSessionStore.getSessions()).toEqual([]);
    manager.refresh();
    expect(remoteSessionStore.getSessions()).toEqual([]);
  } finally {
    manager.dispose();
  }
});

it.each(['host-created', 'accepted', 'other-owner'] as const)('does not reclaim confirmed or unrelated previews: %s', async scenario => {
  await harness().run();
  const initial = mobileDurableOutbox.getSnapshot()[0];
  const record = await mobileDurableOutbox.update(initial, {
    state: 'host-owned', cancelRequested: true, cleanupOutcome: scenario === 'accepted' ? 'accepted' : 'cancelled',
    creation: { ...initial.creation!, ...(scenario === 'host-created' ? { hostCreated: true } : {}) },
  });
  const dismissCancelled = vi.fn();
  const manager = createOutboxMessageLeases({
    isCurrent: () => scenario !== 'other-owner', getRecords: () => [record],
    hidden: () => false, needsReconciliation: () => false, restoreEditable: () => false,
    dismissCancelled, store: remoteSessionStore,
  });
  manager.refresh();
  expect(dismissCancelled).not.toHaveBeenCalled();
  manager.dispose();
});

beforeEach(async () => {
  setMobileAuthOwner(null);
  remoteSessionStore.clear();
  await mobileDurableOutbox.activate('');
  disk.data.clear();
  disk.fail = false;
  disk.onSetItem = undefined;
  vi.mocked(discardMobileUploadedAttachment).mockClear();
  disk.failRemove = false;
  files.retained.clear();
  files.sequence = 0;
  files.beforeCopy = async () => {};
  setMobileAuthOwner('alice', 'global');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
});

function harness(previous: DurableOutboxRecord | null = null) {
  let sequence = 0;
  const draft = newSessionDraft({ agentKind: 'codex', workspaceKind: 'project', workingDir: '/repo', model: 'model',
    providerId: null, effort: 'high', permissionMode: 'ask', fastMode: false, firstMessage: 'keep my input' });
  const bindings = {
    effectiveDraft: { ...draft, ...previous?.creation?.draft },
    outboxRecoveryRef: { current: previous },
    getCurrentMobileOutboxRecords, mobileDurableOutbox, outboxCreationRetryIdentity, buildOutboxItem,
    selectedDeviceId: 'pc', selectedDeviceName: 'PC', authOwnerAtCreate: getMobileAuthOwner(),
    worktreeAccountId: 'alice', creatingWorktree: true,
    worktreeIntent: { applicable: true, enabled: true, eligibility: { status: 'eligible' as const, baseRepo: '/repo', sourceBranch: 'main' }, sourceBranch: 'main',
      target: { deviceId: 'pc', workingDir: '/repo' }, branchPreferenceKey: 'pc/repo', branchPreferenceSyncKey: 'generation' },
    isCurrentOwner: () => true, ensureDeviceAlive: () => true, isWorktreeCreateIntentCurrent: () => true,
    createNewSessionId: () => `session-${++sequence}`, createOutboxClientId: () => 'message',
    runtimeOptions: { permissionOptions: [] }, prePlanPermissionModeRef: { current: null },
    planModeCapability: false, planModeDraftOn: false,
    holdNewSessionCreationDraft, holdPrecreatedWorktreeRegistration: () => () => {},
    sendAttachments: [newSessionAttachment()],
    attachmentPreviews: {}, getUploadedSource: (_id: string): MobileLocalAttachmentUploadCandidate | undefined => ({ uri: 'file:///photo.png', name: 'photo.png', size: 3, kind: 'image' }),
    persistNewSessionCreationDraft,
    removeRetainedOutboxFiles, releaseUploadedSources: vi.fn(),
    outboxAttachmentNeedsLocalBytes: () => true,
    registerPendingPrecreatedWorktree: vi.fn(async (..._args: Parameters<typeof registerPendingPrecreatedWorktree>) => true), forgetPendingPrecreatedWorktree: vi.fn(),
    maker: { getSession: vi.fn(async () => null), worktree: {
      suggestName: vi.fn(async () => ({ name: 'new' })),
      create: vi.fn(async (request: WorktreeCreateRequest): Promise<MobileWorktreeCreateResult> => worktreeCreatedResult(request)),
      discardPrecreated: vi.fn(async () => ({ discarded: true as const })),
    } },
    t: (key: string) => key, setError: vi.fn(), setDraft: vi.fn<Dispatch<SetStateAction<NewSessionDraft>>>(),
    resolveWorktreeCreateErrorKey: () => 'session.new.worktreeDetectFailed',
  };
  const run = async () => {
    const releases: Array<() => void> = [];
    try {
      return await prepareNewSessionCreation({
        ...bindings, onHoldDurableCreation: release => releases.push(release),
        onHoldPrecreatedRegistration: release => releases.push(release),
      }, { ...newSessionCreationPreparationServices, ...bindings });
    } finally {
      for (const release of releases.reverse()) release();
    }
  };
  return { bindings, run };
}

it('persists the validated dialogue and its original IDs before the live creation starts', async () => {
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    const prepared = await prepareNewSessionCreation({
      ...bindings, effectiveDraft: { ...bindings.effectiveDraft, workspaceKind: 'dialogue' },
      creatingWorktree: false, allowDialogueRecovery: true, sendAttachments: [],
      worktreeIntent: { ...bindings.worktreeIntent, applicable: false },
      onHoldDurableCreation: release => releases.push(release), onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    expect(getCurrentMobileOutboxRecords()).toHaveLength(0);
    const draft = { ...prepared!.effectiveDraft, model: 'checked-model' };
    expect(await prepared!.persistSubmittedDialogue!(draft)).toBe(true);
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
    expect(getCurrentMobileOutboxRecords()).toEqual([expect.objectContaining({
      creation: expect.objectContaining({ needsHostCreation: true, draft }),
      item: expect.objectContaining({ sessionId: prepared!.sessionId, clientId: prepared!.firstMessageClientId, text: draft.firstMessage }),
    })]);
    expect(getCurrentMobileOutboxRecords()[0]?.clearBoundaryMs).toBeUndefined();
  } finally {
    for (const release of releases) release();
  }
});

it.each([true, false])('reserves deferred route input as a draft (custom route: %s)', async explicit => {
  const { bindings } = harness();
  const draft = { ...bindings.effectiveDraft, workspaceKind: 'dialogue' as const,
    ...(explicit ? { modelGroup: { id: 'daily' } } : {}) };
  const releases: Array<() => void> = [];
  try {
    const prepared = await reserveNewSessionCreation({
      ...bindings, effectiveDraft: draft, requiresModelRouteResolution: !explicit,
      creatingWorktree: false, allowDialogueRecovery: true, sendAttachments: [],
      onHoldDurableCreation: done => releases.push(done), onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    expect(prepared?.sessionId).toBe('session-1');
    expect(prepared?.persistSubmittedDialogue).toBeUndefined();
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
    const [saved] = getCurrentMobileOutboxRecords();
    expect(isDurableCreationDraft(saved)).toBe(true);
    expect(needsHostCreation(saved)).toBe(false);
    expect(isInterruptedCreationDraft(saved)).toBe(false);
    expect(saved.creation?.draft).toEqual(draft);
  } finally {
    for (const release of releases) release();
  }
});

it.each([true, false])('persists the voice dictation marker only for a dictated first message (%s)', async (dictated) => {
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    const prepared = await prepareNewSessionCreation({
      ...bindings, effectiveDraft: {
        ...bindings.effectiveDraft, workspaceKind: 'dialogue', ...(dictated ? { voiceDictation: true as const } : {}),
      },
      creatingWorktree: false, allowDialogueRecovery: true, sendAttachments: [],
      worktreeIntent: { ...bindings.worktreeIntent, applicable: false },
      onHoldDurableCreation: release => releases.push(release), onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    expect(await prepared!.persistSubmittedDialogue!(prepared!.effectiveDraft)).toBe(true);
    const item = getCurrentMobileOutboxRecords()[0]!.item;
    if (dictated) expect(item.voiceDictation).toBe(true);
    else expect('voiceDictation' in item).toBe(false);
  } finally {
    for (const release of releases) release();
  }
});

it('retracts a persisted needsHostCreation record when the target device changes before handoff', async () => {
  const { bindings } = harness();
  let deviceChecks = 0;
  bindings.ensureDeviceAlive = () => ++deviceChecks <= 1;
  const releases: Array<() => void> = [];
  try {
    const prepared = await prepareNewSessionCreation({
      ...bindings, effectiveDraft: { ...bindings.effectiveDraft, workspaceKind: 'dialogue' },
      creatingWorktree: false, allowDialogueRecovery: true, sendAttachments: [],
      worktreeIntent: { ...bindings.worktreeIntent, applicable: false },
      onHoldDurableCreation: release => releases.push(release), onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    expect(await prepared!.persistSubmittedDialogue!(prepared!.effectiveDraft)).toBe(false);
    expect(getCurrentMobileOutboxRecords()).toHaveLength(0);
    expect(bindings.outboxRecoveryRef.current).toBeNull();
  } finally {
    for (const release of releases) release();
  }
});

it('durably settles a retracted needsHostCreation record as cancelled when removeItem fails', async () => {
  const { bindings } = harness();
  let deviceChecks = 0;
  bindings.ensureDeviceAlive = () => ++deviceChecks <= 1;
  const releases: Array<() => void> = [];
  let sessionId = '';
  try {
    const prepared = await prepareNewSessionCreation({
      ...bindings, effectiveDraft: { ...bindings.effectiveDraft, workspaceKind: 'dialogue' },
      creatingWorktree: false, allowDialogueRecovery: true, sendAttachments: [],
      worktreeIntent: { ...bindings.worktreeIntent, applicable: false },
      onHoldDurableCreation: release => releases.push(release), onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    sessionId = prepared!.sessionId;
    disk.failRemove = true;
    expect(await prepared!.persistSubmittedDialogue!(prepared!.effectiveDraft)).toBe(false);
    expect(getCurrentMobileOutboxRecords()).toEqual([]);
    expect(mobileDurableOutbox.getSnapshot()).toHaveLength(1);
    expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({
      suspended: true,
      state: 'host-owned',
      cleanupOutcome: 'cancelled',
      cancelRequested: true,
      creation: { cancelled: true },
    });
    expect(needsHostCreation(mobileDurableOutbox.getSnapshot()[0]!)).toBe(false);
  } finally {
    for (const release of releases) release();
  }
  expect(isDurableOutboxCreationHeld(sessionId)).toBe(false);

  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
  expect(mobileDurableOutbox.getSnapshot()[0]?.cleanupOutcome).toBe('cancelled');
  disk.failRemove = false;
  const createMissingDialogue = vi.fn(async () => true);
  const enqueue = vi.fn(async (): Promise<InputProjection> => {
    throw new Error('unexpected enqueue');
  });
  const cleanup = vi.fn(async () => {});
  await createDurableOutboxDelivery({
    store: mobileDurableOutbox,
    isCurrent: () => true,
    canRun: () => true,
    createMissingDialogue,
    projection: async (): Promise<InputProjection> => {
      throw new Error('unexpected projection');
    },
    bindProjection: () => () => {},
    session: async () => null,
    prepare: async (): Promise<QueuedRemoteMessage> => { throw new Error('unexpected prepare'); },
    upload: async () => { throw new Error('unexpected upload'); },
    enqueue,
    cancel: async () => true,
    history: async () => false,
    cleanup,
    discardUploads: () => {},
    retryable: () => false,
    describe: String,
    confirmationMessage: 'unconfirmed',
    clearedMessage: 'cleared',
  }).run();
  expect(createMissingDialogue).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
});

it.each(['prepare', 'finally'] as const)(
  'keeps creation held and retries retraction when storage fails completely (%s)',
  async (stage) => {
    vi.useFakeTimers();
    try {
      const { bindings } = harness();
      let deviceChecks = 0;
      if (stage === 'prepare') {
        bindings.ensureDeviceAlive = () => ++deviceChecks <= 1;
      }
      const releases: Array<() => void> = [];
      const prepared = await prepareNewSessionCreation({
        ...bindings, effectiveDraft: { ...bindings.effectiveDraft, workspaceKind: 'dialogue' },
        creatingWorktree: false, allowDialogueRecovery: true, sendAttachments: [],
        worktreeIntent: { ...bindings.worktreeIntent, applicable: false },
        onHoldDurableCreation: release => releases.push(release), onHoldPrecreatedRegistration: vi.fn(),
      }, { ...newSessionCreationPreparationServices, ...bindings });
      const sessionId = prepared!.sessionId;

      if (stage === 'prepare') {
        const origSetItem = disk.data.set.bind(disk.data);
        const setSpy = vi.spyOn(disk.data, 'set').mockImplementation((k, v) => {
          const out = origSetItem(k, v);
          disk.fail = true;
          disk.failRemove = true;
          return out;
        });
        try {
          expect(await prepared!.persistSubmittedDialogue!(prepared!.effectiveDraft)).toBe(false);
        } finally {
          setSpy.mockRestore();
        }
      } else {
        expect(await prepared!.persistSubmittedDialogue!(prepared!.effectiveDraft)).toBe(true);
        disk.fail = true;
        disk.failRemove = true;
        expect(await retractSubmittedDialogueCreation({
          accountId: getMobileAuthOwner().accountKey,
          deviceId: bindings.selectedDeviceId,
          sessionId,
          clientId: prepared!.firstMessageClientId,
        })).toBe(false);
      }

      for (const release of releases) release();
      expect(isDurableOutboxCreationHeld(sessionId)).toBe(true);
      const pending = getCurrentMobileOutboxRecords()[0]!;
      expect(needsHostCreation(pending)).toBe(true);

      const access = createOutboxSessionAccess({
        getSessions: () => remoteSessionStore.getSessions(),
        getRecords: () => mobileDurableOutbox.getSnapshot(),
        isCurrent: () => true,
        guard: () => {},
        invoke: vi.fn(),
        readSession: vi.fn(),
        isForeground: () => true,
        canConnect: () => true,
        isCreationHeld: isDurableOutboxCreationHeld,
        hasCreationTask: () => false,
        needsReconciliation: () => true,
      });
      expect(access.canRun(pending)).toBe(false);

      const leaseManager = createOutboxMessageLeases({
        isCurrent: () => true,
        getRecords: () => mobileDurableOutbox.getSnapshot(),
        hidden: () => false,
        isCreationHeld: isDurableOutboxCreationHeld,
        needsReconciliation: () => true,
        restoreEditable: () => false,
        dismissCancelled: () => {},
        store: remoteSessionStore,
      });
      leaseManager.refresh();
      expect(remoteSessionStore.getSessions()).toEqual([]);
      leaseManager.dispose();

      disk.fail = false;
      disk.failRemove = false;
      await vi.advanceTimersByTimeAsync(500);
      expect(getCurrentMobileOutboxRecords()).toEqual([]);
      expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
      expect(disk.data.size).toBe(0);
      expect(isDurableOutboxCreationHeld(sessionId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('holds and retracts an aborted dialogue after the original account logs back in', async () => {
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  const prepared = await prepareNewSessionCreation({
    ...bindings, effectiveDraft: { ...bindings.effectiveDraft, workspaceKind: 'dialogue' },
    creatingWorktree: false, allowDialogueRecovery: true, sendAttachments: [],
    worktreeIntent: { ...bindings.worktreeIntent, applicable: false },
    onHoldDurableCreation: release => releases.push(release), onHoldPrecreatedRegistration: vi.fn(),
  }, { ...newSessionCreationPreparationServices, ...bindings });
  const sessionId = prepared!.sessionId;
  const aliceKey = getMobileAuthOwner().accountKey;
  expect(await prepared!.persistSubmittedDialogue!(prepared!.effectiveDraft)).toBe(true);

  setMobileAuthOwner('bob', 'global');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(await retractSubmittedDialogueCreation({
    accountId: aliceKey,
    deviceId: bindings.selectedDeviceId,
    sessionId,
    clientId: prepared!.firstMessageClientId,
  })).toBe(false);
  for (const release of releases) release();
  expect(isDurableOutboxCreationHeld(sessionId)).toBe(true);

  setMobileAuthOwner('alice', 'global');
  await mobileDurableOutbox.activate(aliceKey);
  await vi.waitFor(() => expect(isDurableOutboxCreationHeld(sessionId)).toBe(false));
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
  expect(disk.data.size).toBe(0);
});

it.each(['reservation-fails', 'create-rejected', 'reply-lost', 'leaves-during-create'] as const)(
  'keeps the latest restored draft reachable when resubmission stops before handoff: %s', async scenario => {
    await harness().run();
    const original = getCurrentMobileOutboxRecords()[0];
    const previous = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
    restoreNewSessionDurableEdit(previous);
    const leaveForm = completeNewSessionDurableEdit(previous.item.sessionId, previous.deviceId)!;
    const h = harness(previous);
    h.bindings.createNewSessionId = () => 'replacement-session';
    h.bindings.effectiveDraft.firstMessage = 'updated input before retry';
    if (scenario === 'reservation-fails') h.bindings.registerPendingPrecreatedWorktree.mockResolvedValueOnce(false);
    else if (scenario === 'create-rejected') h.bindings.maker.worktree.create.mockResolvedValueOnce({ ok: false, error: { kind: 'failure', message: 'worktree failed' } });
    else if (scenario === 'reply-lost') {
      h.bindings.registerPendingPrecreatedWorktree.mockImplementation(registerPendingPrecreatedWorktree);
      h.bindings.maker.worktree.create.mockRejectedValueOnce(new Error('reply lost'));
    } else {
      h.bindings.maker.worktree.create.mockImplementationOnce(async () => {
        leaveForm();
        expect(getNewSessionCreationTask('replacement-session')).toBeNull();
        expect(hasLiveNewSessionCreation('replacement-session')).toBe(true);
        expect(remoteSessionStore.getSessions()).toEqual([]);
        return { ok: false, error: { kind: 'failure', message: 'worktree failed' } };
      });
    }
    await h.run();
    if (scenario !== 'leaves-during-create') {
      expect(getNewSessionCreationTask('replacement-session')).toBeNull();
      expect(remoteSessionStore.getSessions()).toEqual([]);
      leaveForm();
    }
    expect(h.bindings.setError).toHaveBeenCalledOnce();
    expect(getNewSessionCreationTask(previous.item.sessionId)).toBeNull();
    expect(getNewSessionCreationTask('replacement-session')).toMatchObject({ readyForEdit: 'durable',
      draft: { firstMessage: 'updated input before retry' }, attachments: [{ id: 'photo' }] });
    expect(remoteSessionStore.getSessions()).toEqual([]);
    expect(hasLiveNewSessionCreation('replacement-session')).toBe(false);

    if (scenario === 'reply-lost') {
      const result = await recoverPendingPrecreatedWorktrees(getMobileAuthOwner().accountId, {
        openLink: async () => {}, discardPrecreated: async () => ({ discarded: true }),
        cancelPrecreated: async () => ({ discarded: true }), isSessionClaimed: async () => false,
        shouldDefer: record => hasLiveNewSessionCreation(record.sessionId),
        onDiscarded: completePrecreatedWorktreeRecovery,
      });
      expect(result.recovered).toBe(1);
      expect(await listPendingPrecreatedWorktrees(getMobileAuthOwner().accountId)).toEqual([]);
    }

    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
    const saved = getCurrentMobileOutboxRecords()[0];
    expect(getCurrentMobileOutboxRecords()).toHaveLength(1);
    expect(saved).toMatchObject({ storageSessionId: original.item.sessionId, suspended: true, state: 'failed',
      creation: { editReady: true, draft: { firstMessage: 'updated input before retry', workingDir: '/repo' } },
      item: { sessionId: 'replacement-session', clientId: original.item.clientId, attachmentSlots: [{ id: 'photo' }] },
      uploads: [{ slot: 0, name: 'photo.png', fileName: expect.stringMatching(/^slot-0-\d+\.png$/) }] });
    expect(getNewSessionCreationTask('replacement-session')?.readyForEdit).toBe('durable');
    const leaveReopenedForm = completeNewSessionDurableEdit('replacement-session', 'pc');
    expect(getNewSessionCreationTask('replacement-session')).toBeNull();
    leaveReopenedForm!();
    expect(getNewSessionCreationTask('replacement-session')?.readyForEdit).toBe('durable');
  });

it.each(['switch-during-cleanup', 'suspend-fails'] as const)('persists the send fence before cleanup: %s', async scenario => {
  await harness().run();
  const saved = getCurrentMobileOutboxRecords()[0];
  const owner = getMobileAuthOwner();
  const recoveryKey = 'recovery-key-account-switch-1234';
  const ledger = { sessionId: saved.item.sessionId, deviceId: saved.deviceId,
    path: saved.creation!.draft.workingDir, recoveryKey, createdAt: Date.now(), phase: 'precreated' as const };
  await registerPendingPrecreatedWorktree(owner.accountId, ledger);
  let finishDiscard!: (ack: { discarded: true }) => void;
  const discard = vi.fn(() => {
    const persisted = [...disk.data.values()].map(raw => JSON.parse(raw))
      .find(value => value.item?.sessionId === saved.item.sessionId);
    expect(persisted.suspended).toBe(true);
    expect(persisted.creation.cancelled).toBeUndefined();
    return new Promise<{ discarded: true }>(resolve => { finishDiscard = resolve; });
  });
  startNewSessionCreation({
    sessionId: saved.item.sessionId, deviceId: saved.deviceId, deviceName: 'PC',
    draft: saved.creation!.draft, attachments: [], planModeArm: false, legacyPlanRestore: null,
    precreatedWorktree: { path: ledger.path, recoveryKey, originalWorkingDir: '/repo', createdAt: ledger.createdAt },
    precreatedWorktreeAccountId: owner.accountId,
    confirmUnauthenticated: async () => ({ unauthenticated: true, fresh: null }),
    authGateHint: 'not authenticated', onUnauthenticated: () => {},
    transport: { openLink: async () => {}, subscribe: async () => {},
      maker: { worktree: { discardPrecreated: discard } } as unknown as MobileMakerTransport },
  });
  await vi.waitFor(() => expect(getNewSessionCreationTask(saved.item.sessionId)?.status).toBe('create-failed'));
  if (scenario === 'suspend-fails') disk.fail = true;
  const pending = prepareNewSessionCreationForEdit(saved.item.sessionId);
  if (scenario === 'suspend-fails') {
    await expect(pending).rejects.toThrow('disk unavailable');
    expect(discard).not.toHaveBeenCalled();
    expect(getCurrentMobileOutboxRecords()[0].suspended).toBe(false);
    expect(await listPendingPrecreatedWorktrees(owner.accountId)).toEqual([ledger]);
    disk.fail = false;
    return;
  }
  await vi.waitFor(() => expect(discard).toHaveBeenCalledOnce());
  setMobileAuthOwner('bob', 'global');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  const bobRecord = { ...saved, accountId: getMobileAuthOwner().accountKey };
  await mobileDurableOutbox.add(bobRecord);
  const diskBeforeReply = new Map(disk.data);
  finishDiscard({ discarded: true });
  await expect(pending).resolves.toBeNull();
  expect(getNewSessionCreationTask(saved.item.sessionId)).toBeNull();
  expect(getCurrentMobileOutboxRecords()).toEqual([bobRecord]);
  expect(disk.data).toEqual(diskBeforeReply);
  expect(await listPendingPrecreatedWorktrees(owner.accountId)).toEqual([ledger]);

  setMobileAuthOwner('alice', 'global');
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ suspended: true, creation: { draft: saved.creation!.draft } });
  expect(getNewSessionCreationTask(saved.item.sessionId)).toBeNull();
  const result = await recoverPendingPrecreatedWorktrees(owner.accountId, {
    openLink: async () => {}, discardPrecreated: async () => ({ discarded: true }),
    cancelPrecreated: async () => ({ discarded: true }), isSessionClaimed: async () => false,
    shouldDefer: record => getNewSessionCreationTask(record.sessionId) !== null,
    onDiscarded: completePrecreatedWorktreeRecovery,
  });
  expect(result.recovered).toBe(1);
  expect(await listPendingPrecreatedWorktrees(owner.accountId)).toEqual([]);
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ suspended: true, state: 'failed',
    creation: { cancelled: true, draft: { workingDir: '/repo' } }, item: saved.item, uploads: saved.uploads });
  expect(getNewSessionCreationTask(saved.item.sessionId)?.readyForEdit).toBe('durable');
});

it('persists a retargeted skill before a host is available and restores its identity on restart', async () => {
  const h = harness();
  h.bindings.creatingWorktree = false;
  h.bindings.worktreeIntent.enabled = false;
  const selectedSkill = { name: 'foo', invocation: 'skill:foo', context: 'pi-context' };
  h.bindings.effectiveDraft = newSessionDraft({
    ...h.bindings.effectiveDraft, agentKind: 'claude-code', firstMessage: '/foo review', selectedSkill,
  });
  await h.run();
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({
    state: 'queued', item: { text: '/foo review' },
    creation: { draft: { agentKind: 'claude-code', selectedSkill } },
  });
});

it('persists the draft and attachments before reserving and dispatching worktree creation', async () => {
  const h = harness();
  h.bindings.registerPendingPrecreatedWorktree.mockImplementation(async () => {
    const saved = [...disk.data.values()].map((value) => JSON.parse(value) as DurableOutboxRecord)[0];
    expect(saved).toMatchObject({ suspended: true, item: { text: 'keep my input' },
      creation: { originalWorkingDir: '/repo', draft: { workingDir: '/repo' } },
      uploads: [{ slot: 0, name: 'photo.png', fileName: expect.stringMatching(/^slot-0-\d+\.png$/) }] });
    return true;
  });
  await h.run();
  expect(h.bindings.maker.worktree.create).toHaveBeenCalledOnce();
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ suspended: false,
    creation: { originalWorkingDir: '/repo', draft: { workingDir: '/repo/.cindy-worktrees/new' } } });
});

it('recovers the input after a lost create reply and cold outbox activation', async () => {
  const h = harness();
  h.bindings.maker.worktree.create.mockRejectedValueOnce(new Error('reply lost'));
  await h.run();
  expect(h.bindings.setError).toHaveBeenCalledWith('session.new.worktreeCleanupPending');
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  await persistCancelledCreationDraft({ sessionId: 'session-1', deviceId: 'pc' });
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ suspended: true, state: 'failed',
    item: { text: 'keep my input', attachmentSlots: [{ id: 'photo' }] },
    uploads: [{ slot: 0, name: 'photo.png', fileName: expect.stringMatching(/^slot-0-\d+\.png$/) }],
    creation: { cancelled: true, draft: { workingDir: '/repo', firstMessage: 'keep my input' } } });
});

it('does not reserve or dispatch a worktree if saving its draft fails', async () => {
  const h = harness();
  disk.fail = true;
  await expect(h.run()).rejects.toThrow('disk unavailable');
  expect(h.bindings.registerPendingPrecreatedWorktree).not.toHaveBeenCalled();
  expect(h.bindings.maker.worktree.create).not.toHaveBeenCalled();
  expect(h.bindings.removeRetainedOutboxFiles).toHaveBeenCalledOnce();
});

it.each(['kept a receipt', 'settled'] as const)('forgets the worktree reservation only when the Host failure %s', async (host) => {
  const h = harness();
  h.bindings.maker.worktree.create.mockImplementationOnce(async (request) => {
    const error = { kind: 'unknown', message: '源分支 "topic" 不存在' };
    if (host === 'settled') return { ok: false, error };
    const { meta } = worktreeCreatedResult(request) as Extract<MobileWorktreeCreateResult, { ok: true }>;
    return { ok: false, error, recoverable: true,
      meta: { ...meta, generation: 'kept', backgroundCheckoutPending: true } } as unknown as MobileWorktreeCreateResult;
  });
  await h.run();
  if (host === 'settled') {
    expect(h.bindings.forgetPendingPrecreatedWorktree).toHaveBeenCalledOnce();
    expect(h.bindings.setError).toHaveBeenCalledWith('源分支 "topic" 不存在');
  } else {
    expect(h.bindings.forgetPendingPrecreatedWorktree).not.toHaveBeenCalled();
    expect(h.bindings.setError).toHaveBeenCalledWith('session.new.worktreeCleanupPending');
  }
});

it('keeps the original durable input when patching the successful worktree path fails', async () => {
  const h = harness();
  h.bindings.maker.worktree.create.mockImplementationOnce(async (request) => {
    disk.fail = true;
    return worktreeCreatedResult(request);
  });
  await expect(h.run()).rejects.toThrow('disk unavailable');
  disk.fail = false;
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ suspended: true,
    creation: { draft: { workingDir: '/repo', firstMessage: 'keep my input' } } });
  await persistCancelledCreationDraft({ sessionId: 'session-1', deviceId: 'pc' });
  expect(getCurrentMobileOutboxRecords()[0].creation?.cancelled).toBe(true);
});

it.each([true, false])('reprobes a restored directory instead of submitting old eligibility (enabled=%s)', async (enabled) => {
  await harness().run();
  const previous = getCurrentMobileOutboxRecords()[0];
  await mobileDurableOutbox.update(previous, cancelledCreationDraft(previous));
  const h = harness(previous);
  Object.assign(h.bindings.worktreeIntent, { enabled, eligibility: { status: 'ineligible', reason: 'alreadyInWorktree' } });
  h.bindings.creatingWorktree = false;
  expect(await h.run()).toBeUndefined();
  expect(h.bindings.setDraft).toHaveBeenCalledOnce();
  const update = h.bindings.setDraft.mock.calls[0][0];
  const restored = typeof update === 'function' ? update(h.bindings.effectiveDraft) : update;
  expect(restored).toMatchObject({ workingDir: '/repo', firstMessage: 'keep my input' });
  expect(h.bindings.maker.getSession).not.toHaveBeenCalled();
  expect(h.bindings.maker.worktree.create).not.toHaveBeenCalled();
  expect(getCurrentMobileOutboxRecords()).toHaveLength(1);
  expect(getCurrentMobileOutboxRecords()[0].creation?.cancelled).toBe(true);
});

it('retries a cancelled draft under one durable key and patches its new worktree path', async () => {
  await harness().run();
  const previous = getCurrentMobileOutboxRecords()[0];
  const cancelled = await mobileDurableOutbox.update(previous, cancelledCreationDraft(previous));
  const h = harness(cancelled);
  h.bindings.createNewSessionId = () => 'retry-session';
  await h.run();
  expect(h.bindings.setDraft).not.toHaveBeenCalled();
  expect(getCurrentMobileOutboxRecords()).toHaveLength(1);
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ storageSessionId: 'session-1',
    item: { sessionId: 'retry-session', clientId: 'message' }, suspended: true,
    creation: { editReady: true, draft: { workingDir: '/repo/.cindy-worktrees/new' } } });
  expect(getCurrentMobileOutboxRecords()[0].creation?.cancelled).toBeUndefined();
});

it.each([false, true])('transfers restored draft ownership before host creation (save fails: %s)', async saveFails => {
  await harness().run();
  const original = getCurrentMobileOutboxRecords()[0];
  const previous = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  const leaveForm = completeNewSessionDurableEdit(previous.item.sessionId, previous.deviceId)!;
  const h = harness(previous);
  h.bindings.createNewSessionId = () => 'retry-handoff';
  await h.run();
  const record = getCurrentMobileOutboxRecords()[0];
  expect(record.suspended).toBe(true);
  expect(getNewSessionCreationTask('retry-handoff')).toBeNull();
  disk.fail = saveFails;
  const openLink = vi.fn(async () => {
    const saved = getCurrentMobileOutboxRecords()[0];
    expect(saved).toMatchObject({ suspended: false, state: 'queued' });
    expect(saved.creation?.editReady).toBeUndefined();
  });
  startNewSessionCreation({
    sessionId: record.item.sessionId, firstMessageClientId: record.item.clientId,
    deviceId: record.deviceId, deviceName: 'PC', draft: record.creation!.draft,
    attachments: [], planModeArm: false, legacyPlanRestore: null,
    confirmUnauthenticated: async () => ({ unauthenticated: true, fresh: null }),
    authGateHint: 'not authenticated', onUnauthenticated: () => {},
    transport: { openLink, subscribe: async () => {}, handoffFirstMessage: async () => {},
      maker: {} as MobileMakerTransport },
  });
  leaveForm();
  await vi.waitFor(() => expect(getNewSessionCreationTask('retry-handoff')?.status).toBe('create-failed'));
  expect(openLink).toHaveBeenCalledTimes(saveFails ? 0 : 1);
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ suspended: saveFails, state: saveFails ? 'failed' : 'queued' });
  expect(getCurrentMobileOutboxRecords()[0].creation?.editReady).toBe(saveFails ? true : undefined);
  disk.fail = false;
  setMobileAuthOwner(null);
  setMobileAuthOwner('alice', 'global');
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  if (saveFails) expect(getNewSessionCreationTask('retry-handoff')?.readyForEdit).toBe('durable');
  else expect(getNewSessionCreationTask('retry-handoff')).toBeNull();
});

it('preserves a directory explicitly selected by the user while cancellation completes', async () => {
  await harness().run();
  const previous = getCurrentMobileOutboxRecords()[0];
  await mobileDurableOutbox.update(previous, cancelledCreationDraft(previous));
  const h = harness(previous);
  h.bindings.effectiveDraft.workingDir = '/other-repo';
  h.bindings.worktreeIntent.eligibility.baseRepo = '/other-repo';
  h.bindings.createNewSessionId = () => 'user-retry';
  await h.run();
  expect(h.bindings.setDraft).not.toHaveBeenCalled();
  expect(h.bindings.maker.worktree.create).toHaveBeenCalledWith(expect.objectContaining({
    baseRepo: '/other-repo',
  }));
  expect(getCurrentMobileOutboxRecords()[0].creation?.originalWorkingDir).toBe('/other-repo');
});

async function saveDraftFixture() {
  const draft = { agentKind: 'codex' as const, workspaceKind: 'project' as const,
    workingDir: '/repo', model: 'model', providerId: null, effort: 'high',
    permissionMode: 'ask', fastMode: false, firstMessage: 'keep my input' };
  return (await persistNewSessionCreationDraft({
    record: { version: 1, accountId: getMobileAuthOwner().accountKey, deviceId: 'pc', createdAt: 1,
      state: 'queued', uploads: [], creation: { draft, originalWorkingDir: '/repo', deviceName: 'PC', planModeArm: false, restorePermissionMode: null },
      item: buildOutboxItem({ clientId: 'message', sessionId: 'session-1', text: draft.firstMessage,
        permissionModeAtSend: 'ask', quotesEncoded: false, agentReferences: [], pastedTextRanges: [], slashCommandRanges: [],
        readyAttachments: [{ id: 'photo', path: 'cindy-oss-attach://photo', name: 'photo.png', ext: 'png', size: 3, category: 'image', mimeType: 'image/png' }],
        readyPreviews: [], claimedUploads: [] }),
    },
    recovering: null, isCurrent: () => true,
    getUploadedSource: () => ({ uri: 'file:///photo.png', name: 'photo.png', size: 3, kind: 'image' }),
  }))!;
}

it('keeps collaboration edits through a dropped creation and clears them before a late host confirmation', async () => {
  const { bindings } = harness();
  const collabDraft = { role: 'reviewer', agent: 'codex', model: null, permissionMode: 'auto', initialTask: 'review' } as const;
  const releases: Array<() => void> = [];
  try {
    await prepareNewSessionCreation({
      ...bindings, collabDraft, creatingWorktree: false,
      worktreeIntent: { ...bindings.worktreeIntent, applicable: false },
      onHoldDurableCreation: release => releases.push(release), onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
  } finally {
    for (const release of releases) release();
  }
  const [first] = getCurrentMobileOutboxRecords();
  expect(first.creation?.collabDraft).toEqual(collabDraft);
  await mobileDurableOutbox.update(first, { state: 'failed', error: '[NOT_CONNECTED] offline' });
  const reload = async () => {
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
    return findNewSessionEditDraft('pc', '/repo')!;
  };
  const selected = await reload();
  const recovered = (await mergeNewSessionEditFollowUps(selected.item.sessionId, 'pc'))!;
  expect(recovered.creation?.collabDraft).toEqual(collabDraft);
  const changed = { ...collabDraft, initialTask: 'review again' };
  await persistNewSessionDraftEdit(recovered, { collabDraft: changed });
  const edited = await reload();
  expect(edited.creation?.collabDraft).toEqual(changed);
  const pending = await mobileDurableOutbox.update(edited, { creation: { ...edited.creation!,
    orcaEnable: { workerAgent: 'codex', role: 'reviewer', label: 'reviewer' } } });
  await persistNewSessionDraftEdit(pending, { collabDraft: { ...changed, role: 'editor' } });
  const revised = await reload();
  expect(revised.creation?.orcaEnable?.role).toBe('editor');
  await persistNewSessionDraftEdit(revised, { firstMessage: 'updated message' });
  const latest = await reload();
  expect(latest.creation?.orcaEnable?.delegateTask).toContain('updated message');
  await persistNewSessionDraftEdit(latest, { collabDraft: null });
  const cleared = await reload();
  expect(cleared.creation?.collabDraft).toBeNull();
  expect(cleared.creation?.orcaEnable).toBeUndefined();
  expect(cleared.item.text).toBe('updated message');
  const retry = harness(cleared).bindings;
  retry.maker.getSession.mockResolvedValueOnce({ id: cleared.item.sessionId, status: 'active' } as never);
  await expect(reserveNewSessionCreation({ ...retry, onHoldDurableCreation: vi.fn(),
    onHoldPrecreatedRegistration: vi.fn() })).rejects.toThrow('session.outbox.taskAlreadyCreated');
  expect(getCurrentMobileOutboxRecords().map(r => r.item.sessionId)).toEqual([first.item.sessionId]);
});

it('reopens an unconfirmed creation from the blank editor with its original message and attachment', async () => {
  const saved = await saveDraftFixture();
  await mobileDurableOutbox.update(saved, { state: 'failed', creation: { ...saved.creation!, originalWorkingDir: undefined } });
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  const selected = findNewSessionEditDraft('pc', '/repo')!;
  const draft = await mergeNewSessionEditFollowUps(selected.item.sessionId, 'pc');
  expect(draft).toMatchObject({ suspended: true, creation: { editReady: true }, item: saved.item, uploads: saved.uploads });
});

it.each(['active', 'archived'] as const)('resumes the restored draft only when the original host task is active: %s', async status => {
  const first = await saveDraftFixture();
  const saved = await mobileDurableOutbox.update(first, { state: 'failed', suspended: true,
    creation: { ...first.creation!, editReady: true } });
  const { bindings } = harness(saved);
  vi.mocked(bindings.maker.getSession).mockResolvedValueOnce({ id: saved.item.sessionId, status } as never);
  await expect(reserveNewSessionCreation({ ...bindings, onHoldDurableCreation: vi.fn(),
    onHoldPrecreatedRegistration: vi.fn() })).rejects.toThrow(status === 'archived'
    ? 'session.screen.firstMessageNotSent' : 'session.outbox.taskAlreadyCreated');
  const [stored] = getCurrentMobileOutboxRecords();
  if (status === 'archived') expect(stored).toEqual(saved);
  else expect(stored).toMatchObject({ state: 'queued', suspended: false,
    creation: { editReady: undefined }, item: saved.item });
});

it('resubmits or removes a deleted-session draft without leaving stale worktree ownership', async () => {
  const first = await saveDraftFixture();
  const started = await mobileDurableOutbox.update(first, {
    state: 'failed',
    creation: {
      ...first.creation!,
      needsHostCreation: true,
      hostCreateStarted: true,
      failureKind: 'worktree',
      draft: { ...first.creation!.draft, workingDir: '/repo/.cindy-worktrees/wt-1' },
      worktree: {
        workingDir: '/repo',
        recoveryKey: 'rk-deleted-2',
        worktreeAccountId: getMobileAuthOwner().accountKey,
        createStarted: true,
        createdPath: '/repo/.cindy-worktrees/wt-1',
      },
    },
  });
  const retired = await mobileDurableOutbox.update(started, deletedSessionCreationDraft(started));
  const { bindings } = harness(retired);
  vi.mocked(bindings.maker.getSession).mockResolvedValueOnce({ id: retired.item.sessionId, status: 'deleted' } as never);
  const reserved = await reserveNewSessionCreation({
    ...bindings,
    onHoldDurableCreation: vi.fn(),
    onHoldPrecreatedRegistration: vi.fn(),
  });
  expect(reserved?.sessionId).toBeTruthy();
  expect(reserved?.sessionId).not.toBe(retired.item.sessionId);
  const [resubmitted] = getCurrentMobileOutboxRecords();
  expect(resubmitted?.item.sessionId).toBe(reserved?.sessionId);
  expect(resubmitted?.storageSessionId).toBe(retired.item.sessionId);
  expect(resubmitted?.uploads).toHaveLength(1);

  const second = await mobileDurableOutbox.update(resubmitted!, deletedSessionCreationDraft(resubmitted!));
  const remove = vi.fn(async () => undefined);
  await withNewSessionCreationRemoval(second.item.sessionId, 'pc', 'deleted', remove);
  expect(remove).not.toHaveBeenCalled();
  expect(getCurrentMobileOutboxRecords()).toHaveLength(0);
});

it('stops a queued first message after archive without discarding it', async () => {
  const saved = await saveDraftFixture();
  await mobileDurableOutbox.update(saved, { creation: { ...saved.creation!, hostCreated: true } });
  const followUp = await saveFollowUpFixture(saved);
  const archive = vi.fn(async () => ({ id: saved.item.sessionId, status: 'archived' }));
  await withNewSessionCreationRemoval(saved.item.sessionId, 'pc', 'archived', archive);
  expect(archive).toHaveBeenCalledOnce();
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({
    state: 'failed', item: saved.item, uploads: saved.uploads, creation: { hostCreated: true },
  });
  expect(getCurrentMobileOutboxRecords()[0].cleanupOutcome).toBeUndefined();
  expect(getCurrentMobileOutboxRecords()[1]).toMatchObject({ item: followUp.item, state: 'queued' });
});

it('moves saved composer text into the recovered draft once before its old task is retired', async () => {
  const first = await saveDraftFixture();
  await mobileDurableOutbox.update(first, cancelledCreationDraft(first));
  const key = composerKeys.storageKeyForSession(first.item.sessionId);
  disk.data.set(key, 'text typed after submitting');
  await recoverSavedCreationComposer(first.item.sessionId, 'pc');
  await recoverSavedCreationComposer(first.item.sessionId, 'pc');
  const recovered = findNewSessionEditDraft('pc');
  expect(recovered?.creation?.draft.firstMessage).toBe('keep my input\n\ntext typed after submitting');
  expect(recovered?.item.text).toBe(recovered?.creation?.draft.firstMessage);
  expect(disk.data.get(key)).toBe('');
});

it('persists rapid partial deletion and attachment removal before resubmit and cold recovery', async () => {
  const original = await saveDraftFixture();
  const saved = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  const leave = completeNewSessionDurableEdit(saved.item.sessionId, 'pc')!;
  await Promise.all([
    persistNewSessionDraftEdit(saved, { firstMessage: 'keep my' }),
    persistNewSessionDraftEdit(saved, { removeAttachmentId: 'photo' }),
    persistNewSessionDraftEdit(saved, { firstMessage: 'keep' }),
  ]);
  leave();
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  const recovered = findNewSessionEditDraft('pc')!;
  expect(recovered.creation?.draft.firstMessage).toBe('keep');
  expect(recovered.item.text).toBe('keep');
  expect(recovered.item.attachmentSlots).toEqual([]);
  expect(recovered.item.slotMeta).toEqual([]);
  expect(recovered.uploads).toEqual([]);
  expect(files.retained.size).toBe(0);
  const submitted = await persistNewSessionCreationDraft({ record: recovered, recovering: recovered,
    getUploadedSource: () => undefined, isCurrent: () => true });
  expect(submitted?.item.text).toBe('keep');
  expect(submitted?.uploads).toEqual([]);
});

it('removes one recovered attachment while preserving the remaining bytes and upload slot on resubmit', async () => {
  const original = await saveDraftFixture();
  const first = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  await saveFollowUpFixture(first);
  const merged = (await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc'))!;
  const deletedUri = durableOutboxUploadUri(merged, merged.uploads[0]);
  const keptUri = durableOutboxUploadUri(merged, merged.uploads[1]);
  const edited = (await persistNewSessionDraftEdit(merged, { removeAttachmentId: 'photo' }))!;
  expect(edited.item.attachmentSlots.map(a => a?.id)).toEqual(['second-photo']);
  expect(edited.uploads[0].slot).toBe(0);
  expect(files.retained.has(deletedUri)).toBe(false);
  expect(files.retained.has(keptUri)).toBe(true);
  const resent = (await persistNewSessionCreationDraft({ record: edited, recovering: edited,
    getUploadedSource: () => undefined, isCurrent: () => true }))!;
  expect(resent.uploads).toHaveLength(1);
  expect(files.retained.get(durableOutboxUploadUri(resent, resent.uploads[0]))).toBe(keptUri);
});

it.each(['text-first', 'attachment-first'] as const)('clearing recovered input deletes the record, including late edits and cold reload: %s', async order => {
  const original = await saveDraftFixture();
  const saved = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  const leave = completeNewSessionDurableEdit(saved.item.sessionId, 'pc')!;
  const changes = [{ firstMessage: '' }, { removeAttachmentId: 'photo' }];
  if (order === 'attachment-first') changes.reverse();
  await Promise.all(changes.map(change => persistNewSessionDraftEdit(saved, change)));
  expect(await persistNewSessionDraftEdit(saved, { firstMessage: 'late edit' })).toBeNull();
  leave();
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
  expect(disk.data.size).toBe(0);
  expect(files.retained.size).toBe(0);
  expect(findNewSessionEditDraft('pc')).toBeUndefined();
  expect(getNewSessionCreationTask(saved.item.sessionId)).toBeNull();
});

it.each(['save', 'remove'] as const)('reports failed draft %s without deleting still-owned bytes', async failure => {
  const original = await saveDraftFixture();
  const saved = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  const empty = await persistNewSessionDraftEdit(saved, { firstMessage: '' });
  disk.fail = failure === 'save';
  disk.failRemove = failure === 'remove';
  await expect(persistNewSessionDraftEdit(empty!, failure === 'save'
    ? { firstMessage: 'changed' } : { removeAttachmentId: 'photo' })).rejects.toThrow('unavailable');
  expect(mobileDurableOutbox.getSnapshot()[0]).toBe(empty);
  expect(files.retained.size).toBe(1);
  disk.fail = false;
  disk.failRemove = false;
  const submitted = await persistNewSessionCreationDraft({ recovering: empty,
    record: { ...empty!, creation: { ...empty!.creation!, draft: { ...empty!.creation!.draft, firstMessage: 'current form' } },
      item: { ...empty!.item, text: 'current form', attachmentSlots: [], slotMeta: [] } },
    getUploadedSource: () => undefined, isCurrent: () => true });
  expect(submitted?.item.text).toBe('current form');
  expect(submitted?.uploads).toEqual([]);
});

it.each(['account', 'deleted', 'handed-off'] as const)('does not edit or recreate records after %s', async change => {
  const original = await saveDraftFixture();
  const saved = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  if (change === 'deleted') await mobileDurableOutbox.remove(saved);
  if (change === 'handed-off') await mobileDurableOutbox.update(saved, { suspended: false, state: 'queued' });
  const pending = persistNewSessionDraftEdit(saved, { firstMessage: '' });
  if (change === 'account') setMobileAuthOwner('bob');
  if (change === 'deleted') await expect(pending).resolves.toBeNull();
  else await expect(pending).rejects.toThrow(change === 'account' ? 'OUTBOX_OWNER_CHANGED' : 'OUTBOX_STALE_WRITE');
  expect(mobileDurableOutbox.getSnapshot()[0]?.item.text).toBe(change === 'deleted' ? undefined : saved.item.text);
});

it.each(['deleted', 'archived'])('retires saved recovery on %s, including editor release and cold reload', async status => {
  const original = await saveDraftFixture();
  const saved = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  expect(findNewSessionEditDraft('pc', '/repo')).toEqual(saved);
  expect(findNewSessionEditDraft('other-pc')).toBeUndefined();
  expect(findNewSessionEditDraft('pc', '/other-repo')).toBeUndefined();
  const leave = completeNewSessionDurableEdit(saved.item.sessionId, 'pc')!;
  expect(findNewSessionEditDraft('pc')).toBeUndefined();
  const remote = vi.fn();
  await withNewSessionCreationRemoval(saved.item.sessionId, 'pc', status, remote);
  leave();
  expect(remote).not.toHaveBeenCalled();
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
  expect(mobileDurableOutbox.getSnapshot()[0].cleanupOutcome).toBe('cancelled');
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(restoreNewSessionDurableEdit(mobileDurableOutbox.getSnapshot()[0])).toBe(false);
  expect(findNewSessionEditDraft('pc')).toBeUndefined();
  expect(remoteSessionStore.getSessions()).toEqual([]);
});

it('retires a cold queued creation after its host confirms archive', async () => {
  const original = await saveDraftFixture();
  await mobileDurableOutbox.update(original, { creation: { ...original.creation!, originalWorkingDir: undefined } });
  const remote = vi.fn(async () => ({ id: original.item.sessionId, status: 'archived' }));
  await withNewSessionCreationRemoval(original.item.sessionId, original.deviceId, 'archived', remote);
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(remote).toHaveBeenCalledOnce();
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
});

it('keeps a saved draft if durable deletion fails', async () => {
  const original = await saveDraftFixture();
  const saved = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  disk.fail = true;
  await expect(withNewSessionCreationRemoval(saved.item.sessionId, 'pc', 'deleted', vi.fn())).rejects.toThrow('disk unavailable');
  disk.fail = false;
  expect(findNewSessionEditDraft('pc')).toEqual(saved);
});

it.each([false, true])('preserves the current composer in the durable recovery before handoff (save fails: %s)', async fails => {
  const original = await saveDraftFixture();
  const saved = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  const file = { ...saved.item.attachmentSlots[0]!, id: 'new-file', name: 'new.png', path: 'cindy-oss-attach://new' };
  disk.fail = fails;
  const transfer = appendNewSessionEditComposer(saved.item.sessionId, 'pc', {
    text: 'also keep my unsent input', attachments: [file], notice: 'one upload needs to be selected again',
    getUploadedSource: () => ({ uri: 'file:///composer/new.png', name: 'new.png', size: 3, kind: 'image' }),
  });
  if (fails) {
    await expect(transfer).rejects.toThrow('disk unavailable');
    expect(getCurrentMobileOutboxRecords()[0]).toEqual(saved);
    expect(files.retained.size).toBe(1);
    disk.fail = false;
    return;
  }
  expect(await transfer).toEqual([]);
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  const restored = findNewSessionEditDraft('pc')!;
  expect(restored.creation?.draft.firstMessage).toBe('keep my input\n\nalso keep my unsent input');
  expect(restored.creation?.notice).toBe('one upload needs to be selected again');
  expect(restored.item.attachmentSlots.map(file => file?.id)).toEqual(['photo', 'new-file']);
  expect(restored.uploads[0]).toEqual(saved.uploads[0]);
  expect(restored.uploads[1]).toMatchObject({ slot: 1, name: 'new.png', size: 3, kind: 'image' });
  expect(restored.item.slotMeta).toHaveLength(2);
  const resubmitted = await persistNewSessionCreationDraft({
    record: { ...restored, item: { ...restored.item, sessionId: 'resubmitted' }, storageSessionId: restored.item.sessionId },
    recovering: restored, isCurrent: () => true,
    getUploadedSource: () => undefined,
  });
  expect(getCurrentMobileOutboxRecords()).toEqual([resubmitted]);
  expect(resubmitted?.uploads).toHaveLength(2);
  expect(resubmitted?.item.text).toBe(restored.item.text);
  expect(retainOutboxFile).toHaveBeenCalledWith(expect.anything(), 1, expect.objectContaining({
    uri: durableOutboxUploadUri(restored, restored.uploads[1]), name: 'new.png',
  }));
});

it.each(['copy-fails', 'missing-source', 'deleted', 'account-change'] as const)(
  'rolls back only new attachment copies when composer transfer cannot finish: %s', async outcome => {
    const original = await saveDraftFixture();
    const saved = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
    const retainedBefore = new Map(files.retained);
    const attachments = ['one', 'two'].map(id => ({ ...saved.item.attachmentSlots[0]!, id,
      path: `cindy-peer-attach://${id}` }));
    let copies = 0;
    files.beforeCopy = async () => {
      if (++copies !== 2) return;
      if (outcome === 'copy-fails') throw new Error('copy unavailable');
      if (outcome === 'deleted') {
        await withNewSessionCreationRemoval(saved.item.sessionId, 'pc', 'deleted', vi.fn());
      }
      if (outcome === 'account-change') {
        setMobileAuthOwner('bob', 'global');
        await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
      }
    };
    const transfer = appendNewSessionEditComposer(saved.item.sessionId, 'pc', {
      text: 'unsent', attachments,
      getUploadedSource: id => outcome === 'missing-source' && id === 'two' ? undefined
        : { uri: `file:///composer/${id}.png`, name: `${id}.png`, size: 3, kind: 'image' },
    });
    await expect(transfer).rejects.toThrow();
    expect(files.retained).toEqual(retainedBefore);
    if (outcome === 'account-change') {
      expect(getCurrentMobileOutboxRecords()).toEqual([]);
      setMobileAuthOwner('alice', 'global');
      await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
    }
    if (outcome === 'deleted') {
      expect(findNewSessionEditDraft('pc')).toBeUndefined();
      expect(mobileDurableOutbox.getSnapshot()[0].cleanupOutcome).toBe('cancelled');
    } else {
      expect(getCurrentMobileOutboxRecords()).toEqual([saved]);
    }
  });

it.each(['success', 'not-found', 'hidden', 'network-error', 'superseded', 'account-change'] as const)(
  'retires outbox recovery only after authoritative removal: %s', async outcome => {
    await saveDraftFixture();
    const saved = await mobileDurableOutbox.update(getCurrentMobileOutboxRecords()[0], { state: 'failed' });
    let current = true;
    const remove = vi.fn(async () => {
      if (outcome === 'superseded') current = false;
      if (outcome === 'account-change') setMobileAuthOwner('bob', 'global');
      if (outcome === 'not-found') throw new Error('[NOT_FOUND] Session 不存在');
      if (outcome === 'hidden') throw new Error('[NOT_FOUND] hidden');
      if (outcome === 'network-error') throw new Error('offline');
      return { id: saved.item.sessionId };
    });
    const result = withNewSessionCreationRemoval(saved.item.sessionId, 'pc', 'deleted', remove, () => current);
    if (outcome === 'hidden' || outcome === 'not-found') await expect(result).rejects.toThrow('NOT_FOUND');
    else if (outcome === 'network-error') await expect(result).rejects.toThrow('offline');
    else if (outcome === 'account-change') await expect(result).rejects.toThrow('STALE_AUTH_OWNER');
    else await result;
    expect(remove).toHaveBeenCalledOnce();
    expect(mobileDurableOutbox.getSnapshot()[0].cleanupOutcome).toBe(
      outcome === 'success' || outcome === 'not-found' ? 'cancelled' : undefined);
  });

it('persists the real creation error through return to edit and cold recovery', async () => {
  const record = await saveDraftFixture();
  await mobileDurableOutbox.add({ ...record, creation: undefined, uploads: [], createdAt: 2,
    item: { ...record.item, clientId: 'follow-up', text: 'second message', attachmentSlots: [], slotMeta: [] } });
  startNewSessionCreation({
    sessionId: record.item.sessionId, firstMessageClientId: record.item.clientId,
    deviceId: record.deviceId, deviceName: 'PC', draft: record.creation!.draft,
    attachments: [], planModeArm: false, legacyPlanRestore: null,
    confirmUnauthenticated: async () => ({ unauthenticated: true, fresh: null }),
    authGateHint: 'Provider setup required', onUnauthenticated: () => {},
    transport: { openLink: async () => {}, subscribe: async () => {}, handoffFirstMessage: async () => {},
      maker: {} as MobileMakerTransport },
  });
  await vi.waitFor(() => expect(getNewSessionCreationTask(record.item.sessionId)?.status).toBe('create-failed'));
  await returnNewSessionToEdit({ sessionId: record.item.sessionId, deviceId: record.deviceId,
    isCurrent: () => true, onReady: () => {} });
  expect(getCurrentMobileOutboxRecords()[0].error).toBe('Provider setup required');
  expect(getCurrentMobileOutboxRecords()[0].creation?.draft.firstMessage).toBe('keep my input\n\nsecond message');
  expect(getCurrentMobileOutboxRecords()).toHaveLength(1);
  setMobileAuthOwner(null);
  await mobileDurableOutbox.activate('');
  setMobileAuthOwner('alice', 'global');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(findNewSessionEditDraft('pc')?.error).toBe('Provider setup required');
});

async function saveFollowUpFixture(first: DurableOutboxRecord, pendingUpload = false) {
  const record: DurableOutboxRecord = { ...first, createdAt: 2, creation: undefined,
    item: { ...first.item, clientId: 'follow-up', text: 'second message',
      attachmentSlots: [pendingUpload ? null : { ...first.item.attachmentSlots[0]!, id: 'second-photo' }] }, uploads: [] };
  record.uploads.push(await retainOutboxFile(record, 0, { uri: 'file:///second.png', name: 'second.png', kind: 'image', size: 3 }));
  await mobileDurableOutbox.add(record);
  return record;
}

it.each([false, true])('persists edits to a retry-opened creation (follow-up: %s)', async followUp => {
  const original = await saveDraftFixture();
  const first = await mobileDurableOutbox.update(original, { state: 'failed', suspended: true });
  if (followUp) await saveFollowUpFixture(first);
  const recovered = (await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc'))!;
  expect(recovered.creation?.draft.firstMessage).toBe(followUp ? 'keep my input\n\nsecond message' : 'keep my input');
  const leave = completeNewSessionDurableEdit(first.item.sessionId, 'pc');
  expect(leave).toBeTypeOf('function');
  const edited = (await persistNewSessionDraftEdit(recovered, { firstMessage: 'remaining' }))!;
  await persistNewSessionDraftEdit(edited, { removeAttachmentId: 'photo' });
  leave!();
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  const restored = findNewSessionEditDraft('pc')!;
  expect(restored.creation?.draft.firstMessage).toBe('remaining');
  expect(restored.item.attachmentSlots.map(a => a?.id)).toEqual(followUp ? ['second-photo'] : []);
  if (followUp) await persistNewSessionDraftEdit(restored, { removeAttachmentId: 'second-photo' });
  await persistNewSessionDraftEdit(restored, { firstMessage: '' });
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  expect(findNewSessionEditDraft('pc')).toBeUndefined();
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
});

it.each([
  { suspended: false }, { state: 'queued' as const }, { enqueueStarted: true },
  { prepared: {} as QueuedRemoteMessage }, { template: {} as QueuedRemoteMessage },
  { cancelRequested: true }, { cleanupOutcome: 'cancelled' as const }, { sendAtMs: 1 },
])('does not turn a non-editable creation into a recovery draft: %j', async patch => {
  const original = await saveDraftFixture();
  const first = await mobileDurableOutbox.update(original, { state: 'failed', suspended: true, ...patch });
  await expect(mergeNewSessionEditFollowUps(first.item.sessionId, 'pc')).resolves.toBeUndefined();
  expect(mobileDurableOutbox.getSnapshot()).toEqual([first]);
  expect(first.creation?.editReady).toBeUndefined();
});

it.each([false, true])('recovers sent follow-ups before composer input, retaining upload bytes (pending: %s)', async pendingUpload => {
  const original = await saveDraftFixture();
  const first = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  const second = await saveFollowUpFixture(first, pendingUpload);
  const other = { ...second, deviceId: 'other-pc', item: { ...second.item, clientId: 'other-device' } };
  await mobileDurableOutbox.add(other);
  await mobileDurableOutbox.add({ ...second, createdAt: 3, uploads: [], item: { ...second.item,
    clientId: 'third', text: 'third message', attachmentSlots: [], slotMeta: [] } });
  const saved = (await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc'))!;
  expect(saved.creation?.draft.firstMessage).toBe('keep my input\n\nsecond message\n\nthird message');
  expect(saved.uploads).toHaveLength(2);
  expect(files.retained.get(durableOutboxUploadUri(saved, saved.uploads[1]))).toBe(durableOutboxUploadUri(second, second.uploads[0]));
  if (pendingUpload) expect(saved.item.attachmentSlots[1]?.path).toBe(durableOutboxUploadUri(saved, saved.uploads[1]));
  await appendNewSessionEditComposer(first.item.sessionId, 'pc', { text: 'still typing', attachments: [] });
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  const restored = (await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc'))!;
  expect(restored.creation?.draft.firstMessage).toBe('keep my input\n\nsecond message\n\nthird message\n\nstill typing');
  expect(getCurrentMobileOutboxRecords().filter(r => r.deviceId === 'pc')).toEqual([restored]);
  expect(getCurrentMobileOutboxRecords().find(r => r.deviceId === 'other-pc')).toEqual(other);
  const resent = await persistNewSessionCreationDraft({ record: { ...restored, storageSessionId: first.item.sessionId,
    item: { ...restored.item, sessionId: 'replacement' } }, recovering: restored, isCurrent: () => true,
    getUploadedSource: () => undefined });
  expect(resent?.uploads).toHaveLength(2);
  await mobileDurableOutbox.update(resent!, { state: 'queued', suspended: false, error: undefined,
    creation: { ...resent!.creation!, cancelled: undefined, editReady: undefined } });
  const projection = { sessionId: 'replacement', pendingQueue: [] } as unknown as InputProjection;
  const enqueue = vi.fn(async (_record: DurableOutboxRecord) => projection);
  const upload = vi.fn(async (_record: DurableOutboxRecord, retained: { slot: number }) => ({
    ...first.item.attachmentSlots[0]!, id: `fresh-${retained.slot}`, path: `cindy-oss-attach://fresh-${retained.slot}`,
  }));
  await createDurableOutboxDelivery({ store: mobileDurableOutbox, isCurrent: () => true,
    canRun: r => r.deviceId === 'pc', projection: async () => projection,
    session: async () => ({ id: 'replacement', status: 'active' }),
    prepare: async r => ({ clientId: r.item.clientId } as QueuedRemoteMessage), upload, enqueue,
    cancel: async () => true, history: async () => false, bindProjection: () => () => {}, cleanup: async () => {},
    discardUploads: () => {}, retryable: () => false, describe: String, confirmationMessage: 'confirm', clearedMessage: 'cleared',
  }).run();
  expect(upload).toHaveBeenCalledTimes(2);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(enqueue.mock.calls[0][0].item.attachmentSlots.map(a => a?.path)).toEqual([
    'cindy-oss-attach://fresh-0', 'cindy-oss-attach://fresh-1',
  ]);
});

it.each([false, true])('preserves literal quote markers unless the follow-up encodes product quotes: %s', async quotesEncoded => {
  const original = await saveDraftFixture();
  const first = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  const followUp = await saveFollowUpFixture(first);
  const text = '> <!-- cindy-composer-quote -->\n> quoted text\n\nreply';
  await mobileDurableOutbox.update(followUp, { item: { ...followUp.item, text, quotesEncoded } });
  const restored = await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc');
  expect(restored?.creation?.draft.firstMessage).toBe(first.creation!.draft.firstMessage + '\n\n'
    + (quotesEncoded ? '> quoted text\n\nreply' : text));
});

it('finishes interrupted source removal after reload without duplicating merged content', async () => {
  const original = await saveDraftFixture();
  const first = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  await saveFollowUpFixture(first);
  disk.failRemove = true;
  await expect(mergeNewSessionEditFollowUps(first.item.sessionId, 'pc')).rejects.toThrow('remove unavailable');
  expect(getCurrentMobileOutboxRecords()).toHaveLength(2);
  disk.failRemove = false;
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  const saved = await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc');
  expect(saved?.creation?.draft.firstMessage).toBe('keep my input\n\nsecond message');
  expect(saved?.uploads).toHaveLength(2);
  expect(getCurrentMobileOutboxRecords()).toEqual([saved]);
});

it.each([false, true])('reclaims only unretained overflow uploads after commit (interrupted: %s)', async interrupted => {
  const original = await saveDraftFixture();
  const first = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
  const followUp: DurableOutboxRecord = { ...first, creation: undefined, uploads: [], createdAt: 2,
    enqueueStarted: true, item: { ...first.item, clientId: 'many-files', text: 'keep all text',
      attachmentSlots: Array.from({ length: 21 }, (_, i) => ({ ...first.item.attachmentSlots[0]!,
        id: `file-${i}`, path: i === 20 ? first.item.attachmentSlots[0]!.path
          : i === 19 ? 'cindy-oss-attach://unused-overflow' : `/repo/file-${i}.png` })) } };
  await mobileDurableOutbox.add(followUp);
  await expect(mergeNewSessionEditFollowUps(first.item.sessionId, 'pc')).rejects.toThrow('OUTBOX_CREATION_OWNERSHIP_UNRESOLVED');
  expect(getCurrentMobileOutboxRecords()).toHaveLength(2);
  await mobileDurableOutbox.update(followUp, { enqueueStarted: false });
  disk.fail = true;
  await expect(mergeNewSessionEditFollowUps(first.item.sessionId, 'pc', async () => 'test-token')).rejects.toThrow('disk unavailable');
  expect(discardMobileUploadedAttachment).not.toHaveBeenCalled();
  disk.fail = false;
  if (interrupted) {
    disk.failRemove = true;
    await expect(mergeNewSessionEditFollowUps(first.item.sessionId, 'pc', async () => 'test-token')).rejects.toThrow('remove unavailable');
    expect(discardMobileUploadedAttachment).not.toHaveBeenCalled();
    disk.failRemove = false;
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
  }
  const saved = await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc', async () => 'test-token');
  expect(saved?.item.attachmentSlots).toHaveLength(20);
  expect(vi.mocked(discardMobileUploadedAttachment).mock.calls.map(([a]) => a.path)).toEqual(['cindy-oss-attach://unused-overflow']);
  expect(saved?.creation?.notice).toBeTruthy();
  expect(saved?.creation?.draft.firstMessage).toBe('keep my input\n\nkeep all text');
});

it.each(['copy-fails', 'save-fails', 'source-edited', 'deleted', 'account-change'] as const)(
  'keeps source messages and rejects stale consolidation: %s', async outcome => {
    const original = await saveDraftFixture();
    const first = await mobileDurableOutbox.update(original, cancelledCreationDraft(original));
    const second = await saveFollowUpFixture(first);
    const before = new Map(files.retained);
    files.beforeCopy = async () => {
      if (outcome === 'copy-fails') throw new Error('copy unavailable');
      if (outcome === 'save-fails') disk.fail = true;
      if (outcome === 'source-edited') await mobileDurableOutbox.update(second, { item: { ...second.item, text: 'edited' } });
      if (outcome === 'deleted') await withNewSessionCreationRemoval(first.item.sessionId, 'pc', 'deleted', vi.fn());
      if (outcome === 'account-change') { setMobileAuthOwner('bob', 'global'); await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey); }
    };
    await expect(mergeNewSessionEditFollowUps(first.item.sessionId, 'pc')).rejects.toThrow();
    expect(files.retained).toEqual(before);
    disk.fail = false;
    setMobileAuthOwner('alice', 'global');
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
    if (outcome === 'deleted') {
      expect(getCurrentMobileOutboxRecords()).toEqual([]);
      expect(findNewSessionEditDraft('pc')).toBeUndefined();
    } else {
      expect(getCurrentMobileOutboxRecords()).toHaveLength(2);
      expect(findNewSessionEditDraft('pc')?.creation?.draft.firstMessage).toBe('keep my input');
    }
  },
);

it('restores both images for editing and retries only the missing slot', async () => {
  const { completeCreationAttachments, creationEditorAttachments } = await import('../session/newSessionAttachmentUploads');
  const { bindings } = harness();
  const input = {
    ...bindings, sendAttachments: [], attachmentEntry: { sessionId: 'local-task', clientId: 'first', startedAt: 100 },
    effectiveDraft: { ...bindings.effectiveDraft, firstMessage: 'compare cindy://session/source' },
    sessionRefs: [{ sessionId: 'source', deviceId: 'dev-source' }],
    pendingSources: ['one', 'two'].map(name => ({ localId: name, source: {
      kind: 'image' as const, uri: `file:///${name}.png`, name: `${name}.png`, size: 3,
    } })),
    onHoldDurableCreation: (release: () => void) => { releases.push(release); },
    onHoldPrecreatedRegistration: vi.fn(),
  };
  const releases: Array<() => void> = [];
  try {
    const reserved = await reserveNewSessionCreation(input, { ...newSessionCreationPreparationServices, ...bindings });
    expect(reserved).toMatchObject({ sessionId: 'local-task', firstMessageClientId: 'first' });
    const first = () => getCurrentMobileOutboxRecords()[0]!;
    expect(first().item.sessionRefs).toEqual(input.sessionRefs);
    const uploaded: string[] = [];
    let fail = true;
    const deps = {
      current: (r: DurableOutboxRecord) => first() === r,
      discard: vi.fn(),
      update: mobileDurableOutbox.update,
      upload: async (_r: DurableOutboxRecord, source: DurableOutboxRecord['uploads'][number]) => {
        uploaded.push(source.name);
        if (source.slot === 1 && fail) throw new Error('connection lost');
        return newSessionAttachment({ id: source.name, name: source.name, path: `oss://${source.name}` });
      },
    };
    expect(first().item.attachmentSlots).toEqual([null, null]);
    await expect(completeCreationAttachments(first(), deps)).rejects.toThrow();
    expect(first().failedUploadSlot).toBe(1);
    expect(creationEditorAttachments(first()).map(a => a.name)).toEqual(['one.png', 'two.png']);
    await persistNewSessionDraftEdit(first(), { firstMessage: 'edited' });
    expect(creationEditorAttachments(first())[1]!.path).toContain('file:///outbox/');
    fail = false;
    expect((await completeCreationAttachments(first(), deps)).map(a => a.name)).toEqual(['one.png', 'two.png']);
    expect(uploaded).toEqual(['one.png', 'two.png', 'two.png']);
    expect(bindings.maker.worktree.create).not.toHaveBeenCalled();
  } finally {
    for (const release of releases) release();
  }
});

it('discards remote images whose replacement slot cannot be saved', async () => {
  const { completeCreationAttachments } = await import('../session/newSessionAttachmentUploads');
  const saved = await saveDraftFixture();
  const original = saved.item.attachmentSlots[0]!;
  const first = await mobileDurableOutbox.update(saved, { refreshUploads: true });
  const replacement = newSessionAttachment({ id: 'replacement', path: 'cindy-oss-attach://replacement' });
  const discard = vi.fn();
  const deps = { current: (r: DurableOutboxRecord) => getCurrentMobileOutboxRecords().includes(r),
    update: mobileDurableOutbox.update, discard, upload: async () => {
      disk.fail = true;
      return replacement;
    } };
  await expect(completeCreationAttachments(first, deps)).rejects.toThrow('disk unavailable');
  expect(discard.mock.calls.map(([, attachments]) => attachments)).toEqual([[original], [replacement]]);
  const retained = getCurrentMobileOutboxRecords()[0]!;
  expect(retained.item.attachmentSlots).toEqual([null]);
  expect(files.retained.has(durableOutboxUploadUri(retained, retained.uploads[0]!))).toBe(true);
});

it('uploads creation attachments with bounded concurrency of 3 while keeping sibling isCurrent valid', async () => {
  const { completeCreationAttachments } = await import('../session/newSessionAttachmentUploads');
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    await reserveNewSessionCreation({
      ...bindings,
      sendAttachments: [],
      attachmentEntry: { sessionId: 'parallel-five', clientId: 'first', startedAt: 100 },
      pendingSources: ['a', 'b', 'c', 'd', 'e'].map(name => ({
        localId: name,
        source: { kind: 'image' as const, uri: `file:///${name}.png`, name: `${name}.png`, size: 3 },
      })),
      onHoldDurableCreation: (release) => { releases.push(release); },
      onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    const first = () => getCurrentMobileOutboxRecords()[0]!;
    let inFlight = 0;
    let maxInFlight = 0;
    const gates = new Map<number, () => void>();
    const siblingCurrentChecks: boolean[] = [];
    const startedSlots: number[] = [];
    const deps = {
      current: (r: DurableOutboxRecord) => first() === r,
      discard: vi.fn(),
      update: mobileDurableOutbox.update,
      upload: async (_r: DurableOutboxRecord, source: DurableOutboxRecord['uploads'][number], isCurrent: () => boolean) => {
        startedSlots.push(source.slot);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((resolve) => { gates.set(source.slot, resolve); });
        siblingCurrentChecks.push(isCurrent());
        inFlight -= 1;
        return newSessionAttachment({ id: source.name, name: source.name, path: `oss://${source.name}` });
      },
    };
    const pending = completeCreationAttachments(first(), deps);
    await Promise.resolve();
    expect(startedSlots).toEqual([0, 1, 2]);
    expect(maxInFlight).toBe(3);

    gates.get(1)!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(startedSlots).toEqual([0, 1, 2, 3]);
    expect(maxInFlight).toBe(3);

    gates.get(0)!();
    gates.get(2)!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(startedSlots).toEqual([0, 1, 2, 3, 4]);
    expect(maxInFlight).toBe(3);

    gates.get(3)!();
    gates.get(4)!();
    const result = await pending;
    expect(result.map((a) => a.name)).toEqual(['a.png', 'b.png', 'c.png', 'd.png', 'e.png']);
    expect(siblingCurrentChecks).toEqual([true, true, true, true, true]);
    expect(deps.discard).not.toHaveBeenCalled();
  } finally {
    for (const release of releases) release();
  }
});

it('preserves failedUploadSlot when a concurrent sibling commits and retries only missing slots', async () => {
  const { completeCreationAttachments } = await import('../session/newSessionAttachmentUploads');
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    await reserveNewSessionCreation({
      ...bindings,
      sendAttachments: [],
      attachmentEntry: { sessionId: 'parallel-partial', clientId: 'first', startedAt: 100 },
      pendingSources: ['one', 'two', 'three'].map(name => ({
        localId: name,
        source: { kind: 'image' as const, uri: `file:///${name}.png`, name: `${name}.png`, size: 3 },
      })),
      onHoldDurableCreation: (release) => { releases.push(release); },
      onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    const first = () => getCurrentMobileOutboxRecords()[0]!;
    let releaseSlot0!: () => void;
    let releaseSlot2!: () => void;
    let failSlot1 = true;
    const uploaded: string[] = [];
    const deps = {
      current: (r: DurableOutboxRecord) => first() === r,
      discard: vi.fn(),
      update: mobileDurableOutbox.update,
      upload: async (_r: DurableOutboxRecord, source: DurableOutboxRecord['uploads'][number]) => {
        uploaded.push(source.name);
        if (source.slot === 0) {
          await new Promise<void>((resolve) => { releaseSlot0 = resolve; });
        } else if (source.slot === 1 && failSlot1) {
          throw new Error('slot 1 dropped');
        } else if (source.slot === 2) {
          await new Promise<void>((resolve) => { releaseSlot2 = resolve; });
        }
        return newSessionAttachment({ id: source.name, name: source.name, path: `oss://${source.name}` });
      },
    };
    const firstAttempt = completeCreationAttachments(first(), deps);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(first().failedUploadSlot).toBe(1);
    releaseSlot0();
    releaseSlot2();
    await expect(firstAttempt).rejects.toThrow();
    expect(first().failedUploadSlot).toBe(1);
    expect(first().item.attachmentSlots.map((slot) => slot?.name ?? null)).toEqual(['one.png', null, 'three.png']);

    failSlot1 = false;
    const recovered = await completeCreationAttachments(first(), deps);
    expect(recovered.map((a) => a.name)).toEqual(['one.png', 'two.png', 'three.png']);
    expect(first().failedUploadSlot).toBeUndefined();
    expect(uploaded).toEqual(['one.png', 'two.png', 'three.png', 'two.png']);
  } finally {
    for (const release of releases) release();
  }
});

it('discards late parallel uploads when the record becomes stale mid-flight', async () => {
  const { completeCreationAttachments } = await import('../session/newSessionAttachmentUploads');
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    await reserveNewSessionCreation({
      ...bindings,
      sendAttachments: [],
      attachmentEntry: { sessionId: 'parallel-stale', clientId: 'first', startedAt: 100 },
      pendingSources: ['alpha', 'beta'].map(name => ({
        localId: name,
        source: { kind: 'image' as const, uri: `file:///${name}.png`, name: `${name}.png`, size: 3 },
      })),
      onHoldDurableCreation: (release) => { releases.push(release); },
      onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    const first = () => getCurrentMobileOutboxRecords()[0]!;
    let currentAllowed = true;
    const resolvers: Array<() => void> = [];
    const discard = vi.fn();
    const lateAttachments = ['alpha.png', 'beta.png'].map((name) =>
      newSessionAttachment({ id: name, name, path: `oss://${name}` }));
    const deps = {
      current: (r: DurableOutboxRecord) => currentAllowed && first() === r,
      discard,
      update: mobileDurableOutbox.update,
      upload: async (_r: DurableOutboxRecord, source: DurableOutboxRecord['uploads'][number]) => {
        await new Promise<void>((resolve) => { resolvers.push(resolve); });
        return lateAttachments[source.slot]!;
      },
    };
    const pending = completeCreationAttachments(first(), deps);
    await Promise.resolve();
    currentAllowed = false;
    for (const resolve of resolvers) resolve();
    await expect(pending).rejects.toThrow('OUTBOX_OWNER_CHANGED');
    expect(discard.mock.calls.flatMap(([, items]) => items.map((a: { name: string }) => a.name)).sort())
      .toEqual(['alpha.png', 'beta.png']);
  } finally {
    for (const release of releases) release();
  }
});

it('keeps sibling isCurrent true across the durableOutbox record-swap microtask window and preserves OUTBOX_OWNER_CHANGED', async () => {
  const { completeCreationAttachments } = await import('../session/newSessionAttachmentUploads');
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    await reserveNewSessionCreation({
      ...bindings,
      sendAttachments: [],
      attachmentEntry: { sessionId: 'parallel-microtask', clientId: 'first', startedAt: 100 },
      pendingSources: ['first', 'second'].map(name => ({
        localId: name,
        source: { kind: 'image' as const, uri: `file:///${name}.png`, name: `${name}.png`, size: 3 },
      })),
      onHoldDurableCreation: (release) => { releases.push(release); },
      onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    const first = () => getCurrentMobileOutboxRecords()[0]!;
    let releaseSlot0!: () => void;
    let releaseSlot1!: () => void;
    let checkSlot1Current!: () => boolean;
    const midSwapChecks: boolean[] = [];
    const unsub = mobileDurableOutbox.subscribe(() => {
      if (checkSlot1Current) midSwapChecks.push(checkSlot1Current());
    });
    try {
      const deps = {
        current: (r: DurableOutboxRecord) => getCurrentMobileOutboxRecords().includes(r),
        isUploadCurrent: () => Boolean(
          getCurrentMobileOutboxRecords().find(
            (r) => r.item.sessionId === 'parallel-microtask' && r.item.clientId === 'first' && r.creation && !r.cancelRequested && !r.creation.cancelled,
          ),
        ),
        discard: vi.fn(),
        update: async (r: DurableOutboxRecord, patch: Partial<DurableOutboxRecord>) => {
          const updated = await mobileDurableOutbox.update(r, patch);
          return updated;
        },
        upload: async (_r: DurableOutboxRecord, source: DurableOutboxRecord['uploads'][number], isCurrent: () => boolean) => {
          if (source.slot === 0) {
            await new Promise<void>((resolve) => { releaseSlot0 = resolve; });
          } else {
            checkSlot1Current = isCurrent;
            await new Promise<void>((resolve) => { releaseSlot1 = resolve; });
          }
          expect(isCurrent()).toBe(true);
          return newSessionAttachment({ id: source.name, name: source.name, path: `oss://${source.name}` });
        },
      };
      const pending = completeCreationAttachments(first(), deps);
      await Promise.resolve();
      releaseSlot0();
      await vi.waitFor(() => expect(midSwapChecks.length).toBeGreaterThan(0));
      expect(midSwapChecks).toEqual([true]);
      releaseSlot1();
      const result = await pending;
      expect(result.map((a) => a.name)).toEqual(['first.png', 'second.png']);
      expect(deps.discard).not.toHaveBeenCalled();
    } finally {
      unsub();
    }
  } finally {
    for (const release of releases) release();
  }
});

it('propagates upload owner-change errors as OUTBOX_OWNER_CHANGED without persisting failedUploadSlot', async () => {
  const { completeCreationAttachments } = await import('../session/newSessionAttachmentUploads');
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    await reserveNewSessionCreation({
      ...bindings,
      sendAttachments: [],
      attachmentEntry: { sessionId: 'parallel-owner-error', clientId: 'second', startedAt: 200 },
      pendingSources: [{
        localId: 'only',
        source: { kind: 'image' as const, uri: 'file:///only.png', name: 'only.png', size: 3 },
      }],
      onHoldDurableCreation: (release) => { releases.push(release); },
      onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    const record = () => getCurrentMobileOutboxRecords()[0]!;
    await expect(completeCreationAttachments(record(), {
      current: (r) => getCurrentMobileOutboxRecords().includes(r),
      discard: vi.fn(),
      update: mobileDurableOutbox.update,
      upload: async () => { throw new Error('AGENT_NET_OWNER_CHANGED'); },
    })).rejects.toThrow('OUTBOX_OWNER_CHANGED');
    expect(record().failedUploadSlot).toBeUndefined();
  } finally {
    for (const release of releases) release();
  }
});

it('counts pending first-message images when carrying a follow-up back to the editor', async () => {
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    await reserveNewSessionCreation({ ...bindings, sendAttachments: [],
      attachmentEntry: { sessionId: 'full-draft', clientId: 'first', startedAt: 100 },
      pendingSources: Array.from({ length: MOBILE_MAX_ATTACHMENTS }, (_, i) => ({ localId: String(i),
        source: { kind: 'image', uri: `file:///${i}.png`, name: `${i}.png`, size: 3 } })),
      onHoldDurableCreation: release => releases.push(release), onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    const first = getCurrentMobileOutboxRecords()[0]!;
    await saveFollowUpFixture(first, true);
    const merged = await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc');
    expect(merged?.uploads).toEqual(first.uploads);
    expect(merged?.item.attachmentSlots).toHaveLength(MOBILE_MAX_ATTACHMENTS);
    expect(merged?.creation?.draft.firstMessage).toContain('second message');
    expect(merged?.creation?.notice).toBeTruthy();
  } finally { for (const release of releases) release(); }
});

it.each(['account', 'leave'] as const)('releases a retained picker source on %s before the native reply', async outcome => {
  const { handoffNewSessionAttachments } = await import('../session/newSessionAttachmentUploads');
  const { createMobileLocalAttachmentUploadController } = await import('../session/mobileLocalAttachmentUpload');
  const { cancelPendingAttachmentCreation } = await import('../session/newSessionCreation');
  let finish!: (result: { uri: string }) => void;
  let acquired!: () => void;
  const fenced = new Promise<void>(resolve => { acquired = resolve; });
  const cleanup = vi.fn(async (_uris: readonly string[]) => {});
  const upload = vi.fn();
  const picker = createMobileLocalAttachmentUploadController({
    upload, discard: vi.fn(), onUploaded: vi.fn(), onFailed: vi.fn(), onPendingChange: vi.fn(),
    preprocess: vi.fn(), statSize: vi.fn(), assertSize: vi.fn(),
  });
  const path = 'file:///picker/photo.png';
  picker.enqueue([{ name: 'photo.png', kind: 'image', uri: path, size: 12, skipPreprocess: true,
    cleanupLocalUris: cleanup, resolve: () => new Promise(resolve => { finish = resolve; }) }], { token: 'token' });
  const { bindings } = harness();
  const sessionId = 'handoff-cancel-' + outcome;
  const preview = buildOutboxItem({ sessionId, clientId: 'first', text: 'picture', permissionModeAtSend: 'ask',
    readyAttachments: [], claimedUploads: picker.claimableTasks() });
  const create = vi.fn();
  const save = vi.fn();
  startNewSessionCreation({
    sessionId, firstMessageClientId: 'first', deviceId: 'pc', deviceName: 'PC', draft: bindings.effectiveDraft,
    attachments: [], planModeArm: false, legacyPlanRestore: null, authGateHint: '', onUnauthenticated: vi.fn(),
    confirmUnauthenticated: async () => ({ unauthenticated: false, fresh: null }),
    transport: { maker: { createSession: create } as unknown as MobileMakerTransport, openLink: vi.fn(), subscribe: async () => {} },
    attachmentEntry: { preview, createRequest: { written: false, cancelled: false }, releaseEditor: () => picker.dispose(),
      prepare: async (_active, signal) => handoffNewSessionAttachments(async () => {
        const lease = picker.beginHandoff();
        acquired();
        return lease;
      }, signal, save) },
  });
  try {
    await fenced;
    await Promise.resolve();
    expect(picker.isRetainingUri(path)).toBe(true);
    expect(getNewSessionCreationTask(sessionId)?.attachmentPreview?.slotMeta[0]?.previewUri).toBe(path);
    if (outcome === 'account') setMobileAuthOwner('bob', 'global');
    else cancelPendingAttachmentCreation(sessionId, 'pc');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(picker.isRetainingUri(path)).toBe(false);
    expect(cleanup).toHaveBeenCalledWith([path]);
    finish({ uri: 'file:///picker/late.png' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(cleanup).toHaveBeenCalledWith(['file:///picker/late.png']);
    expect(save).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  } finally { picker.dispose(); }
});

it.each([[false, false], [true, false], [false, true], [true, true]])(
  'checks side chat cancellation (pending: %s, disk failure: %s)', async (pendingLocalCreation, fail) => {
    await mobileDurableOutbox.add({
      version: 1, accountId: getMobileAuthOwner().accountKey, deviceId: 'pc', createdAt: 1,
      state: 'queued', uploads: [],
      item: buildOutboxItem({ clientId: 'message', sessionId: 'child', text: 'original',
        permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [] }),
    });
    const [record] = getCurrentMobileOutboxRecords();
    const row = { id: 'child', parentSessionId: 'parent', status: 'active', source: 'side-chat',
      pendingLocalCreation } as RemoteSession;
    const applyClosedStatus = vi.fn();
    const close = () => closeMobileSideChat({
      row, parentId: 'parent', shardId: 'pc', maker: { getSession: async () => row },
      readLocalSession: () => row, invokePatchMeta: async () => {}, confirm: async () => true,
      isCurrent: () => true, cancelOutbox: cancelSideChatOutboxRecords, discardPending: async () => {},
      removePendingId: async () => {}, clearDraft: vi.fn(), applyClosedStatus,
    });
    if (fail) {
      disk.fail = true;
      await expect(close()).rejects.toThrow('disk unavailable');
      expect(applyClosedStatus).not.toHaveBeenCalled();
      return;
    }

    let release!: () => void;
    disk.onSetItem = () => new Promise<void>(resolve => { release = resolve; });
    const refinement = mobileDurableOutbox.update(record, { item: { ...record.item, text: 'refined' } });
    await new Promise<void>(resolve => setImmediate(resolve));
    disk.onSetItem = undefined;
    const closing = close();
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await refinement;
    await expect(closing).resolves.toBe('closed');
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
    expect(getCurrentMobileOutboxRecords()).toEqual([]);
    expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ cleanupOutcome: 'cancelled', item: { text: 'refined' } });
  },
);

it.each(['not-found', 'deleted'] as const)(
  'cancels a failed cancel-requested side chat record on close and leaves nothing after delivery (%s)',
  async hostOutcome => {
    const accountId = getMobileAuthOwner().accountKey;
    const item = buildOutboxItem({
      clientId: 'failed-cancel-msg',
      sessionId: 'child',
      text: 'hello',
      permissionModeAtSend: 'ask',
      readyAttachments: [],
      claimedUploads: [],
    });
    const prepared = { clientId: item.clientId } as QueuedRemoteMessage;
    await mobileDurableOutbox.add({
      version: 1,
      accountId,
      deviceId: 'pc',
      createdAt: 1,
      state: 'failed',
      cancelRequested: true,
      enqueueStarted: true,
      prepared,
      error: 'cancel failed',
      uploads: [],
      item,
    });
    const row = {
      id: 'child',
      parentSessionId: 'parent',
      status: 'active',
      source: 'side-chat',
    } as RemoteSession;
    const applyClosedStatus = vi.fn();
    await expect(closeMobileSideChat({
      row,
      parentId: 'parent',
      shardId: 'pc',
      maker: {
        getSession: async () => {
          if (hostOutcome === 'not-found') throw new Error('[NOT_FOUND] Session 不存在');
          return { ...row, status: 'deleted' };
        },
      },
      readLocalSession: () => row,
      invokePatchMeta: async () => {},
      confirm: async () => true,
      isCurrent: () => true,
      cancelOutbox: cancelSideChatOutboxRecords,
      discardPending: async () => {},
      removePendingId: async () => {},
      clearDraft: vi.fn(),
      applyClosedStatus,
    })).resolves.toBe('closed');
    expect(applyClosedStatus).toHaveBeenCalledWith('pc', 'child', 'deleted');
    expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({
      state: 'host-owned',
      cleanupOutcome: 'cancelled',
    });

    await createDurableOutboxDelivery({
      store: mobileDurableOutbox,
      isCurrent: () => true,
      canRun: r => r.deviceId === 'pc',
      projection: async () => { throw new Error('[NOT_FOUND] Session 不存在'); },
      session: async () => {
        if (hostOutcome === 'not-found') throw new Error('[NOT_FOUND] Session 不存在');
        return { id: 'child', status: 'deleted' };
      },
      prepare: async () => { throw new Error('unexpected prepare'); },
      upload: async () => { throw new Error('unexpected upload'); },
      enqueue: async () => { throw new Error('unexpected enqueue'); },
      cancel: async () => { throw new Error('unexpected cancel'); },
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => false,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    }).run();

    expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(accountId);
    expect(getCurrentMobileOutboxRecords()).toEqual([]);
    expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
  },
);

it('cleans up a queued side chat cancellation after retry times out and the account is reactivated', async () => {
  const accountId = getMobileAuthOwner().accountKey;
  const item = buildOutboxItem({ clientId: 'retry-cancel', sessionId: 'child', text: 'hello',
    permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [] });
  await mobileDurableOutbox.add({
    version: 1, accountId, deviceId: 'pc', createdAt: 1, item, uploads: [],
    state: 'confirming', cancelRequested: true, enqueueStarted: true,
    prepared: { clientId: item.clientId } as QueuedRemoteMessage,
  });
  const row = { id: 'child', parentSessionId: 'parent', status: 'active', source: 'side-chat' } as RemoteSession;
  const missing = new Error('[NOT_FOUND] Session 不存在');
  const cancel = vi.fn<() => Promise<boolean>>()
    .mockRejectedValueOnce(new Error('cancel failed'))
    .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
  const enqueue = vi.fn(async () => EMPTY_INPUT_PROJECTION);
  const deliver = (deleted = false) => createDurableOutboxDelivery({
    store: mobileDurableOutbox, isCurrent: () => true, canRun: () => true,
    projection: async () => {
      if (deleted) throw missing;
      return { ...EMPTY_INPUT_PROJECTION, sessionId: item.sessionId, inputDeliveryVersion: 1 };
    },
    session: async () => { throw missing; },
    prepare: async () => { throw new Error('unexpected prepare'); },
    upload: async () => { throw new Error('unexpected upload'); },
    enqueue, cancel, history: async () => false, bindProjection: () => () => {},
    cleanup: async () => {}, discardUploads: () => {}, retryable: isAutoRecoveringRemoteError,
    describe: String, confirmationMessage: 'confirm', clearedMessage: 'cleared',
  }).run();
  await deliver();
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ state: 'failed', cancelRequested: true });
  let actions!: ReturnType<typeof usePendingOutboxActions>;
  function Screen() {
    actions = usePendingOutboxActions({
      deviceId: 'pc', deviceName: 'Computer', sessionId: item.sessionId, router: { push: vi.fn() },
      outboxSessionAliveRef: { current: item.sessionId }, setError: vi.fn(), setQueueSelectedClientId: vi.fn(), t: i18n.t,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Screen));
  actions.retryOutboxItem(item.clientId);
  await vi.waitFor(() => expect(getCurrentMobileOutboxRecords()[0].state).toBe('queued'));
  await deliver();
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ state: 'queued', cancelRequested: true });
  await expect(closeMobileSideChat({
    row, parentId: 'parent', shardId: 'pc', maker: { getSession: async () => row },
    readLocalSession: () => row, invokePatchMeta: async () => {}, confirm: async () => true,
    isCurrent: () => true, cancelOutbox: cancelSideChatOutboxRecords, discardPending: async () => {},
    removePendingId: async () => {}, clearDraft: vi.fn(), applyClosedStatus: vi.fn(),
  })).resolves.toBe('closed');
  expect.soft(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'host-owned', cleanupOutcome: 'cancelled' });
  await deliver(true);
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(accountId);
  expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
  expect(enqueue).not.toHaveBeenCalled();
});

it.each([
  ['initial cancel timeout', 'failed'],
  ['concurrent cancel', 'failed'],
  ['concurrent cancel', 'confirming'],
  ['concurrent cancel', 'sending'],
] as const)(
  'cleans up a confirming side chat cancellation after %s from %s and account reactivation', async (timing, state) => {
  const accountId = getMobileAuthOwner().accountKey;
  const item = buildOutboxItem({ clientId: 'timeout-cancel', sessionId: 'child', text: 'hello',
    permissionModeAtSend: 'ask', readyAttachments: [], claimedUploads: [] });
  await mobileDurableOutbox.add({
    version: 1, accountId, deviceId: 'pc', createdAt: 1, item, uploads: [],
    state, enqueueStarted: true,
    prepared: { clientId: item.clientId } as QueuedRemoteMessage,
  });
  const row = { id: 'child', parentSessionId: 'parent', status: 'active', source: 'side-chat' } as RemoteSession;
  const missing = new Error('[NOT_FOUND] Session 不存在');
  const cancel = vi.fn<() => Promise<boolean>>()
    .mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));
  const enqueue = vi.fn(async () => EMPTY_INPUT_PROJECTION);
  const deliver = (deleted = false) => createDurableOutboxDelivery({
    store: mobileDurableOutbox, isCurrent: () => true, canRun: () => true,
    projection: async () => {
      if (deleted) throw missing;
      return { ...EMPTY_INPUT_PROJECTION, sessionId: item.sessionId, inputDeliveryVersion: 1 };
    },
    session: async () => { throw missing; },
    prepare: async () => { throw new Error('unexpected prepare'); },
    upload: async () => { throw new Error('unexpected upload'); },
    enqueue, cancel, history: async () => false, bindProjection: () => () => {},
    cleanup: async () => {}, discardUploads: () => {}, retryable: isAutoRecoveringRemoteError,
    describe: String, confirmationMessage: 'confirm', clearedMessage: 'cleared',
  }).run();
  let actions!: ReturnType<typeof usePendingOutboxActions>;
  function Screen() {
    actions = usePendingOutboxActions({
      deviceId: 'pc', deviceName: 'Computer', sessionId: item.sessionId, router: { push: vi.fn() },
      outboxSessionAliveRef: { current: item.sessionId }, setError: vi.fn(), setQueueSelectedClientId: vi.fn(), t: i18n.t,
    });
    return null;
  }
  renderToStaticMarkup(createElement(Screen));
  let release!: () => void;
  disk.onSetItem = () => new Promise<void>(resolve => { release = resolve; });
  actions.removeOutboxItem(item.clientId);
  vi.mocked(Alert.alert).mock.calls.at(-1)![2]!.find(button => button.style === 'destructive')!.onPress!();
  await vi.waitFor(() => expect(release).toBeDefined());
  disk.onSetItem = undefined;
  if (timing === 'initial cancel timeout') {
    release();
    await vi.waitFor(() => expect(getCurrentMobileOutboxRecords()[0].cancelRequested).toBe(true));
    await deliver();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(getCurrentMobileOutboxRecords()[0]).toMatchObject({ state: 'confirming', cancelRequested: true });
  }
  const closing = closeMobileSideChat({
    row, parentId: 'parent', shardId: 'pc', maker: { getSession: async () => row },
    readLocalSession: () => row, invokePatchMeta: async () => {}, confirm: async () => true,
    isCurrent: () => true, cancelOutbox: cancelSideChatOutboxRecords, discardPending: async () => {},
    removePendingId: async () => {}, clearDraft: vi.fn(), applyClosedStatus: vi.fn(),
  });
  if (timing === 'concurrent cancel') {
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
  }
  await expect(closing).resolves.toBe('closed');
  expect.soft(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'host-owned', cleanupOutcome: 'cancelled' });
  await deliver(true);
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(accountId);
  await deliver(true);
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
  expect(mobileDurableOutbox.getSnapshot()).toEqual([]);
  expect(enqueue).not.toHaveBeenCalled();
});

it.each([
  ['failed', 'failed'],
  ['failed', 'queued'],
  ['failed', 'confirming'],
  ['queued', 'failed'],
  ['queued', 'queued'],
  ['queued', 'confirming'],
  ['confirming', 'confirming'],
  ['confirming', 'failed'],
  ['confirming', 'queued'],
] as const)(
  'keeps retrying a %s cancel-requested side chat record across concurrent error updates to %s', async (state, nextState) => {
  const accountId = getMobileAuthOwner().accountKey;
  const item = buildOutboxItem({
    clientId: 'failed-cancel-race',
    sessionId: 'child',
    text: 'hello',
    permissionModeAtSend: 'ask',
    readyAttachments: [],
    claimedUploads: [],
  });
  await mobileDurableOutbox.add({
    version: 1,
    accountId,
    deviceId: 'pc',
    createdAt: 1,
    state,
    cancelRequested: true,
    enqueueStarted: true,
    prepared: { clientId: item.clientId } as QueuedRemoteMessage,
    error: 'first error',
    uploads: [],
    item,
  });
  const [record] = getCurrentMobileOutboxRecords();
  const row = {
    id: 'child',
    parentSessionId: 'parent',
    status: 'active',
    source: 'side-chat',
  } as RemoteSession;
  let release!: () => void;
  let entered!: () => void;
  const writeEntered = new Promise<void>(resolve => { entered = resolve; });
  disk.onSetItem = async (_key, value) => {
    const parsed = JSON.parse(value) as DurableOutboxRecord;
    if (parsed.error === 'second error') {
      entered();
      await new Promise<void>(resolve => { release = resolve; });
    }
  };
  const concurrentUpdate = mobileDurableOutbox.update(record, { state: nextState, error: 'second error' });
  await writeEntered;
  disk.onSetItem = undefined;
  const closing = closeMobileSideChat({
    row,
    parentId: 'parent',
    shardId: 'pc',
    maker: { getSession: async () => row },
    readLocalSession: () => row,
    invokePatchMeta: async () => {},
    confirm: async () => true,
    isCurrent: () => true,
    cancelOutbox: cancelSideChatOutboxRecords,
    discardPending: async () => {},
    removePendingId: async () => {},
    clearDraft: vi.fn(),
    applyClosedStatus: vi.fn(),
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await concurrentUpdate;
  await expect(closing).resolves.toBe('closed');
  await mobileDurableOutbox.activate('');
  await mobileDurableOutbox.activate(accountId);
  expect(getCurrentMobileOutboxRecords()).toEqual([]);
  expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({
    state: 'host-owned',
    cleanupOutcome: 'cancelled',
  });
});

it.each(['queued', 'failed', 'confirming'] as const)(
  'does not overwrite a side chat record that concurrently becomes cancelRequested (%s)',
  async nextState => {
    const accountId = getMobileAuthOwner().accountKey;
    const item = buildOutboxItem({
      clientId: 'concurrent-cancel-msg',
      sessionId: 'child',
      text: 'hello',
      permissionModeAtSend: 'ask',
      readyAttachments: [],
      claimedUploads: [],
    });
    await mobileDurableOutbox.add({
      version: 1,
      accountId,
      deviceId: 'pc',
      createdAt: 1,
      state: 'queued',
      uploads: [],
      item,
    });
    const [record] = getCurrentMobileOutboxRecords();
    const row = {
      id: 'child',
      parentSessionId: 'parent',
      status: 'active',
      source: 'side-chat',
    } as RemoteSession;
    let release!: () => void;
    let entered!: () => void;
    const writeEntered = new Promise<void>(resolve => { entered = resolve; });
    disk.onSetItem = async (_key, value) => {
      const parsed = JSON.parse(value) as DurableOutboxRecord;
      if (parsed.cancelRequested === true) {
        entered();
        await new Promise<void>(resolve => { release = resolve; });
      }
    };
    const concurrentCancel = mobileDurableOutbox.update(record, {
      state: nextState,
      cancelRequested: true,
    });
    await writeEntered;
    disk.onSetItem = undefined;
    const closing = closeMobileSideChat({
      row,
      parentId: 'parent',
      shardId: 'pc',
      maker: { getSession: async () => row },
      readLocalSession: () => row,
      invokePatchMeta: async () => {},
      confirm: async () => true,
      isCurrent: () => true,
      cancelOutbox: cancelSideChatOutboxRecords,
      discardPending: async () => {},
      removePendingId: async () => {},
      clearDraft: vi.fn(),
      applyClosedStatus: vi.fn(),
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    release();
    await concurrentCancel;
    await expect(closing).resolves.toBe('closed');
    expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({
      state: nextState,
      cancelRequested: true,
    });
    expect(mobileDurableOutbox.getSnapshot()[0].cleanupOutcome).toBeUndefined();
  },
);

it('does not cancel an uncancelled confirming side chat record on close', async () => {
  const accountId = getMobileAuthOwner().accountKey;
  const item = buildOutboxItem({
    clientId: 'sent-confirming-msg',
    sessionId: 'child',
    text: 'hello',
    permissionModeAtSend: 'ask',
    readyAttachments: [],
    claimedUploads: [],
  });
  await mobileDurableOutbox.add({
    version: 1,
    accountId,
    deviceId: 'pc',
    createdAt: 1,
    state: 'confirming',
    enqueueStarted: true,
    prepared: { clientId: item.clientId } as QueuedRemoteMessage,
    uploads: [],
    item,
  });
  const row = {
    id: 'child',
    parentSessionId: 'parent',
    status: 'active',
    source: 'side-chat',
  } as RemoteSession;
  await expect(closeMobileSideChat({
    row,
    parentId: 'parent',
    shardId: 'pc',
    maker: { getSession: async () => row },
    readLocalSession: () => row,
    invokePatchMeta: async () => {},
    confirm: async () => true,
    isCurrent: () => true,
    cancelOutbox: cancelSideChatOutboxRecords,
    discardPending: async () => {},
    removePendingId: async () => {},
    clearDraft: vi.fn(),
    applyClosedStatus: vi.fn(),
  })).resolves.toBe('closed');
  expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ state: 'confirming' });
  expect(mobileDurableOutbox.getSnapshot()[0].cancelRequested).toBeUndefined();
  expect(mobileDurableOutbox.getSnapshot()[0].cleanupOutcome).toBeUndefined();
});

it.each([
  { name: 'confirming without cancelRequested', patch: { state: 'confirming' as const, cancelRequested: false } },
  { name: 'host-owned accepted', patch: { state: 'host-owned' as const, retrySafe: true, cancelRequested: false } },
  { name: 'historyConfirmed', patch: { state: 'confirming' as const, historyConfirmed: true } },
  { name: 'sending', patch: { state: 'sending' as const } },
])('does not overwrite a confirming cancel-requested side chat record that concurrently becomes $name', async ({ patch }) => {
  const accountId = getMobileAuthOwner().accountKey;
  const item = buildOutboxItem({
    clientId: 'confirming-cancel-concurrent-guard',
    sessionId: 'child',
    text: 'hello',
    permissionModeAtSend: 'ask',
    readyAttachments: [],
    claimedUploads: [],
  });
  await mobileDurableOutbox.add({
    version: 1,
    accountId,
    deviceId: 'pc',
    createdAt: 1,
    state: 'confirming',
    cancelRequested: true,
    enqueueStarted: true,
    prepared: { clientId: item.clientId } as QueuedRemoteMessage,
    error: 'first timeout',
    uploads: [],
    item,
  });
  const [record] = getCurrentMobileOutboxRecords();
  const row = {
    id: 'child',
    parentSessionId: 'parent',
    status: 'active',
    source: 'side-chat',
  } as RemoteSession;
  let release!: () => void;
  let entered!: () => void;
  const writeEntered = new Promise<void>(resolve => { entered = resolve; });
  disk.onSetItem = async (_key, value) => {
    const parsed = JSON.parse(value) as DurableOutboxRecord;
    if (parsed.error === 'guard-update') {
      entered();
      await new Promise<void>(resolve => { release = resolve; });
    }
  };
  const concurrentUpdate = mobileDurableOutbox.update(record, { ...patch, error: 'guard-update' });
  await writeEntered;
  disk.onSetItem = undefined;
  const closing = closeMobileSideChat({
    row,
    parentId: 'parent',
    shardId: 'pc',
    maker: { getSession: async () => row },
    readLocalSession: () => row,
    invokePatchMeta: async () => {},
    confirm: async () => true,
    isCurrent: () => true,
    cancelOutbox: cancelSideChatOutboxRecords,
    discardPending: async () => {},
    removePendingId: async () => {},
    clearDraft: vi.fn(),
    applyClosedStatus: vi.fn(),
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await concurrentUpdate;
  await expect(closing).resolves.toBe('closed');
  expect(mobileDurableOutbox.getSnapshot()[0]).toMatchObject({ ...patch, error: 'guard-update' });
  expect(mobileDurableOutbox.getSnapshot()[0].cleanupOutcome).toBeUndefined();
});

async function saveUploadingCreationFixture() {
  const original = await saveDraftFixture();
  return mobileDurableOutbox.update(original, {
    state: 'queued',
    creation: { ...original.creation!, needsHostCreation: true },
    item: {
      ...original.item,
      attachmentSlots: [null],
    },
  });
}

it.each(['not-found', 'success'] as const)(
  'retires a queued new task deleted during an upload write without recreating it: %s',
  async outcome => {
    const first = await saveUploadingCreationFixture();
    await mobileDurableOutbox.add({
      ...first,
      creation: undefined,
      uploads: [],
      createdAt: 2,
      item: { ...first.item, clientId: 'follow-up', text: 'second', attachmentSlots: [], slotMeta: [] },
    });
    const followUp = getCurrentMobileOutboxRecords().find(r => r.item.clientId === 'follow-up')!;
    remoteSessionStore.upsertDeviceSession('pc', 'PC', {
      id: first.item.sessionId,
      title: 'New task',
      status: 'active',
      updatedAt: '2026-12-26T00:00:00.000Z',
      creationPreviewOnly: true,
    } as never);

    let pauseResolve!: () => void;
    let enteredUploadWrite!: () => void;
    const writeEntered = new Promise<void>(resolve => { enteredUploadWrite = resolve; });
    const releaseWrite = new Promise<void>(resolve => { pauseResolve = resolve; });
    let holdActive = false;

    const createSessionAndEnqueue = vi.fn(async () => ({ kind: 'accepted' as const }));
    const projection: InputProjection = {
      sessionId: first.item.sessionId,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      error: null,
      errorRetryText: null,
      credentialSwitchWait: null,
    };
    const delivery = createDurableOutboxDelivery({
      store: mobileDurableOutbox,
      isCurrent: () => true,
      canRun: r => !holdActive && r.deviceId === 'pc' && !isDurableOutboxCreationHeld(r.item.sessionId),
      projection: async () => projection,
      session: async () => null,
      prepare: async r => ({ clientId: r.item.clientId } as QueuedRemoteMessage),
      upload: async () => ({
        id: 'photo',
        path: 'cindy-oss-attach://uploaded',
        name: 'photo.png',
        ext: 'png',
        size: 3,
        category: 'image',
        mimeType: 'image/png',
      }),
      enqueue: async () => projection,
      createSessionAndEnqueue,
      cancel: async () => true,
      history: async () => false,
      bindProjection: () => () => {},
      cleanup: async () => {},
      discardUploads: () => {},
      retryable: () => false,
      describe: String,
      confirmationMessage: 'confirm',
      clearedMessage: 'cleared',
    });

    let pausedOnce = false;
    disk.onSetItem = async (_key, value) => {
      if (pausedOnce) return;
      const parsed = JSON.parse(value) as DurableOutboxRecord;
      if (parsed.item.clientId === first.item.clientId && parsed.item.attachmentSlots[0]?.path === 'cindy-oss-attach://uploaded') {
        pausedOnce = true;
        enteredUploadWrite();
        await releaseWrite;
      }
    };

    expect(followUp.item.clientId).toBe('follow-up');
    const firstRun = delivery.run();
    await writeEntered;
    holdActive = true;

    const remove = vi.fn(async () => {
      if (outcome === 'not-found') throw new Error('[NOT_FOUND] Session 不存在');
      return { id: first.item.sessionId };
    });
    const removal = withNewSessionCreationRemoval(first.item.sessionId, 'pc', 'deleted', remove);
    await Promise.resolve();
    pauseResolve();

    if (outcome === 'not-found') await expect(removal).rejects.toThrow('[NOT_FOUND] Session 不存在');
    else await removal;
    await firstRun;

    expect(remove).toHaveBeenCalledOnce();
    expect(isDurableOutboxCreationHeld(first.item.sessionId)).toBe(false);
    expect(getCurrentMobileOutboxRecords()).toEqual([]);
    expect(mobileDurableOutbox.getSnapshot().every(r => r.cleanupOutcome === 'cancelled' && r.cancelRequested)).toBe(true);
    expect(remoteSessionStore.getSessions()).toEqual([]);

    holdActive = false;
    await delivery.run();
    expect(createSessionAndEnqueue).not.toHaveBeenCalled();
  },
);

it('does not silently cancel a deletion when hostCreateStarted races with retire', async () => {
  const first = await saveUploadingCreationFixture();
  let enteredUpdate!: () => void;
  let releaseWrite!: () => void;
  const writeEntered = new Promise<void>(resolve => { enteredUpdate = resolve; });
  const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
  let paused = false;
  disk.onSetItem = async (_key, value) => {
    if (paused) return;
    const parsed = JSON.parse(value) as DurableOutboxRecord;
    if (parsed.creation?.hostCreateStarted) {
      paused = true;
      enteredUpdate();
      await gate;
    }
  };

  const hostStartWrite = mobileDurableOutbox.update(first, {
    creation: { ...first.creation!, hostCreateStarted: true },
  });
  await writeEntered;

  const removal = withNewSessionCreationRemoval(
    first.item.sessionId,
    'pc',
    'deleted',
    async () => { throw new Error('[NOT_FOUND] Session 不存在'); },
  );
  await Promise.resolve();
  releaseWrite();

  await hostStartWrite;
  await expect(removal).rejects.toThrow('OUTBOX_STALE_WRITE');
  expect(isDurableOutboxCreationHeld(first.item.sessionId)).toBe(false);
  const [live] = getCurrentMobileOutboxRecords();
  expect(live.creation?.hostCreateStarted).toBe(true);
  expect(live.cleanupOutcome).toBeUndefined();
  expect(live.cancelRequested).toBeUndefined();
});

it('preserves a creation record and follow-up when archive retire races with hostCreated commit', async () => {
  const first = await saveUploadingCreationFixture();
  await mobileDurableOutbox.add({
    ...first,
    creation: undefined,
    uploads: [],
    createdAt: 2,
    item: { ...first.item, clientId: 'follow-up', text: 'second', attachmentSlots: [], slotMeta: [] },
  });
  const followUp = getCurrentMobileOutboxRecords().find(r => r.item.clientId === 'follow-up')!;
  let enteredUpdate!: () => void;
  let releaseWrite!: () => void;
  const writeEntered = new Promise<void>(resolve => { enteredUpdate = resolve; });
  const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
  let paused = false;
  disk.onSetItem = async (_key, value) => {
    if (paused) return;
    const parsed = JSON.parse(value) as DurableOutboxRecord;
    if (parsed.creation?.hostCreated) {
      paused = true;
      enteredUpdate();
      await gate;
    }
  };

  const hostCreatedWrite = mobileDurableOutbox.update(first, {
    creation: { ...first.creation!, needsHostCreation: undefined, hostCreated: true },
  });
  await writeEntered;

  const archive = withNewSessionCreationRemoval(
    first.item.sessionId,
    'pc',
    'archived',
    async () => ({ id: first.item.sessionId, status: 'archived' }),
  );
  await Promise.resolve();
  releaseWrite();

  await hostCreatedWrite;
  await archive;
  expect(isDurableOutboxCreationHeld(first.item.sessionId)).toBe(false);
  const records = getCurrentMobileOutboxRecords();
  expect(records).toHaveLength(2);
  expect(records.find(r => r.item.clientId === first.item.clientId)).toMatchObject({
    state: 'failed',
    creation: { hostCreated: true },
  });
  expect(records.find(r => r.item.clientId === first.item.clientId)?.cleanupOutcome).toBeUndefined();
  expect(records.find(r => r.item.clientId === followUp.item.clientId)).toMatchObject({
    state: 'queued',
  });
});

it('stops retiring on conflict when the session removal becomes superseded or changes account', async () => {
  for (const mode of ['superseded', 'account'] as const) {
    setMobileAuthOwner(null);
    remoteSessionStore.clear();
    await mobileDurableOutbox.activate('');
    disk.data.clear();
    disk.onSetItem = undefined;
    setMobileAuthOwner('alice', 'global');
    await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);

    const first = await saveUploadingCreationFixture();
    let enteredUpdate!: () => void;
    let releaseWrite!: () => void;
    const writeEntered = new Promise<void>(resolve => { enteredUpdate = resolve; });
    const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
    let paused = false;
    disk.onSetItem = async (_key, value) => {
      if (paused) return;
      const parsed = JSON.parse(value) as DurableOutboxRecord;
      if (parsed.item.text === 'updated') {
        paused = true;
        enteredUpdate();
        await gate;
      }
    };

    const uploadWrite = mobileDurableOutbox.update(first, { item: { ...first.item, text: 'updated' } });
    await writeEntered;

    let current = true;
    const removal = withNewSessionCreationRemoval(
      first.item.sessionId,
      'pc',
      'deleted',
      async () => ({ id: first.item.sessionId }),
      () => current,
    );
    await Promise.resolve();
    if (mode === 'superseded') current = false;
    else setMobileAuthOwner('bob', 'global');
    releaseWrite();

    await uploadWrite;
    if (mode === 'account') {
      await expect(removal).rejects.toThrow('STALE_AUTH_OWNER');
      setMobileAuthOwner('alice', 'global');
      await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
    } else {
      await removal;
    }
    expect(isDurableOutboxCreationHeld(first.item.sessionId)).toBe(false);
    expect(mobileDurableOutbox.getSnapshot()[0].cleanupOutcome).toBeUndefined();
  }
});

it('persists orcaEnable on reservation and rebuilds it across worker removal, re-addition, and text edits', async () => {
  const worker = {
    role: 'reviewer',
    agent: 'codex' as const,
    model: { id: 'gpt-5.4', providerId: 'openai', effort: 'medium', fast: false },
    permissionMode: 'auto' as const,
    initialTask: 'Check the diff',
  };
  const secondWorker = {
    role: 'tester',
    agent: 'claude-code' as const,
    model: { id: 'claude-sonnet-4-6', providerId: 'anthropic', effort: 'high', fast: true },
    permissionMode: 'auto' as const,
    initialTask: '',
  };
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    await reserveNewSessionCreation({
      ...bindings,
      effectiveDraft: { ...bindings.effectiveDraft, workspaceKind: 'dialogue', firstMessage: 'Initial prompt' },
      creatingWorktree: false,
      sendAttachments: [],
      collabDraft: worker,
      onHoldDurableCreation: release => releases.push(release),
      onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
  } finally {
    for (const release of releases) release();
  }

  const reserved = getCurrentMobileOutboxRecords()[0]!;
  expect(reserved.creation?.collabDraft).toEqual(worker);
  expect(reserved.creation?.orcaEnable).toMatchObject({
    workerAgent: 'codex',
    role: 'reviewer',
    providerId: 'openai',
    delegateTask: expect.stringContaining('Initial prompt'),
  });

  const editable = await mobileDurableOutbox.update(reserved, {
    suspended: true,
    state: 'failed',
    creation: { ...reserved.creation!, editReady: true },
  });

  const cleared = await persistNewSessionDraftEdit(editable, { collabDraft: null });
  expect(cleared?.creation?.collabDraft).toBeNull();
  expect(cleared?.creation?.orcaEnable).toBeUndefined();

  const readded = await persistNewSessionDraftEdit(cleared!, { collabDraft: secondWorker });
  expect(readded?.creation?.collabDraft).toEqual(secondWorker);
  expect(readded?.creation?.orcaEnable).toMatchObject({
    workerAgent: 'claude-code',
    role: 'tester',
    providerId: 'anthropic',
  });
  expect('delegateTask' in (readded?.creation?.orcaEnable ?? {})).toBe(false);

  const editedText = await persistNewSessionDraftEdit(readded!, { firstMessage: 'Updated prompt' });
  expect(editedText?.creation?.orcaEnable).toMatchObject({
    workerAgent: 'claude-code',
    role: 'tester',
    providerId: 'anthropic',
  });
  expect('delegateTask' in (editedText?.creation?.orcaEnable ?? {})).toBe(false);

  const readdedWithTask = await persistNewSessionDraftEdit(editedText!, { collabDraft: worker });
  expect(readdedWithTask?.creation?.orcaEnable?.delegateTask).toContain('Updated prompt');

  const invalidWorker = {
    ...worker,
    executionDeviceId: 'dev-2',
    remoteDirMode: 'path' as const,
    remoteDir: 'relative/path',
  };
  const invalidSaved = await persistNewSessionDraftEdit(readdedWithTask!, { collabDraft: invalidWorker });
  expect(invalidSaved?.creation?.orcaEnable).toBeUndefined();

  const restoredValid = await persistNewSessionDraftEdit(invalidSaved!, { collabDraft: worker });
  const applied = await mobileDurableOutbox.update(restoredValid!, {
    creation: { ...restoredValid!.creation!, collabApplied: true },
  });
  const afterAppliedEdit = await persistNewSessionDraftEdit(applied, { collabDraft: secondWorker });
  expect(afterAppliedEdit?.creation?.collabApplied).toBe(true);
  expect(afterAppliedEdit?.creation?.orcaEnable).toEqual(restoredValid!.creation!.orcaEnable);
});

it.each(['active-needs-orca', 'active-already-lead', 'active-cleared'] as const)(
  'preserves original collaboration state when late host confirmation finds an active session (%s)',
  async (scenario) => {
    const worker = {
      role: 'reviewer',
      agent: 'codex' as const,
      model: { id: 'gpt-5.4', providerId: 'openai', effort: 'medium', fast: false },
      permissionMode: 'auto' as const,
      initialTask: 'Check the diff',
    };
    const { bindings } = harness();
    const releases: Array<() => void> = [];
    try {
      await reserveNewSessionCreation({
        ...bindings,
        creatingWorktree: false,
        sendAttachments: [],
        collabDraft: worker,
        onHoldDurableCreation: release => releases.push(release),
        onHoldPrecreatedRegistration: vi.fn(),
      }, { ...newSessionCreationPreparationServices, ...bindings });
    } finally {
      for (const release of releases) release();
    }

    const legacy = await mobileDurableOutbox.update(getCurrentMobileOutboxRecords()[0]!, {
      suspended: true,
      state: 'failed',
      creation: {
        ...getCurrentMobileOutboxRecords()[0]!.creation!,
        editReady: true,
        orcaEnable: undefined,
        ...(scenario === 'active-cleared' ? { collabDraft: null } : {}),
      },
    });
    const retry = harness(legacy);
    retry.bindings.maker.getSession.mockResolvedValueOnce({
      id: legacy.item.sessionId,
      status: 'active',
      workingDir: '/repo/.cindy-worktrees/recovered',
      ...(scenario === 'active-already-lead' ? { orcaRole: 'lead' } : {}),
    } as never);

    await expect(
      reserveNewSessionCreation({
        ...retry.bindings,
        effectiveDraft: { ...retry.bindings.effectiveDraft, workingDir: '/other-repo', firstMessage: 'unrelated edit' },
        collabDraft: { ...worker, role: 'other-project-worker' },
        onHoldDurableCreation: vi.fn(),
        onHoldPrecreatedRegistration: vi.fn(),
      }, { ...newSessionCreationPreparationServices, ...retry.bindings }),
    ).rejects.toThrow('session.outbox.taskAlreadyCreated');

    const requeued = getCurrentMobileOutboxRecords()[0]!;
    expect(requeued.suspended).toBe(false);
    expect(requeued.state).toBe('queued');
    expect(requeued.creation?.hostCreated).toBeUndefined();
    expect(requeued.creation?.editReady).toBeUndefined();
    expect(requeued.creation?.draft.workingDir).toBe(legacy.creation?.draft.workingDir);
    expect(requeued.item.text).toBe(legacy.item.text);
    if (scenario === 'active-needs-orca') {
      expect(requeued.creation?.collabDraft).toEqual(worker);
      expect(requeued.creation?.collabApplied).toBeUndefined();
    } else if (scenario === 'active-already-lead') {
      expect(requeued.creation?.collabApplied).toBe(true);
    } else {
      expect(requeued.creation?.collabDraft).toBeNull();
      expect(requeued.creation?.orcaEnable).toBeUndefined();
    }
  },
);

it('updates orcaEnable.delegateTask when merging follow-up edits into a collaboration draft', async () => {
  const worker = {
    role: 'reviewer',
    agent: 'codex' as const,
    model: { id: 'gpt-5.4', providerId: 'openai', effort: 'medium', fast: false },
    permissionMode: 'auto' as const,
    initialTask: 'Audit files',
  };
  const { bindings } = harness();
  const releases: Array<() => void> = [];
  try {
    await reserveNewSessionCreation({
      ...bindings,
      creatingWorktree: false,
      sendAttachments: [],
      collabDraft: worker,
      onHoldDurableCreation: release => releases.push(release),
      onHoldPrecreatedRegistration: vi.fn(),
    }, { ...newSessionCreationPreparationServices, ...bindings });
    const first = await mobileDurableOutbox.update(getCurrentMobileOutboxRecords()[0]!, {
      suspended: true,
      state: 'failed',
      creation: { ...getCurrentMobileOutboxRecords()[0]!.creation!, editReady: true },
    });
    await mobileDurableOutbox.add({
      version: 1,
      accountId: first.accountId,
      deviceId: first.deviceId,
      createdAt: first.createdAt + 1,
      state: 'queued',
      uploads: [],
      item: buildOutboxItem({
        clientId: 'follow-up-collab',
        sessionId: first.item.sessionId,
        text: 'extra requirement',
        permissionModeAtSend: 'ask',
        readyAttachments: [],
        readyPreviews: [],
        claimedUploads: [],
      }),
    });
    const merged = await mergeNewSessionEditFollowUps(first.item.sessionId, 'pc');
    expect(merged?.creation?.orcaEnable?.delegateTask).toContain('extra requirement');
  } finally {
    for (const release of releases) release();
  }
});

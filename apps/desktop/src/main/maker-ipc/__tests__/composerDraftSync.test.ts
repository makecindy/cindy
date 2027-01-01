import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_LIST_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
} from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  handle: vi.fn(),
  authenticate: vi.fn(),
  beforeWrite: vi.fn<() => Promise<void>>(),
  owner: { dataOwnerId: 'account', ownerGeneration: 2 },
  pending: false,
  root: '',
}));

vi.mock('electron', () => ({ ipcMain: { handle: fixture.handle } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => [fixture.owner.dataOwnerId, fixture.owner.ownerGeneration].join(':'),
  getActiveDataOwnerPushStamp: () => fixture.owner,
  isAppSessionBoundaryPending: () => fixture.pending,
}));
vi.mock('../../cindy-media/chatAttachments.js', () => ({ ingestChatImageBuffer: vi.fn() }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: vi.fn() }));
vi.mock('../../cindy-media/outboxProtection.js', () => ({
  assertOutboxMediaAvailable: vi.fn(),
  withOutboxMediaLock: async (write: (beforePublish: () => void) => Promise<unknown>) => {
    await fixture.beforeWrite();
    return write(() => undefined);
  },
}));
vi.mock('../../device-link/remoteAttachment.js', () => ({ materializeRemoteAttachment: vi.fn(), parseRemoteAttachmentRef: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../ownerContext.js', () => ({
  activeDataOwnerId: () => fixture.owner.dataOwnerId,
  hasCommittedOwner: () => true,
  ownerScopedPath: (...parts: string[]) => path.join(fixture.root, fixture.owner.dataOwnerId, ...parts),
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: fixture.authenticate }));
vi.mock('../../userDataPath.js', () => ({ getUserDataDir: () => fixture.root }));

import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { clearDesktopComposerDraftForLifecycle } from '../composerDraftLifecycle.js';
import {
  DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL,
  DESKTOP_REMOTE_OUTBOX_REMOVE_CHANNEL,
  DESKTOP_REMOTE_OUTBOX_REMOVE_SESSION_CHANNEL,
  DESKTOP_REMOTE_OUTBOX_UPSERT_CHANNEL,
  registerComposerDraftIpc,
  resetDesktopComposerDraftCaches,
} from '../composerDraftSync.js';

const event = { sender: {} };
const mutation = { op: 'setText', sessionKey: 'task', text: 'updated draft' };
const broadcastToAllWindows = vi.fn();

function invokeChannel(channelName: string, ...args: unknown[]): Promise<unknown> {
  const registration = fixture.handle.mock.calls.findLast(([channel]) => channel === channelName);
  if (!registration) throw new Error(`Handler missing for ${channelName}`);
  return Promise.resolve().then(() => registration[1](event, ...args));
}

function invoke(mutation: unknown, stamp?: unknown): Promise<unknown> {
  return invokeChannel(COMPOSER_DRAFT_MUTATE_CHANNEL, mutation, stamp);
}

let filename: string;

beforeEach(async () => {
  vi.clearAllMocks();
  fixture.owner = { dataOwnerId: 'account', ownerGeneration: 2 };
  fixture.pending = false;
  fixture.beforeWrite.mockResolvedValue(undefined);
  fixture.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'composer-draft-ipc-')));
  const dir = path.join(fixture.root, fixture.owner.dataOwnerId);
  await fs.mkdir(dir);
  filename = path.join(dir, 'composer-drafts.json');
  registerComposerDraftIpc({ broadcastToAllWindows });
  await expect(invoke({ ...mutation, text: 'saved draft' }, fixture.owner)).resolves.toMatchObject({ applied: true });
  broadcastToAllWindows.mockClear();
});

afterEach(async () => {
  resetDesktopComposerDraftCaches();
  await fs.rm(fixture.root, { recursive: true, force: true });
});

it.each([
  ['missing stamp', undefined],
  ['previous generation', { dataOwnerId: 'account', ownerGeneration: 1 }],
  ['other account', { dataOwnerId: 'other', ownerGeneration: 2 }],
])('rejects a local write with %s without changing the saved file', async (_case, stamp) => {
  const before = await fs.readFile(filename);
  await expect(invoke(mutation, stamp)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  expect(await fs.readFile(filename)).toEqual(before);
  expect(broadcastToAllWindows).not.toHaveBeenCalled();
});

it('rejects an admitted local mutation if its generation changes while waiting to write', async () => {
  const before = await fs.readFile(filename);
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fixture.beforeWrite.mockImplementationOnce(() => {
    reached.resolve();
    return release.promise;
  });
  const result = invoke(mutation, fixture.owner);
  await reached.promise;
  fixture.owner = { ...fixture.owner, ownerGeneration: 3 };
  release.resolve();
  await expect(result).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  expect(await fs.readFile(filename)).toEqual(before);
  expect(broadcastToAllWindows).not.toHaveBeenCalled();
});

it('rejects writes while the desktop account boundary is pending', async () => {
  const before = await fs.readFile(filename);
  fixture.pending = true;
  await expect(invoke(mutation, fixture.owner)).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  expect(await fs.readFile(filename)).toEqual(before);
});

it('keeps same-account Device Link mutations compatible without a desktop stamp', async () => {
  await expect(runDeviceLinkInvokeContext({
    controllerDeviceId: 'device', channel: COMPOSER_DRAFT_MUTATE_CHANNEL,
  }, () => invoke(mutation))).resolves.toMatchObject({ applied: true, draft: { text: mutation.text } });
});

it('registers all composer draft and remote outbox channels, serves persisted hydration, and wires lifecycle clearing', async () => {
  const registeredChannels = fixture.handle.mock.calls.map(([channel]) => channel);
  expect(registeredChannels).toEqual([
    COMPOSER_DRAFT_GET_CHANNEL,
    COMPOSER_DRAFT_LIST_CHANNEL,
    COMPOSER_DRAFT_MUTATE_CHANNEL,
    DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL,
    DESKTOP_REMOTE_OUTBOX_UPSERT_CHANNEL,
    DESKTOP_REMOTE_OUTBOX_REMOVE_CHANNEL,
    DESKTOP_REMOTE_OUTBOX_REMOVE_SESSION_CHANNEL,
  ]);

  await expect(invokeChannel(COMPOSER_DRAFT_LIST_CHANNEL)).resolves.toMatchObject({
    drafts: [expect.objectContaining({ sessionKey: 'task', text: 'saved draft' })],
  });
  await expect(invokeChannel(COMPOSER_DRAFT_GET_CHANNEL, 'task')).resolves.toMatchObject({
    draft: expect.objectContaining({ sessionKey: 'task', text: 'saved draft' }),
  });

  const record = {
    kind: 'message' as const,
    id: 'message:task:client-1',
    deviceId: 'peer-1',
    sessionId: 'task',
    clientId: 'client-1',
    createdAt: 1000,
    updatedAt: 1000,
    localSeq: 1,
    deliveryMode: 'queue' as const,
    state: 'queued' as const,
    queued: {
      clientId: 'client-1',
      content: 'queued message',
      createdAt: '2026-12-12T00:00:00.000Z',
    },
  };
  await expect(invokeChannel(DESKTOP_REMOTE_OUTBOX_UPSERT_CHANNEL, record)).resolves.toMatchObject({
    id: record.id,
  });
  await expect(invokeChannel(DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL)).resolves.toMatchObject([
    expect.objectContaining({ id: record.id }),
  ]);
  await expect(
    invokeChannel(DESKTOP_REMOTE_OUTBOX_REMOVE_CHANNEL, { sessionId: 'task', clientId: 'client-1', kind: 'message' }),
  ).resolves.toBe(true);
  await expect(invokeChannel(DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL)).resolves.toEqual([]);

  await expect(clearDesktopComposerDraftForLifecycle('task', 'sent')).resolves.toMatchObject({ applied: true });
  await expect(invokeChannel(COMPOSER_DRAFT_LIST_CHANNEL)).resolves.toMatchObject({ drafts: [] });
});

it('rejects draft and outbox list calls while the app session boundary is pending and serves once cleared', async () => {
  fixture.pending = true;
  await expect(invokeChannel(COMPOSER_DRAFT_LIST_CHANNEL)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(invokeChannel(DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

  fixture.pending = false;
  await expect(invokeChannel(COMPOSER_DRAFT_LIST_CHANNEL)).resolves.toMatchObject({
    drafts: [expect.objectContaining({ sessionKey: 'task', text: 'saved draft' })],
  });
  await expect(invokeChannel(DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL)).resolves.toEqual([]);
});

it('enforces trusted renderer auth on remote outbox and rejects scoped Device Link peers on draft reads', async () => {
  fixture.authenticate.mockImplementationOnce(() => {
    throw Object.assign(new Error('[PERMISSION_DENIED] Untrusted renderer'), { code: 'PERMISSION_DENIED' });
  });
  await expect(invokeChannel(DESKTOP_REMOTE_OUTBOX_LIST_CHANNEL)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

  await expect(
    runDeviceLinkInvokeContext(
      {
        controllerDeviceId: 'shared:peer',
        channel: COMPOSER_DRAFT_LIST_CHANNEL,
        sharedTask: {
          author: {
            sharedTaskId: 'st-1',
            sessionId: 'task',
            memberId: 'member-1',
            accountId: 'account-1',
            displayName: 'Peer',
          },
          isCurrent: () => true,
          authorize: () => true,
        },
      },
      () => invokeChannel(COMPOSER_DRAFT_LIST_CHANNEL),
    ),
  ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

it('strips browserComments from remote get, list, and mutate responses while preserving them for local callers and broadcasts', async () => {
  const comment = {
    id: 'bc-ipc-1',
    markerNumber: 1,
    pageUrl: 'https://private.internal/secret',
    target: {
      kind: 'element' as const,
      point: { x: 10, y: 20 },
      viewport: { width: 1280, height: 720 },
      region: null,
      selectedText: 'confidential text',
      immediate: false,
      targetTag: 'button',
      targetLabel: 'Save',
      targetRole: 'button',
      targetSelector: '#save',
      targetPath: 'html > body > button',
      nearbyText: null,
      themeVariant: 'light' as const,
      designBaseline: null,
      markerNumber: 1,
    },
    comment: 'local-only annotation',
    screenshot: {
      id: 'shot-ipc-1',
      name: 'browser-comment-1.png',
      mimeType: 'image/png',
      size: 1024,
      ext: '.png',
      category: 'image' as const,
      addedAt: 1000,
    },
  };

  await expect(
    invoke({ op: 'setBrowserComments', sessionKey: 'task', browserComments: [comment] }, fixture.owner),
  ).resolves.toMatchObject({ applied: true, draft: { browserComments: [comment] } });
  await expect(
    invoke({ op: 'setBrowserComments', sessionKey: 'comments-only', browserComments: [comment] }, fixture.owner),
  ).resolves.toMatchObject({ applied: true, draft: { browserComments: [comment] } });

  expect(broadcastToAllWindows).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({
      sessionKey: 'task',
      draft: expect.objectContaining({ browserComments: [comment] }),
    }),
    expect.anything(),
  );

  await expect(invokeChannel(COMPOSER_DRAFT_GET_CHANNEL, 'task')).resolves.toMatchObject({
    draft: { text: 'saved draft', browserComments: [comment] },
  });
  await expect(invokeChannel(COMPOSER_DRAFT_GET_CHANNEL, 'comments-only')).resolves.toMatchObject({
    draft: { text: '', browserComments: [comment] },
  });

  const remoteGetTask = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'phone-1', channel: COMPOSER_DRAFT_GET_CHANNEL },
    () => invokeChannel(COMPOSER_DRAFT_GET_CHANNEL, 'task'),
  );
  expect(remoteGetTask).toMatchObject({ draft: { sessionKey: 'task', text: 'saved draft' } });
  expect(JSON.stringify(remoteGetTask)).not.toContain('browserComments');
  expect(JSON.stringify(remoteGetTask)).not.toContain('local-only annotation');

  const remoteGetOnly = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'phone-1', channel: COMPOSER_DRAFT_GET_CHANNEL },
    () => invokeChannel(COMPOSER_DRAFT_GET_CHANNEL, 'comments-only'),
  );
  expect(remoteGetOnly).toMatchObject({ sessionKey: 'comments-only', draft: null });
  expect(JSON.stringify(remoteGetOnly)).not.toContain('browserComments');

  const remoteList = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'phone-1', channel: COMPOSER_DRAFT_LIST_CHANNEL },
    () => invokeChannel(COMPOSER_DRAFT_LIST_CHANNEL),
  );
  expect((remoteList as { drafts: Array<{ sessionKey: string }> }).drafts.map((d) => d.sessionKey)).toEqual(['task']);
  expect(JSON.stringify(remoteList)).not.toContain('browserComments');

  const remoteMutate = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'phone-1', channel: COMPOSER_DRAFT_MUTATE_CHANNEL },
    () => invoke({ op: 'setText', sessionKey: 'task', text: 'edited from phone', updatedAt: Date.now() + 10 }),
  );
  expect(remoteMutate).toMatchObject({ applied: true, draft: { text: 'edited from phone' } });
  expect(JSON.stringify(remoteMutate)).not.toContain('browserComments');

  const remoteRejected = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'phone-2', channel: COMPOSER_DRAFT_MUTATE_CHANNEL },
    () => invoke({ op: 'setText', sessionKey: 'task', text: 'stale', baseRevision: 0, updatedAt: 1 }),
  );
  expect(remoteRejected).toMatchObject({ applied: false, draft: { text: 'edited from phone' } });
  expect(JSON.stringify(remoteRejected)).not.toContain('browserComments');

  const remoteClear = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'phone-1', channel: COMPOSER_DRAFT_MUTATE_CHANNEL },
    () => invoke({ op: 'clear', sessionKey: 'task', reason: 'sent', updatedAt: Date.now() + 20 }),
  );
  expect(remoteClear).toMatchObject({ applied: true, draft: null });
  expect(JSON.stringify(remoteClear)).not.toContain('browserComments');
  await expect(invokeChannel(COMPOSER_DRAFT_GET_CHANNEL, 'task')).resolves.toMatchObject({
    draft: { text: '', browserComments: [comment] },
  });
});

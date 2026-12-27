import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_LIST_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  buildAttachmentOssRef,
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

import { ingestChatImageBuffer } from '../../cindy-media/chatAttachments.js';
import { getDbClient } from '../../localDb/client/current.js';
import { materializeRemoteAttachment, parseRemoteAttachmentRef } from '../../device-link/remoteAttachment.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { draftImageKey } from '../../maker-host/composerDraftsCore.js';
import { readDownloadedDraftImages } from '../draftImageOrigins.js';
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

it('remembers phone images it downloaded for a draft, also after the draft was sent and the app restarted', async () => {
  const mediaUrl = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
  vi.mocked(getDbClient).mockReturnValue({ drizzle: {} } as never);
  vi.mocked(parseRemoteAttachmentRef).mockReturnValue({ ossKey: 'draft/a.png', mimeType: 'image/png', originalName: 'a.png' } as never);
  vi.mocked(materializeRemoteAttachment).mockImplementation(async (_ref, file) => { await fs.writeFile(file, 'image'); });
  vi.mocked(ingestChatImageBuffer).mockResolvedValue({ url: mediaUrl, filename: 'a.png' } as never);
  const attachment = { name: 'a.png', mimeType: 'image/png', size: 5, ext: '.png', category: 'image' };
  const known = () => ['phone', 'desktop'].map(id => readDownloadedDraftImages().has(draftImageKey(id, mediaUrl)));
  const ref = buildAttachmentOssRef({ ossKey: 'draft/a.png', mimeType: 'image/png', originalName: 'a.png' });
  await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone-device', channel: COMPOSER_DRAFT_MUTATE_CHANNEL }, () => invoke({
    op: 'addAttachment', sessionKey: 'task', updatedAt: Date.now() + 1, attachment: { ...attachment, id: 'phone', remoteRef: ref },
  }));
  await invoke({
    op: 'addAttachment', sessionKey: 'task', updatedAt: Date.now() + 2, attachment: { ...attachment, id: 'desktop', mediaUrl },
  }, fixture.owner);
  expect(known()).toEqual([true, false]);

  await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone-device', channel: COMPOSER_DRAFT_MUTATE_CHANNEL }, () => invoke({
    op: 'clear', sessionKey: 'task', updatedAt: Date.now() + 3, reason: 'sent',
  }));
  resetDesktopComposerDraftCaches();
  await expect(invokeChannel(COMPOSER_DRAFT_GET_CHANNEL, 'task')).resolves.toMatchObject({ draft: null });
  expect(known()).toEqual([true, false]);

  fixture.owner = { dataOwnerId: 'other', ownerGeneration: 3 };
  await fs.mkdir(path.join(fixture.root, 'other'));
  expect(known()).toEqual([false, false]);
});

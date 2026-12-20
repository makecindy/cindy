import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildPeerAttachmentRef } from '@cindy/device-link';
import { buildAttachmentOssRef } from '../../shared/attachmentOssRef.js';

const fixture = vi.hoisted(() => ({ root: '', settingsRoot: '', current: true, ownerId: 'owner-a', account: { userId: 'account-a' }, controlVersion: 0, deviceVersion: 0, revoked: [] as string[], warn: vi.fn(), download: vi.fn(), remove: vi.fn() }));
vi.mock('../appSessionState', () => ({
  ownerScopedUserDataPath: () => fixture.root,
  getActiveAppSession: () => ({ dataOwnerId: fixture.ownerId }),
  isAppSessionBoundaryPending: () => !fixture.current,
}));
vi.mock('../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => fixture.account }));
vi.mock('../device-link/settings-store.desktop.js', async () => {
  const { createDeviceLinkSettingsStore } = await import('../device-link/settings-store.js');
  return createDeviceLinkSettingsStore({
    getUserDataDir: () => fixture.settingsRoot,
    withAvailabilityPolicyMutation: async (_provider, work) => work(),
    preserveUnreadable: false,
  });
});
vi.mock('../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: () => ({}),
  isDataOwnerBroadcastScopeCurrent: () => fixture.current,
}));
vi.mock('../device-link/subscriptions.js', () => ({}));
vi.mock('../device-link/mediaTransfer.desktop', () => ({
  downloadToFile: fixture.download, removeRemote: fixture.remove,
}));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: fixture.warn, error: vi.fn() }),
}));

import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { handlePeerAttachment, copyPeerAttachment, captureQueuedPeerAttachment, captureQueuedPeerIdentity, isQueuedPeerIdentityCurrent } from '../device-link/peerAttachmentStore';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../device-link/invoke-context';
import { isRemoteAttachmentRef, parseRemoteAttachmentRef, materializeRemoteAttachment } from '../device-link/remoteAttachment';
import { createAttachmentNormalizer } from '../maker-ipc/normalizeAttachments';
import { createImageCacheStore } from '../imageCacheStore';
import {
  QUEUED_PEER_ATTACHMENT_GRANTS, bindQueuedPeerAttachmentGrants, readQueuedPeerAttachmentGrants,
  setQueuedPeerAttachmentGrants, combineQueuedPeerAttachmentGrants, readPersistedQueuedPeerAttachmentGrants,
} from '../maker-ipc/queuedPeerAttachmentAuthorization';
import type { QueuedPeerAttachmentGrant } from '../maker-ipc/queuedPeerAttachmentAuthorization';

const bytes = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
const metadata = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), mimeType: 'video/mp4', originalName: 'synthetic.mp4' };
const peer = 'synthetic-phone-a';
const other = 'synthetic-phone-b';
const asPeer = <T>(device: string, run: () => T) => runDeviceLinkInvokeContext({ controllerDeviceId: device, channel: 'maker:input:enqueue', controllerPlatform: 'ios' }, run);
let root: string;
let normalizer: ReturnType<typeof createAttachmentNormalizer>;
let ref: string;
let afterPeerCopy: (() => Promise<void>) | undefined;
let afterCacheCopy: (() => Promise<void>) | undefined;
const identity = () => ({ ownerId: fixture.ownerId, accountId: fixture.account.userId,
  deviceId: peer, controlVersion: fixture.controlVersion, deviceVersion: fixture.deviceVersion });

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'fb0994-'));
  fixture.root = path.join(root, 'peer-inbox');
  fixture.settingsRoot = root;
  afterPeerCopy = undefined;
  afterCacheCopy = undefined;
  fixture.current = true;
  fixture.ownerId = 'owner-a';
  fixture.account = { userId: 'account-a' };
  fixture.controlVersion = 0;
  fixture.deviceVersion = 0;
  fixture.revoked = [];
  await writePolicy();
  fixture.warn.mockClear();
  fixture.download.mockReset().mockImplementation(async (_key, destination) => fs.writeFile(destination, bytes));
  fixture.remove.mockReset().mockResolvedValue(undefined);
  const cache = createImageCacheStore(() => root);
  normalizer = createAttachmentNormalizer({
    getTempDir: () => root,
    getTaskLocation: async () => 'local',
    imageCacheStore: {
      ...cache,
      async copyFromPath(...args) {
        const result = await cache.copyFromPath(...args);
        await afterCacheCopy?.();
        return result;
      },
    },
    cindyMediaBlobStore: { resolveSafe: vi.fn(), mimeForExt: vi.fn(), supportedMime: vi.fn() },
    cindyMediaLedger: { removeRefById: vi.fn() },
    ingestMedia: vi.fn(),
    isRemoteAttachmentRef, parseRemoteAttachmentRef, materializeRemoteAttachment, removeRemote: fixture.remove,
    captureQueuedPeerAttachment: (ref, grant) => {
      const capture = captureQueuedPeerAttachment(ref, grant);
      return {
        ...capture,
        async copy(destination) {
          await capture.copy(destination);
          await afterPeerCopy?.();
        },
      };
    },
  });
  const { ticket } = await handlePeerAttachment(peer, { op: 'begin', ...metadata }) as { ticket: string };
  await handlePeerAttachment(peer, { op: 'write', ticket, offset: 0, data: bytes.toString('base64') });
  await handlePeerAttachment(peer, { op: 'finish', ticket });
  ref = buildPeerAttachmentRef({ ...metadata, ticket });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function input(source: string) {
  return {
    clientId: 'q-1', text: 'video', durableDelivery: true,
    files: [{ type: 'file', path: source, mimeType: metadata.mimeType }],
    persistedContent: JSON.stringify({ text: 'video', files: [{ path: source, mimeType: metadata.mimeType }] }),
  };
}

async function enqueue(source: string) {
  const item = input(source);
  const result = await asPeer(peer, () => normalizer.materializeQueuedOssAttachmentsDeferred('fixture-session', item, { deferRemoteOssMaterialization: true }));
  bindQueuedPeerAttachmentGrants(result.item as object, asPeer(peer, captureQueuedPeerIdentity));
  return result;
}

async function dispatch(item: ReturnType<typeof input>, grants?: readonly QueuedPeerAttachmentGrant[]) {
  return normalizer.materializeDirectSendOssAttachments('fixture-session',
    { type: 'user', content: item.files },
    { persistUserMessage: { content: item.persistedContent },
      ...(grants !== undefined ? { [QUEUED_PEER_ATTACHMENT_GRANTS]: grants } : {}) });
}

function settingsPath() {
  return path.join(root, 'device-link-settings.json');
}

async function writePolicy(overrides: Record<string, unknown> = {}) {
  await fs.writeFile(settingsPath(), JSON.stringify({
    remoteControlEnabled: true,
    revokedControllers: fixture.revoked,
    remoteControlRevocationVersion: fixture.controlVersion,
    controllerRevocationVersions: { [peer]: fixture.deviceVersion },
    ...overrides,
  }));
}

async function filesOnDisk(): Promise<string[]> {
  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  return entries.filter(entry => entry.isFile() && entry.name !== '.cindy-owner.json').map(entry => path.join(entry.parentPath, entry.name)).sort();
}

function restore(item: ReturnType<typeof input>) {
  const grants = readPersistedQueuedPeerAttachmentGrants(JSON.parse(JSON.stringify(readQueuedPeerAttachmentGrants(item))));
  const restored = JSON.parse(JSON.stringify(item)) as typeof item;
  setQueuedPeerAttachmentGrants(restored, grants);
  return { restored, grants };
}

async function assertDelivered(result: Awaited<ReturnType<typeof dispatch>>) {
  const message = result.message as { content: { path: string }[] };
  expect(await fs.readFile(message.content[0].path)).toEqual(bytes);
  expect(message.content[0].path).not.toBe(ref);
}

describe('queued peer attachment delivery', () => {
  it('delivers a completed direct peer attachment after a durable enqueue outside the request', async () => {
    const queued = await enqueue(ref);
    expect((queued.item as ReturnType<typeof input>).files[0].path).toBe(ref);
    expect(getDeviceLinkInvokeContext()).toBeNull();
    try {
      await assertDelivered(await dispatch(queued.item as ReturnType<typeof input>, readQueuedPeerAttachmentGrants(queued.item as object)));
    } catch (error) {
      expect(fixture.warn).toHaveBeenCalledWith('materialize queued oss attachment failed', { error: 'Error: FILE_PEER_DENIED' });
      throw error;
    }
  });

  it('restores a concrete grant after restart and refuses changed account, revoked authority and cross-device grants', async () => {
    const item = (await enqueue(ref)).item as ReturnType<typeof input>;
    const grants = readPersistedQueuedPeerAttachmentGrants(JSON.parse(JSON.stringify(readQueuedPeerAttachmentGrants(item))));
    const restored = JSON.parse(JSON.stringify(item)) as typeof item;
    setQueuedPeerAttachmentGrants(restored, grants);
    fixture.account = { userId: 'account-a' };
    await assertDelivered(await dispatch(restored, grants));
    await expect(dispatch(restored, [])).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    await expect(dispatch(restored, [{ ...grants[0], deviceId: other }])).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    fixture.account = { userId: 'account-b' };
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    fixture.account = { userId: 'account-a' };
    fixture.revoked = [peer];
    await writePolicy();
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    fixture.revoked = [];
    fixture.deviceVersion += 1;
    await writePolicy();
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
  });

  it.each([
    { revokedControllers: 'corrupt' },
    { revokedControllers: [42] },
    { controllerRevocationVersions: 'corrupt' },
    { controllerRevocationVersions: { [peer]: 'corrupt' } },
    { controllerRevocationVersions: { [peer]: -1 } },
    { controllerRevocationVersions: { [other]: -1 } },
    { controllerRevocationVersions: { [peer]: 1.5 } },
    { remoteControlRevocationVersion: 'corrupt' },
    { remoteControlRevocationVersion: -1 },
    { controllerRevocationFloor: 'corrupt' },
    { controllerRevocationFloor: -1 },
    { controllerRevocationSeq: 'corrupt' },
    { controllerRevocationSeq: Number.MAX_SAFE_INTEGER + 1 },
    { revokedControllers: 'corrupt', controllerRevocationVersions: 'corrupt', remoteControlRevocationVersion: 'corrupt' },
  ])('rejects corrupt persisted revocation fields after restore: %j', async (corruption) => {
    const { restored, grants } = restore((await enqueue(ref)).item as ReturnType<typeof input>);
    expect(grants[0]).toMatchObject({ controlVersion: 0, deviceVersion: 0 });
    await writePolicy(corruption);
    expect(readDeviceLinkSettings(true).remoteControlEnabled).toBe(true);
    expect(asPeer(peer, captureQueuedPeerIdentity)).toBeUndefined();
    expect(asPeer(peer, () => isQueuedPeerIdentityCurrent(grants[0]))).toBe(false);
    const before = await filesOnDisk();
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(await filesOnDisk()).toEqual(before);
  });

  it('rejects malformed and missing settings and allows a valid legacy zero-version policy', async () => {
    const { restored, grants } = restore((await enqueue(ref)).item as ReturnType<typeof input>);
    await fs.writeFile(settingsPath(), '{');
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(await fs.readFile(settingsPath(), 'utf8')).toBe('{');
    await fs.rm(settingsPath());
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(asPeer(peer, captureQueuedPeerIdentity)).toBeUndefined();
    await fs.mkdir(settingsPath());
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(asPeer(peer, captureQueuedPeerIdentity)).toBeUndefined();
    await fs.rmdir(settingsPath());
    await fs.writeFile(settingsPath(), JSON.stringify({ remoteControlEnabled: true }));
    expect(asPeer(peer, captureQueuedPeerIdentity)).toEqual(identity());
    await assertDelivered(await dispatch(restored, grants));
  });

  it('rejects a restored zero-version grant below a valid revocation floor', async () => {
    const { restored, grants } = restore((await enqueue(ref)).item as ReturnType<typeof input>);
    await writePolicy({ controllerRevocationFloor: 2, controllerRevocationSeq: 2, controllerRevocationVersions: {} });
    const before = await filesOnDisk();
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(await filesOnDisk()).toEqual(before);
  });

  it('rechecks the raw policy before copying and before dispatch and releases the copied file on refusal', async () => {
    const { restored, grants } = restore((await enqueue(ref)).item as ReturnType<typeof input>);
    const capture = captureQueuedPeerAttachment(parseRemoteAttachmentRef(ref)!.peer!, grants[0]);
    const destination = path.join(root, 'denied.mp4');
    await writePolicy({ revokedControllers: 'corrupt' });
    await expect(capture.copy(destination)).rejects.toThrow('FILE_PEER_DENIED');
    await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' });
    await writePolicy();
    const before = await filesOnDisk();
    const delivered = await dispatch(restored, grants);
    await assertDelivered(delivered);
    await writePolicy({ controllerRevocationVersions: 'corrupt' });
    expect(() => delivered.assertQueuedAttachmentsCurrent?.()).toThrow();
    await delivered.cleanupBeforeAcceptance?.();
    expect(await filesOnDisk()).toEqual(before);
  });

  it.each(['after peer copy', 'after cache copy'] as const)('rejects a policy change %s without leaving attachment bytes', async (stage) => {
    const { restored, grants } = restore((await enqueue(ref)).item as ReturnType<typeof input>);
    const corrupt = () => writePolicy({ controllerRevocationFloor: 'corrupt' });
    if (stage === 'after peer copy') afterPeerCopy = corrupt;
    else afterCacheCopy = corrupt;
    const before = await filesOnDisk();
    await expect(dispatch(restored, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(await filesOnDisk()).toEqual(before);
    await writePolicy();
    afterPeerCopy = undefined;
    afterCacheCopy = undefined;
    await assertDelivered(await dispatch(restored, grants));
  });

  it('keeps grants scoped to retained references through edits and rejects a merged untrusted duplicate', async () => {
    const item = (await enqueue(ref)).item as ReturnType<typeof input>;
    const edited = { ...item, text: 'edited' };
    bindQueuedPeerAttachmentGrants(edited, { ...identity(), deviceId: other }, item);
    const retained = readQueuedPeerAttachmentGrants(edited);
    expect(retained).toEqual(readQueuedPeerAttachmentGrants(item));
    await assertDelivered(await dispatch(edited, retained));
    const removed = input('local-file');
    bindQueuedPeerAttachmentGrants(removed, undefined, edited);
    expect(readQueuedPeerAttachmentGrants(removed)).toEqual([]);
    const replaced = input(ref);
    bindQueuedPeerAttachmentGrants(replaced, { ...identity(), deviceId: other }, removed);
    await expect(dispatch(replaced, readQueuedPeerAttachmentGrants(replaced))).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    const combined = combineQueuedPeerAttachmentGrants([edited, input(ref)]);
    expect(combined).toEqual([]);
    await expect(dispatch(edited, combined)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
  });

  it('keeps a failed copy retryable and rechecks the account while copying', async () => {
    const item = (await enqueue(ref)).item as ReturnType<typeof input>;
    const grants = readQueuedPeerAttachmentGrants(item);
    const ticket = parseRemoteAttachmentRef(ref)!.peer!.ticket;
    const staged = path.join(fixture.root, ticket);
    await fs.rename(staged, staged + '.fixture');
    await expect(dispatch(item, grants)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    await fs.rename(staged + '.fixture', staged);
    const delivered = await dispatch(item, grants);
    await assertDelivered(delivered);
    expect(delivered.assertQueuedAttachmentsCurrent).toBeTypeOf('function');
    const capture = captureQueuedPeerAttachment(parseRemoteAttachmentRef(ref)!.peer!, grants[0]);
    fixture.account = { userId: 'account-b' };
    expect(() => delivered.assertQueuedAttachmentsCurrent?.()).toThrow();
    await expect(capture.copy(path.join(root, 'wrong-account.mp4'))).rejects.toThrow('FILE_PEER_DENIED');
  });

  it('idle direct send in the authenticated original request materializes actual bytes', async () => {
    await assertDelivered(await asPeer(peer, () => dispatch(input(ref))));
    expect(fixture.download).not.toHaveBeenCalled();
  });

  it('busy dequeue fails without context even with claimed source and succeeds under the original context', async () => {
    const queued = await enqueue(ref);
    const item = { ...(queued.item as ReturnType<typeof input>), sourceDevice: { deviceId: peer, platform: 'mobile' } };
    await expect(dispatch(item)).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(fixture.warn).toHaveBeenCalledWith('materialize queued oss attachment failed', { error: 'Error: FILE_PEER_DENIED' });
    await assertDelivered(await asPeer(peer, () => dispatch(item)));
  });

  it('a different authenticated device cannot access the same completed ticket, despite a claimed origin', async () => {
    const metadataRef = parseRemoteAttachmentRef(ref)!.peer!;
    await expect(asPeer(other, () => copyPeerAttachment(metadataRef, path.join(root, 'forbidden.mp4')))).rejects.toThrow('FILE_PEER_DENIED');
    const item = { ...input(ref), sourceDevice: { deviceId: peer, platform: 'mobile' } };
    await expect(asPeer(other, () => dispatch(item))).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' });
    expect(fixture.warn).toHaveBeenCalledWith('materialize queued oss attachment failed', { error: 'Error: FILE_PEER_DENIED' });
  });

  it('OSS transport still works with no request context and a subsequent text-only send needs no transfer', async () => {
    const oss = buildAttachmentOssRef({ ossKey: 'synthetic/test.mp4', ...metadata });
    const queued = await enqueue(oss);
    expect((queued.item as ReturnType<typeof input>).files[0].path).toBe(oss);
    expect(fixture.download).not.toHaveBeenCalled();
    expect(getDeviceLinkInvokeContext()).toBeNull();
    await assertDelivered(await dispatch(queued.item as ReturnType<typeof input>));
    expect(fixture.download).toHaveBeenCalledTimes(1);
    const result = await normalizer.materializeDirectSendOssAttachments('fixture-session', { type: 'user', content: 'later text' }, {});
    expect(result.message).toEqual({ type: 'user', content: 'later text' });
    expect(fixture.download).toHaveBeenCalledTimes(1);
  });
});

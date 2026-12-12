import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { COMPOSER_DRAFT_MUTATE_CHANNEL } from '@cindy/device-link';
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
import { registerComposerDraftIpc, resetDesktopComposerDraftCaches } from '../composerDraftSync.js';

const event = { sender: {} };
const mutation = { op: 'setText', sessionKey: 'task', text: 'updated draft' };
const broadcastToAllWindows = vi.fn();

function invoke(mutation: unknown, stamp?: unknown): Promise<unknown> {
  const registration = fixture.handle.mock.calls.find(([channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL);
  if (!registration) throw new Error('Draft mutation handler missing');
  return Promise.resolve().then(() => registration[1](event, mutation, stamp));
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

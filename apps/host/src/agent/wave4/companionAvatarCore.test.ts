import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BOT_AVATAR_MAX_BYTES } from '../../../../desktop/src/shared/botAvatarValue.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createMediaIngest } from '../../../../desktop/src/main/cindy-media/ingestCore.js';
import { createMediaRefCompensationJournal } from '../../../../desktop/src/main/cindy-media/refCompensationJournal.js';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { getSharp } from '../../../../desktop/src/main/utils/lazySharp.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../../desktop/src/main/profile/profileRegistryModel.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import {
  createCompanionAvatarCore,
  createHostRemoteAvatarTransport,
  type CompanionAvatarCallScope,
} from './companionAvatarCore.js';

async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  return getSharp()({
    create: { width: 4, height: 4, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer();
}

async function createAvatarFixture(context: TestContext, mode: 'cloud' | 'local' = 'cloud') {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-avatar-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  await mkdir(profile, { recursive: true });
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  });
  const ownerId = mode === 'cloud' ? 'avatar-owner-1' : LOCAL_PROFILE_DATA_OWNER_ID;
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId, mode });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });

  const blobStore = createBlobStore({ getUserDataDir: () => profile });
  const journal = createMediaRefCompensationJournal({
    getUserDataDir: () => profile,
    activeOwnerScopeKey() {
      const snap = getCurrentDbClientSnapshot();
      if (!snap) throw new Error('DbClient not ready');
      return `${snap.userId}:${snap.clientEpoch}`;
    },
    getActiveAppSession: () => ({ dataOwnerId: getCurrentDbClientSnapshot()?.userId ?? null }),
    isAppSessionBoundaryPending: () => getCurrentDbClientSnapshot() === null,
  });
  const ingest = createMediaIngest({ blobStore, withMediaRefCompensation: journal.withMediaRefCompensation });

  const state = {
    held: false,
    holdGeneration: 0,
    ownerAlive: true,
    peerCloseEpoch: 0,
    publicFetches: 0,
    remoteInvokes: 0,
    removedKeys: [] as string[],
    publicResponder: null as ((url: string) => Promise<Response>) | null,
    remoteResponder: null as ((peer: string, url: string) => Promise<{ ok: boolean; result?: unknown; error?: { code?: string } }>) | null,
    ossPayloads: new Map<string, Buffer>(),
  };

  const transport = createHostRemoteAvatarTransport({
    async invokeRemoteWorker(peer, _channel, args, check) {
      check?.();
      state.remoteInvokes++;
      const url = (args[0] as { url: string }).url;
      if (state.remoteResponder) return state.remoteResponder(peer, url);
      return { ok: false, error: { code: 'NOT_FOUND' } };
    },
    getRemoteLinkCloseEpoch: () => state.peerCloseEpoch,
    async downloadToBuffer(ossKey) {
      const bytes = state.ossPayloads.get(ossKey);
      if (!bytes) throw new Error('MISSING_OSS_OBJECT');
      return { bytes, contentType: 'image/png' };
    },
    async removeRemote(ossKey) {
      state.removedKeys.push(ossKey);
    },
  });

  const core = createCompanionAvatarCore({
    profileDir: profile,
    blobStore,
    ingestMedia: ingest.ingestMedia,
    async guardedFetch({ url }) {
      state.publicFetches++;
      const response = state.publicResponder
        ? await state.publicResponder(url)
        : new Response(null, { status: 404 });
      return {
        response,
        finalUrl: url,
        async release() {},
      };
    },
    remoteTransport: () => transport,
  });

  function makeScope(document = 'doc-1'): CompanionAvatarCallScope {
    const controller = new AbortController();
    const hold = state.holdGeneration;
    const assertDeliveryCurrent = () => {
      controller.signal.throwIfAborted();
      if (!state.ownerAlive) throwIpcError('OWNER_CHANGED', 'Owner retired');
    };
    const assertWritable = () => {
      assertDeliveryCurrent();
      if (state.held || hold !== state.holdGeneration) {
        throwIpcError('PRECONDITION_FAILED', 'Profile write held');
      }
    };
    return {
      key: JSON.stringify([document, hold]),
      signal: controller.signal,
      assertDeliveryCurrent,
      assertWritable,
    };
  }

  return { root, profile, ownerId, blobStore, core, state, makeScope };
}

test('public avatar fetch persists to real disk+SQLite, read-only cache lookup works during hold, and hold blocks write without poisoning retry', async t => {
  const f = await createAvatarFixture(t, 'cloud');
  const png = await makePng(10, 200, 90);
  const avatarUrl = 'https://avatars.invalid/companion-a.png';
  f.state.publicResponder = async () => new Response(new Uint8Array(png), {
    status: 200,
    headers: { 'content-type': 'image/png', 'content-length': String(png.byteLength) },
  });

  f.state.held = true;
  f.state.holdGeneration++;
  const missHeld = await f.core.resolve({ avatar: avatarUrl, fetch: false }, f.makeScope());
  assert.equal(missHeld, null);
  assert.equal(f.state.publicFetches, 0);
  assert.equal(existsSync(path.join(f.profile, 'cindy-media', '.companion-avatar.lock')), false);

  await assert.rejects(
    f.core.resolve({ avatar: avatarUrl, fetch: true }, f.makeScope()),
    error => isIpcError(error) && error.code === 'PRECONDITION_FAILED',
  );
  assert.equal(f.state.publicFetches, 0);

  f.state.held = false;
  f.state.holdGeneration++;
  const fetched = await f.core.resolve({ avatar: avatarUrl, fetch: true }, f.makeScope());
  assert.ok(fetched && fetched.startsWith('cindy-media://blobs/') && fetched.endsWith('.png'));
  assert.equal(f.state.publicFetches, 1);

  f.state.held = true;
  f.state.holdGeneration++;
  const hitDuringHold = await f.core.resolve({ avatar: avatarUrl, fetch: false }, f.makeScope());
  assert.equal(hitDuringHold, fetched);
  assert.equal(f.state.publicFetches, 1);
});

test('mid-flight hold before commit aborts disk/DB write and clean retry succeeds after hold releases', async t => {
  const f = await createAvatarFixture(t, 'cloud');
  const png = await makePng(200, 40, 40);
  const avatarUrl = 'https://avatars.invalid/mid-flight-hold.png';
  let firstAttempt = true;
  f.state.publicResponder = async () => {
    if (firstAttempt) {
      firstAttempt = false;
      f.state.held = true;
      f.state.holdGeneration++;
    }
    return new Response(new Uint8Array(png), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };

  await assert.rejects(
    f.core.resolve({ avatar: avatarUrl, fetch: true }, f.makeScope()),
    error => isIpcError(error) && error.code === 'PRECONDITION_FAILED',
  );
  const cachedAfterHold = await f.core.resolve({ avatar: avatarUrl, fetch: false }, f.makeScope());
  assert.equal(cachedAfterHold, null);

  f.state.held = false;
  f.state.holdGeneration++;
  const recovered = await f.core.resolve({ avatar: avatarUrl, fetch: true }, f.makeScope());
  assert.ok(recovered && recovered.startsWith('cindy-media://blobs/'));
});

test('remote device fetch supports inlineBase64 and ossKey with removeRemote cleanup, and rejects oversized or peer-revoked fetches', async t => {
  const f = await createAvatarFixture(t, 'cloud');
  const inlinePng = await makePng(80, 90, 210);
  const ossPng = await makePng(210, 180, 30);
  const hashA = createHash('sha256').update('remote-a').digest('hex');
  const hashB = createHash('sha256').update('remote-b').digest('hex');
  const hashBig = createHash('sha256').update('remote-big').digest('hex');
  const blobA = `cindy-media://blobs/${hashA}.png`;
  const blobB = `cindy-media://blobs/${hashB}.png`;
  const blobBig = `cindy-media://blobs/${hashBig}.png`;
  f.state.ossPayloads.set('oss/avatar-b', ossPng);

  f.state.remoteResponder = async (_peer, url) => {
    if (url === blobA) return { ok: true, result: { inlineBase64: inlinePng.toString('base64'), mimeType: 'image/png', size: inlinePng.byteLength } };
    if (url === blobB) return { ok: true, result: { ossKey: 'oss/avatar-b', mimeType: 'image/png', size: ossPng.byteLength } };
    if (url === blobBig) return { ok: true, result: { ossKey: 'oss/avatar-big', mimeType: 'image/png', size: BOT_AVATAR_MAX_BYTES + 1 } };
    return { ok: false, error: { code: 'NOT_FOUND' } };
  };

  const resolvedA = await f.core.resolve({ avatar: blobA, deviceId: 'peer-1', fetch: true }, f.makeScope());
  assert.ok(resolvedA && resolvedA.startsWith('cindy-media://blobs/'));

  const resolvedB = await f.core.resolve({ avatar: blobB, deviceId: 'peer-1', fetch: true }, f.makeScope());
  assert.ok(resolvedB && resolvedB.startsWith('cindy-media://blobs/'));
  assert.ok(f.state.removedKeys.includes('oss/avatar-b'));

  const rejectedBig = await f.core.resolve({ avatar: blobBig, deviceId: 'peer-1', fetch: true }, f.makeScope());
  assert.equal(rejectedBig, null);
  assert.ok(f.state.removedKeys.includes('oss/avatar-big'));

  const hashEpoch = createHash('sha256').update('remote-epoch').digest('hex');
  f.state.remoteResponder = async () => {
    f.state.peerCloseEpoch++;
    return { ok: true, result: { inlineBase64: inlinePng.toString('base64'), mimeType: 'image/png' } };
  };
  await assert.rejects(
    f.core.resolve({ avatar: `cindy-media://blobs/${hashEpoch}.png`, deviceId: 'peer-1', fetch: true }, f.makeScope()),
    /AVATAR_DEVICE_CHANGED/,
  );
});

test('works in local mode, rejects symlink escape outside profile, and serializes concurrent writes across cross-process lock', async t => {
  const f = await createAvatarFixture(t, 'local');
  const png = await makePng(60, 140, 200);
  const avatarUrl = 'https://avatars.invalid/local-mode.png';
  f.state.publicResponder = async () => new Response(new Uint8Array(png), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  });

  const localResolved = await f.core.resolve({ avatar: avatarUrl, fetch: true }, f.makeScope());
  assert.ok(localResolved && localResolved.startsWith('cindy-media://blobs/'));

  const outsideFile = path.join(f.root, 'outside.png');
  await writeFile(outsideFile, png);
  const escapedHash = createHash('sha256').update('escaped-symlink').digest('hex');
  const blobDir = path.join(f.profile, 'cindy-media', 'blobs', escapedHash.slice(0, 2));
  await mkdir(blobDir, { recursive: true });
  await symlink(outsideFile, path.join(blobDir, `${escapedHash}.png`));
  const escapedUrl = `cindy-media://blobs/${escapedHash}.png`;
  const escapedLookup = await f.core.resolve({ avatar: escapedUrl, deviceId: 'peer-1', fetch: false }, f.makeScope());
  assert.equal(escapedLookup, null);

  const lockFile = path.join(f.profile, 'cindy-media', '.companion-avatar.lock');
  const png2 = await makePng(12, 34, 56);
  const contendedUrl = `https://avatars.invalid/contended-${randomUUID()}.png`;
  const fetchReturned = Promise.withResolvers<void>();
  f.state.publicResponder = async () => {
    fetchReturned.resolve();
    return new Response(new Uint8Array(png2), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };
  let releaseExternal!: () => void;
  const externalAcquired = Promise.withResolvers<void>();
  const externalLock = withCrossProcessLock(lockFile, { label: 'external-holder', waitMs: 5_000 }, async status => {
    assert.equal(status.held, true);
    externalAcquired.resolve();
    await new Promise<void>(resolve => { releaseExternal = resolve; });
  });
  await externalAcquired.promise;
  let completedWhileLocked = false;
  const pendingWrite = f.core.resolve({ avatar: contendedUrl, fetch: true }, f.makeScope()).then(result => {
    completedWhileLocked = true;
    return result;
  });
  await fetchReturned.promise;
  const busyProbe = await withCrossProcessLock(lockFile, { label: 'busy-probe', waitMs: 0 }, async status => status.held);
  assert.equal(busyProbe, false);
  assert.equal(completedWhileLocked, false);
  releaseExternal();
  await externalLock;
  const contendedResult = await pendingWrite;
  assert.ok(contendedResult && contendedResult.startsWith('cindy-media://blobs/'));
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
    assert.ok(slow && slow.first.some(ms => ms > 0), 'expected positive slow-fs business delay');
    t.diagnostic(`slow-fs avatar seed=${slow.seed} ops=${slow.first.length} max=${Math.max(...slow.first)}ms`);
  }
});

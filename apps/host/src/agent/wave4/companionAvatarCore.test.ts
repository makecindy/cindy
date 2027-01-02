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
import { createMediaTransfer, type MediaTransferPorts } from '../../../../desktop/src/main/device-link/mediaTransfer.js';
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
  isOwnedTemporaryAvatarOssKey,
  type CompanionAvatarCallScope,
} from './companionAvatarCore.js';

async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  return getSharp()({
    create: { width: 4, height: 4, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer();
}

function makeBlobUrl(seed: string): string {
  return `cindy-media://blobs/${createHash('sha256').update(seed).digest('hex')}.png`;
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
    transportEnabled: true,
    publicFetches: 0,
    remoteInvokes: 0,
    lastInvokeArgs: null as unknown[] | null,
    streamOpens: 0,
    removedKeys: [] as string[],
    publicResponder: null as ((url: string) => Promise<Response>) | null,
    remoteResponder: null as ((peer: string, url: string) => Promise<{ ok: boolean; result?: unknown; error?: { code?: string } }>) | null,
    streamResponder: null as ((ossKey: string, check: () => void, signal?: AbortSignal) => Promise<Response>) | null,
    removeHook: null as ((ossKey: string, check: () => void) => Promise<void> | void) | null,
    ossPayloads: new Map<string, Buffer>(),
  };

  const transport = createHostRemoteAvatarTransport({
    async invokeRemoteWorker(peer, _channel, args, check) {
      check?.();
      state.remoteInvokes++;
      state.lastInvokeArgs = args;
      const url = (args[0] as { url: string }).url;
      if (state.remoteResponder) return state.remoteResponder(peer, url);
      return { ok: false, error: { code: 'NOT_FOUND' } };
    },
    getRemoteLinkCloseEpoch: () => state.peerCloseEpoch,
    async openMediaStream(ossKey, check, signal) {
      check();
      state.streamOpens++;
      if (state.streamResponder) return state.streamResponder(ossKey, check, signal);
      const bytes = state.ossPayloads.get(ossKey);
      if (!bytes) throw new Error('MISSING_OSS_OBJECT');
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(bytes.byteLength) },
      });
    },
    async removeRemote(ossKey, check) {
      check();
      await state.removeHook?.(ossKey, check);
      check();
      state.removedKeys.push(ossKey);
    },
  });

  const core = createCompanionAvatarCore({
    profileDir: profile,
    blobStore,
    ingestMedia: ingest.ingestMedia,
    async outboundFetch(url, _init, beforeDispatch) {
      beforeDispatch();
      state.publicFetches++;
      const response = state.publicResponder
        ? await state.publicResponder(url)
        : new Response(null, { status: 404 });
      return { response, async release() {} };
    },
    remoteTransport: () => (state.transportEnabled ? transport : null),
  });

  function makeScope(document = 'doc-1', controller = new AbortController()): CompanionAvatarCallScope & { abort: () => void } {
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
      abort: () => controller.abort(),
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
  assert.equal(await f.core.resolve({ avatar: avatarUrl, fetch: false }, f.makeScope()), null);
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
  assert.equal(await f.core.resolve({ avatar: avatarUrl, fetch: false }, f.makeScope()), fetched);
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
    return new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } });
  };

  await assert.rejects(
    f.core.resolve({ avatar: avatarUrl, fetch: true }, f.makeScope()),
    error => isIpcError(error) && error.code === 'PRECONDITION_FAILED',
  );
  assert.equal(await f.core.resolve({ avatar: avatarUrl, fetch: false }, f.makeScope()), null);

  f.state.held = false;
  f.state.holdGeneration++;
  const recovered = await f.core.resolve({ avatar: avatarUrl, fetch: true }, f.makeScope());
  assert.ok(recovered && recovered.startsWith('cindy-media://blobs/'));
});

test('remote device fetch supports inlineBase64 and owned temporary ossKey, rejects foreign keys and missing capability without deleting', async t => {
  const f = await createAvatarFixture(t, 'cloud');
  const inlinePng = await makePng(80, 90, 210);
  const ossPng = await makePng(210, 180, 30);
  const blobInline = makeBlobUrl('remote-inline');
  const blobOss = makeBlobUrl('remote-oss');
  const blobBig = makeBlobUrl('remote-big');
  const ownKey = `cindy/device-link/${f.ownerId}/temp-avatar-b.png`;
  const bigKey = `cindy/device-link/${f.ownerId}/temp-avatar-big.png`;
  f.state.ossPayloads.set(ownKey, ossPng);

  assert.equal(isOwnedTemporaryAvatarOssKey(ownKey, f.ownerId), true);
  assert.equal(isOwnedTemporaryAvatarOssKey('cindy/device-link/other-owner/a.png', f.ownerId), false);
  assert.equal(isOwnedTemporaryAvatarOssKey('cindy/device-link/shared-task/t1/m1/a.png', f.ownerId), false);
  assert.equal(isOwnedTemporaryAvatarOssKey('avatars/permanent.png', f.ownerId), false);
  assert.equal(isOwnedTemporaryAvatarOssKey('agent-net-v3/slot/net/-/id/hash/image%2Fpng', f.ownerId), false);
  assert.equal(isOwnedTemporaryAvatarOssKey(`cindy/device-link/${f.ownerId}/../other.png`, f.ownerId), false);

  f.state.remoteResponder = async (_peer, url) => {
    if (url === blobInline) return { ok: true, result: { inlineBase64: inlinePng.toString('base64'), ossKey: 'avatars/do-not-delete.png', mimeType: 'image/png', size: inlinePng.byteLength } };
    if (url === blobOss) return { ok: true, result: { ossKey: ownKey, mimeType: 'image/png', size: ossPng.byteLength } };
    if (url === blobBig) return { ok: true, result: { ossKey: bigKey, mimeType: 'image/png', size: BOT_AVATAR_MAX_BYTES + 1 } };
    return { ok: false, error: { code: 'NOT_FOUND' } };
  };

  const resolvedInline = await f.core.resolve({ avatar: blobInline, deviceId: 'peer-1', fetch: true }, f.makeScope());
  assert.ok(resolvedInline && resolvedInline.startsWith('cindy-media://blobs/'));
  assert.deepEqual(f.state.lastInvokeArgs, [{ url: blobInline, skipCache: true }]);
  assert.deepEqual(f.state.removedKeys, []);

  const resolvedOss = await f.core.resolve({ avatar: blobOss, deviceId: 'peer-1', fetch: true }, f.makeScope());
  assert.ok(resolvedOss && resolvedOss.startsWith('cindy-media://blobs/'));
  assert.deepEqual(f.state.removedKeys, [ownKey]);

  const rejectedBig = await f.core.resolve({ avatar: blobBig, deviceId: 'peer-1', fetch: true }, f.makeScope());
  assert.equal(rejectedBig, null);
  assert.deepEqual(f.state.removedKeys, [ownKey, bigKey]);

  const foreignKeys = [
    'cindy/device-link/other-owner/victim.png',
    'cindy/device-link/shared-task/task-1/member-1/shared.png',
    'avatars/permanent.png',
    'agent-net-v3/00000000-0000-0000-0000-000000000001/net/-/00000000-0000-0000-0000-000000000002/' + 'a'.repeat(64) + '/image%2Fpng',
  ];
  const opensBefore = f.state.streamOpens;
  const removesBefore = f.state.removedKeys.length;
  for (const [index, foreignKey] of foreignKeys.entries()) {
    f.state.remoteResponder = async () => ({ ok: true, result: { ossKey: foreignKey, mimeType: 'image/png', size: 64 } });
    await assert.rejects(
      f.core.resolve({ avatar: makeBlobUrl(`foreign-${index}`), deviceId: 'peer-1', fetch: true }, f.makeScope()),
      error => isIpcError(error) && error.code === 'PERMISSION_DENIED',
    );
  }
  assert.equal(f.state.streamOpens, opensBefore);
  assert.equal(f.state.removedKeys.length, removesBefore);

  f.state.transportEnabled = false;
  await assert.rejects(
    f.core.resolve({ avatar: makeBlobUrl('no-transport'), deviceId: 'peer-1', fetch: true }, f.makeScope()),
    error => isIpcError(error) && error.code === 'PERMISSION_DENIED',
  );
  f.state.transportEnabled = true;
});

test('missing-size oversized remote stream cancels incrementally before reading remaining chunks', async t => {
  const f = await createAvatarFixture(t, 'cloud');
  const blobUrl = makeBlobUrl('oversize-stream');
  const ossKey = `cindy/device-link/${f.ownerId}/oversize-stream.png`;
  const chunkSize = Math.floor(BOT_AVATAR_MAX_BYTES / 2) + 64;
  let pulledChunks = 0;
  let cancelled = false;

  f.state.remoteResponder = async () => ({ ok: true, result: { ossKey, mimeType: 'image/png' } });
  f.state.streamResponder = async () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      pulledChunks++;
      if (pulledChunks > 5) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(chunkSize).fill(0x41));
    },
    cancel() {
      cancelled = true;
    },
  }), { status: 200, headers: { 'content-type': 'image/png' } });

  const resolved = await f.core.resolve({ avatar: blobUrl, deviceId: 'peer-1', fetch: true }, f.makeScope());
  assert.equal(resolved, null);
  assert.equal(cancelled, true);
  assert.ok(pulledChunks <= 3, `expected bounded early abort, pulled ${pulledChunks} chunks`);
  assert.deepEqual(f.state.removedKeys, [ossKey]);
});

test('revocation mid-download or before cleanup (account switch, hold, doc abort, peer close) blocks removeRemote and commit', async t => {
  const png = await makePng(140, 20, 180);
  const scenarios = ['account-switch', 'hold', 'doc-abort', 'peer-close', 'oversize-revoked-before-cleanup', 'post-download-before-cleanup'] as const;

  for (const scenario of scenarios) {
    const f = await createAvatarFixture(t, 'cloud');
    const blobUrl = makeBlobUrl(`revoke-${scenario}`);
    const ossKey = `cindy/device-link/${f.ownerId}/${scenario}.png`;
    const scope = f.makeScope(`doc-${scenario}`);

    if (scenario === 'oversize-revoked-before-cleanup') {
      f.state.remoteResponder = async () => {
        f.state.held = true;
        f.state.holdGeneration++;
        return { ok: true, result: { ossKey, mimeType: 'image/png', size: BOT_AVATAR_MAX_BYTES + 1 } };
      };
    } else {
      f.state.remoteResponder = async () => ({ ok: true, result: { ossKey, mimeType: 'image/png' } });
      let chunk = 0;
      f.state.streamResponder = async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          chunk++;
          if (chunk === 1) {
            controller.enqueue(new Uint8Array(png.subarray(0, 8)));
            if (scenario === 'account-switch') configureHostOwner({ userDataDir: f.profile, ownerId: 'other-account', mode: 'cloud' });
            else if (scenario === 'hold') { f.state.held = true; f.state.holdGeneration++; }
            else if (scenario === 'doc-abort') scope.abort();
            else if (scenario === 'peer-close') f.state.peerCloseEpoch++;
            return;
          }
          if (chunk === 2) {
            controller.enqueue(new Uint8Array(png.subarray(8)));
            controller.close();
          }
        },
      }), { status: 200, headers: { 'content-type': 'image/png' } });
      if (scenario === 'post-download-before-cleanup') {
        f.state.removeHook = () => {
          configureHostOwner({ userDataDir: f.profile, ownerId: 'switched-before-delete', mode: 'cloud' });
        };
      }
    }

    await assert.rejects(f.core.resolve({ avatar: blobUrl, deviceId: 'peer-1', fetch: true }, scope));
    assert.deepEqual(f.state.removedKeys, [], `removeRemote must not run on ${scenario}`);
    if (scenario === 'hold') {
      f.state.held = false;
      f.state.holdGeneration++;
      assert.equal(await f.core.resolve({ avatar: blobUrl, deviceId: 'peer-1', fetch: false }, f.makeScope()), null);
    }
  }
});

test('local mode rejects remote device fetch via real capability guard, allows public fetch, rejects symlink escape, and serializes cross-process lock', async t => {
  const f = await createAvatarFixture(t, 'local');
  const png = await makePng(60, 140, 200);
  const avatarUrl = 'https://avatars.invalid/local-mode.png';
  f.state.publicResponder = async () => new Response(new Uint8Array(png), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  });

  const deniedLocalBlob = makeBlobUrl('local-denied-remote');
  await assert.rejects(
    f.core.resolve({ avatar: deniedLocalBlob, deviceId: 'peer-1', fetch: true }, f.makeScope()),
    error => isIpcError(error) && error.code === 'PERMISSION_DENIED',
  );
  await assert.rejects(
    f.core.resolve({ avatar: deniedLocalBlob, deviceId: 'peer-1', fetch: true }, f.makeScope()),
    error => isIpcError(error) && error.code === 'PERMISSION_DENIED',
  );
  assert.equal(f.state.remoteInvokes, 0);

  let redirectHops = 0;
  f.state.publicResponder = async url => {
    redirectHops++;
    if (url === 'https://avatars.invalid/redirect-http.png') {
      return new Response(null, { status: 302, headers: { location: 'http://insecure.invalid/a.png' } });
    }
    if (url === 'https://avatars.invalid/redirect-hold.png') {
      f.state.held = true;
      f.state.holdGeneration++;
      return new Response(null, { status: 302, headers: { location: 'https://avatars.invalid/hop2.png' } });
    }
    return new Response(new Uint8Array(png), { status: 200, headers: { 'content-type': 'image/png' } });
  };
  await assert.rejects(
    f.core.resolve({ avatar: 'https://avatars.invalid/redirect-http.png', fetch: true }, f.makeScope()),
    error => isIpcError(error) && error.code === 'PERMISSION_DENIED',
  );
  assert.equal(redirectHops, 1);
  redirectHops = 0;
  await assert.rejects(
    f.core.resolve({ avatar: 'https://avatars.invalid/redirect-hold.png', fetch: true }, f.makeScope()),
    error => isIpcError(error) && error.code === 'PRECONDITION_FAILED',
  );
  assert.equal(redirectHops, 1);
  f.state.held = false;
  f.state.holdGeneration++;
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
  assert.equal(await f.core.resolve({ avatar: escapedUrl, deviceId: 'peer-1', fetch: false }, f.makeScope()), null);

  const lockFile = path.join(f.profile, 'cindy-media', '.companion-avatar.lock');
  const png2 = await makePng(12, 34, 56);
  const contendedUrl = `https://avatars.invalid/contended-${randomUUID()}.png`;
  const fetchReturned = Promise.withResolvers<void>();
  f.state.publicResponder = async () => {
    fetchReturned.resolve();
    return new Response(new Uint8Array(png2), { status: 200, headers: { 'content-type': 'image/png' } });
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

test('remote avatar download whose storage never answers ends, cleans up and can be opened again', async t => {
  const f = await createAvatarFixture(t, 'cloud');
  const png = await makePng(30, 60, 90);
  const ossKey = `cindy/device-link/${f.ownerId}/temp-avatar-stalled.png`;
  f.state.remoteResponder = async () => ({ ok: true, result: { ossKey, mimeType: 'image/png', size: png.byteLength } });
  const requested = Promise.withResolvers<void>();
  const transfer = createMediaTransfer({
    fetch: () => { requested.resolve(); return new Promise(() => {}); },
    deviceLinkApiFetch: async () => ({ getUrl: 'https://storage.invalid/avatar' }),
    requireAppCapability: () => {},
  } as unknown as MediaTransferPorts);
  f.state.streamResponder = (key, _check, signal) => transfer.openMediaStream(key, undefined, signal);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const request = { avatar: makeBlobUrl('remote-stalled'), deviceId: 'peer-1', fetch: true };
  const pending = f.core.resolve(request, f.makeScope('doc-1'));
  await requested.promise;
  t.mock.timers.tick(12_000);
  const outcome = await Promise.race([pending, new Promise(resolve => setImmediate(resolve, 'still waiting'))]);
  t.mock.timers.reset();
  assert.equal(outcome, null);
  assert.deepEqual(f.state.removedKeys, [ossKey]);

  f.state.streamResponder = null;
  f.state.ossPayloads.set(ossKey, png);
  const reopened = await f.core.resolve(request, f.makeScope('doc-2'));
  assert.ok(reopened && reopened.startsWith('cindy-media://blobs/'));
});

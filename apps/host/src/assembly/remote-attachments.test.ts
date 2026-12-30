import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import {
  buildAttachmentOssRef,
  buildLegacyAttachmentOssRef,
  buildPeerAttachmentRef,
} from '@cindy/device-link';
import { createBlobStore } from '../../../desktop/src/main/cindy-media/blobStore.js';
import { createMediaIngest } from '../../../desktop/src/main/cindy-media/ingestCore.js';
import { createMediaRefCompensationJournal } from '../../../desktop/src/main/cindy-media/refCompensationJournal.js';
import {
  runDeviceLinkInvokeContext,
  type DeviceLinkInvokeContext,
} from '../../../desktop/src/main/device-link/invoke-context.js';
import { MAX_MEDIA_BYTES } from '../../../desktop/src/main/device-link/mediaTransfer.js';
import { createImageCacheStore } from '../../../desktop/src/main/imageCacheStore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { flushMainLogSync, getCurrentMainLogPath, initLogger } from '../../../desktop/src/main/logger.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createInputQueue } from '../agent/input-queue.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostRemoteAttachmentAssembly } from './remote-attachments.js';
import { createHostAttachments } from '../attachments.js';
import { createHostServerApi } from '../server-api.js';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';

const logDir = mkdtempSync(path.join(os.tmpdir(), 'host-remote-attachments-logs-'));
initLogger({ logDir, level: 'warn', isPackaged: true, version: 'host-remote-attachments-test' });
after(() => rmSync(logDir, { recursive: true, force: true }));

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=',
  'base64',
);
const SAMPLE_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');
const SAMPLE_EXE = Buffer.from('MZ-synthetic-payload', 'utf8');

function sha256Of(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

async function flushEventLoop(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

interface RelayRouteAction {
  presignStatus?: number;
  presignBody?: string;
  objectStatus?: number;
  objectBody?: Buffer;
  onObjectRequest?: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
}

async function startLoopbackRelay(t: TestContext) {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const presigned: string[] = [];
  const downloaded: string[] = [];
  const deleted: string[] = [];
  const authHeaders: string[] = [];
  const overrides = new Map<string, RelayRouteAction>();
  const activeResponses = new Set<ServerResponse>();
  let endpoint = '';

  const server = createServer(async (req, res) => {
    activeResponses.add(res);
    res.once('close', () => activeResponses.delete(res));
    try {
      const url = new URL(req.url ?? '/', endpoint || 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/api/device-link/media/presign-get') {
        authHeaders.push(String(req.headers.authorization ?? ''));
        const parsed = JSON.parse(await readBody(req)) as { key: string };
        presigned.push(parsed.key);
        const override = overrides.get(parsed.key);
        if (override?.presignStatus) {
          res.writeHead(override.presignStatus, { 'content-type': 'application/json' });
          res.end(override.presignBody ?? JSON.stringify({ error: 'presign failed' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          getUrl: `${endpoint}/objects/${encodeURIComponent(parsed.key)}?Signature=LEAKSIG_SECRET`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }));
        return;
      }
      if (req.method === 'DELETE' && url.pathname === '/api/device-link/media') {
        const parsed = JSON.parse(await readBody(req)) as { key: string };
        deleted.push(parsed.key);
        objects.delete(parsed.key);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/objects/')) {
        const key = decodeURIComponent(url.pathname.slice('/objects/'.length));
        downloaded.push(key);
        const override = overrides.get(key);
        if (override?.onObjectRequest) {
          await override.onObjectRequest(req, res);
          return;
        }
        if (override?.objectStatus) {
          res.writeHead(override.objectStatus, { 'content-type': 'text/plain' });
          res.end(override.objectBody ?? Buffer.from('object error'));
          return;
        }
        const entry = objects.get(key);
        if (!entry) {
          res.writeHead(404);
          res.end('missing');
          return;
        }
        res.writeHead(200, { 'content-type': entry.contentType });
        res.end(entry.bytes);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    for (const res of activeResponses) res.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  return {
    endpoint,
    objects,
    presigned,
    downloaded,
    deleted,
    authHeaders,
    overrides,
    put(key: string, bytes: Buffer, contentType = 'image/png', originalName = 'file.png') {
      objects.set(key, { bytes, contentType });
      return buildAttachmentOssRef({
        ossKey: key,
        mimeType: contentType,
        originalName,
        size: bytes.length,
        sha256: sha256Of(bytes),
      });
    },
  };
}

async function createRemoteAttachmentHarness(
  t: TestContext,
  options: {
    persistQueueError?: () => Error | null;
    onPersistQueueSnapshot?: (sessionId: string, snapshot: any, queuePausedByUser: boolean) => void | Promise<void>;
    sessionControlAdmission?: { profile: string; current(): { readonly profile: string; assertCurrent(): void } | null };
    controllerAccess?: (peer: string) => (() => void) | null;
  } = {},
) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-d9-remote-attachments-'));
  configureHostOwner({ userDataDir: root, ownerId: 'owner-a' });
  configureAppDataDir(path.join(root, 'app-data'));
  const relay = await startLoopbackRelay(t);
  const layout = hostRuntimeLayout();
  const openedHandles: Array<{ dispose(): Promise<void>; db: { prepare(sql: string): { all(): unknown[] } } }> = [];
  const openOwner = async (userId: string) => {
    const opened = await openOwnerDatabase({
      userDataDir: root,
      ownerId: userId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
    });
    const client = createDbClientForHandle({
      db: opened.db,
      drizzle: opened.drizzle,
      dispose: async () => { opened.db.close(); },
    });
    openedHandles.push({ dispose: () => client.dispose(), db: opened.db });
    setCurrentDbClient(client, userId);
    return {
      snapshot: getCurrentDbClientSnapshot()!,
      sqlite: opened.db,
    };
  };
  let owner = await openOwner('owner-a');
  const blobStore = createBlobStore({ getUserDataDir: () => root });
  const imageCacheStore = createImageCacheStore(() => root);
  const journal = createMediaRefCompensationJournal({
    getUserDataDir: () => root,
    activeOwnerScopeKey: () => `${owner.snapshot.userId}:${owner.snapshot.clientEpoch}`,
    getActiveAppSession: () => ({ dataOwnerId: owner.snapshot.userId }),
    isAppSessionBoundaryPending: () => false,
  });
  const ingest = createMediaIngest({ blobStore, withMediaRefCompensation: journal.withMediaRefCompensation });
  const serverApi = createHostServerApi({
    token: () => 'sk-secret-leak-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'zh-CN',
  });
  const assembly = createHostRemoteAttachmentAssembly({
    captureRemoteControllerAccess: peer =>
      options.controllerAccess ? options.controllerAccess(peer) : () => {},
  });
  assembly.bindDeviceLinkTransfer({ endpoint: relay.endpoint, serverApi });

  const maker = createFakeMaker();
  const persistedMessages: Array<{ sessionId: string; message: any }> = [];
  const queueSnapshots = new Map<string, any>();
  const queue = createInputQueue({
    getOwner: () => owner.snapshot,
    getMaker: () => maker,
    hub: { publish() {} },
    statDirectory: async () => ({ isDirectory: () => true }),
    admitLocalRoute: async () => {},
    readAuthorizationHistory: async (id: string) =>
      persistedMessages.filter(entry => entry.sessionId === id).map(entry => entry.message),
    sent: () => {},
    readSession: async (id: string) => ({
      id,
      status: 'active',
      agentKind: 'claude-code',
      model: 'test-model',
      workingDir: root,
      providerId: 'xd',
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
    createAttachments: ({ assertCurrent }: { assertCurrent(): void }) =>
      createHostAttachments({
        getOwner: () => owner.snapshot,
        assertCurrent,
        blobStore,
        imageCacheStore,
        journal,
        ingest,
        getTempDir: () => path.join(root, 'temp'),
        remoteAttachments: assembly.attachmentsPort,
      }),
    persistMessage: async (sessionId: string, message: any) => {
      persistedMessages.push({ sessionId, message });
      return { id: `msg-${persistedMessages.length}`, ...message };
    },
    ...(options.sessionControlAdmission ? { sessionControlAdmission: options.sessionControlAdmission } : {}),
    persistQueueSnapshot: async (sessionId: string, snapshot: any, _orcaReportsStopped = false, queuePausedByUser = false, checkWriter?: () => void) => {
      checkWriter?.();
      const err = options.persistQueueError?.();
      if (err) throw err;
      queueSnapshots.set(sessionId, { items: snapshot, queuePausedByUser });
      await options.onPersistQueueSnapshot?.(sessionId, snapshot, queuePausedByUser);
    },
    loadQueueSnapshot: async (sessionId: string) => queueSnapshots.get(sessionId) ?? { items: [] },
    getPersistedClientIds: async (sessionId: string, ids: string[]) =>
      new Set(
        persistedMessages
          .filter(entry => entry.sessionId === sessionId && ids.includes(entry.message?.clientId))
          .map(entry => entry.message.clientId),
      ),
  });

  t.after(async () => {
    assembly.clearDeviceLinkTransfer();
    try { await queue.dispose(); }
    finally {
      clearCurrentDbClient();
      for (const handle of openedHandles) await handle.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  return {
    root,
    relay,
    maker,
    queue,
    assembly,
    blobStore,
    imageCacheStore,
    persistedMessages,
    queueSnapshots,
    owner: () => owner.snapshot,
    refs: (account = owner) => account.sqlite.prepare('SELECT * FROM media_refs').all(),
  };
}

function sameAccountContext(controllerDeviceId = 'mobile-device-1'): DeviceLinkInvokeContext {
  return { controllerDeviceId, channel: 'maker:input:enqueue', controllerPlatform: 'ios' };
}

test('downloads relay image, traversal-named pdf, and dangerous exe safely then reclaims remote objects after save', async t => {
  const h = await createRemoteAttachmentHarness(t);
  const imgKey = 'cindy/device-link/owner-a/shot.png';
  const pdfKey = 'cindy/device-link/owner-a/doc.pdf';
  const exeKey = 'cindy/device-link/owner-a/run.exe';
  const imgRef = h.relay.put(imgKey, SAMPLE_PNG, 'image/png', 'shot.png');
  const pdfRef = h.relay.put(pdfKey, SAMPLE_PDF, 'application/pdf', '../../outside/evil.pdf');
  const exeRef = h.relay.put(exeKey, SAMPLE_EXE, 'application/octet-stream', 'payload.exe');

  await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.enqueue('s-all', {
      clientId: 'c-all',
      text: 'check attachments',
      chatMessage: { clientId: 'c-all', role: 'user', content: 'check attachments' },
      files: [
        { path: imgRef, name: 'shot.png', category: 'image', ext: '.png', mimeType: 'image/png' },
        { path: pdfRef, name: '../../outside/evil.pdf', category: 'pdf', ext: '.pdf', mimeType: 'application/pdf' },
        { path: exeRef, name: 'payload.exe', category: 'file', ext: '.exe', mimeType: 'application/octet-stream' },
      ],
      persistedContent: JSON.stringify({
        text: 'check attachments',
        images: [{ url: imgRef, mimeType: 'image/png' }],
        files: [
          { path: pdfRef, name: '../../outside/evil.pdf' },
          { path: exeRef, name: 'payload.exe' },
        ],
      }),
    }),
  );

  await waitFor(() => (h.maker.getSession('s-all')?.sent.length ?? 0) === 1);
  const sentBlocks = h.maker.getSession('s-all').sent[0];
  const imgBlock = sentBlocks.find((b: any) => b.type === 'image');
  const fileBlocks = sentBlocks.filter((b: any) => b.type === 'file');

  assert.ok(imgBlock);
  assert.deepEqual(readFileSync(imgBlock.path), SAMPLE_PNG);
  assert.match(imgBlock.managedUrl, /^cindy-media:\/\//);

  assert.equal(fileBlocks.length, 2);
  const cacheSessionDir = path.resolve(h.root, 'cc-agent', 'images', 's-all');
  for (const fileBlock of fileBlocks) {
    const resolved = path.resolve(fileBlock.path);
    assert.ok(resolved.startsWith(`${cacheSessionDir}${path.sep}`), `file escaped cache dir: ${resolved}`);
  }
  const pdfBlock = fileBlocks.find((b: any) => readFileSync(b.path).equals(SAMPLE_PDF));
  const exeBlock = fileBlocks.find((b: any) => readFileSync(b.path).equals(SAMPLE_EXE));
  assert.ok(pdfBlock);
  assert.ok(exeBlock);
  assert.equal(path.extname(exeBlock.path), '.bin');
  assert.equal(existsSync(path.join(h.root, 'outside')), false);

  await waitFor(() => h.relay.deleted.length === 3);
  assert.deepEqual(new Set(h.relay.deleted), new Set([imgKey, pdfKey, exeKey]));
  assert.ok(h.relay.authHeaders.every(header => header === 'Bearer sk-secret-leak-token'));
});

test('supports queued, steer (accepted and rejected), updateContent, direct send, and retryLastError', async t => {
  const h = await createRemoteAttachmentHarness(t);

  const firstKey = 'cindy/device-link/owner-a/first.png';
  const firstRef = h.relay.put(firstKey, SAMPLE_PNG, 'image/png', 'first.png');
  await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.send(
      's-flows',
      { type: 'user', content: [{ type: 'text', text: 'direct' }, { type: 'image', path: firstRef, mimeType: 'image/png' }] },
      { id: 's-flows', workingDir: h.root },
      {
        persistUserMessage: {
          clientId: 'c-direct',
          content: JSON.stringify({ text: 'direct', images: [{ url: firstRef, mimeType: 'image/png' }], files: [] }),
        },
      },
    ),
  );
  const session = h.maker.getSession('s-flows');
  assert.equal(session.sent.length, 1);
  assert.deepEqual(readFileSync(session.sent[0].find((b: any) => b.type === 'image').path), SAMPLE_PNG);
  await waitFor(() => h.relay.deleted.includes(firstKey));
  const persistedDirect = JSON.parse(h.persistedMessages[0].message.content);
  assert.match(persistedDirect.images[0].url, /^cindy-media:\/\//);

  const steerRejectKey = 'cindy/device-link/owner-a/steer-reject.png';
  const steerRejectRef = h.relay.put(steerRejectKey, SAMPLE_PNG, 'image/png', 'steer-reject.png');
  const rejectedSteer = await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.steer(
      's-flows',
      {
        clientId: 'c-steer-reject',
        text: 'steer no',
        chatMessage: { clientId: 'c-steer-reject', role: 'user', content: 'steer no' },
        files: [{ path: steerRejectRef, name: 'steer-reject.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
        persistedContent: JSON.stringify({ text: 'steer no', images: [{ url: steerRejectRef }], files: [] }),
      },
      { expectedTurn: { session, turnGeneration: session.getTurnGeneration() + 99 } },
    ),
  );
  assert.equal(rejectedSteer, false);
  await flushEventLoop();
  assert.equal(h.relay.deleted.includes(steerRejectKey), false);

  const steerOkKey = 'cindy/device-link/owner-a/steer-ok.png';
  const steerOkRef = h.relay.put(steerOkKey, SAMPLE_PNG, 'image/png', 'steer-ok.png');
  const acceptedSteer = await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.steer('s-flows', {
      clientId: 'c-steer-ok',
      text: 'steer yes',
      chatMessage: { clientId: 'c-steer-ok', role: 'user', content: 'steer yes' },
      files: [{ path: steerOkRef, name: 'steer-ok.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: 'steer yes', images: [{ url: steerOkRef }], files: [] }),
    }),
  );
  assert.equal(acceptedSteer, true);
  assert.equal(session.steerMessages.length, 1);
  assert.deepEqual(readFileSync(session.steerMessages[0].content.find((b: any) => b.type === 'image').path), SAMPLE_PNG);
  await waitFor(() => h.relay.deleted.includes(steerOkKey));
  assert.equal(h.relay.deleted.includes(steerRejectKey), false);

  const queuedKey = 'cindy/device-link/owner-a/queued.png';
  const queuedRef = h.relay.put(queuedKey, SAMPLE_PNG, 'image/png', 'queued.png');
  await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.enqueue('s-flows', {
      clientId: 'c-queued',
      text: 'queued one',
      chatMessage: { clientId: 'c-queued', role: 'user', content: 'queued one' },
      files: [{ path: queuedRef, name: 'queued.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: 'queued one', images: [{ url: queuedRef }], files: [] }),
    }),
  );
  await waitFor(() => h.relay.deleted.includes(queuedKey));

  const editedKey = 'cindy/device-link/owner-a/edited.png';
  const editedRef = h.relay.put(editedKey, SAMPLE_PNG, 'image/png', 'edited.png');
  await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.updateContent('s-flows', 'c-queued', {
      text: 'edited queued',
      files: [{ path: editedRef, name: 'edited.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: 'edited queued', images: [{ url: editedRef }], files: [] }),
    }),
  );
  await waitFor(() => h.relay.deleted.includes(editedKey));

  const downloadsBeforeRetry = h.relay.downloaded.length;
  const originalSend = session.send;
  let failedOnce = false;
  session.send = async (text: any, opts: any) => {
    if (!failedOnce) {
      failedOnce = true;
      throw new Error('transient model error');
    }
    return originalSend(text, opts);
  };
  session.emit({ type: 'done' });
  await waitFor(() => h.queue.projection('s-flows').error !== null);
  await h.queue.retryLastError('s-flows');
  await waitFor(() => session.sent.length === 3);
  assert.equal(h.relay.downloaded.length, downloadsBeforeRetry);
  assert.deepEqual(readFileSync(session.sent[2].find((b: any) => b.type === 'image').path), SAMPLE_PNG);
});

test('retries cleanly after transient relay failure and never sends partial attachments or loses remote object', async t => {
  const h = await createRemoteAttachmentHarness(t);
  const okKey = 'cindy/device-link/owner-a/part-1.png';
  const flakyKey = 'cindy/device-link/owner-a/part-2.pdf';
  const okRef = h.relay.put(okKey, SAMPLE_PNG, 'image/png', 'part-1.png');
  const flakyRef = h.relay.put(flakyKey, SAMPLE_PDF, 'application/pdf', 'part-2.pdf');
  h.relay.overrides.set(flakyKey, { objectStatus: 503, objectBody: Buffer.from('upstream unavailable') });

  const item = {
    clientId: 'c-partial',
    text: 'two attachments',
    chatMessage: { clientId: 'c-partial', role: 'user', content: 'two attachments' },
    files: [
      { path: okRef, name: 'part-1.png', category: 'image', ext: '.png', mimeType: 'image/png' },
      { path: flakyRef, name: 'part-2.pdf', category: 'pdf', ext: '.pdf', mimeType: 'application/pdf' },
    ],
    persistedContent: JSON.stringify({
      text: 'two attachments',
      images: [{ url: okRef }],
      files: [{ path: flakyRef, name: 'part-2.pdf' }],
    }),
  };

  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () => h.queue.enqueue('s-partial', item)),
    (err: any) => err?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' && /download_http_503/.test(err.message),
  );
  assert.equal(h.maker.getSession('s-partial'), null);
  assert.equal(h.refs().length, 0);
  assert.deepEqual(h.relay.deleted, []);

  h.relay.overrides.delete(flakyKey);
  await runDeviceLinkInvokeContext(sameAccountContext(), () => h.queue.enqueue('s-partial', item));
  await waitFor(() => (h.maker.getSession('s-partial')?.sent.length ?? 0) === 1);
  assert.equal(h.maker.getSession('s-partial').sent[0].filter((b: any) => b.type !== 'text').length, 2);
  await waitFor(() => h.relay.deleted.length === 2);
});

test('keeps remote object until durable snapshot succeeds and deletes once resume saves it', async t => {
  let failPersist = true;
  const h = await createRemoteAttachmentHarness(t, {
    persistQueueError: () => (failPersist ? new Error('disk full') : null),
  });
  const key = 'cindy/device-link/owner-a/durable.png';
  const ref = h.relay.put(key, SAMPLE_PNG, 'image/png', 'durable.png');

  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-persist', {
        clientId: 'c-persist',
        text: 'wait for disk',
        chatMessage: { clientId: 'c-persist', role: 'user', content: 'wait for disk' },
        files: [{ path: ref, name: 'durable.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
        persistedContent: JSON.stringify({ text: 'wait for disk', images: [{ url: ref }], files: [] }),
      }),
    ),
    /disk full/,
  );
  await flushEventLoop();
  assert.equal(h.relay.deleted.length, 0);

  failPersist = false;
  await h.queue.resume('s-persist');
  await waitFor(() => h.relay.deleted.includes(key));

  await waitFor(() => (h.maker.getSession('s-persist')?.sent.length ?? 0) === 1);
  const editKey = 'cindy/device-link/owner-a/durable-edit.png';
  const editRef = h.relay.put(editKey, SAMPLE_PNG, 'image/png', 'durable-edit.png');
  await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.enqueue('s-persist', {
      clientId: 'c-edit-base',
      text: 'base queued',
      chatMessage: { clientId: 'c-edit-base', role: 'user', content: 'base queued' },
      files: [],
      persistedContent: JSON.stringify({ text: 'base queued', images: [], files: [] }),
    }),
  );
  failPersist = true;
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.updateContent('s-persist', 'c-edit-base', {
        text: 'edited with attachment',
        files: [{ path: editRef, name: 'durable-edit.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
        persistedContent: JSON.stringify({ text: 'edited with attachment', images: [{ url: editRef }], files: [] }),
      }),
    ),
    /disk full/,
  );
  await flushEventLoop();
  assert.equal(h.relay.deleted.includes(editKey), false);

  failPersist = false;
  await h.queue.resume('s-persist');
  await waitFor(() => h.relay.deleted.includes(editKey));
  h.maker.getSession('s-persist').emit({ type: 'done' });
  await waitFor(() => (h.maker.getSession('s-persist')?.sent.length ?? 0) === 2);
  assert.deepEqual(
    readFileSync(h.maker.getSession('s-persist').sent[1].find((b: any) => b.type === 'image').path),
    SAMPLE_PNG,
  );
});

test('aborts in-flight download on stop, profileHold, revocation, transfer retirement, and dispose without deleting remote object', async t => {
  let revoked = false;
  const h = await createRemoteAttachmentHarness(t, {
    controllerAccess: () => () => {
      if (revoked) throwIpcError('PERMISSION_DENIED', 'Device access revoked');
    },
  });

  const makeSlowDownload = (key: string) => {
    const ref = h.relay.put(key, SAMPLE_PNG, 'image/png', 'slow.png');
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let closed = false;
    h.relay.overrides.set(key, {
      onObjectRequest(req, res) {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.write(SAMPLE_PNG.subarray(0, 8));
        req.once('close', () => { closed = true; });
        markStarted();
      },
    });
    const item = (clientId: string) => ({
      clientId,
      text: 'slow image',
      chatMessage: { clientId, role: 'user', content: 'slow image' },
      files: [{ path: ref, name: 'slow.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: 'slow image', images: [{ url: ref }], files: [] }),
    });
    return { ref, started, item, isClosed: () => closed };
  };

  const stopCase = makeSlowDownload('cindy/device-link/owner-a/stop.png');
  const stopPending = runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.enqueue('s-stop', stopCase.item('c-stop')),
  );
  await stopCase.started;
  await h.queue.stop('s-stop');
  await assert.rejects(stopPending, /input cancelled before acceptance/);
  await waitFor(() => stopCase.isClosed());
  assert.equal(h.refs().length, 0);
  assert.deepEqual(h.relay.deleted, []);

  const revokeCase = makeSlowDownload('cindy/device-link/owner-a/revoke.png');
  const revokePending = runDeviceLinkInvokeContext(sameAccountContext('dev-revoke'), () =>
    h.queue.enqueue('s-revoke', revokeCase.item('c-revoke')),
  );
  await revokeCase.started;
  revoked = true;
  h.assembly.revalidateAccess();
  await assert.rejects(revokePending, (err: any) => err?.code === 'PERMISSION_DENIED');
  await waitFor(() => revokeCase.isClosed());
  revoked = false;
  assert.equal(h.refs().length, 0);
  assert.deepEqual(h.relay.deleted, []);

  const sendAbortCase = makeSlowDownload('cindy/device-link/owner-a/send-abort.png');
  const sendController = new AbortController();
  const sendPending = runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.send(
      's-send-abort',
      { type: 'user', content: [{ type: 'text', text: 'abort direct send' }, { type: 'image', path: sendAbortCase.ref, mimeType: 'image/png' }] },
      { id: 's-send-abort', workingDir: h.root },
      { signal: sendController.signal },
    ),
  );
  await sendAbortCase.started;
  sendController.abort(new Error('caller cancelled direct send'));
  await assert.rejects(sendPending, /caller cancelled direct send/);
  await waitFor(() => sendAbortCase.isClosed());
  assert.equal(h.maker.getSession('s-send-abort')?.sent.length ?? 0, 0);
  assert.equal(h.refs().length, 0);
  assert.deepEqual(h.relay.deleted, []);

  const retireCase = makeSlowDownload('cindy/device-link/owner-a/retire.png');
  const retirePending = runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.enqueue('s-retire', retireCase.item('c-retire')),
  );
  await retireCase.started;
  h.assembly.clearDeviceLinkTransfer();
  await assert.rejects(retirePending, (err: any) => err?.code === 'PRECONDITION_FAILED');
  await waitFor(() => retireCase.isClosed());
  assert.equal(h.refs().length, 0);
  assert.deepEqual(h.relay.deleted, []);

  const serverApi = createHostServerApi({
    token: () => 'sk-secret-leak-token',
    refresh: async () => false,
    invalidate: async () => {},
    locale: () => 'zh-CN',
  });
  h.assembly.bindDeviceLinkTransfer({ endpoint: h.relay.endpoint, serverApi });

  const holdCase = makeSlowDownload('cindy/device-link/owner-a/hold.png');
  const holdPending = runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.enqueue('s-hold', holdCase.item('c-hold')),
  );
  await holdCase.started;
  h.queue.holdForDesktop('Desktop took profile');
  await assert.rejects(
    holdPending,
    (err: any) => err?.code === 'PRECONDITION_FAILED' && /Desktop took profile/.test(err.message),
  );
  await waitFor(() => holdCase.isClosed());
  assert.equal(h.refs().length, 0);
  assert.deepEqual(h.relay.deleted, []);
});

test('aborts in-flight download on account switch and dispose without deleting remote object', async t => {
  const h = await createRemoteAttachmentHarness(t);
  const key = 'cindy/device-link/owner-a/dispose.png';
  const ref = h.relay.put(key, SAMPLE_PNG, 'image/png', 'dispose.png');
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let closed = false;
  h.relay.overrides.set(key, {
    onObjectRequest(req, res) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.write(SAMPLE_PNG.subarray(0, 8));
      req.once('close', () => { closed = true; });
      markStarted();
    },
  });
  const pending = runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.enqueue('s-dispose', {
      clientId: 'c-dispose',
      text: 'dispose in flight',
      chatMessage: { clientId: 'c-dispose', role: 'user', content: 'dispose in flight' },
      files: [{ path: ref, name: 'dispose.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: 'dispose in flight', images: [{ url: ref }], files: [] }),
    }),
  );
  await started;
  const disposing = h.queue.dispose();
  await assert.rejects(pending, (err: any) => err?.code === 'PRECONDITION_FAILED' || /cancelled|account|stopping/i.test(String(err?.message)));
  await disposing;
  await waitFor(() => closed);
  assert.equal(h.refs().length, 0);
  assert.deepEqual(h.relay.deleted, []);
});

test('refuses peer direct refs, encrypted Agent-Net refs, oversize refs, tampered bytes, and cross-scope guest keys without leaking secrets', async t => {
  const h = await createRemoteAttachmentHarness(t);

  const peerRef = buildPeerAttachmentRef({
    ticket: '00000000-0000-4000-8000-000000000000',
    size: SAMPLE_PNG.length,
    sha256: sha256Of(SAMPLE_PNG),
  });
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-refuse', {
        clientId: 'c-peer',
        text: 'do not drop image',
        chatMessage: { clientId: 'c-peer', role: 'user', content: 'do not drop image' },
        files: [{ path: peerRef, name: 'peer.png', category: 'image', ext: '.png' }],
        persistedContent: JSON.stringify({ text: 'do not drop image', images: [{ url: peerRef }], files: [] }),
      }),
    ),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );
  assert.equal(h.maker.getSession('s-refuse'), null);
  assert.equal(h.relay.presigned.length, 0);

  const agentNetRef = buildAttachmentOssRef({
    ossKey: `agent-net-v3/personal/net-1/-/obj-1/${sha256Of(SAMPLE_PNG)}/image%2Fpng`,
    mimeType: 'image/png',
    originalName: 'enc.png',
    size: SAMPLE_PNG.length,
    sha256: sha256Of(SAMPLE_PNG),
  });
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-refuse', {
        clientId: 'c-enc',
        text: 'encrypted',
        chatMessage: { clientId: 'c-enc', role: 'user', content: 'encrypted' },
        files: [{ path: agentNetRef, name: 'enc.png', category: 'image', ext: '.png' }],
        persistedContent: JSON.stringify({ text: 'encrypted', images: [{ url: agentNetRef }], files: [] }),
      }),
    ),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );
  assert.equal(h.relay.presigned.length, 0);

  const overLimitRef = buildAttachmentOssRef({
    ossKey: 'cindy/device-link/owner-a/huge.bin',
    mimeType: 'application/octet-stream',
    originalName: 'huge.bin',
    size: MAX_MEDIA_BYTES + 1,
    sha256: sha256Of(SAMPLE_PNG),
  });
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-refuse', {
        clientId: 'c-over',
        text: 'too big',
        chatMessage: { clientId: 'c-over', role: 'user', content: 'too big' },
        files: [{ path: overLimitRef, name: 'huge.bin', category: 'file', ext: '.bin' }],
        persistedContent: JSON.stringify({ text: 'too big', images: [], files: [{ path: overLimitRef }] }),
      }),
    ),
    { code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' },
  );
  assert.equal(h.relay.presigned.length, 0);

  const sharedContext = (sharedTaskId: string): DeviceLinkInvokeContext => ({
    controllerDeviceId: `shared-task:${sharedTaskId}:guest-1`,
    channel: 'maker:input:enqueue',
    sharedTask: {
      author: { sharedTaskId, sessionId: 's-shared', memberId: 'guest-1' },
      isCurrent: () => true,
      authorize: () => true,
    } as unknown as NonNullable<DeviceLinkInvokeContext['sharedTask']>,
  });

  const privateKey = 'cindy/device-link/owner-a/private.png';
  const privateRef = h.relay.put(privateKey, SAMPLE_PNG, 'image/png', 'private.png');
  await assert.rejects(
    runDeviceLinkInvokeContext(sharedContext('task-1'), () =>
      h.queue.enqueue('s-shared', {
        clientId: 'c-guest-escape',
        text: 'steal owner media',
        chatMessage: { clientId: 'c-guest-escape', role: 'user', content: 'steal owner media' },
        files: [{ path: privateRef, name: 'private.png', category: 'image', ext: '.png' }],
        persistedContent: JSON.stringify({ text: 'steal owner media', images: [{ url: privateRef }], files: [] }),
      }),
    ),
    /PERMISSION_DENIED/,
  );
  h.queue.setInteractionLock('s-shared-edit', 'hold', true);
  const editContext = sharedContext('task-1');
  Object.assign(editContext.sharedTask!.author, { sessionId: 's-shared-edit' });
  await runDeviceLinkInvokeContext(editContext, () =>
    h.queue.enqueue('s-shared-edit', { clientId: 'c-guest-edit', text: 'before the edit' }));
  await assert.rejects(
    runDeviceLinkInvokeContext(editContext, () =>
      h.queue.updateContent('s-shared-edit', 'c-guest-edit', {
        clientId: 'c-guest-edit',
        text: 'after the edit',
        files: [{ path: privateRef, name: 'private.png', category: 'image', ext: '.png' }],
        persistedContent: JSON.stringify({ text: 'after the edit', images: [{ url: privateRef }], files: [] }),
      }),
    ),
    { code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' },
  );
  assert.equal(h.relay.presigned.length, 0);

  const validSharedKey = 'cindy/device-link/shared-task/task-1/guest-1/ok.png';
  const validSharedRef = h.relay.put(validSharedKey, SAMPLE_PNG, 'image/png', 'ok.png');
  await runDeviceLinkInvokeContext(sharedContext('task-1'), () =>
    h.queue.enqueue('s-shared', {
      clientId: 'c-guest-ok',
      text: 'shared image',
      chatMessage: { clientId: 'c-guest-ok', role: 'user', content: 'shared image' },
      files: [{ path: validSharedRef, name: 'ok.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: 'shared image', images: [{ url: validSharedRef }], files: [] }),
    }),
  );
  await waitFor(() => h.relay.deleted.includes(validSharedKey));

  const badHashKey = 'cindy/device-link/owner-a/tampered.png';
  const badHashRef = h.relay.put(badHashKey, SAMPLE_PNG, 'image/png', 'tampered.png');
  h.relay.objects.set(badHashKey, { bytes: Buffer.alloc(SAMPLE_PNG.length, 0x41), contentType: 'image/png' });
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-tamper', {
        clientId: 'c-tamper',
        text: 'bad bytes',
        chatMessage: { clientId: 'c-tamper', role: 'user', content: 'bad bytes' },
        files: [{ path: badHashRef, name: 'tampered.png', category: 'image', ext: '.png' }],
        persistedContent: JSON.stringify({ text: 'bad bytes', images: [{ url: badHashRef }], files: [] }),
      }),
    ),
    (err: any) => err?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' && /integrity_mismatch/.test(err.message),
  );
  assert.equal(h.maker.getSession('s-tamper'), null);
  await waitFor(() => h.relay.deleted.includes(badHashKey));

  const leakKey = 'cindy/device-link/owner-a/leak.png';
  const leakRef = h.relay.put(leakKey, SAMPLE_PNG, 'image/png', 'leak.png');
  h.relay.overrides.set(leakKey, {
    objectStatus: 403,
    objectBody: Buffer.from('token=sk-secret-leak-token url=https://oss.example.invalid/x?Signature=LEAKSIG_SECRET path=/Users/SecretUser/file.png'),
  });
  let caughtError: unknown;
  try {
    await runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-leak', {
        clientId: 'c-leak',
        text: 'leak check',
        chatMessage: { clientId: 'c-leak', role: 'user', content: 'leak check' },
        files: [{ path: leakRef, name: 'leak.png', category: 'image', ext: '.png' }],
        persistedContent: JSON.stringify({ text: 'leak check', images: [{ url: leakRef }], files: [] }),
      }),
    );
  } catch (err) {
    caughtError = err;
  }
  assert.ok(caughtError instanceof Error);
  assert.match(caughtError.message, /download_http_403/);
  for (const secret of ['sk-secret-leak-token', 'LEAKSIG_SECRET', 'oss.example.invalid', 'SecretUser', h.root]) {
    assert.equal(caughtError.message.includes(secret), false, `error leaked ${secret}`);
  }
  flushMainLogSync({ enterSyncMode: true });
  const logText = readFileSync(getCurrentMainLogPath(), 'utf8');
  for (const secret of ['sk-secret-leak-token', 'LEAKSIG_SECRET', 'oss.example.invalid', 'SecretUser']) {
    assert.equal(logText.includes(secret), false, `log leaked ${secret}`);
  }

  h.assembly.clearDeviceLinkTransfer();
  const legacyRef = buildLegacyAttachmentOssRef({ ossKey: 'cindy/device-link/owner-a/legacy.pdf', mimeType: 'application/pdf', originalName: 'legacy.pdf' });
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-legacy-unbound', {
        clientId: 'c-legacy-unbound',
        text: 'do not drop legacy file',
        chatMessage: { clientId: 'c-legacy-unbound', role: 'user', content: 'do not drop legacy file' },
        files: [{ path: legacyRef, name: 'legacy.pdf', category: 'pdf', ext: '.pdf', mimeType: 'application/pdf' }],
        persistedContent: JSON.stringify({ text: 'do not drop legacy file', images: [], files: [{ path: legacyRef, name: 'legacy.pdf' }] }),
      }),
    ),
    { code: 'UNSUPPORTED_CAPABILITY' },
  );
  assert.equal(h.maker.getSession('s-legacy-unbound'), null);
});

test('rejects legacy xdt-oss-attach refs without size on bound relay failures across send, enqueue, steer, and updateContent', async t => {
  const h = await createRemoteAttachmentHarness(t);

  const key503 = 'cindy/device-link/owner-a/legacy-503.pdf';
  const ref503 = buildLegacyAttachmentOssRef({ ossKey: key503, mimeType: 'application/pdf', originalName: 'legacy-503.pdf' });
  h.relay.put(key503, SAMPLE_PDF, 'application/pdf', 'legacy-503.pdf');
  h.relay.overrides.set(key503, { objectStatus: 503, objectBody: Buffer.from('token=sk-secret-leak-token') });

  const siblingKey = 'cindy/device-link/owner-a/legacy-sibling.png';
  const siblingRef = h.relay.put(siblingKey, SAMPLE_PNG, 'image/png', 'legacy-sibling.png');

  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-legacy-enqueue', {
        clientId: 'c-legacy-enqueue',
        text: 'never send text only',
        chatMessage: { clientId: 'c-legacy-enqueue', role: 'user', content: 'never send text only' },
        files: [
          { path: siblingRef, name: 'legacy-sibling.png', category: 'image', ext: '.png', mimeType: 'image/png' },
          { path: ref503, name: 'legacy-503.pdf', category: 'pdf', ext: '.pdf', mimeType: 'application/pdf' },
        ],
        persistedContent: JSON.stringify({
          text: 'never send text only',
          images: [{ url: siblingRef }],
          files: [{ path: ref503, name: 'legacy-503.pdf' }],
        }),
      }),
    ),
    (err: any) => err?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED'
      && /download_http_503/.test(err.message)
      && !err.message.includes('sk-secret-leak-token'),
  );
  assert.equal(h.maker.getSession('s-legacy-enqueue'), null);
  assert.equal(h.refs().length, 0);
  assert.equal(h.relay.deleted.length, 0);

  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.send(
        's-legacy-direct',
        { type: 'user', content: [{ type: 'text', text: 'direct legacy' }, { type: 'file', path: ref503, mimeType: 'application/pdf' }] },
        { id: 's-legacy-direct', workingDir: h.root },
        {
          persistUserMessage: {
            clientId: 'c-legacy-direct',
            content: JSON.stringify({ text: 'direct legacy', images: [], files: [{ path: ref503, name: 'legacy-503.pdf' }] }),
          },
        },
      ),
    ),
    (err: any) => err?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' && /download_http_503/.test(err.message),
  );
  assert.equal(h.maker.getSession('s-legacy-direct')?.sent.length ?? 0, 0);
  assert.equal(h.persistedMessages.filter(m => m.sessionId === 's-legacy-direct').length, 0);

  await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.send(
      's-legacy-busy',
      { type: 'user', content: [{ type: 'text', text: 'start turn' }] },
      { id: 's-legacy-busy', workingDir: h.root },
    ),
  );
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.steer('s-legacy-busy', {
        clientId: 'c-legacy-steer',
        text: 'steer legacy',
        chatMessage: { clientId: 'c-legacy-steer', role: 'user', content: 'steer legacy' },
        files: [{ path: ref503, name: 'legacy-503.pdf', category: 'pdf', ext: '.pdf', mimeType: 'application/pdf' }],
        persistedContent: JSON.stringify({ text: 'steer legacy', images: [], files: [{ path: ref503, name: 'legacy-503.pdf' }] }),
      }),
    ),
    (err: any) => err?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' && /download_http_503/.test(err.message),
  );
  assert.equal(h.maker.getSession('s-legacy-busy').steerMessages.length, 0);

  await runDeviceLinkInvokeContext(sameAccountContext(), () =>
    h.queue.enqueue('s-legacy-busy', {
      clientId: 'c-legacy-edit',
      text: 'queued before edit',
      chatMessage: { clientId: 'c-legacy-edit', role: 'user', content: 'queued before edit' },
      files: [],
      persistedContent: JSON.stringify({ text: 'queued before edit', images: [], files: [] }),
    }),
  );
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.updateContent('s-legacy-busy', 'c-legacy-edit', {
        text: 'edited legacy',
        files: [{ path: ref503, name: 'legacy-503.pdf', category: 'pdf', ext: '.pdf', mimeType: 'application/pdf' }],
        persistedContent: JSON.stringify({ text: 'edited legacy', images: [], files: [{ path: ref503, name: 'legacy-503.pdf' }] }),
      }),
    ),
    (err: any) => err?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' && /download_http_503/.test(err.message),
  );
  assert.equal(h.queue.projection('s-legacy-busy').pendingQueue[0]?.text, 'queued before edit');

  const keyReset = 'cindy/device-link/owner-a/legacy-reset.pdf';
  const refReset = buildLegacyAttachmentOssRef({ ossKey: keyReset, mimeType: 'application/pdf', originalName: 'legacy-reset.pdf' });
  h.relay.put(keyReset, SAMPLE_PDF, 'application/pdf', 'legacy-reset.pdf');
  h.relay.overrides.set(keyReset, {
    onObjectRequest(req, res) {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(SAMPLE_PDF.length + 1024) });
      res.write(SAMPLE_PDF.subarray(0, 8));
      req.socket.destroy();
    },
  });
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      h.queue.enqueue('s-legacy-reset', {
        clientId: 'c-legacy-reset',
        text: 'dropped stream',
        chatMessage: { clientId: 'c-legacy-reset', role: 'user', content: 'dropped stream' },
        files: [{ path: refReset, name: 'legacy-reset.pdf', category: 'pdf', ext: '.pdf', mimeType: 'application/pdf' }],
        persistedContent: JSON.stringify({ text: 'dropped stream', images: [], files: [{ path: refReset, name: 'legacy-reset.pdf' }] }),
      }),
    ),
    { code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' },
  );
  assert.equal(h.maker.getSession('s-legacy-reset'), null);

  const keyWriteFail = 'cindy/device-link/owner-a/legacy-write-fail.pdf';
  const refWriteFail = buildLegacyAttachmentOssRef({ ossKey: keyWriteFail, mimeType: 'application/pdf', originalName: 'legacy-write-fail.pdf' });
  const writeFailAttachments = createHostAttachments({
    getOwner: h.owner,
    assertCurrent: () => {},
    blobStore: h.blobStore,
    imageCacheStore: h.imageCacheStore,
    mediaTransfer: {
      async downloadToFile() {
        const err = Object.assign(new Error('ENOSPC: no space left on device /Users/SecretUser/tmp/a.pdf'), { code: 'ENOSPC' });
        throw err;
      },
      async removeRemote() {},
    },
  });
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      writeFailAttachments.materialize(
        's-legacy-write-fail',
        {
          clientId: 'c-legacy-write-fail',
          text: 'disk full',
          chatMessage: { clientId: 'c-legacy-write-fail', role: 'user', content: 'disk full' },
          files: [{ path: refWriteFail, name: 'legacy-write-fail.pdf', category: 'pdf', ext: '.pdf', mimeType: 'application/pdf' }],
          persistedContent: JSON.stringify({ text: 'disk full', images: [], files: [{ path: refWriteFail, name: 'legacy-write-fail.pdf' }] }),
        } as any,
        () => {},
      ),
    ),
    (err: any) => err?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED'
      && /local_storage_failed/.test(err.message)
      && !err.message.includes('SecretUser'),
  );
});

test('accepts attachment-only messages from local window and mobile across enqueue, steer, updateContent, and retry while rejecting empty messages', async t => {
  const h = await createRemoteAttachmentHarness(t);

  const localPng = path.join(h.root, 'local-only.png');
  writeFileSync(localPng, SAMPLE_PNG);
  await h.queue.enqueue('s-img-local', {
    clientId: 'c-img-local',
    text: '',
    chatMessage: { clientId: 'c-img-local', role: 'user', content: '' },
    files: [{ path: localPng, name: 'local-only.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
    persistedContent: JSON.stringify({ text: '', images: [{ url: localPng, mimeType: 'image/png' }], files: [] }),
  });
  await waitFor(() => (h.maker.getSession('s-img-local')?.sent.length ?? 0) === 1);
  const localBlocks = h.maker.getSession('s-img-local').sent[0];
  assert.equal(localBlocks.some((b: any) => b.type === 'text'), false);
  const localImg = localBlocks.find((b: any) => b.type === 'image');
  assert.ok(localImg);
  assert.deepEqual(readFileSync(localImg.path), SAMPLE_PNG);

  const mobileKey = 'cindy/device-link/owner-a/mobile-only.png';
  const mobileRef = h.relay.put(mobileKey, SAMPLE_PNG, 'image/png', 'mobile-only.png');
  await runDeviceLinkInvokeContext(sameAccountContext('ios-device-1'), () =>
    h.queue.enqueue('s-img-mobile', {
      clientId: 'c-img-mobile',
      text: '',
      chatMessage: { clientId: 'c-img-mobile', role: 'user', content: '' },
      files: [{ path: mobileRef, name: 'mobile-only.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: '', images: [{ url: mobileRef, mimeType: 'image/png' }], files: [] }),
    }),
  );
  await waitFor(() => (h.maker.getSession('s-img-mobile')?.sent.length ?? 0) === 1);
  const mobileSession = h.maker.getSession('s-img-mobile');
  const mobileImg = mobileSession.sent[0].find((b: any) => b.type === 'image');
  assert.ok(mobileImg);
  assert.deepEqual(readFileSync(mobileImg.path), SAMPLE_PNG);
  await waitFor(() => h.relay.deleted.includes(mobileKey));

  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext('ios-device-1'), () =>
      h.queue.enqueue('s-img-empty', {
        clientId: 'c-img-empty',
        text: '   ',
        chatMessage: { clientId: 'c-img-empty', role: 'user', content: '   ' },
        files: [],
        persistedContent: JSON.stringify({ text: '   ', images: [], files: [] }),
      }),
    ),
    { code: 'INVALID_PARAMS' },
  );
  assert.equal(h.maker.getSession('s-img-empty'), null);

  const failKey = 'cindy/device-link/owner-a/mobile-only-503.png';
  const failRef = h.relay.put(failKey, SAMPLE_PNG, 'image/png', 'mobile-only-503.png');
  h.relay.overrides.set(failKey, { objectStatus: 503, objectBody: Buffer.from('unavailable') });
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext('ios-device-1'), () =>
      h.queue.enqueue('s-img-fail', {
        clientId: 'c-img-fail',
        text: '',
        chatMessage: { clientId: 'c-img-fail', role: 'user', content: '' },
        files: [{ path: failRef, name: 'mobile-only-503.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
        persistedContent: JSON.stringify({ text: '', images: [{ url: failRef, mimeType: 'image/png' }], files: [] }),
      }),
    ),
    { code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED' },
  );
  assert.equal(h.maker.getSession('s-img-fail'), null);

  const steerKey = 'cindy/device-link/owner-a/steer-only.png';
  const steerRef = h.relay.put(steerKey, SAMPLE_PNG, 'image/png', 'steer-only.png');
  const steered = await runDeviceLinkInvokeContext(sameAccountContext('ios-device-1'), () =>
    h.queue.steer('s-img-mobile', {
      clientId: 'c-steer-only',
      text: '',
      chatMessage: { clientId: 'c-steer-only', role: 'user', content: '' },
      files: [{ path: steerRef, name: 'steer-only.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: '', images: [{ url: steerRef, mimeType: 'image/png' }], files: [] }),
    }),
  );
  assert.equal(steered, true);
  assert.equal(mobileSession.steerMessages.length, 1);
  assert.ok(mobileSession.steerMessages[0].content.find((b: any) => b.type === 'image'));
  await waitFor(() => h.relay.deleted.includes(steerKey));

  const editKey = 'cindy/device-link/owner-a/edit-only.png';
  const editRef = h.relay.put(editKey, SAMPLE_PNG, 'image/png', 'edit-only.png');
  await runDeviceLinkInvokeContext(sameAccountContext('ios-device-1'), () =>
    h.queue.enqueue('s-img-mobile', {
      clientId: 'c-edit-img-only',
      text: 'temporary text',
      chatMessage: { clientId: 'c-edit-img-only', role: 'user', content: 'temporary text' },
      files: [],
      persistedContent: JSON.stringify({ text: 'temporary text', images: [], files: [] }),
    }),
  );
  await runDeviceLinkInvokeContext(sameAccountContext('ios-device-1'), () =>
    h.queue.updateContent('s-img-mobile', 'c-edit-img-only', {
      text: '',
      files: [{ path: editRef, name: 'edit-only.png', category: 'image', ext: '.png', mimeType: 'image/png' }],
      persistedContent: JSON.stringify({ text: '', images: [{ url: editRef, mimeType: 'image/png' }], files: [] }),
    }),
  );
  await waitFor(() => h.relay.deleted.includes(editKey));
  assert.equal(h.queue.projection('s-img-mobile').pendingQueue[0]?.text, '');

  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext('ios-device-1'), () =>
      h.queue.updateContent('s-img-mobile', 'c-edit-img-only', {
        text: '',
        files: [],
        persistedContent: JSON.stringify({ text: '', images: [], files: [] }),
      }),
    ),
    { code: 'INVALID_PARAMS' },
  );

  const originalSend = mobileSession.send;
  let failedOnce = false;
  mobileSession.send = async (text: any, opts: any) => {
    if (!failedOnce) {
      failedOnce = true;
      throw new Error('transient model error');
    }
    return originalSend(text, opts);
  };
  mobileSession.emit({ type: 'done' });
  await waitFor(() => h.queue.projection('s-img-mobile').error !== null);
  await h.queue.retryLastError('s-img-mobile');
  await waitFor(() => mobileSession.sent.length === 3);
  const retriedImg = mobileSession.sent[2].find((b: any) => b.type === 'image');
  assert.ok(retriedImg);
  assert.deepEqual(readFileSync(retriedImg.path), SAMPLE_PNG);

  const directKey = 'cindy/device-link/owner-a/direct-only.png';
  const directRef = h.relay.put(directKey, SAMPLE_PNG, 'image/png', 'direct-only.png');
  await runDeviceLinkInvokeContext(sameAccountContext('ios-device-1'), () =>
    h.queue.send(
      's-img-direct',
      { type: 'user', content: [{ type: 'image', path: directRef, mimeType: 'image/png' }] },
      { id: 's-img-direct', workingDir: h.root },
      {
        persistUserMessage: {
          clientId: 'c-img-direct',
          content: JSON.stringify({ text: '', images: [{ url: directRef, mimeType: 'image/png' }], files: [] }),
        },
      },
    ),
  );
  const directSession = h.maker.getSession('s-img-direct');
  assert.equal(directSession.sent.length, 1);
  assert.deepEqual(readFileSync(directSession.sent[0].find((b: any) => b.type === 'image').path), SAMPLE_PNG);
  await waitFor(() => h.relay.deleted.includes(directKey));
});

test('keeps committed updateContent attachment intact when a later snapshot write fails under profileHold and resume reloads from db', async t => {
  let held = false;
  let triggeredLaterFailure = false;
  let profileRoot = '';
  const makeLease = () => ({
    get profile() { return profileRoot; },
    assertCurrent() {
      if (held) throwIpcError('PRECONDITION_FAILED', 'Writer lease lost under hold');
    },
  });
  let currentLease = makeLease();
  let harness!: Awaited<ReturnType<typeof createRemoteAttachmentHarness>>;
  harness = await createRemoteAttachmentHarness(t, {
    sessionControlAdmission: {
      get profile() { return profileRoot; },
      current: () => currentLease,
    },
    async onPersistQueueSnapshot(sessionId, snapshot, queuePausedByUser) {
      if (
        sessionId === 's-edit-later-fail'
        && !triggeredLaterFailure
        && !queuePausedByUser
        && Array.isArray(snapshot)
        && snapshot.some((entry: any) => entry?.text === 'after-committed')
      ) {
        triggeredLaterFailure = true;
        void harness.queue.stop(sessionId, { keepQueue: true, pauseQueue: true }).catch(() => {});
        await waitFor(() => harness.queue.projection(sessionId).queuePaused === true);
        held = true;
        currentLease = makeLease();
      }
    },
  });
  profileRoot = harness.root;

  await harness.queue.send(
    's-edit-later-fail',
    { type: 'user', content: [{ type: 'text', text: 'running turn' }] },
    { id: 's-edit-later-fail', workingDir: harness.root },
  );
  await harness.queue.enqueue('s-edit-later-fail', {
    clientId: 'c-race',
    text: 'before',
    chatMessage: { clientId: 'c-race', role: 'user', content: 'before' },
    files: [],
    persistedContent: JSON.stringify({ text: 'before', images: [], files: [] }),
  });

  const committedKey = 'cindy/device-link/owner-a/committed-edit.png';
  const committedRef = harness.relay.put(committedKey, SAMPLE_PNG, 'image/png', 'committed-edit.png');
  const committedDocKey = 'cindy/device-link/owner-a/committed-doc.txt';
  const committedDocBytes = Buffer.from('committed-document-payload');
  const committedDocRef = harness.relay.put(committedDocKey, committedDocBytes, 'text/plain', 'committed-doc.txt');
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      harness.queue.updateContent('s-edit-later-fail', 'c-race', {
        text: 'after-committed',
        files: [
          { path: committedRef, name: 'committed-edit.png', category: 'image', ext: '.png', mimeType: 'image/png' },
          { path: committedDocRef, name: 'committed-doc.txt', category: 'file', ext: '.txt', mimeType: 'text/plain' },
        ],
        persistedContent: JSON.stringify({
          text: 'after-committed',
          images: [{ url: committedRef }],
          files: [{ path: committedDocRef, name: 'committed-doc.txt' }],
        }),
      }),
    ),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(triggeredLaterFailure, true);

  held = false;
  await harness.queue.resume('s-edit-later-fail', { resumeExecution: false });
  const reloaded = harness.queue.projection('s-edit-later-fail').pendingQueue[0];
  assert.equal(reloaded?.text, 'after-committed');
  const reloadedImgPath = reloaded?.files?.[0]?.path;
  const reloadedDocPath = reloaded?.files?.[1]?.path;
  assert.ok(reloadedImgPath);
  assert.ok(reloadedDocPath);
  assert.deepEqual(readFileSync(reloadedDocPath), committedDocBytes);
  assert.deepEqual(readFileSync(reloadedImgPath), SAMPLE_PNG);
  await waitFor(() => harness.relay.deleted.includes(committedKey) && harness.relay.deleted.includes(committedDocKey));

  await harness.queue.resume('s-edit-later-fail');
  const session = harness.maker.getSession('s-edit-later-fail');
  await waitFor(() => session.sent.length === 2);
  const sentImg = session.sent[1].find((b: any) => b.type === 'image');
  assert.ok(sentImg);
  assert.deepEqual(readFileSync(sentImg.path), SAMPLE_PNG);
  const sentFile = session.sent[1].find((b: any) => b.type === 'file');
  assert.ok(sentFile);
  assert.deepEqual(readFileSync(sentFile.path), committedDocBytes);
});

test('reconciles pending updateContent attachments against reloaded db snapshot on resume', async t => {
  let held = false;
  let profileRoot = '';
  const makeLease = () => ({
    get profile() { return profileRoot; },
    assertCurrent() {
      if (held) throwIpcError('PRECONDITION_FAILED', 'Writer lease lost');
    },
  });
  let currentLease = makeLease();
  let failBeforeWrite = false;
  let failAfterWrite = false;
  const harness = await createRemoteAttachmentHarness(t, {
    sessionControlAdmission: {
      get profile() { return profileRoot; },
      current: () => currentLease,
    },
    persistQueueError: () => (failBeforeWrite ? new Error('db write failed before commit') : null),
    onPersistQueueSnapshot() {
      if (failAfterWrite) {
        failAfterWrite = false;
        throw new Error('post-commit callback failed');
      }
    },
  });
  profileRoot = harness.root;

  await harness.queue.send(
    's-edit-reconcile',
    { type: 'user', content: [{ type: 'text', text: 'running turn' }] },
    { id: 's-edit-reconcile', workingDir: harness.root },
  );
  await harness.queue.enqueue('s-edit-reconcile', {
    clientId: 'c-rec',
    text: 'initial',
    chatMessage: { clientId: 'c-rec', role: 'user', content: 'initial' },
    files: [],
    persistedContent: JSON.stringify({ text: 'initial', images: [], files: [] }),
  });
  await harness.queue.stop('s-edit-reconcile', { keepQueue: true, pauseQueue: true });

  const uncommittedKey = 'cindy/device-link/owner-a/uncommitted.txt';
  const uncommittedRef = harness.relay.put(uncommittedKey, Buffer.from('uncommitted-payload'), 'text/plain', 'uncommitted.txt');
  const imagesDir = path.join(harness.root, 'cc-agent', 'images', 's-edit-reconcile');
  failBeforeWrite = true;
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      harness.queue.updateContent('s-edit-reconcile', 'c-rec', {
        text: 'never-committed',
        files: [{ path: uncommittedRef, name: 'uncommitted.txt', category: 'file', ext: '.txt', mimeType: 'text/plain' }],
        persistedContent: JSON.stringify({ text: 'never-committed', images: [], files: [{ path: uncommittedRef, name: 'uncommitted.txt' }] }),
      }),
    ),
    /db write failed before commit/,
  );
  failBeforeWrite = false;
  const stagedUncommitted = readdirSync(imagesDir).filter(name => name.endsWith('.txt'));
  assert.equal(stagedUncommitted.length, 1);

  currentLease = makeLease();
  await harness.queue.resume('s-edit-reconcile', { resumeExecution: false });
  assert.equal(harness.queue.projection('s-edit-reconcile').pendingQueue[0]?.text, 'initial');
  assert.equal(existsSync(path.join(imagesDir, stagedUncommitted[0])), false);
  assert.equal(harness.relay.deleted.includes(uncommittedKey), false);

  const committedKey = 'cindy/device-link/owner-a/post-commit.txt';
  const committedBytes = Buffer.from('post-commit-payload');
  const committedRef = harness.relay.put(committedKey, committedBytes, 'text/plain', 'post-commit.txt');
  failAfterWrite = true;
  await assert.rejects(
    runDeviceLinkInvokeContext(sameAccountContext(), () =>
      harness.queue.updateContent('s-edit-reconcile', 'c-rec', {
        text: 'committed-before-throw',
        files: [{ path: committedRef, name: 'post-commit.txt', category: 'file', ext: '.txt', mimeType: 'text/plain' }],
        persistedContent: JSON.stringify({ text: 'committed-before-throw', images: [], files: [{ path: committedRef, name: 'post-commit.txt' }] }),
      }),
    ),
    /post-commit callback failed/,
  );

  currentLease = makeLease();
  await harness.queue.resume('s-edit-reconcile', { resumeExecution: false });
  const reloaded = harness.queue.projection('s-edit-reconcile').pendingQueue[0];
  assert.equal(reloaded?.text, 'committed-before-throw');
  const reloadedPath = reloaded?.files?.[0]?.path;
  assert.ok(reloadedPath);
  assert.deepEqual(readFileSync(reloadedPath), committedBytes);
  await waitFor(() => harness.relay.deleted.includes(committedKey));

  await harness.queue.resume('s-edit-reconcile');
  const session = harness.maker.getSession('s-edit-reconcile');
  await waitFor(() => session.sent.length === 2);
  const sentFile = session.sent[1].find((b: any) => b.type === 'file');
  assert.ok(sentFile);
  assert.deepEqual(readFileSync(sentFile.path), committedBytes);
});

async function restoredRelayImage(t: TestContext, storedRef?: string) {
  const h = await createRemoteAttachmentHarness(t);
  const id = 's-restored';
  const clientId = 'c-restored';
  const key = 'cindy/device-link/owner-a/original.png';
  const original = storedRef ?? h.relay.put(key, SAMPLE_PNG, 'image/png', 'original.png');
  const message = (text: string, ref = original) => ({
    clientId,
    text,
    workingDir: h.root,
    model: 'test-model',
    permissionMode: 'ask',
    chatMessage: { clientId, role: 'user', content: text, createdAt: new Date(0).toISOString() },
    files: [{ id: 'image', path: ref, url: ref, name: 'original.png', category: 'image', ext: '.png', size: SAMPLE_PNG.length, mimeType: 'image/png' }],
    persistedContent: JSON.stringify({ text, images: [{ url: ref, mimeType: 'image/png', originalName: 'original.png' }], files: [] }),
    createOpts: { agentKind: 'claude-code', model: 'test-model', workingDir: h.root },
  });
  h.queueSnapshots.set(id, { items: [message('Look')], queuePausedByUser: true });
  await h.queue.ensureQueueRestored(id);
  const pending = () => h.queue.projection(id).pendingQueue;
  assert.equal(pending()[0]?.files?.[0]?.url, original);
  return {
    ...h, id, clientId, key, ref: original, pending,
    edit: (ref?: string) => h.queue.updateContent(id, clientId, message('Look closer', ref)),
    async deliver() {
      await h.queue.resume(id);
      await waitFor(() => h.maker.getSession(id)?.sent.length === 1);
      const image = h.maker.getSession(id).sent[0].find((block: any) => block.type === 'image');
      return readFileSync(image.path);
    },
  };
}

test('an incomplete download while editing a queued message keeps the image that message still needs', async t => {
  const h = await restoredRelayImage(t);
  h.relay.overrides.set(h.key, { objectStatus: 200, objectBody: SAMPLE_PNG.subarray(0, 20) });
  await assert.rejects(h.edit(), (error: any) => error?.code === 'DEVICE_LINK_MEDIA_TRANSFER_FAILED');
  await flushEventLoop();
  assert.equal(h.pending()[0]?.text, 'Look');
  assert.deepEqual(h.relay.deleted, []);
  h.relay.overrides.delete(h.key);
  assert.deepEqual(await h.deliver(), SAMPLE_PNG);
});

test('an edit refused after its download keeps the image the queued message still needs', async t => {
  const h = await restoredRelayImage(t);
  const holder = {
    document: 'document', desktopInstance: 'desktop', desktopGeneration: 1, ownerGeneration: 1,
    pid: process.pid, startedAt: 1, acquisition: 'acquisition', revision: 1,
  };
  const handle = await h.queue.acquirePendingEdit(h.id, h.clientId, holder);
  await h.edit();
  await flushEventLoop();
  assert.deepEqual(h.relay.downloaded, [h.key]);
  assert.equal(h.pending()[0]?.text, 'Look');
  assert.deepEqual(h.relay.deleted, []);
  await h.queue.confirmPendingEdit(h.id, h.clientId, handle, undefined);
  assert.deepEqual(await h.deliver(), SAMPLE_PNG);
});

test('an applied edit removes the original image once the queued message has its own copy', async t => {
  const h = await restoredRelayImage(t);
  await h.edit();
  assert.equal(h.pending()[0]?.text, 'Look closer');
  assert.notEqual(h.pending()[0]?.files?.[0]?.url, h.ref);
  await waitFor(() => h.relay.deleted.includes(h.key));
  assert.deepEqual(await h.deliver(), SAMPLE_PNG);
});

for (const [name, storedRef] of [
  ['sent directly from another computer', 'cindy-peer-attach://transfer-1?name=original.png'],
  ['with a damaged address', 'cindy-oss-attach://'],
]) {
  test(`replacing an attachment this computer cannot read (${name}) still works`, async t => {
    const h = await restoredRelayImage(t, storedRef);
    const replacement = h.relay.put('cindy/device-link/owner-a/replacement.png', SAMPLE_PNG, 'image/png', 'replacement.png');
    await h.edit(replacement);
    assert.equal(h.pending()[0]?.text, 'Look closer');
    assert.deepEqual(await h.deliver(), SAMPLE_PNG);
  });
}

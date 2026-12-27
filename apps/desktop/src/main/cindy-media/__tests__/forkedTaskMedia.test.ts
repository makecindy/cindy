import { useIsolatedOutboxRoot } from './isolatedOutboxRoot.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type { DbClient } from '../../localDb/client/DbClient';
import type { SharedTaskPeerCapture } from '../../device-link/sharedTaskDispatch';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.root } }));

const schema = await import('../../localDb/schema');
const { runMigrationReplay } = await import('../../localDb/migrationRunner');
const { createBetterSqliteDatabase } = await import('../../localDb/betterSqliteFactory');
const { createDbClientForHandle } = await import('../../localDb/client/createDbClientForHandle');
const { createDbClient } = await import('../../localDb/client/DbClient');
const { clearCurrentDbClient, setCurrentDbClient } = await import('../../localDb/client/current');
const { configureOwnerContext } = await import('../../ownerContext');
const { configureUserDataDir } = await import('../../userDataPath');
const { createForkOrchestration } = await import('../../maker-orchestration/fork');
const { assertSharedTaskMedia } = await import('../../device-link/sharedTaskMediaAccess');
const { chatAttachmentOrigin } = await import('../attachmentGrantGate');
const { commitMessageMediaRefs, ingestChatImageBuffer } = await import('../chatAttachments');
const { reconcileSessionMediaRefsForDeletedSessions } = await import('../sessionCleanup');
const { createStorageIpcHandlers } = await import('../storageIpc');
const blobStore = await import('../blobStore.desktop');
const ledger = await import('../ledger');

let template = '';
let drizzleDir = '';
let client: DbClient;

const forks = createForkOrchestration({
  getMaker: () => ({ forkSdkSession: async () => ({ newSdkSessionId: 'native-fork', uuidMap: new Map() }) }),
  resolveHandoffWindow: async () => null,
  sharedTask: {} as never,
});

async function openClient(inline: boolean) {
  const dbPath = path.join(state.root, 'task.db');
  if (client) await closeClient();
  if (inline) {
    client = await createDbClient({ userId: 'owner', dbPath, drizzleDir, useInlineWorker: true,
      betterSqliteModulePath: require.resolve('better-sqlite3') });
  } else {
    const db = new Database(dbPath);
    db.pragma('foreign_keys = ON');
    client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }), dispose: async () => { db.close(); } });
  }
  setCurrentDbClient(client, 'owner');
}

async function closeClient() {
  clearCurrentDbClient(client);
  await client.dispose();
}

beforeAll(() => {
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-fork-media-template-'));
  drizzleDir = path.join(template, 'drizzle');
  fs.cpSync(path.resolve(__dirname, '../../../../drizzle'), drizzleDir, { recursive: true });
  const vectors = path.join(drizzleDir, '0034_add_chat_embedding_vec.sql');
  fs.writeFileSync(vectors, fs.readFileSync(vectors, 'utf8')
    .replace(/CREATE VIRTUAL TABLE (\S+) USING vec0\([^)]*\)/, 'CREATE TABLE $1 (embedding BLOB)'));
  const db = createBetterSqliteDatabase(path.join(template, 'task.db'));
  runMigrationReplay(db, { drizzleDir });
  db.close();
}, 60_000);
afterAll(() => fs.rmSync(template, { recursive: true, force: true }));

beforeEach(async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-fork-media-'));
  fs.copyFileSync(path.join(template, 'task.db'), path.join(state.root, 'task.db'));
  configureUserDataDir(state.root);
  configureOwnerContext({ read: () => ({ dataOwnerId: 'owner', generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => state.root });
  useIsolatedOutboxRoot(state.root);
  await openClient(false);
});
afterEach(async () => {
  await closeClient();
  client = undefined as never;
  fs.rmSync(state.root, { recursive: true, force: true });
});

async function addTask(id: string, agentKind = 'pi') {
  await client.exec(
    "INSERT INTO sessions (id, title, model, agent_kind, sdk_session_id, status, last_turn_ended_at, created_at, updated_at) VALUES (?, ?, 'model', ?, 'native', 'active', 900, 1, 1)",
    [id, id, agentKind],
  );
}

async function addImage(name: string) {
  const { url } = await ingestChatImageBuffer({ buffer: Buffer.from(name), mimeType: 'image/png' }, client.drizzle);
  return { url, hash: blobStore.parseBlobUrl(url)!.hash, file: blobStore.resolveSafe(url).absPath };
}

async function addMessage(session: string, id: string, role: string, content: unknown, createdAt: number) {
  await client.exec(
    'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, id, session, role, JSON.stringify(content), createdAt],
  );
  await commitMessageMediaRefs({ sessionId: session, role, content }, client.drizzle);
}

async function seedTask(agentKind?: string) {
  await addTask('source', agentKind);
  const sent = await addImage('sent');
  const made = await addImage('made');
  await addMessage('source', 'question', 'user', { text: 'look', images: [{ url: sent.url }] }, 100);
  await addMessage('source', 'tool', 'tool_result', { xdt_media_produced: [made.url] }, 101);
  await addMessage('source', 'answer', 'assistant', 'done', 102);
  return { sent, made };
}

function guestOpens(sessionId: string, url: string) {
  return assertSharedTaskMedia(url, {
    author: { sharedTaskId: 'shared', sessionId, memberId: 'm', accountId: 'u', displayName: 'Guest' },
    isCurrent: () => true, authorize: () => true,
  } as SharedTaskPeerCapture, blobStore.parseBlobUrl);
}

function refs(sessionId: string) {
  return client.query<{ hash: string; ref_kind: string }>(
    'SELECT hash, ref_kind FROM media_refs WHERE ref_id = ? ORDER BY hash', [sessionId]);
}

async function deleteTask(sessionId: string) {
  await client.tx('sessions.setTerminalStatus', { sessionId, status: 'deleted' });
  await reconcileSessionMediaRefsForDeletedSessions({
    db: client.drizzle, isOwnerCurrent: () => true, withSessionLock: (_id, task) => task(),
  });
}

async function cleanStorage() {
  await client.exec('UPDATE media_blobs SET created_at = 1, last_access_at = 1');
  const storage = createStorageIpcHandlers({
    db: client.drizzle, legacyRootDir: path.join(state.root, 'legacy'),
    getQueueScanTexts: () => [], loadSnapshotPayloads: async () => [],
  });
  const { zeroRef } = await storage.scan({ draftUrls: [] });
  await storage.cleanup({
    draftUrls: [], zeroRefHashes: zeroRef.hashes, evictCacheHashes: [], deadDirNames: [], cleanTmpFiles: false,
  });
}

it.each([false, true])('lets a guest open only the images a fork copied (inline worker: %s)', async (inline) => {
  const { sent, made } = await seedTask();
  const undone = await addImage('undone');
  const later = await addImage('later');
  await addMessage('source', 'undone', 'user', { images: [{ url: undone.url }] }, 103);
  await client.exec("UPDATE messages SET rewind_at = 104 WHERE id = 'undone'");
  await addMessage('source', 'next', 'user', { images: [{ url: later.url }] }, 200);
  if (inline) await openClient(true);

  const fork = await forks.forkSessionAtMessage('source', 'next');

  for (const image of [sent, made]) await expect(guestOpens(fork.id, image.url)).resolves.toBeUndefined();
  for (const image of [undone, later]) await expect(guestOpens(fork.id, image.url)).rejects.toThrow('PERMISSION_DENIED');
  expect(await refs('source')).toHaveLength(4);
});

it.each([
  ['side chat', 'pi', () => forks.createSideChat('source')],
  ['recovery fork', 'codex', () => forks.forkSessionStripEncrypted('source')],
] as const)('registers copied images for a %s', async (_name, agentKind, open) => {
  const { sent, made } = await seedTask(agentKind);
  const fork = await open();
  for (const image of [sent, made]) await expect(guestOpens(fork.id, image.url)).resolves.toBeUndefined();
});

it('keeps the images and their origin until the last task using them is deleted', async () => {
  const { sent, made } = await seedTask();
  const fork = await forks.forkSessionAtMessage('source', 'answer');
  const second = await forks.forkSessionAtMessage(fork.id, (await client.queryOne<{ client_id: string }>(
    "SELECT client_id FROM messages WHERE session_id = ? AND role = 'assistant'", [fork.id]))!.client_id);

  await deleteTask('source');
  await deleteTask(fork.id);
  await cleanStorage();
  for (const image of [sent, made]) {
    expect(fs.existsSync(image.file)).toBe(true);
    await expect(guestOpens(second.id, image.url)).resolves.toBeUndefined();
  }
  expect(await chatAttachmentOrigin(sent.hash, client.drizzle)).toBe('user');
  expect(await chatAttachmentOrigin(made.hash, client.drizzle)).toBe('tool');

  await deleteTask(second.id);
  expect(await refs(second.id)).toEqual([]);
  await cleanStorage();
  for (const image of [sent, made]) expect(fs.existsSync(image.file)).toBe(false);
});

it('does not widen access to images of an imported task', async () => {
  await addTask('source');
  const image = await addImage('imported');
  await client.exec(
    'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ['question', 'question', 'source', 'user', JSON.stringify({ files: ['/profile/blobs/' + image.hash + '.png'] }), 100],
  );
  await ledger.addRef({ hash: image.hash, refKind: 'import', refId: 'source', originKind: 'user' }, client.drizzle);
  await addMessage('source', 'answer', 'assistant', 'done', 101);
  const fork = await forks.forkSessionAtMessage('source', 'answer');

  expect(await refs(fork.id)).toEqual([{ hash: image.hash, ref_kind: 'import' }]);
  expect(await chatAttachmentOrigin(image.hash, client.drizzle)).toBeNull();
  await expect(guestOpens(fork.id, image.url)).rejects.toThrow('PERMISSION_DENIED');
  await deleteTask('source');
  await cleanStorage();
  expect(fs.existsSync(image.file)).toBe(true);
});

it.each([false, true])('creates no fork when its images cannot be registered (inline worker: %s)', async (inline) => {
  await seedTask();
  await client.exec("CREATE TRIGGER refuse_refs BEFORE INSERT ON media_refs BEGIN SELECT RAISE(ABORT, 'refs refused'); END");
  if (inline) await openClient(true);
  await expect(forks.forkSessionAtMessage('source', 'answer')).rejects.toThrow('refs refused');
  expect(await client.query('SELECT id FROM sessions')).toEqual([{ id: 'source' }]);
  expect(await client.query("SELECT id FROM messages WHERE session_id <> 'source'")).toEqual([]);
});

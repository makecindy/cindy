import { useIsolatedOutboxRoot } from './isolatedOutboxRoot.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import JSZip from 'jszip';
import type { DbClient } from '../../localDb/client/DbClient';
import type { SharedTaskPeerCapture } from '../../device-link/sharedTaskDispatch';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.root, getVersion: () => '9.9.9' } }));
vi.mock('../../device-link/sharedTaskRuntime.js', () => ({ closeSharedTaskForTask: async () => undefined }));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  resolveNewTaskDefaultModelRoute: async () => ({ model: 'model', providerId: 'provider' }),
}));

const { buildPersistedUserContent } = await import('../../im/messagePersistenceCore');
const { imAttachmentsRoot, removeImSessionAttachmentDirs } = await import('../../im/shared/inboundFileStaging');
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
const { ingestMedia } = await import('../ingest');
const { commitShareImport, inspectShareFile } = await import('../../session-share/sessionShareImport');
const { buildPlainFile } = await import('../../session-share/xdtshareCrypto');
const { installImportRuntime } = await import('../../session-import/sessionImportOwnership');
const { createMessageSink } = await import('../../session-import/writer');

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

function imDir(id: string) {
  return path.join(imAttachmentsRoot(), 'telegram', 'sessions', id);
}

async function documentMessage(id: string, created: number, extra?: string) {
  fs.mkdirSync(imDir('source'), { recursive: true });
  const doc = path.join(imDir('source'), id + '.pdf');
  fs.writeFileSync(doc, id);
  const content = buildPersistedUserContent('read', [doc, ...(extra ? [extra] : [])].map(absPath => ({
    kind: 'file', absPath, mimeType: 'application/pdf', originalName: path.basename(absPath), size: 3,
  })));
  await addMessage('source', id, 'user', content, created);
  return doc;
}

async function copiedFiles(id: string): Promise<string[]> {
  const rows = await client.query<{ content: string }>("SELECT content FROM messages WHERE session_id=? AND role='user'", [id]);
  return rows.flatMap(row => JSON.parse(row.content).files?.map((file: { path: string }) => file.path) ?? []);
}

it.each([false, true])('keeps inbound documents across two forks and parent cleanup (inline=%s)', async inline => {
  await addTask('source');
  await documentMessage('doc', 100);
  await addMessage('source', 'answer', 'assistant', 'done', 101);
  if (inline) await openClient(true);
  const b = await forks.forkSessionAtMessage('source', 'answer');
  const answer = await client.queryOne<{ client_id: string }>("SELECT client_id FROM messages WHERE session_id=? AND role='assistant'", [b.id]);
  const c = await forks.forkSessionAtMessage(b.id, answer!.client_id);
  for (const id of ['source', b.id]) {
    expect(fs.existsSync(imDir(id))).toBe(true);
    await deleteTask(id);
    await removeImSessionAttachmentDirs(id);
    expect(fs.existsSync(imDir(id))).toBe(false);
  }
  const [file] = await copiedFiles(c.id);
  expect(path.dirname(file!)).toBe(imDir(c.id));
  expect(fs.readFileSync(file!, 'utf8')).toBe('doc');
});

it('copies inbound documents only for included rows and leaves external files alone', async () => {
  await addTask('source');
  const external = path.join(state.root, 'external.pdf');
  fs.writeFileSync(external, 'external');
  await documentMessage('cleared', 10);
  await client.exec("UPDATE sessions SET cleared_at=10 WHERE id='source'");
  await documentMessage('rewound', 20);
  await client.exec("UPDATE messages SET rewind_at=21 WHERE id='rewound'");
  await documentMessage('current', 30, external);
  await addMessage('source', 'answer', 'assistant', 'done', 31);
  await documentMessage('later', 32);
  const child = await forks.forkSessionAtMessage('source', 'later');
  const [doc, outside] = await copiedFiles(child.id);
  expect(fs.readdirSync(imDir(child.id))).toEqual([path.basename(doc!)]);
  expect(fs.readFileSync(doc!, 'utf8')).toBe('current');
  expect(outside).toBe(external);
  await removeImSessionAttachmentDirs(child.id);
  expect(fs.readFileSync(external, 'utf8')).toBe('external');
});

it('rolls back inbound documents on transaction failure and retains image references on retry', async () => {
  await addTask('source');
  const doc = await documentMessage('doc', 90);
  const image = await addImage('image');
  await addMessage('source', 'picture', 'user', { images: [{ url: image.url }] }, 100);
  await addMessage('source', 'answer', 'assistant', 'done', 101);
  await client.exec("CREATE TRIGGER refuse_refs BEFORE INSERT ON media_refs BEGIN SELECT RAISE(ABORT, 'refs refused'); END");
  await expect(forks.forkSessionAtMessage('source', 'answer')).rejects.toThrow('refs refused');
  expect(fs.readdirSync(path.dirname(imDir('source')))).toEqual(['source']);
  expect(fs.readFileSync(doc, 'utf8')).toBe('doc');
  await client.exec('DROP TRIGGER refuse_refs');
  const child = await forks.forkSessionAtMessage('source', 'answer');
  await expect(guestOpens(child.id, image.url)).resolves.toBeUndefined();
  expect(path.dirname((await copiedFiles(child.id))[0]!)).toBe(imDir(child.id));
});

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

const sharedImage = (name: string) => `cindy-media://blobs/${createHash('sha256').update(name).digest('hex')}.png`;
const imageFile = (name: string) => blobStore.resolveSafe(sharedImage(name)).absPath;
const OLD_IMAGE = 'xdt-image://sender-task/old.png';

async function importTeam(urls: { lead: string[]; member: string[] }, contents: Record<string, string>) {
  const zip = new JSZip();
  const task = (prefix: string, images: string[]) => {
    zip.file(`${prefix}session.json`, JSON.stringify({ model: 'model', createdAt: 1, userSendAt: 1 }));
    zip.file(`${prefix}messages.jsonl`, [
      ['user', { text: 'look', images: images.map(url => ({ url })) }], ['assistant', 'done'],
    ].map(([role, content], index) => JSON.stringify({
      id: `${prefix}${index}`, clientId: `${prefix}${index}`, role, content: JSON.stringify(content),
      toolUseId: null, agentMeta: null, agentKind: 'cc', createdAt: 100 + index, rewindAt: null,
    })).join('\n'));
  };
  task('', urls.lead);
  task('orca/workers/0/', urls.member);
  zip.file('media-map.json', JSON.stringify({ entries: Object.entries(contents).map(([url, content], index) => {
    const zipPath = `media/${index}.png`;
    zip.file(zipPath, content);
    return { url, scheme: url.split(':')[0], kind: url === OLD_IMAGE ? 'image' : 'blob', zipPath, filename: path.basename(url) };
  }) }));
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 2, minReaderVersion: 2, appVersion: '9.9.9', platform: 'linux', exportedAt: '2026-07-04T00:00:00.000Z',
    agentKind: 'cc', title: 'Shared', workspaceKind: 'project', originalWorkingDir: '/original', sdkSessionIds: [],
    activeSdkSessionId: null, exportFidelity: 'db-only', counts: { messages: 2, media: Object.keys(contents).length },
    entries: [], transcripts: [],
    orca: { teamStatus: 'active', workers: [{
      index: 0, agentKind: 'cc', title: 'Member', role: 'developer', label: 'dev', status: 'idle', focused: false,
      sdkSessionIds: [], activeSdkSessionId: null, counts: { messages: 2 }, transcripts: [],
    }] },
  }));
  const file = path.join(state.root, 'team.cindyshare');
  fs.writeFileSync(file, buildPlainFile(await zip.generateAsync({ type: 'nodebuffer' })));
  const { draftId } = await inspectShareFile(file);
  const { sessionId: lead } = await commitShareImport({ draftId, workingDir: state.root }, {
    dbClient: client, assertStillValid: () => undefined,
    refCompensationScope: { journalDir: path.join(state.root, 'refs'), ownerStorageKey: 'a'.repeat(20), assertStillValid: () => undefined },
  });
  const { id: member } = (await client.queryOne<{ id: string }>(
    'SELECT w.session_id AS id FROM orca_workers w JOIN orca_teams t ON t.id = w.team_id WHERE t.lead_session_id = ?', [lead]))!;
  return { lead, member };
}

const teamImages = { [sharedImage('lead')]: 'lead', [sharedImage('member')]: 'member', [sharedImage('both')]: 'both', [OLD_IMAGE]: 'old' };
const importTeamImages = () => importTeam({
  lead: [sharedImage('lead'), sharedImage('both'), OLD_IMAGE], member: [sharedImage('member'), sharedImage('both')],
}, teamImages);

it('lets a guest open only the images shown in each task of a shared file', async () => {
  await addTask('other');
  const { lead, member } = await importTeamImages();
  await client.exec("UPDATE sessions SET sdk_session_id = 'native', last_turn_ended_at = 900 WHERE id = ?", [lead]);
  const fork = await forks.forkSessionAtMessage(lead, (await client.queryOne<{ client_id: string }>(
    "SELECT client_id FROM messages WHERE session_id = ? AND role = 'assistant'", [lead]))!.client_id);
  const opens = Object.fromEntries(await Promise.all(Object.entries({ lead, member, fork: fork.id, other: 'other' })
    .map(async ([name, id]) => [name, (await Promise.all(Object.values(teamImages).map(async image =>
      await guestOpens(id, sharedImage(image)).then(() => [image], () => [])))).flat()])));
  expect(opens).toEqual({ lead: ['lead', 'both', 'old'], member: ['member', 'both'], fork: ['lead', 'both', 'old'], other: [] });
  expect(await chatAttachmentOrigin(blobStore.parseBlobUrl(sharedImage('lead'))!.hash, client.drizzle)).toBeNull();
});

it('keeps the images of an imported member after its lead is deleted', async () => {
  const { lead, member } = await importTeamImages();
  await deleteTask(lead);
  await cleanStorage();
  expect(Object.values(teamImages).filter(name => fs.existsSync(imageFile(name)))).toEqual(['member', 'both']);
  await expect(guestOpens(member, sharedImage('both'))).resolves.toBeUndefined();
  await deleteTask(member);
  await cleanStorage();
  expect(Object.values(teamImages).filter(name => fs.existsSync(imageFile(name)))).toEqual([]);
});

it('leaves no image registered when a shared file cannot be imported', async () => {
  await client.exec("CREATE TRIGGER refuse_messages BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'messages refused'); END");
  await expect(importTeamImages()).rejects.toThrow('messages refused');
  expect(Object.values(teamImages).every(name => fs.existsSync(imageFile(name)))).toBe(true);
  expect(await client.query('SELECT ref_id FROM media_refs')).toEqual([]);
});

it('lets a guest open an image from imported local history only in that task', async () => {
  await addTask('history');
  await addTask('other');
  installImportRuntime({ media: async () => ({ ingest: ingestMedia, refs: commitMessageMediaRefs }) } as never);
  const sink = createMessageSink({ sessionId: 'history', agentKind: 'cc' });
  await sink.push({
    key: 'question', role: 'user', content: 'look', createdAt: 100,
    images: [{ mimeType: 'image/png', base64Data: Buffer.from('history').toString('base64') }],
  });
  await sink.flush();
  const row = await client.queryOne<{ content: string }>("SELECT content FROM messages WHERE session_id = 'history'");
  expect(JSON.parse(row!.content).images[0].url).toBe(sharedImage('history'));
  await expect(guestOpens('history', sharedImage('history'))).resolves.toBeUndefined();
  await expect(guestOpens('other', sharedImage('history'))).rejects.toThrow('PERMISSION_DENIED');
});

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import JSZip from 'jszip';
import { findClaudeSessionJsonl } from '@cindy/maker-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../../localDb/client/DbClient';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.root, getVersion: () => '9.9.9' } }));
vi.mock('../../device-link/sharedTaskRuntime.js', () => ({ closeSharedTaskForTask: async () => undefined }));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  resolveNewTaskDefaultModelRoute: async () => ({ model: 'model', providerId: 'provider' }),
}));

const schema = await import('../../localDb/schema');
const { runMigrationReplay } = await import('../../localDb/migrationRunner');
const { createBetterSqliteDatabase } = await import('../../localDb/betterSqliteFactory');
const { createDbClientForHandle } = await import('../../localDb/client/createDbClientForHandle');
const { clearCurrentDbClient, setCurrentDbClient } = await import('../../localDb/client/current');
const { configureOwnerContext } = await import('../../ownerContext');
const { configureUserDataDir } = await import('../../userDataPath');
const { commitShareImport, inspectShareFile } = await import('../sessionShareImport');
const { buildPlainFile } = await import('../xdtshareCrypto');

type Kind = 'cc' | 'pi' | 'codex';
type Turn = [role: string, text: string];

const NATIVE = 'aaaaaaaa-1111-4222-8333-444444444444';
const EARLIER = 'bbbbbbbb-1111-4222-8333-444444444444';

function piPortableSessionId(content: string) {
  return `pi-${createHash('sha256').update(content).digest('hex').slice(0, 32)}.jsonl`;
}

let template = '';
let client: DbClient;
let raw: Database.Database;
let project = '';
let projectsRoot = '';
let codexHome = '';
let codexStateDbPath = '';

function transcript(kind: Kind, id: string, turns: Turn[]) {
  const header = kind === 'pi'
    ? [{ type: 'session', id, cwd: '/original' }]
    : kind === 'codex'
      ? [{ type: 'session_meta', payload: { id, session_id: id } }]
      : [];
  return [...header, ...turns.map(([role, text]) => ({ type: role, sessionId: id, text }))]
    .map(line => `${JSON.stringify(line)}\n`).join('');
}

async function share(kind: Kind, turns: Turn[], earlier?: Turn[]) {
  const zip = new JSZip();
  const native = [{ id: NATIVE, turns }, ...(earlier ? [{ id: EARLIER, turns: earlier }] : [])];
  const transcripts = native.map(({ id, turns }) => {
    const content = transcript(kind, id, turns);
    const sdkSessionId = kind === 'pi' ? piPortableSessionId(content) : id;
    const file = kind === 'cc'
      ? `transcripts/claude/${id}.jsonl`
      : kind === 'pi'
        ? `transcripts/pi/${sdkSessionId}`
        : `transcripts/codex/rollout-2026-07-04T00-00-00-${id}.jsonl`;
    zip.file(file, content);
    return { sdkSessionId, path: file, nativeId: id };
  });
  const portableId = new Map(transcripts.map(({ nativeId, sdkSessionId }) => [nativeId, sdkSessionId]));
  if (kind === 'codex') {
    zip.file('codex-state/thread.json', JSON.stringify({
      threads: [{ id: NATIVE, cwd: '/original', rollout_path: `/original/rollout-2026-07-04T00-00-00-${NATIVE}.jsonl` }],
      threadDynamicTools: [{ thread_id: NATIVE, tool_name: 'browser' }],
      threadSpawnEdges: [],
    }));
  }
  zip.file('session.json', JSON.stringify({ model: 'model', createdAt: 1, userSendAt: 1 }));
  zip.file('messages.jsonl', native.toReversed().flatMap(({ id, turns }) => turns.map(([role, text]) => ({
    id: text, clientId: text, role, content: JSON.stringify(text), toolUseId: null,
    agentMeta: JSON.stringify({ sdkSessionId: portableId.get(id)! }), agentKind: kind, rewindAt: null,
  }))).map((message, index) => JSON.stringify({ ...message, createdAt: 100 + index })).join('\n'));
  zip.file('media-map.json', JSON.stringify({ entries: [] }));
  const active = portableId.get(NATIVE)!;
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 1, minReaderVersion: 1, appVersion: '9.9.9', platform: 'linux',
    exportedAt: '2026-07-04T00:00:00.000Z', agentKind: kind, title: 'Shared', workspaceKind: 'project',
    originalWorkingDir: '/original', sdkSessionIds: transcripts.map(entry => entry.sdkSessionId),
    activeSdkSessionId: active, exportFidelity: 'full', counts: { messages: turns.length, media: 0 },
    entries: [], transcripts: transcripts.map(({ sdkSessionId, path: file }) => ({ sdkSessionId, path: file })),
  }));
  const file = path.join(state.root, `${Math.random()}.xdtshare`);
  fs.writeFileSync(file, buildPlainFile(await zip.generateAsync({ type: 'nodebuffer' })));
  return file;
}

async function importShare(file: string, overwrite = false) {
  const draft = await inspectShareFile(file);
  if (draft.encrypted) throw Error('unexpected encrypted share');
  const result = await commitShareImport({
    draftId: draft.draftId, workingDir: project, projectsRootOverride: projectsRoot, overwrite,
  }, {
    dbClient: client, assertStillValid: () => undefined,
    refCompensationScope: { journalDir: path.join(state.root, 'refs'), ownerStorageKey: 'a'.repeat(20), assertStillValid: () => undefined },
  });
  return result.sessionId;
}

const messages = (task: string) => raw
  .prepare('SELECT content FROM messages WHERE session_id = ? ORDER BY created_at').pluck().all(task)
  .map(content => JSON.parse(content as string) as string);
const resumeId = (task: string) =>
  raw.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').pluck().get(task) as string;
const status = (task: string) => raw.prepare('SELECT status FROM sessions WHERE id = ?').pluck().get(task);
const deleteTask = (task: string) => raw.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run(task);

function codexRolloutPath(id: string) {
  const db = new Database(codexStateDbPath, { readonly: true });
  try {
    return db.prepare('SELECT rollout_path FROM threads WHERE id = ?').pluck().get(id) as string;
  } finally {
    db.close();
  }
}

async function historyFile(kind: Kind, id: string) {
  if (kind === 'pi') return id;
  if (kind === 'codex') return codexRolloutPath(id);
  return (await findClaudeSessionJsonl(id, project, projectsRoot))!;
}

async function nextTurnHistory(kind: Kind, task: string) {
  return historyOf(await historyFile(kind, resumeId(task)));
}

function historyOf(file: string) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .flatMap(line => typeof line.text === 'string' ? [line.text as string] : []);
}

async function keepChatting(kind: Kind, task: string, text: string) {
  const file = await historyFile(kind, resumeId(task));
  fs.appendFileSync(file, `${JSON.stringify({ type: 'user', text })}\n`);
  raw.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, 500)")
    .run(text, text, task, JSON.stringify(text));
  return file;
}

function nativeFiles() {
  return [projectsRoot, path.join(state.root, 'pi-agent-home'), path.join(codexHome, 'sessions')].filter(dir => fs.existsSync(dir))
    .flatMap(dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => path.join(entry.parentPath, entry.name)).toSorted();
}

const FIRST: Turn[] = [['user', 'first question'], ['assistant', 'first answer']];
const UPDATED: Turn[] = [...FIRST, ['user', 'second question'], ['assistant', 'second answer']];
const text = (turns: Turn[]) => turns.map(([, value]) => value);

beforeAll(() => {
  template = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-overwrite-template-'));
  const drizzleDir = path.join(template, 'drizzle');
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
  state.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-overwrite-')));
  project = path.join(state.root, 'project');
  projectsRoot = path.join(state.root, 'claude', 'projects');
  codexHome = path.join(state.root, 'codex-home');
  codexStateDbPath = path.join(codexHome, 'state_5.sqlite');
  fs.mkdirSync(project);
  fs.mkdirSync(codexHome, { recursive: true });
  const codexDb = new Database(codexStateDbPath);
  codexDb.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT);
    CREATE TABLE thread_dynamic_tools (thread_id TEXT, tool_name TEXT);
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
  `);
  codexDb.close();
  fs.copyFileSync(path.join(template, 'task.db'), path.join(state.root, 'task.db'));
  configureUserDataDir(state.root);
  configureOwnerContext({ read: () => ({ dataOwnerId: 'owner', generation: 1, boundaryPending: false }),
    fallbackBaseDir: () => state.root });
  raw = new Database(path.join(state.root, 'task.db'));
  raw.pragma('foreign_keys = ON');
  client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }), dispose: async () => { raw.close(); } });
  setCurrentDbClient(client, 'owner');
});
afterEach(async () => {
  clearCurrentDbClient(client);
  await client.dispose();
  fs.rmSync(state.root, { recursive: true, force: true });
});

describe.each<[Kind, Turn[]]>([['cc', UPDATED], ['pi', FIRST]])('overwriting an imported %s task', (kind, next) => {
  it('continues from the conversation in the package', async () => {
    const old = await importShare(await share(kind, FIRST));
    const oldFile = await keepChatting(kind, old, 'local follow-up');
    const file = await share(kind, next);
    await expect(importShare(file)).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });

    const task = await importShare(file, true);

    expect(status(old)).toBe('deleted');
    expect(messages(task)).toEqual(text(next));
    expect(await nextTurnHistory(kind, task)).toEqual(text(next));
    expect(historyOf(oldFile)).toEqual([...text(FIRST), 'local follow-up']);
  });

  it('asks again on the next import and replaces the overwritten task once more', async () => {
    await importShare(await share(kind, FIRST));
    const second = await importShare(await share(kind, next), true);
    const secondFile = await keepChatting(kind, second, 'local follow-up');
    await expect(importShare(await share(kind, next))).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });

    const third = await importShare(await share(kind, FIRST), true);

    expect(status(second)).toBe('deleted');
    expect(messages(third)).toEqual(text(FIRST));
    expect(await nextTurnHistory(kind, third)).toEqual(text(FIRST));
    expect(historyOf(secondFile)).toEqual([...text(next), 'local follow-up']);
    expect(raw.prepare("SELECT COUNT(*) FROM sessions WHERE status != 'deleted'").pluck().get()).toBe(1);
  });

  it('leaves the existing task and its history alone when the overwrite fails', async () => {
    const old = await importShare(await share(kind, FIRST));
    await keepChatting(kind, old, 'local follow-up');
    const files = nativeFiles();
    raw.exec("CREATE TRIGGER reject_import BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");

    await expect(importShare(await share(kind, next), true)).rejects.toThrow('disk full');

    expect(raw.prepare('SELECT id, status FROM sessions').all()).toEqual([{ id: old, status: 'active' }]);
    expect(messages(old)).toEqual([...text(FIRST), 'local follow-up']);
    expect(await nextTurnHistory(kind, old)).toEqual([...text(FIRST), 'local follow-up']);
    expect(nativeFiles()).toEqual(files);
  });
});

it('imports an updated Pi package as a new task without touching the existing task', async () => {
  const old = await importShare(await share('pi', FIRST));
  const oldFile = await keepChatting('pi', old, 'local follow-up');

  const task = await importShare(await share('pi', UPDATED));

  expect(task).not.toBe(old);
  expect(status(old)).toBe('active');
  expect(messages(old)).toEqual([...text(FIRST), 'local follow-up']);
  expect(historyOf(oldFile)).toEqual([...text(FIRST), 'local follow-up']);
  expect(messages(task)).toEqual(text(UPDATED));
  expect(await nextTurnHistory('pi', task)).toEqual(text(UPDATED));
  expect(raw.prepare("SELECT COUNT(*) FROM sessions WHERE status != 'deleted'").pluck().get()).toBe(2);
});

it.each(['cc', 'pi'] as const)('restores the earlier %s conversations in the package too', async kind => {
  const earlier: Turn[] = [['user', 'earlier question'], ['assistant', 'earlier answer']];
  const file = await share(kind, UPDATED, earlier);
  const earlierFile = (task: string) => {
    const meta = raw.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND client_id = 'earlier question'").pluck().get(task);
    return historyFile(kind, JSON.parse(meta as string).sdkSessionId);
  };
  fs.appendFileSync(await earlierFile(await importShare(file)), `${JSON.stringify({ type: 'user', text: 'local follow-up' })}\n`);

  const task = await importShare(file, true);

  expect(historyOf(await earlierFile(task))).toEqual(text(earlier));
  expect(await nextTurnHistory(kind, task)).toEqual(text(UPDATED));
});

describe.each<[Kind, Turn[]]>([['cc', UPDATED], ['pi', FIRST], ['codex', UPDATED]])(
  're-importing a deleted %s task',
  (kind, next) => {
    it('allocates a fresh transcript matching the package and leaves the deleted task file intact', async () => {
      const old = await importShare(await share(kind, FIRST));
      const oldResume = resumeId(old);
      const oldFile = await keepChatting(kind, old, 'local follow-up');
      deleteTask(old);

      const file = await share(kind, next);
      const task = await importShare(file);
      const nextResume = resumeId(task);
      const nextFile = await historyFile(kind, nextResume);

      expect(nextResume).not.toBe(oldResume);
      expect(nextFile).not.toBe(oldFile);
      expect(messages(task)).toEqual(text(next));
      expect(await nextTurnHistory(kind, task)).toEqual(text(next));
      expect(historyOf(oldFile)).toEqual([...text(FIRST), 'local follow-up']);
      const firstLine = JSON.parse(fs.readFileSync(nextFile, 'utf8').trim().split('\n')[0]!);
      if (kind === 'cc') expect(firstLine.sessionId).toBe(nextResume);
      else if (kind === 'codex') expect(firstLine.payload).toEqual({ id: nextResume, session_id: nextResume });
      else expect(firstLine.id).toBe(path.basename(nextResume, '.jsonl'));

      await expect(importShare(file)).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });

      await keepChatting(kind, task, 'second local follow-up');
      deleteTask(task);
      const thirdFile = await share(kind, FIRST);
      const third = await importShare(thirdFile);
      expect(resumeId(third)).not.toBe(oldResume);
      expect(resumeId(third)).not.toBe(nextResume);
      expect(await nextTurnHistory(kind, third)).toEqual(text(FIRST));
      expect(historyOf(nextFile)).toEqual([...text(next), 'second local follow-up']);
      expect(historyOf(oldFile)).toEqual([...text(FIRST), 'local follow-up']);
    });

    it('keeps the deleted task transcript intact and cleans up the new file when re-import fails', async () => {
      const old = await importShare(await share(kind, FIRST));
      const oldResume = resumeId(old);
      const oldFile = await keepChatting(kind, old, 'local follow-up');
      deleteTask(old);
      const filesBefore = nativeFiles();
      raw.exec("CREATE TRIGGER reject_reimport BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");

      await expect(importShare(await share(kind, next))).rejects.toThrow('disk full');

      expect(historyOf(oldFile)).toEqual([...text(FIRST), 'local follow-up']);
      expect(nativeFiles()).toEqual(filesBefore);
      if (kind === 'codex') {
        expect(codexRolloutPath(oldResume)).toBe(oldFile);
        const db = new Database(codexStateDbPath, { readonly: true });
        try {
          expect(db.prepare('SELECT id FROM threads').pluck().all()).toEqual([oldResume]);
        } finally {
          db.close();
        }
      }
    });
  },
);

it.each(['cc', 'pi'] as const)('restores fresh earlier %s conversations when re-importing a deleted task', async kind => {
  const earlier: Turn[] = [['user', 'earlier question'], ['assistant', 'earlier answer']];
  const file = await share(kind, UPDATED, earlier);
  const earlierFile = (task: string) => {
    const meta = raw.prepare("SELECT agent_meta FROM messages WHERE session_id = ? AND client_id = 'earlier question'").pluck().get(task);
    return historyFile(kind, JSON.parse(meta as string).sdkSessionId);
  };
  const old = await importShare(file);
  const oldEarlierFile = await earlierFile(old);
  fs.appendFileSync(oldEarlierFile, `${JSON.stringify({ type: 'user', text: 'local follow-up' })}\n`);
  deleteTask(old);

  const task = await importShare(file);

  expect(await earlierFile(task)).not.toBe(oldEarlierFile);
  expect(historyOf(await earlierFile(task))).toEqual(text(earlier));
  expect(historyOf(oldEarlierFile)).toEqual([...text(earlier), 'local follow-up']);
  expect(await nextTurnHistory(kind, task)).toEqual(text(UPDATED));
});

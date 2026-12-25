import Database from 'better-sqlite3';
import JSZip from 'jszip';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, expect, it } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { tx } from '../../localDb/worker/opHandlers/tx.js';
import { createSessionShareExporter } from '../sessionShareExportCore.js';
import { createSessionShareImporter, type CommitShareImportRuntimeScope } from '../sessionShareImportCore.js';
import { buildPlainFile } from '../xdtshareCrypto.js';
import { writeMigratedTranscript } from '../migrationTranscriptWriter.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function directory() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-share-core-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function replace(dir: string) {
  fs.renameSync(dir, dir + '-old');
  fs.mkdirSync(dir, { recursive: true });
}

function fixture() {
  const root = directory();
  const project = path.join(root, 'project');
  const output = path.join(root, 'export');
  const targetPath = path.join(output, 'share.cshare');
  fs.mkdirSync(project);
  fs.mkdirSync(output);
  const database = path.join(root, 'sessions.sqlite');
  const db = new Database(database);
  cleanup.push(() => db.close());
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, title TEXT, working_dir TEXT, workspace_kind TEXT, worktree_path TEXT,
      model TEXT, effort TEXT, permission_mode TEXT, provider_id TEXT, status TEXT, sdk_session_id TEXT,
      total_token_usage INTEGER, total_cost_usd REAL, context_tokens INTEGER, context_window INTEGER,
      fast_mode INTEGER, plan_mode_enabled INTEGER, agent_kind TEXT, orca_role TEXT, source TEXT,
      extra_dirs TEXT, codex_history_has_product_prompt INTEGER, cleared_at INTEGER, user_send_at INTEGER,
      created_at INTEGER, updated_at INTEGER, remote_host_id TEXT, agent_device_id TEXT
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT REFERENCES sessions(id), role TEXT,
      content TEXT, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER
    );
    CREATE TABLE indexed_sessions (id TEXT PRIMARY KEY REFERENCES sessions(id));
    INSERT INTO sessions (id, title, working_dir, workspace_kind, model, effort, permission_mode, status,
      agent_kind, source, created_at, updated_at)
      VALUES ('source', '分享', '/source', 'project', 'example', 'high', 'ask', 'active', 'cc', 'desktop', 1, 2);
    INSERT INTO messages (id, client_id, session_id, role, content, created_at)
      VALUES ('original', 'test', 'source', 'user', '保留这段消息', 2);
  `);
  const state = {
    owner: 'A:1', lease: true, hold: 0, document: 1, signal: new AbortController(), sent: 0,
    preSend() {}, committed() {}, indexing() {}, afterRead() {},
  };
  function assertDelivery() {
    state.signal.signal.throwIfAborted();
    if (!state.lease || state.owner !== 'A:1' || state.document !== 1) throw Error('retired');
  }
  function assertStillValid() {
    assertDelivery();
    if (state.hold) throw Error('hold changed');
  }
  const dbClient = {
    async queryOne(sql: string, params: unknown[]) { return db.prepare(sql).get(...params); },
    async query(sql: string, params: unknown[]) {
      const rows = db.prepare(sql).all(...params);
      state.afterRead();
      return rows;
    },
    async tx(name: string, args: unknown, _options: unknown, check: () => void) {
      expect(name).toBe('session.importShare');
      state.preSend();
      check();
      state.sent++;
      const result = tx(db, { name, args });
      expect(db.inTransaction).toBe(false);
      state.committed();
      return result;
    },
  } as unknown as DbClient;
  const unavailable = () => { throw Error('Unexpected platform operation'); };
  const { exportSessionShare } = createSessionShareExporter({
    activeOwnerScopeKey: () => state.owner, getDbClient: () => dbClient,
    getActiveTeamByLead: unavailable, readBoundClaudeConfigDir: unavailable,
    collectClaudeSdkSessionIds: async () => ({ ids: [], activeId: null }),
    defaultClaudeConfigDirCandidates: () => [root],
    dumpCodexThreadStateRows: unavailable, readCodexThreadStorageReadOnly: unavailable,
    resolveImageUrl: unavailable, resolveVideoUrl: unavailable, resolveModelUrl: unavailable,
    resolveCindyMediaUrl: unavailable, cindyMediaBlobsRoot: () => root,
    legacyMediaRoot: () => root, appVersion: () => '1.0.0',
  });
  const importer = createSessionShareImporter({
    ensureDialogueWorkspaceDir: unavailable, resolveNewTaskDefaultModelRoute: unavailable,
    importSharedCodexThread: unavailable, removeSharedCodexThread: unavailable,
    defaultClaudeConfigDirCandidates: () => [root], createWorktree: unavailable, detectCwd: unavailable,
    removeWorktreeForSession: unavailable, suggestWorktreeName: unavailable, getCacheRoot: unavailable,
    getSessionDir: unavailable, removeSessionImages: unavailable, resolveImageUrl: unavailable,
    resolveVideoUrl: unavailable, resolveModelUrl: unavailable, parseBlobUrl: unavailable,
    mimeForExt: unavailable, resolveBlobHashRef: unavailable, ingestMedia: unavailable,
    removeSessionMediaRefs: unavailable, removeSessionRefsIfDeleted: unavailable,
    closeSharedTaskForTask: unavailable, piSessionsRoot: () => root, sharedMediaRoot: () => root,
    async recordPrRefsForImportedMessages(id, request) {
      state.indexing();
      request?.preSend();
      db.prepare('INSERT INTO indexed_sessions VALUES (?)').run(id);
    },
  });
  const scope: CommitShareImportRuntimeScope = {
    dbClient, assertStillValid, assertDelivery,
    refCompensationScope: { journalDir: root, ownerStorageKey: 'a'.repeat(20), assertStillValid },
  };
  function change(reason: string) {
    switch (reason) {
      case 'hold': state.hold++; break;
      case 'owner': state.owner = 'B:2'; break;
      case 'generation': state.owner = 'A:3'; break;
      case 'lease': state.lease = false; break;
      case 'navigation': state.document++; break;
      case 'abort': state.signal.abort(); break;
      default: throw Error('unknown change');
    }
  }
  const write = () => exportSessionShare({ sessionId: 'source', targetPath }, assertStillValid);
  async function prepare() {
    expect(await write()).toMatchObject({ status: 'ok', filePath: targetPath });
    const { draftId } = await importer.inspectShareFile(targetPath);
    return () => importer.commitShareImport({ draftId, workingDir: project, draftPrefs: { model: 'example' } }, scope);
  }
  function persisted() {
    const read = new Database(database, { readonly: true });
    try {
      return read.prepare(`SELECT s.id, m.content, i.id IS NOT NULL AS indexed FROM sessions s
        JOIN messages m ON m.session_id = s.id LEFT JOIN indexed_sessions i ON s.id = i.id
        WHERE s.id != 'source' AND m.role != 'context_rebuild'`).all();
    } finally { read.close(); }
  }
  const external = path.join(root, 'external');
  function stage() {
    const transcript = path.join(root, 'original.jsonl');
    fs.writeFileSync(transcript, '{"type":"session","id":"source"}\n');
    fs.mkdirSync(external);
    db.prepare("UPDATE sessions SET agent_kind = 'pi', sdk_session_id = ?").run(transcript);
    return exportSessionShare({
      sessionId: 'source', targetPath, migration: true, externalTranscripts: { dir: external, minBytes: 1 },
    }, assertStillValid);
  }
  return { state, change, scope, write, prepare, persisted, project, output, stage, external, db, importer, targetPath };
}

it('round trips a disk share through the SQLite worker transaction and indexes the new session once', async () => {
  const f = fixture();
  const commit = await f.prepare();
  const receipt = await commit();
  expect(f.persisted()).toEqual([{ id: receipt.sessionId, content: '保留这段消息', indexed: 1 }]);
  await expect(commit()).rejects.toThrow();
  expect(f.state.sent).toBe(1);
});

it.each(['cc', 'codex'])('detects and replaces a message-only %s import without a native resume id', async agentKind => {
  const { db, importer, targetPath, project, scope } = fixture();
  db.exec(`
    CREATE TABLE session_imports (session_id TEXT PRIMARY KEY, source TEXT, source_session_id TEXT,
      mode TEXT, status TEXT, imported_at INTEGER, updated_at INTEGER, UNIQUE(source, source_session_id));
    CREATE TABLE orca_teams (id TEXT, lead_session_id TEXT);
    CREATE TABLE orca_workers (team_id TEXT, session_id TEXT);
    CREATE TABLE mcp_app_view_states (session_id TEXT);
    CREATE TABLE shared_task_events (shared_task_id TEXT, session_id TEXT, revision INTEGER, kind TEXT,
      terminal INTEGER, snapshot TEXT, recorded_at INTEGER, UNIQUE(shared_task_id, kind, revision));
  `);
  const zip = new JSZip();
  const id = 'bbbbbbbb-1111-2222-3333-555555555555';
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 1, minReaderVersion: 1, appVersion: '1.0.0', platform: 'darwin', exportedAt: '2026-07-04T00:00:00.000Z',
    title: '分享会话', agentKind, workspaceKind: 'project', originalWorkingDir: null,
    sdkSessionIds: [id], activeSdkSessionId: id, exportFidelity: 'db-only', counts: { messages: 1, media: 0 }, entries: [], transcripts: [],
  }));
  zip.file('session.json', '{}');
  zip.file('messages.jsonl', JSON.stringify({ id: 'm', clientId: 'user', role: 'user', content: '"hello"', createdAt: 1 }));
  zip.file('media-map.json', '{"entries":[]}');
  fs.writeFileSync(targetPath, buildPlainFile(await zip.generateAsync({ type: 'nodebuffer' })));
  const restore = async (overwrite = false) => {
    const { draftId } = await importer.inspectShareFile(targetPath);
    return importer.commitShareImport({ draftId, workingDir: project, draftPrefs: { model: 'example' }, overwrite }, scope);
  };
  const first = await restore();
  const live = db.prepare("SELECT id, sdk_session_id FROM sessions WHERE source = 'shared' AND status != 'deleted'");
  expect(live.all()).toEqual([{ id: first.sessionId, sdk_session_id: null }]);
  await expect(restore()).rejects.toMatchObject({ code: 'SHARE_CONFLICT' });
  db.prepare("UPDATE sessions SET sdk_session_id = 'rebuilt' WHERE id = ?").run(first.sessionId);
  const replacement = await restore(true);
  expect(live.all()).toEqual([{ id: replacement.sessionId, sdk_session_id: null }]);
  db.prepare("UPDATE sessions SET status = 'deleted' WHERE id = ?").run(replacement.sessionId);
  const reimport = await restore();
  expect(live.all()).toEqual([{ id: reimport.sessionId, sdk_session_id: null }]);
});

for (const reason of ['hold', 'owner', 'generation', 'lease', 'navigation', 'abort']) {
  it('stops export after database read on ' + reason, async () => {
    const f = fixture();
    f.state.afterRead = () => f.change(reason);
    await expect(f.write()).rejects.toThrow();
    expect(fs.readdirSync(f.output)).toEqual([]);
  });

  it('stops at SQL preSend on ' + reason, async () => {
    const f = fixture();
    const commit = await f.prepare();
    f.state.preSend = () => f.change(reason);
    await expect(commit()).rejects.toThrow();
    expect(f.state.sent).toBe(0);
    expect(f.persisted()).toEqual([]);
    expect(fs.readdirSync(f.project)).toEqual([]);
  });

  it('checks the original recipient after SQL commit on ' + reason, async () => {
    const f = fixture();
    const commit = await f.prepare();
    f.state.committed = () => f.change(reason);
    if (reason === 'hold') {
      const receipt = await commit();
      expect(f.persisted()).toEqual([{ id: receipt.sessionId, content: '保留这段消息', indexed: 0 }]);
    } else await expect(commit()).rejects.toThrow();
    expect(f.persisted()).toEqual([{ id: expect.any(String), content: '保留这段消息', indexed: 0 }]);
    await expect(commit()).rejects.toThrow();
    expect(f.state.sent).toBe(1);
  });
}

it('keeps strict legacy checks when no delivery grant is supplied', async () => {
  const f = fixture();
  delete f.scope.assertDelivery;
  const commit = await f.prepare();
  f.state.committed = () => f.change('hold');
  await expect(commit()).rejects.toThrow('hold changed');
  expect(f.persisted()).toHaveLength(1);
});

it('checks follow-up writes inside the indexer even after a successful commit', async () => {
  const f = fixture();
  const commit = await f.prepare();
  f.state.indexing = () => f.change('hold');
  const receipt = await commit();
  expect(f.persisted()).toEqual([{ id: receipt.sessionId, content: '保留这段消息', indexed: 0 }]);
});

it('rejects a replaced export directory before creating the temporary share', async () => {
  const f = fixture();
  let blocked = false;
  f.state.afterRead = () => {
    try {
      replace(f.output);
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      blocked = true;
    }
  };
  if (process.platform === 'win32') {
    await expect(f.write()).resolves.toMatchObject({ status: 'ok' });
    expect(blocked).toBe(true);
    expect(fs.existsSync(f.output + '-old')).toBe(false);
    return;
  }
  await expect(f.write()).rejects.toThrow('directory changed');
  expect(fs.readdirSync(f.output)).toEqual([]);
  expect(fs.readdirSync(f.output + '-old')).toEqual([]);
});

it('checks the original project identity again inside SQL preSend', async () => {
  const f = fixture();
  const commit = await f.prepare();
  f.state.preSend = () => replace(f.project);
  await expect(commit()).rejects.toThrow('directory changed');
  expect(f.persisted()).toEqual([]);
  expect(f.state.sent).toBe(0);
});

for (const reason of ['hold', 'directory']) {
  it('creates no temporary transcript after mkdir loses ' + reason, async () => {
    const dir = path.join(directory(), 'target');
    fs.mkdirSync(dir);
    let hold = false;
    const found: string[] = [];
    const job = writeMigratedTranscript(Readable.from(['private']), path.join(dir, 'log.jsonl'), null, () => {
      found.push(...fs.readdirSync(dir));
      if (hold) throw Error('retired');
    });
    if (reason === 'hold') hold = true;
    else replace(dir);
    await expect(job).rejects.toThrow(reason === 'hold' ? 'retired' : 'directory changed');
    expect(found).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
}

it('checks the grant again when the first transcript chunk arrives', async () => {
  const dir = directory();
  let current = true;
  const observed: number[] = [];
  const source = Readable.from((async function* () { current = false; yield 'private'; })());
  await expect(writeMigratedTranscript(source, path.join(dir, 'log'), null, () => {
    if (!current) {
      for (const file of fs.readdirSync(dir)) observed.push(fs.statSync(path.join(dir, file)).size);
      throw Error('retired');
    }
  })).rejects.toThrow('retired');
  expect(observed).toEqual([0]);
  expect(fs.readdirSync(dir)).toEqual([]);
});

it('does not remove an unrelated successor at the temporary name', async () => {
  const dir = directory();
  const source = Readable.from((async function* () {
    const temp = path.join(dir, fs.readdirSync(dir)[0]);
    fs.renameSync(temp, path.join(dir, 'moved'));
    fs.writeFileSync(temp, 'successor');
    yield 'private';
  })());
  await expect(writeMigratedTranscript(source, path.join(dir, 'log'), null, () => {})).rejects.toThrow('Transcript changed');
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
  expect(files).toHaveLength(1);
  expect(fs.readFileSync(path.join(dir, files[0]), 'utf8')).toBe('successor');
});

it('exports a migration with a real external transcript and a verifiable byte count', async () => {
  const f = fixture();
  const result = await f.stage();
  if (result.status !== 'ok' || !result.externalTranscripts) throw Error('Missing staged transcript');
  const [entry] = result.externalTranscripts;
  expect(fs.statSync(path.join(f.external, entry.file)).size).toBe(entry.bytes);
  expect(entry.bytes).toBeGreaterThan(0);
});

it('rejects a replaced external transcript directory before staging', async () => {
  const f = fixture();
  f.state.afterRead = () => replace(f.external);
  await expect(f.stage()).rejects.toThrow('directory changed');
  expect(fs.readdirSync(f.external)).toEqual([]);
  expect(fs.readdirSync(f.output)).toEqual([]);
});

it('keeps an authorized publication and delivers the receipt only to the original caller', async () => {
  const f = fixture();
  const commit = await f.prepare();
  f.state.indexing = () => queueMicrotask(() => f.change('navigation'));
  await expect(commit()).rejects.toThrow('retired');
  expect(f.persisted()).toEqual([{ id: expect.any(String), content: '保留这段消息', indexed: 1 }]);
});

it('returns an onSubmitting receipt across a hold change without dispatching the import again', async () => {
  const f = fixture();
  const commit = await f.prepare();
  const submitted: string[] = [];
  f.scope.onSubmitting = value => submitted.push(value.receipt.sessionId);
  f.state.committed = () => f.change('hold');
  const receipt = await commit();
  expect(submitted).toEqual([receipt.sessionId]);
  f.state.hold = 0;
  await expect(commit()).rejects.toThrow('awaiting confirmation');
  expect(f.state.sent).toBe(1);
});

it('restores the original transcript if authority expires just after publication', async () => {
  const dir = directory();
  const file = path.join(dir, 'existing.jsonl');
  fs.writeFileSync(file, 'previous');
  await expect(writeMigratedTranscript(Readable.from(['current']), file, null, () => {
    if (fs.readFileSync(file, 'utf8') === 'current') throw Error('retired');
  })).rejects.toThrow('retired');
  expect(fs.readFileSync(file, 'utf8')).toBe('previous');
  expect(fs.readdirSync(dir)).toEqual(['existing.jsonl']);
});

import { createBlobStore } from '../../cindy-media/blobStore.js';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { tx } from '../../localDb/worker/opHandlers/tx.js';
import { createCodexLocalSessions } from '../../maker-host/codexLocalSessionsCore.js';
import { createSessionShareExporter } from '../sessionShareExportCore.js';
import { createSessionShareImporter, type CommitShareImportRuntimeScope } from '../sessionShareImportCore.js';
import { afterEach, expect } from 'vitest';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

export function directory() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-share-core-'));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

export function replace(dir: string) {
  fs.renameSync(dir, dir + '-old');
  fs.mkdirSync(dir, { recursive: true });
}

export function fixture(reindex?: (id: string) => void) {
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
  const blobs = createBlobStore({ getUserDataDir:()=>root });
  const codex = createCodexLocalSessions({ getUserDataDir: () => root });
  const codexHome = path.join(root, 'codex-home');
  const { exportSessionShare } = createSessionShareExporter({
    activeOwnerScopeKey: () => state.owner, getDbClient: () => dbClient,
    getActiveTeamByLead: async (id) => db.prepare("SELECT id,status FROM orca_teams WHERE lead_session_id=? AND status='active'").get(id) as {id:string;status:string} ?? null, readBoundClaudeConfigDir: () => root,
    collectClaudeSdkSessionIds: async id => {
      const sdk = db.prepare('SELECT sdk_session_id FROM sessions WHERE id = ?').pluck().get(id) as string | null;
      return { ids: sdk ? [sdk] : [], activeId: sdk };
    },
    defaultClaudeConfigDirCandidates: () => [root],
    dumpCodexThreadStateRows: codex.dumpCodexThreadStateRows,
    readCodexThreadStorageReadOnly: async id => ({
      sqliteHome: codexHome, rolloutPath: path.join(codexHome, 'sessions', 'rollout-' + id + '.jsonl'),
    }),
    resolveImageUrl: unavailable, resolveVideoUrl: unavailable, resolveModelUrl: unavailable,
    resolveCindyMediaUrl: blobs.resolveSafe, cindyMediaBlobsRoot: () => blobs.getBlobsRoot(),
    legacyMediaRoot: () => root, appVersion: () => '1.0.0',
  });
  const importer = createSessionShareImporter({
    ensureDialogueWorkspaceDir: unavailable, resolveNewTaskDefaultModelRoute: unavailable,
    importSharedCodexThread: codex.importSharedCodexThread, removeSharedCodexThread: codex.removeSharedCodexThread,
    defaultClaudeConfigDirCandidates: () => [root], createWorktree: unavailable, detectCwd: unavailable,
    removeWorktreeForSession: unavailable, suggestWorktreeName: unavailable, getCacheRoot: unavailable,
    getSessionDir: unavailable, removeSessionImages: unavailable, resolveImageUrl: unavailable,
    resolveVideoUrl: unavailable, resolveModelUrl: unavailable, parseBlobUrl: blobs.parseBlobUrl,
    mimeForExt: blobs.mimeForExt, resolveBlobHashRef: blobs.resolveHashRef,
    ingestMedia: async (params) => ({...await blobs.writeBlob(params),refIds:[]}),
    removeSessionMediaRefs: unavailable, removeSessionRefsIfDeleted: unavailable,
    closeSharedTaskForTask: unavailable, piSessionsRoot: () => root, sharedMediaRoot: () => root,
    async recordPrRefsForImportedMessages(id, request) {
      state.indexing();
      request?.preSend();
      if (reindex) reindex(id);
      else db.prepare('INSERT INTO indexed_sessions VALUES (?)').run(id);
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
        WHERE s.id != 'source'`).all();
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
  return { root, exportSessionShare, state, change, scope, write, prepare, persisted, project, output, stage, external, db, importer, targetPath };
}

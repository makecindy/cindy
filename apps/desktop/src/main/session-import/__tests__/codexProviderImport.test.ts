import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { createCodexLocalSessions } from '../../maker-host/codexLocalSessionsCore';
import { importExecution, type DirectoryPorts, type ImportRuntime } from '../sessionImportOwnership';
import { codexAdapter } from '../sources/codex';
import type { ReadContext, SourceSession } from '../types';

const THREAD_A = '019dcd5a-6e54-7960-95e0-aa68117a2901';
const THREAD_B = '019dcd5a-6e54-7960-95e0-aa68117a2902';
const THREAD_CHILD_MISSING = '019dcd5a-6e54-7960-95e0-aa68117a2903';
const THREAD_CHILD_EXISTING = '019dcd5a-6e54-7960-95e0-aa68117a2904';
const THREAD_ANCESTOR = '019dcd5a-6e54-7960-95e0-aa68117a2905';

let rootDir = '';
let externalHome = '';
let desktopUserData = '';
let desktopCodexHome = '';
let targetModelProvider = 'cindy_openai';

function createCodexStateSchema(dbPath: string, opts: { withSpawnFk?: boolean; withModelProvider?: boolean } = {}): void {
  const { withSpawnFk = true, withModelProvider = true } = opts;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE thread_sections (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 1700000000,
      updated_at INTEGER NOT NULL DEFAULT 1700000001,
      source TEXT NOT NULL DEFAULT 'cli',
      ${withModelProvider ? "model_provider TEXT NOT NULL DEFAULT 'openai'," : ''}
      cwd TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      history_mode TEXT NOT NULL DEFAULT 'legacy',
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      thread_section_id TEXT REFERENCES thread_sections(id) ON DELETE SET NULL
    );
    CREATE TABLE thread_dynamic_tools (
      thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (thread_id, position)
    );
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT NOT NULL${withSpawnFk ? ' REFERENCES threads(id) ON DELETE CASCADE' : ''},
      child_thread_id TEXT NOT NULL PRIMARY KEY${withSpawnFk ? ' REFERENCES threads(id) ON DELETE CASCADE' : ''},
      status TEXT NOT NULL DEFAULT 'completed'
    );
  `);
  db.close();
}

function writeRollout(
  baseHome: string,
  threadId: string,
  opts: {
    modelProvider?: string;
    paginated?: boolean;
    historyBase?: { thread_id: string; end_ordinal_exclusive: number; end_byte_offset: number };
    subdir?: string;
    filename?: string;
    extraMessages?: string[];
  } = {},
): { file: string; content: string } {
  const dir = path.join(baseHome, opts.subdir ?? path.join('sessions', '2026', '12', '01'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, opts.filename ?? `rollout-2026-12-01T00-00-00-${threadId}.jsonl`);
  const payload: Record<string, unknown> = {
    id: threadId,
    timestamp: '2026-12-01T00:00:00.000Z',
    cwd: path.join(rootDir, 'project'),
    originator: 'codex_cli_rs',
    cli_version: '0.177.4',
    source: 'cli',
  };
  if (opts.modelProvider !== undefined) payload.model_provider = opts.modelProvider;
  if (opts.paginated) payload.history_mode = 'paginated';
  if (opts.historyBase) payload.history_base = opts.historyBase;
  const ordinal = opts.historyBase?.end_ordinal_exclusive ?? 0;
  const lines = [
    {
      timestamp: '2026-12-01T00:00:00.000Z',
      ...(opts.paginated ? { ordinal } : {}),
      type: 'session_meta',
      payload,
    },
    {
      timestamp: '2026-12-01T00:00:01.000Z',
      ...(opts.paginated ? { ordinal: ordinal + 1 } : {}),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello from custom codex' }] },
    },
    ...(opts.extraMessages ?? []).map((text, index) => ({
      timestamp: `2026-12-01T00:00:0${index + 2}.000Z`,
      ...(opts.paginated ? { ordinal: ordinal + index + 2 } : {}),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
    })),
  ];
  const content = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  fs.writeFileSync(file, content);
  return { file, content };
}

function makeSourceSession(threadId: string, file: string, dbPath: string | null): SourceSession {
  const cwd = path.join(rootDir, 'project');
  return {
    source: 'codex',
    sourceSessionId: threadId,
    title: 'Imported Codex thread',
    cwd,
    createdAt: 1700000000000,
    updatedAt: 1700000001000,
    archived: false,
    sizeBytes: fs.statSync(file).size,
    locator: JSON.stringify({
      home: externalHome,
      dbPath,
      file,
      threadId,
      model: 'gpt-5.4',
      tokensUsed: 100,
    }),
  };
}

function runWithRuntime<T>(fn: () => Promise<T>): Promise<T> {
  const codex = createCodexLocalSessions({ getUserDataDir: () => desktopUserData });
  const runtime: ImportRuntime & DirectoryPorts = {
    resolveRoute: async () => ({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'high',
      permissionMode: 'auto',
      harnessLabel: null,
    }),
    sendProgress: () => {},
    sessionCreated: () => {},
    media: async () => { throw new Error('unused'); },
    modelProvider: async () => targetModelProvider,
    codex: async () => codex,
    scanPaths: () => ({ homeDir: rootDir, userData: desktopUserData, appData: null, dialogues: [] }),
    startProbe: () => { throw new Error('unused'); },
  };
  return importExecution.run(
    {
      runtime,
      client: {} as never,
      preSend: () => {},
      pathFor: (file) => file,
      track: (work) => work,
    },
    fn,
  );
}

const readCtx = (): ReadContext => ({
  cindySessionId: 'imp-codex-test',
  route: { providerId: 'openai', model: 'gpt-5.4' },
});

describe('codexAdapter custom provider import & verification', () => {
  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-codex-custom-import-'));
    externalHome = path.join(rootDir, 'external-codex');
    desktopUserData = path.join(rootDir, 'desktop-user-data');
    desktopCodexHome = path.join(desktopUserData, 'codex-home');
    fs.mkdirSync(path.join(rootDir, 'project'), { recursive: true });
    fs.mkdirSync(externalHome, { recursive: true });
    fs.mkdirSync(desktopCodexHome, { recursive: true });
    targetModelProvider = 'cindy_openai';
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('commits threads row and retags both rollout and state when thread_spawn_edges and projects have dangling FKs', async () => {
    const sourceDbPath = path.join(externalHome, 'state_5.sqlite');
    const desktopDbPath = path.join(desktopCodexHome, 'state_5.sqlite');
    createCodexStateSchema(sourceDbPath, { withSpawnFk: true });
    createCodexStateSchema(desktopDbPath, { withSpawnFk: true });

    const { file } = writeRollout(externalHome, THREAD_A, { modelProvider: 'custom' });

    const sdb = new Database(sourceDbPath);
    sdb.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('native-proj-1', 'Native');
    sdb.prepare('INSERT INTO thread_sections (id, name) VALUES (?, ?)').run('native-sec-1', 'Section');
    sdb.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title, project_id, thread_section_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(THREAD_A, file, 'custom', path.join(rootDir, 'project'), 'Custom thread', 'native-proj-1', 'native-sec-1');
    sdb.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_CHILD_MISSING, path.join(externalHome, 'sessions', 'child-missing.jsonl'), 'custom', path.join(rootDir, 'project'), 'Subagent');
    sdb.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_CHILD_EXISTING, path.join(externalHome, 'sessions', 'child-existing.jsonl'), 'custom', path.join(rootDir, 'project'), 'Existing subagent');
    sdb.prepare('INSERT INTO thread_dynamic_tools (thread_id, position, name) VALUES (?, ?, ?)')
      .run(THREAD_A, 0, 'search_docs');
    sdb.prepare('INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES (?, ?, ?)')
      .run(THREAD_A, THREAD_CHILD_MISSING, 'completed');
    sdb.prepare('INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES (?, ?, ?)')
      .run(THREAD_A, THREAD_CHILD_EXISTING, 'completed');
    sdb.close();

    const ddbInit = new Database(desktopDbPath);
    ddbInit.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_CHILD_EXISTING, path.join(desktopCodexHome, 'sessions', 'existing.jsonl'), 'cindy_openai', path.join(rootDir, 'project'), 'Existing');
    ddbInit.close();

    const session = makeSourceSession(THREAD_A, file, sourceDbPath);
    const { materialized, verified } = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, readCtx());
      const v = await codexAdapter.verify!(m, session);
      return { materialized: m, verified: v };
    });

    expect(materialized.sdkSessionId).toBe(THREAD_A);
    expect(verified).toEqual({ ok: true });

    const ddb = new Database(desktopDbPath, { readonly: true });
    try {
      const row = ddb.prepare('SELECT id, model_provider, rollout_path, project_id, thread_section_id FROM threads WHERE id = ?')
        .get(THREAD_A) as { id: string; model_provider: string; rollout_path: string; project_id: string | null; thread_section_id: string | null };
      expect(row.model_provider).toBe('cindy_openai');
      expect(row.project_id).toBeNull();
      expect(row.thread_section_id).toBeNull();
      const firstLine = JSON.parse(fs.readFileSync(row.rollout_path, 'utf8').split('\n')[0]!);
      expect(firstLine.payload.model_provider).toBe('cindy_openai');
      expect(ddb.prepare('SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id = ?').all(THREAD_A))
        .toEqual([{ child_thread_id: THREAD_CHILD_EXISTING }]);
      expect(ddb.pragma('foreign_key_check')).toEqual([]);
    } finally {
      ddb.close();
    }
  });

  it('retags a reused Cindy-owned rollout and all state DBs carrying custom provider, and catches unrewritten legacy headers in verify', async () => {
    const desktopDb5 = path.join(desktopCodexHome, 'state_5.sqlite');
    const desktopDb4 = path.join(desktopCodexHome, 'state_4.sqlite');
    createCodexStateSchema(desktopDb5);
    createCodexStateSchema(desktopDb4);

    const { file: sourceFile } = writeRollout(externalHome, THREAD_A, { modelProvider: 'custom' });
    const { file: reusedFile } = writeRollout(desktopCodexHome, THREAD_A, {
      modelProvider: 'custom',
      subdir: 'sessions',
    });

    for (const dbPath of [desktopDb5, desktopDb4]) {
      const db = new Database(dbPath);
      db.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
        .run(THREAD_A, reusedFile, 'custom', path.join(rootDir, 'project'), 'Reused custom thread');
      db.close();
    }

    const session = makeSourceSession(THREAD_A, sourceFile, null);
    const verified = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, readCtx());
      return codexAdapter.verify!(m, session);
    });
    expect(verified).toEqual({ ok: true });

    const header = JSON.parse(fs.readFileSync(reusedFile, 'utf8').split('\n')[0]!);
    expect(header.payload.model_provider).toBe('cindy_openai');

    for (const dbPath of [desktopDb5, desktopDb4]) {
      const db = new Database(dbPath, { readonly: true });
      try {
        expect(db.prepare('SELECT model_provider FROM threads WHERE id = ?').get(THREAD_A))
          .toEqual({ model_provider: 'cindy_openai' });
      } finally {
        db.close();
      }
    }

    const { file: staleFile } = writeRollout(desktopCodexHome, THREAD_B, {
      modelProvider: 'custom',
      subdir: 'sessions',
    });
    const db5 = new Database(desktopDb5);
    db5.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_B, staleFile, 'cindy_openai', path.join(rootDir, 'project'), 'Unrewritten legacy');
    db5.close();

    const staleVerified = await runWithRuntime(() =>
      codexAdapter.verify!({ sdkSessionId: THREAD_B }, makeSourceSession(THREAD_B, staleFile, null)),
    );
    expect(staleVerified).toMatchObject({ ok: false, reason: 'native-unloadable' });

    const { file: dbCustomFile } = writeRollout(desktopCodexHome, THREAD_CHILD_MISSING, {
      modelProvider: 'cindy_openai',
      subdir: 'sessions',
    });
    const db5Custom = new Database(desktopDb5);
    db5Custom.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_CHILD_MISSING, dbCustomFile, 'custom', path.join(rootDir, 'project'), 'Stale custom state');
    db5Custom.close();

    const staleDbVerified = await runWithRuntime(() =>
      codexAdapter.verify!({ sdkSessionId: THREAD_CHILD_MISSING }, makeSourceSession(THREAD_CHILD_MISSING, dbCustomFile, null)),
    );
    expect(staleDbVerified).toMatchObject({ ok: false, reason: 'native-unloadable' });
  });

  it('does not mutate an external rollout path referenced by an old desktop state row when re-importing', async () => {
    const desktopDbPath = path.join(desktopCodexHome, 'state_5.sqlite');
    createCodexStateSchema(desktopDbPath);
    const { file: externalFile, content: externalOriginal } = writeRollout(externalHome, THREAD_A, { modelProvider: 'custom' });

    const db = new Database(desktopDbPath);
    db.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_A, externalFile, 'custom', path.join(rootDir, 'project'), 'External pointer');
    db.close();

    const session = makeSourceSession(THREAD_A, externalFile, null);
    const verified = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, readCtx());
      return codexAdapter.verify!(m, session);
    });
    expect(verified).toEqual({ ok: true });
    expect(fs.readFileSync(externalFile, 'utf8')).toBe(externalOriginal);

    const check = new Database(desktopDbPath, { readonly: true });
    try {
      const row = check.prepare('SELECT rollout_path, model_provider FROM threads WHERE id = ?')
        .get(THREAD_A) as { rollout_path: string; model_provider: string };
      expect(row.rollout_path.startsWith(desktopCodexHome)).toBe(true);
      expect(row.model_provider).toBe('cindy_openai');
      const copiedHeader = JSON.parse(fs.readFileSync(row.rollout_path, 'utf8').split('\n')[0]!);
      expect(copiedHeader.payload.model_provider).toBe('cindy_openai');
    } finally {
      check.close();
    }
  });

  it('keeps paginated custom rollout bytes intact when state retags cleanly, and falls back to native-unloadable when state cannot be retagged', async () => {
    const sourceDbPath = path.join(externalHome, 'state_5.sqlite');
    createCodexStateSchema(sourceDbPath, { withSpawnFk: true });

    const ancestor = writeRollout(externalHome, THREAD_ANCESTOR, {
      modelProvider: 'custom',
      paginated: true,
      subdir: path.join('archived_sessions', '2026', '11', '30'),
    });
    const paginated = writeRollout(externalHome, THREAD_A, {
      modelProvider: 'custom',
      paginated: true,
      historyBase: {
        thread_id: THREAD_ANCESTOR,
        end_ordinal_exclusive: 2,
        end_byte_offset: Buffer.byteLength(ancestor.content),
      },
    });

    const sdb = new Database(sourceDbPath);
    sdb.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title, history_mode) VALUES (?, ?, ?, ?, ?, ?)')
      .run(THREAD_A, paginated.file, 'custom', path.join(rootDir, 'project'), 'Paginated custom', 'paginated');
    sdb.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_CHILD_MISSING, path.join(externalHome, 'sessions', 'child.jsonl'), 'custom', path.join(rootDir, 'project'), 'Child');
    sdb.prepare('INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES (?, ?, ?)')
      .run(THREAD_A, THREAD_CHILD_MISSING, 'completed');
    sdb.close();

    const session = makeSourceSession(THREAD_A, paginated.file, sourceDbPath);

    const noDbOutcome = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, readCtx());
      return codexAdapter.verify!(m, session);
    });
    expect(noDbOutcome).toMatchObject({ ok: false, reason: 'native-unloadable' });

    const desktopDbPath = path.join(desktopCodexHome, 'state_5.sqlite');
    createCodexStateSchema(desktopDbPath, { withSpawnFk: true });

    const withDbOutcome = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, readCtx());
      return codexAdapter.verify!(m, session);
    });
    expect(withDbOutcome).toEqual({ ok: true });

    const ddb = new Database(desktopDbPath, { readonly: true });
    try {
      const row = ddb.prepare('SELECT rollout_path, model_provider FROM threads WHERE id = ?')
        .get(THREAD_A) as { rollout_path: string; model_provider: string };
      expect(row.model_provider).toBe('cindy_openai');
      expect(fs.readFileSync(row.rollout_path, 'utf8')).toBe(paginated.content);
    } finally {
      ddb.close();
    }

    const dbNoColPath = path.join(desktopCodexHome, 'state_6.sqlite');
    createCodexStateSchema(dbNoColPath, { withModelProvider: false });
    const noColOutcome = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, readCtx());
      return codexAdapter.verify!(m, session);
    });
    expect(noColOutcome).toMatchObject({ ok: false, reason: 'native-unloadable' });
  });

  it('keeps normal Cindy and OpenAI Codex imports unaffected', async () => {
    const sourceDbPath = path.join(externalHome, 'state_5.sqlite');
    const desktopDbPath = path.join(desktopCodexHome, 'state_5.sqlite');
    createCodexStateSchema(sourceDbPath);
    createCodexStateSchema(desktopDbPath);

    const cindyRollout = writeRollout(externalHome, THREAD_A, { modelProvider: 'cindy_gateway' });
    const openaiRollout = writeRollout(externalHome, THREAD_B, { modelProvider: 'openai' });

    const sdb = new Database(sourceDbPath);
    sdb.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_A, cindyRollout.file, 'cindy_gateway', path.join(rootDir, 'project'), 'Cindy thread');
    sdb.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_B, openaiRollout.file, 'openai', path.join(rootDir, 'project'), 'OpenAI thread');
    sdb.close();

    const cindySession = makeSourceSession(THREAD_A, cindyRollout.file, sourceDbPath);
    const openaiSession = makeSourceSession(THREAD_B, openaiRollout.file, sourceDbPath);

    const outcomes = await runWithRuntime(async () => {
      const m1 = await codexAdapter.materialize!(cindySession, readCtx());
      const v1 = await codexAdapter.verify!(m1, cindySession);
      const m2 = await codexAdapter.materialize!(openaiSession, readCtx());
      const v2 = await codexAdapter.verify!(m2, openaiSession);
      return { v1, v2 };
    });

    expect(outcomes.v1).toEqual({ ok: true });
    expect(outcomes.v2).toEqual({ ok: true });

    const ddb = new Database(desktopDbPath, { readonly: true });
    try {
      const r1 = ddb.prepare('SELECT model_provider, rollout_path FROM threads WHERE id = ?')
        .get(THREAD_A) as { model_provider: string; rollout_path: string };
      const r2 = ddb.prepare('SELECT model_provider, rollout_path FROM threads WHERE id = ?')
        .get(THREAD_B) as { model_provider: string; rollout_path: string };
      expect(r1.model_provider).toBe('cindy_gateway');
      expect(JSON.parse(fs.readFileSync(r1.rollout_path, 'utf8').split('\n')[0]!).payload.model_provider).toBe('cindy_gateway');
      expect(r2.model_provider).toBe('cindy_openai');
      expect(JSON.parse(fs.readFileSync(r2.rollout_path, 'utf8').split('\n')[0]!).payload.model_provider).toBe('cindy_openai');
    } finally {
      ddb.close();
    }

    fs.rmSync(desktopDbPath, { force: true });
    const openaiPaginated = writeRollout(externalHome, THREAD_CHILD_MISSING, {
      modelProvider: 'openai',
      paginated: true,
    });
    const openaiPagSession = makeSourceSession(THREAD_CHILD_MISSING, openaiPaginated.file, null);
    const freshOpenaiPagOutcome = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(openaiPagSession, readCtx());
      return codexAdapter.verify!(m, openaiPagSession);
    });
    expect(freshOpenaiPagOutcome).toEqual({ ok: true });
  });

  it('refuses to overwrite external files when codex-home/sessions symlinks outside managed root', async () => {
    const desktopDbPath = path.join(desktopCodexHome, 'state_5.sqlite');
    createCodexStateSchema(desktopDbPath);
    const { file: externalFile, content: externalOriginal } = writeRollout(externalHome, THREAD_A, { modelProvider: 'custom' });

    fs.symlinkSync(path.join(externalHome, 'sessions'), path.join(desktopCodexHome, 'sessions'), 'dir');
    const symlinkedPath = path.join(desktopCodexHome, 'sessions', '2026', '12', '01', path.basename(externalFile));

    const db = new Database(desktopDbPath);
    db.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_A, symlinkedPath, 'custom', path.join(rootDir, 'project'), 'Symlinked sessions root');
    db.close();

    const session = makeSourceSession(THREAD_A, externalFile, null);
    await expect(
      runWithRuntime(() => codexAdapter.materialize!(session, readCtx())),
    ).rejects.toThrow('unsafe Codex rollout target');
    expect(fs.readFileSync(externalFile, 'utf8')).toBe(externalOriginal);
    expect(fs.existsSync(path.join(externalHome, 'sessions', path.basename(externalFile)))).toBe(false);
  });

  it('copies into managed sessions dir instead of mutating external file through a symlinked date subdirectory', async () => {
    const desktopDbPath = path.join(desktopCodexHome, 'state_5.sqlite');
    createCodexStateSchema(desktopDbPath);
    const { file: externalFile, content: externalOriginal } = writeRollout(externalHome, THREAD_A, { modelProvider: 'custom' });

    const managedSessionsDir = path.join(desktopCodexHome, 'sessions');
    fs.mkdirSync(managedSessionsDir, { recursive: true });
    fs.symlinkSync(path.join(externalHome, 'sessions', '2026'), path.join(managedSessionsDir, '2026'), 'dir');
    const symlinkedSubdirRollout = path.join(managedSessionsDir, '2026', '12', '01', path.basename(externalFile));

    const db = new Database(desktopDbPath);
    db.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_A, symlinkedSubdirRollout, 'custom', path.join(rootDir, 'project'), 'Symlinked date dir');
    db.close();

    const session = makeSourceSession(THREAD_A, externalFile, null);
    const verified = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, readCtx());
      return codexAdapter.verify!(m, session);
    });
    expect(verified).toEqual({ ok: true });
    expect(fs.readFileSync(externalFile, 'utf8')).toBe(externalOriginal);

    const check = new Database(desktopDbPath, { readonly: true });
    try {
      const row = check.prepare('SELECT rollout_path, model_provider FROM threads WHERE id = ?')
        .get(THREAD_A) as { rollout_path: string; model_provider: string };
      expect(row.model_provider).toBe('cindy_openai');
      expect(row.rollout_path).toBe(path.join(managedSessionsDir, path.basename(externalFile)));
      expect(fs.lstatSync(row.rollout_path).isSymbolicLink()).toBe(false);
      expect(fs.realpathSync(row.rollout_path).startsWith(fs.realpathSync(desktopCodexHome))).toBe(true);
      const copiedHeader = JSON.parse(fs.readFileSync(row.rollout_path, 'utf8').split('\n')[0]!);
      expect(copiedHeader.payload.model_provider).toBe('cindy_openai');
    } finally {
      check.close();
    }
  });

  it('decompresses and retags a reused non-paginated .jsonl.zst custom rollout while keeping paginated .jsonl.zst intact', async () => {
    const desktopDbPath = path.join(desktopCodexHome, 'state_5.sqlite');
    createCodexStateSchema(desktopDbPath);

    const { file: plainSource, content: plainContent } = writeRollout(externalHome, THREAD_A, { modelProvider: 'custom' });
    const zstSource = `${plainSource}.zst`;
    fs.writeFileSync(zstSource, zstdCompressSync(Buffer.from(plainContent, 'utf8')));
    fs.rmSync(plainSource);

    const reusedZst = path.join(desktopCodexHome, 'sessions', path.basename(zstSource));
    fs.mkdirSync(path.dirname(reusedZst), { recursive: true });
    fs.copyFileSync(zstSource, reusedZst);

    const db = new Database(desktopDbPath);
    db.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_A, reusedZst, 'custom', path.join(rootDir, 'project'), 'Compressed custom thread');
    db.close();

    const strictJsonlPathFor = (file: string): string => {
      if (file.endsWith('.zst') || file.endsWith('.zstd')) throw new Error('zst path rejected by host pathFor');
      return file;
    };
    const session = makeSourceSession(THREAD_A, zstSource, null);
    const verified = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, { ...readCtx(), pathFor: strictJsonlPathFor });
      return codexAdapter.verify!(m, session);
    });
    expect(verified).toEqual({ ok: true });

    const check = new Database(desktopDbPath, { readonly: true });
    try {
      const row = check.prepare('SELECT rollout_path, model_provider FROM threads WHERE id = ?')
        .get(THREAD_A) as { rollout_path: string; model_provider: string };
      expect(row.model_provider).toBe('cindy_openai');
      expect(row.rollout_path.endsWith('.jsonl')).toBe(true);
      const header = JSON.parse(fs.readFileSync(row.rollout_path, 'utf8').split('\n')[0]!);
      expect(header.payload.model_provider).toBe('cindy_openai');
    } finally {
      check.close();
    }

    const { file: pagPlain, content: pagContent } = writeRollout(externalHome, THREAD_B, {
      modelProvider: 'custom',
      paginated: true,
    });
    const pagZstSource = `${pagPlain}.zst`;
    const pagCompressed = zstdCompressSync(Buffer.from(pagContent, 'utf8'));
    fs.writeFileSync(pagZstSource, pagCompressed);
    fs.rmSync(pagPlain);

    const reusedPagZst = path.join(desktopCodexHome, 'sessions', path.basename(pagZstSource));
    fs.copyFileSync(pagZstSource, reusedPagZst);

    const db2 = new Database(desktopDbPath);
    db2.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title, history_mode) VALUES (?, ?, ?, ?, ?, ?)')
      .run(THREAD_B, reusedPagZst, 'custom', path.join(rootDir, 'project'), 'Compressed paginated custom', 'paginated');
    db2.close();

    const pagSession = makeSourceSession(THREAD_B, pagZstSource, null);
    const pagVerified = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(pagSession, { ...readCtx(), pathFor: strictJsonlPathFor });
      return codexAdapter.verify!(m, pagSession);
    });
    expect(pagVerified).toEqual({ ok: true });
    expect(fs.readFileSync(reusedPagZst).equals(pagCompressed)).toBe(true);

    const check2 = new Database(desktopDbPath, { readonly: true });
    try {
      const row = check2.prepare('SELECT rollout_path, model_provider FROM threads WHERE id = ?')
        .get(THREAD_B) as { rollout_path: string; model_provider: string };
      expect(row.rollout_path).toBe(reusedPagZst);
      expect(row.model_provider).toBe('cindy_openai');
    } finally {
      check2.close();
    }
  });

  it('prefers the managed .jsonl.zst archive over an older external rollout so managed-only turns are preserved on retag', async () => {
    const desktopDbPath = path.join(desktopCodexHome, 'state_5.sqlite');
    createCodexStateSchema(desktopDbPath);

    const { file: olderExternalFile, content: olderExternalOriginal } = writeRollout(externalHome, THREAD_A, {
      modelProvider: 'custom',
    });
    const { file: managedPlainTmp, content: managedNewerContent } = writeRollout(desktopCodexHome, THREAD_A, {
      modelProvider: 'custom',
      subdir: 'sessions',
      extraMessages: ['managed-only follow-up turn'],
    });
    const managedZst = `${managedPlainTmp}.zst`;
    fs.writeFileSync(managedZst, zstdCompressSync(Buffer.from(managedNewerContent, 'utf8')));
    fs.rmSync(managedPlainTmp);

    const db = new Database(desktopDbPath);
    db.prepare('INSERT INTO threads (id, rollout_path, model_provider, cwd, title) VALUES (?, ?, ?, ?, ?)')
      .run(THREAD_A, managedZst, 'custom', path.join(rootDir, 'project'), 'Managed compressed with newer turns');
    db.close();

    const strictJsonlPathFor = (file: string): string => {
      if (file.endsWith('.zst') || file.endsWith('.zstd')) throw new Error('zst path rejected by host pathFor');
      return file;
    };
    const session = makeSourceSession(THREAD_A, olderExternalFile, null);
    const verified = await runWithRuntime(async () => {
      const m = await codexAdapter.materialize!(session, { ...readCtx(), pathFor: strictJsonlPathFor });
      return codexAdapter.verify!(m, session);
    });
    expect(verified).toEqual({ ok: true });
    expect(fs.readFileSync(olderExternalFile, 'utf8')).toBe(olderExternalOriginal);

    const check = new Database(desktopDbPath, { readonly: true });
    try {
      const row = check.prepare('SELECT rollout_path, model_provider FROM threads WHERE id = ?')
        .get(THREAD_A) as { rollout_path: string; model_provider: string };
      expect(row.model_provider).toBe('cindy_openai');
      expect(row.rollout_path.endsWith('.jsonl')).toBe(true);
      const writtenLines = fs.readFileSync(row.rollout_path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(writtenLines[0].payload.model_provider).toBe('cindy_openai');
      const userTexts = writtenLines
        .filter((line) => line.type === 'response_item' && line.payload?.role === 'user')
        .map((line) => line.payload.content?.[0]?.text);
      expect(userTexts).toEqual(['hello from custom codex', 'managed-only follow-up turn']);
    } finally {
      check.close();
    }
  });
});

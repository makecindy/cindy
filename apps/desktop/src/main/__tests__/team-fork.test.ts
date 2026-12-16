import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getSessionMessages, InMemorySessionStore } from '@anthropic-ai/claude-agent-sdk';
import { createMessagePersistence } from '../messagePersistBroadcaster';
import { createAssistantSamplingSettlementStore } from '../assistantSamplingStore';
import { writeMessageRow } from '../localDb/messageWrite';
import { messageToCamel } from '../localDb/mapper';
import { patchMessageAgentMetaWithResultRow } from '../localDb/messageMutations';
import * as schema from '../localDb/schema';
import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory';
import { runSchemaStartupPolicy } from "../localDb/schemaStartupPolicy";
import { createMigrationRuntimeManifest, migrationRuntimeManifestPath, prepareMigrationRuntimeManifest, readSchemaVersion, listPendingMigrations, runMigrationReplay } from '../localDb/migrationRunner';
import { createDbClient, type DbClient } from '../localDb/client/DbClient';
import { createDbClientForHandle } from '../localDb/client/createDbClientForHandle';
import { discardInterruptedTeamFork, forkTeamAtCheckpoint } from '../maker-orchestration/team-fork';

const { budgets } = vi.hoisted(() => ({ budgets: new Map<string, number>() }));
vi.mock('../maker-host/session-context-budget-store', () => ({
  readSessionContextWindowBudget: (id: string) => budgets.get(id) ?? null,
  copySessionContextWindowBudget: (from: string, to: string) => {
    const value = budgets.get(from);
    if (value !== undefined) budgets.set(to, value);
    return value ?? null;
  },
  pruneSessionContextWindowBudget: (id: string) => budgets.delete(id),
}));
vi.mock('electron', () => ({ app: { getPath: () => process.env.CLAUDE_CONFIG_DIR } }));
vi.mock('../maker-host/codex-thread-storage', () => ({
  readCodexThreadStorageReadOnly: (id: string) => ({
    rolloutPath: path.join(
      process.env.CLAUDE_CONFIG_DIR!,
      'codex-home',
      'sessions',
      '2026',
      '12',
      '09',
      'rollout-2026-12-09T00-00-00-' + id + '.jsonl',
    ),
  }),
}));
vi.mock('../model-groups/sessionBindings', () => ({ readModelGroupSessionBinding: () => null }));
vi.mock('../maker-host', () => ({ getPluginRegistry: () => ({ isEnabled: () => true }) }));
vi.mock('../subscription-accounts/store', () => ({
  readBoundClaudeConfigDir: () => undefined,
  readAccountBinding: () => undefined,
}));
afterEach(() => vi.unstubAllEnvs());

it.each([false, true])(
  'forks independent native prefixes and rolls back failed publication (inline=%s)',
  async (inline) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'team-fork-')));
    const db = createBetterSqliteDatabase(path.join(root, 'team.db'));
    let thread: DbClient | undefined;
    try {
      budgets.clear();
      budgets.set('worker', 23456);
      vi.stubEnv('CLAUDE_CONFIG_DIR', root);
      db.pragma('journal_mode = WAL');
      db.loadExtension(
        process.env.CINDY_TEST_VEC_PATH ??
          path.resolve(
            'native/sqlite-vec',
            process.platform + '-' + process.arch,
            process.platform === 'win32'
              ? 'vec0.dll'
              : process.platform === 'darwin'
                ? 'vec0.dylib'
                : 'vec0.so',
          ),
      );
      runMigrationReplay(db, {
        drizzleDir: path.resolve('drizzle'),
        onMigrationStart(migration) {
          if (migration.seq !== 181) return;
          db.exec(`INSERT INTO sessions(id,created_at,updated_at) VALUES ('baseline-lead',1,1),('baseline-worker',1,1);
        INSERT INTO orca_teams(id,lead_session_id,created_at,updated_at) VALUES ('baseline-team','baseline-lead',1,1);
        INSERT INTO orca_workers(id,session_id,team_id,role,created_at,updated_at) VALUES ('baseline-link','baseline-worker','baseline-team','tester',1,1);
        INSERT INTO messages(id,client_id,role,content,session_id,created_at) VALUES ('old-msg','old-msg','user','before','baseline-lead',1)`);
        },
      });
      const baseline = db
        .prepare("SELECT roster,message_id FROM orca_fork_checkpoints WHERE team_id='baseline-team'")
        .get() as { roster: string; message_id: null };
      expect(baseline.message_id).toBeNull();
      expect(JSON.parse(baseline.roster).members).toMatchObject([
        { sessionId: 'baseline-worker', role: 'tester' },
      ]);
      if (inline)
        thread = await createDbClient({
          dbPath: path.join(root, 'team.db'),
          userId: 'demo',
          drizzleDir: path.resolve('drizzle'),
          sqliteVecExtPath: process.env.CINDY_TEST_VEC_PATH,
          betterSqliteModulePath: require.resolve('better-sqlite3'),
          useInlineWorker: true,
        });
      if (thread) await thread.queryOne('SELECT 1');
      const client = thread ?? createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
      const dir = fs.realpathSync(root);
      const projectKey = dir.replace(/[^a-zA-Z0-9]/g, '-');
      const project = path.join(root, 'projects', projectKey);
      fs.mkdirSync(project, { recursive: true });
      let timestamp = Date.now() + 100;
      function session(id: string) {
        const native = randomUUID();
        db.prepare(
          "INSERT INTO sessions(id,working_dir,agent_kind,model,sdk_session_id,created_at,updated_at) VALUES (?,?,'cc','demo',?,?,?)",
        ).run(id, dir, native, timestamp, timestamp);
        let parent: string | null = null;
        return (role: string, content: string) => {
          timestamp = Math.max(timestamp, Date.now() + 1);
          const uuid = randomUUID(),
            messageId = randomUUID();
          fs.appendFileSync(
            path.join(project, native + '.jsonl'),
            JSON.stringify({
              type: role,
              uuid,
              parentUuid: parent,
              sessionId: native,
              cwd: dir,
              timestamp: new Date(timestamp).toISOString(),
              message: { role, content },
            }) + '\n',
          );
          db.prepare(
            'INSERT INTO messages(id,client_id,session_id,role,content,agent_meta,created_at) VALUES(?,?,?,?,?,?,?)',
          ).run(
            messageId,
            messageId,
            id,
            role,
            content,
            JSON.stringify({ uuid, sdkSessionId: native }),
            timestamp++,
          );
          parent = uuid;
          return messageId;
        };
      }
      const say = session('lead'),
        work = session('worker');
      const old = say('user', 'before tracking');
      db.prepare("UPDATE sessions SET orca_role = 'lead' WHERE id = 'lead'").run();
      db.prepare(
        "INSERT INTO orca_teams(id,lead_session_id,worker_permission_mode,created_at,updated_at) VALUES('src','lead','auto',1,1)",
      ).run();
      db.prepare(
        "INSERT INTO orca_workers(id,team_id,session_id,role,label,created_at,updated_at) VALUES('w','src','worker','reviewer','A',1,1)",
      ).run();
      work('user', 'remember the key');
      work('assistant', 'key is violet');
      const turnStart = timestamp;
      db.prepare("UPDATE sessions SET active_turn_started_at=?,last_turn_ended_at=? WHERE id='worker'").run(
        turnStart,
        turnStart - 1,
      );
      work('user', 'future-only');
      const cut = say('assistant', 'checkpoint');
      db.prepare("UPDATE sessions SET last_turn_ended_at=? WHERE id='worker'").run(timestamp);

      db.prepare("UPDATE orca_workers SET role='editor',label='B' WHERE id='w'").run();
      const updated = say('assistant', 'updated roster');
      work('assistant', 'second answer');
      const second = session('second');
      db.prepare(
        "INSERT INTO orca_workers(id,team_id,session_id,role,label,created_at,updated_at) VALUES('w2','src','second','tester','C',1,1)",
      ).run();
      second('user', 'second task');
      second('assistant', 'ready');
      db.prepare("UPDATE sessions SET model='edited-model' WHERE id='worker'").run();
      const codexId = randomUUID(),
        turnId = randomUUID();
      const codexDir = path.join(root, 'codex-home', 'sessions', '2026', '12', '09');
      fs.mkdirSync(codexDir, { recursive: true });
      const codexSource = path.join(codexDir, 'rollout-2026-12-09T00-00-00-' + codexId + '.jsonl');
      const codexLines =
        [
          { type: 'session_meta', payload: { id: codexId, cwd: dir } },
          { type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } },
          { type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'codex future' } },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n';
      fs.writeFileSync(codexSource, codexLines);
      db.prepare("UPDATE sessions SET agent_kind='codex', sdk_session_id=? WHERE id='second'").run(codexId);
      db.prepare("UPDATE messages SET agent_meta=? WHERE session_id='second' AND role='assistant'").run(
        JSON.stringify({
          turnCompleted: true,
          nativeForkAnchor: { kind: 'turn', agentKind: 'codex', id: turnId, sdkSessionId: codexId },
        }),
      );
      const together = say('assistant', 'two members');
      db.prepare(
        "UPDATE messages SET agent_meta=json_set(agent_meta,'$.turnCompleted',json('true')) WHERE client_id=?",
      ).run(together);
      db.prepare("UPDATE messages SET agent_meta=json_set(agent_meta,'$.turnCostUsd',0.5,'$.turnUsageDetails',json_object('totalTokens',42)) WHERE client_id=?").run(together);
      const piDir = path.join(root, 'pi-agent-home', 'sessions');
      fs.mkdirSync(piDir, { recursive: true });
      const piSource = path.join(piDir, 'original.jsonl');
      const piRows =
        [
          { type: 'session', id: randomUUID(), cwd: dir, version: 3 },
          { type: 'message', id: 'p1', parentId: null, message: { role: 'user', content: 'pi job' } },
          {
            type: 'message',
            id: 'p2',
            parentId: 'p1',
            message: { role: 'assistant', content: 'pi answer', timestamp: 12, stopReason: 'stop' },
          },
          { type: 'message', id: 'p3', parentId: 'p2', message: { role: 'user', content: 'pi future' } },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n';
      fs.writeFileSync(piSource, piRows);
      const piSay = session('pi-worker');
      db.prepare("UPDATE sessions SET agent_kind='pi',sdk_session_id=? WHERE id='pi-worker'").run(piSource);
      db.prepare(
        "INSERT INTO orca_workers(id,team_id,session_id,role,label,created_at,updated_at) VALUES('wp','src','pi-worker','reviewer','Pi',1,1)",
      ).run();
      piSay('user', 'pi job');
      const piAnswer = piSay('assistant', 'pi answer');
      db.prepare('UPDATE messages SET agent_meta=? WHERE id=?').run(
        JSON.stringify({ piNativeTimestamp: 12, turnCompleted: true }),
        piAnswer,
      );
      const userCut = say('user', 'later lead request');
      db.prepare("DELETE FROM orca_workers WHERE team_id='src'").run();
      const empty = say('assistant', 'empty');
      const fork = (anchor: string, child: string) =>
        forkTeamAtCheckpoint(
          client,
          'lead',
          anchor,
          child,
          async () => {},
          async () => {},
        );
      await expect(fork(old, 'old-child')).rejects.toThrow('NO_CHECKPOINT');
      await expect(fork(updated, 'no-complete-worker-anchor')).rejects.toThrow('MEMBER_ANCHOR');
      await fork(userCut, 'before-user');
      expect(
        db
          .prepare("SELECT 1 FROM messages WHERE session_id='before-user' AND content='later lead request'")
          .get(),
      ).toBeUndefined();
      expect(
        db.prepare("SELECT 1 FROM messages WHERE session_id='before-user' AND content='two members'").get(),
      ).toBeTruthy();
      const piChild = db
        .prepare("SELECT sdk_session_id AS native FROM sessions WHERE parent_session_id='pi-worker'")
        .get() as { native: string };
      expect(fs.readFileSync(piChild.native, 'utf8')).toContain('pi answer');
      expect(fs.readFileSync(piChild.native, 'utf8')).not.toContain('pi future');
      expect(fs.readFileSync(piSource, 'utf8')).toBe(piRows);
      await fork(together, 'two-children');
      const forkedCodex = db
        .prepare(
          "SELECT sdk_session_id AS native FROM sessions WHERE parent_session_id='second' AND agent_kind='codex' LIMIT 1",
        )
        .get() as { native: string };
      const codexCopy = fs.readFileSync(codexSource.replace(codexId, forkedCodex.native), 'utf8');
      expect(codexCopy).toContain(turnId);
      expect(codexCopy).not.toContain('codex future');
      expect(fs.readFileSync(codexSource, 'utf8')).toBe(codexLines);
      const identities = db
        .prepare(
          "SELECT w.role,w.label,w.session_id FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id WHERE t.lead_session_id='two-children' ORDER BY w.label",
        )
        .all();
      expect(identities).toMatchObject([
        { role: 'editor', label: 'B' },
        { role: 'tester', label: 'C' },
      ]);
      expect(new Set(identities.map((value) => (value as { session_id: string }).session_id)).size).toBe(2);
      expect(db.prepare("SELECT model FROM sessions WHERE parent_session_id='worker'").get()).toMatchObject({
        model: 'edited-model',
      });
      const token = randomUUID();
      const staged = path.join(project, randomUUID() + '.jsonl');
      fs.writeFileSync(staged, 'interrupted');
      fs.writeFileSync(staged + '.' + token + '.part', 'partial');
      const digest = createHash('sha256').update('interrupted').digest('hex');
      await client.exec('INSERT INTO orca_fork_staging(child_id,token,files) VALUES(?,?,?)', [
        'interrupt',
        token,
        JSON.stringify([{ file: staged, digest }]),
      ]);
      await discardInterruptedTeamFork(client, 'interrupt', async () => {});
      expect(fs.existsSync(staged)).toBe(false);
      expect(fs.existsSync(staged + '.' + token + '.part')).toBe(false);
      expect(
        await client.queryOne("SELECT token FROM orca_fork_staging WHERE child_id='interrupt'"),
      ).toBeFalsy();
      const files = fs.readdirSync(project);
      db.prepare("UPDATE sessions SET agent_kind='acp' WHERE id='worker'").run();
      await expect(fork(cut, 'unsupported')).rejects.toThrow('ACP_CHECKPOINT');
      expect(fs.readdirSync(project)).toEqual(files);
      db.prepare("UPDATE sessions SET agent_kind='cc' WHERE id='worker'").run();
      db.exec(
        "CREATE TRIGGER fail_member BEFORE INSERT ON orca_workers BEGIN SELECT RAISE(ABORT, 'test rollback'); END",
      );
      const savedBudgets = new Map(budgets);
      const codexFiles = fs.readdirSync(codexDir),
        piFiles = fs.readdirSync(piDir);
      await expect(fork(userCut, 'rollback-child')).rejects.toThrow('test rollback');
      expect(budgets).toEqual(savedBudgets);
      expect(fs.readdirSync(codexDir)).toEqual(codexFiles);
      expect(fs.readdirSync(piDir)).toEqual(piFiles);
      expect(fs.readdirSync(project)).toEqual(files);
      expect(db.prepare("SELECT id FROM sessions WHERE id='rollback-child'").get()).toBeUndefined();
      db.exec('DROP TRIGGER fail_member');
      await fork(cut, 'child');
      const row = db
        .prepare(
          "SELECT w.label,w.role,w.status,s.sdk_session_id AS native,s.id FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id JOIN sessions s ON s.id=w.session_id WHERE t.lead_session_id='child'",
        )
        .get() as { native: string; id: string; role: string; status: string; label: string };
      expect(row).toMatchObject({ role: 'reviewer', status: 'idle', label: 'A' });
      expect(budgets.get(row.id)).toBe(23456);
      expect(row.id).not.toBe('worker');
      expect(db.prepare('SELECT model FROM sessions WHERE id=?').get(row.id)).toMatchObject({
        model: 'demo',
      });
      const store = new InMemorySessionStore();
      const childFile = path.join(project, row.native + '.jsonl');
      const entries = fs
        .readFileSync(childFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      await store.append({ projectKey, sessionId: row.native }, entries);
      const messages = await getSessionMessages(row.native, { dir, sessionStore: store });
      expect(messages.map((m) => m.message)).toEqual([
        { role: 'user', content: 'remember the key' },
        { role: 'assistant', content: 'key is violet' },
      ]);
      expect(
        db.prepare('SELECT content FROM messages WHERE session_id=? ORDER BY created_at').all(row.id),
      ).toEqual([{ content: 'remember the key' }, { content: 'key is violet' }]);
      db.prepare(
        "UPDATE messages SET content='later edit' WHERE session_id='worker' AND content='key is violet'",
      ).run();
      await expect(fork(cut, 'edited-prefix')).rejects.toThrow('NO_CHECKPOINT');
      await fork(empty, 'solo');
      const setPolicy = (mode: string) => db.prepare("UPDATE orca_teams SET worker_permission_mode=? WHERE id='src'").run(mode);
      setPolicy('bypassPermissions');
      const elevated = say('assistant', 'historically elevated');
      await fork(empty, 'historically-auto');
      await forkTeamAtCheckpoint(client, 'lead', elevated, 'revoked-before-commit', async () => {}, async () => {
        setPolicy('auto');
      });
      const policies = db.prepare("SELECT worker_permission_mode AS mode FROM orca_teams WHERE lead_session_id IN ('historically-auto','revoked-before-commit')").all();
      expect(policies).toEqual([{mode:'auto'}, {mode:'auto'}]);
      for (const table of [
        'orca_remote_opens',
        'orca_worker_creation_reservations',
        'agent_input_queue_snapshots',
        'orca_fork_staging',
      ]) {
        expect(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()).toEqual({ n: 0 });
      }
      expect(
        db
          .prepare(
            "SELECT w.id FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id WHERE t.lead_session_id='solo'",
          )
          .all(),
      ).toEqual([]);
      db.prepare("UPDATE sessions SET orca_role='lead' WHERE id='second'").run();
      db.prepare(
        "INSERT INTO orca_teams(id,lead_session_id,created_at,updated_at) VALUES('codex-team','second',1,1)",
      ).run();
      const persistence = createMessagePersistence({
        assistantSamplingSettlements: createAssistantSamplingSettlementStore(() => path.join(root, 'settlements')),
        createDbMessage: async (sessionId, body) => messageToCamel((await writeMessageRow(client, sessionId, body)).row),
        patchMessageAgentMetaWithResult: (sessionId, clientId, patch) =>
          patchMessageAgentMetaWithResultRow(client, sessionId, clientId, patch),
        broadcastTap: { captureDataOwnerBroadcastScope: vi.fn(), isDataOwnerBroadcastScopeCurrent: () => true },
        broadcastMessageRow: vi.fn(),
        broadcastMessageDeleted: vi.fn(),
        broadcastMessageAgentMetaUpdate: vi.fn(async () => true),
        discardPersistedAssistantMessage: vi.fn(async () => false),
        commitMessageMediaRefs: vi.fn(async () => null),
        findVisibleToolUseMessageByAliases: vi.fn(async () => null),
        updateDbMessageContent: vi.fn(async () => null),
        materializeToolProcessMedia: vi.fn(async () => []),
        onErrorPersisted: vi.fn(),
      });
      persistence.noteSessionAgentKind('second', 'codex');
      const item = 'codex-final-only';
      const clientId = persistence.onAssistantTextEvent('second', {
        agentMessageId: item, text: 'codex lead reply', isFinal: true, isFullText: true,
      }, null);
      if (!clientId) throw new Error('Final reply was not assigned a client ID');
      await persistence.drainPersistQueue();
      const persisted = db.prepare("SELECT id,agent_meta FROM messages WHERE session_id='second' AND client_id=?");
      const samplingRow = persisted.get(clientId) as { id: string; agent_meta: string };
      expect(JSON.parse(samplingRow.agent_meta).samplingAttemptPending.runtimeId).toEqual(expect.any(String));
      const codexReply = samplingRow.id;
      const forkCodexLead = (child: string) =>
        forkTeamAtCheckpoint(
          client,
          'second',
          clientId,
          child,
          async () => {},
          async () => {},
        );
      await expect(forkCodexLead('unsealed')).rejects.toThrow('NATIVE_HISTORY');
      const checkpoint = db.prepare('SELECT id,roster FROM orca_fork_checkpoints WHERE message_id=?');
      const original = checkpoint.get(codexReply);
      persistence.onAssistantSamplingAccepted('second', [item]);
      expect(await persistence.flushAssistantSamplingMetadata('second')).toBe(true);
      expect(JSON.parse((persisted.get(clientId) as typeof samplingRow).agent_meta).samplingAttemptPending).toBe(false);
      expect(checkpoint.get(codexReply)).toEqual(original);
      db.prepare('UPDATE messages SET agent_meta=? WHERE id=?').run(
        JSON.stringify({
          ...JSON.parse((persisted.get(clientId) as typeof samplingRow).agent_meta),
          turnCompleted: true,
          nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId: codexId, id: turnId },
        }),
        codexReply,
      );
      db.prepare("UPDATE messages SET agent_meta=json_set(agent_meta,'$.turnUsageDetails',json_object('totalTokens',42),'$.turnCostUsd',0.5) WHERE id=?").run(codexReply);
      const copiedLead = await forkCodexLead('sealed-lead');
      expect(copiedLead).toMatchObject({ id: 'sealed-lead', agentKind: 'codex', forkOutcome: 'native' });
      const teams = db.prepare("SELECT id FROM orca_teams WHERE lead_session_id IN ('second','sealed-lead')").all();
      expect(teams).toHaveLength(2);
      db.prepare("UPDATE messages SET agent_meta=json_set(agent_meta,'$.nativeForkAnchor.id',?,'$.turnCostUsd',1) WHERE id=?").run(randomUUID(), codexReply);
      await expect(forkCodexLead('changed-native-anchor')).rejects.toThrow('NO_CHECKPOINT');
      const archiveLead = session('archive-lead');
      const archiveWorker = session('archive-worker');
      db.exec("UPDATE sessions SET orca_role='lead' WHERE id='archive-lead'; INSERT INTO orca_teams(id,lead_session_id,created_at,updated_at) VALUES('archive-team','archive-lead',1,1); INSERT INTO orca_workers(id,team_id,session_id,role,created_at,updated_at) VALUES('archive-link','archive-team','archive-worker','reviewer',1,1)");
      archiveWorker('user', 'question');
      archiveWorker('assistant', 'answer');
      const beforeArchive = archiveLead('assistant', 'before archive');
      db.prepare("UPDATE sessions SET status='archived' WHERE id='archive-worker'").run();
      const afterArchive = archiveLead('assistant', 'after archive');
      for (const [cut, child, count] of [[beforeArchive, 'before-archive', 1], [afterArchive, 'after-archive', 0]] as const) {
        await forkTeamAtCheckpoint(client, 'archive-lead', cut, child, async () => {}, async () => {});
        expect(db.prepare('SELECT count(*) AS n FROM orca_workers w JOIN orca_teams t ON t.id=w.team_id WHERE t.lead_session_id=?').get(child)).toEqual({ n: count });
      }
    } finally {
      await thread?.dispose();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);

it.each([
  [177,177,false], [177,178,false], [177,179,false],
  [178,178,false], [178,179,false], [178,180,false], [178,181,false],
  [177,177,true], [177,178,true],
] as const)('upgrades team fork preview %i through %i, scripted=%s', async (startSeq, version, scripted) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-'));
  const db = createBetterSqliteDatabase(path.join(root, 'test.db'));
  try {
    db.loadExtension(process.env.CINDY_TEST_VEC_PATH ?? path.resolve('native/sqlite-vec',
      process.platform + '-' + process.arch, process.platform === 'darwin' ? 'vec0.dylib' : process.platform === 'win32' ? 'vec0.dll' : 'vec0.so'));
    const drizzleDir = path.resolve('drizzle');
    const migrations = listPendingMigrations(drizzleDir, -1);
    runMigrationReplay(db, { drizzleDir, pending: migrations.filter(m => m.seq < startSeq) });
    db.exec("INSERT INTO sessions(id,created_at,updated_at) VALUES ('preview',1,1); INSERT INTO orca_teams(id,lead_session_id,created_at,updated_at) VALUES ('preview-team','preview',1,1)");
    const preview = migrations.filter(m => m.seq >= 181 && m.seq <= version + 181 - startSeq)
      .map(m => ({ ...m, seq: m.seq - 181 + startSeq, fileName: String(m.seq - 181 + startSeq).padStart(4, '0') + m.fileName.slice(4) }));
    runMigrationReplay(db, { drizzleDir, pending: preview });
    const checkpoints = db.prepare('SELECT * FROM orca_fork_checkpoints');
    const before = checkpoints.all();
    expect(before).toHaveLength(1);
    const manifest = createMigrationRuntimeManifest(drizzleDir);
    manifest.migrations = manifest.migrations.filter(m => m.seq < startSeq).concat(preview.map(m => ({
      seq: m.seq, fileName: m.fileName, scriptHash: null, sqlHash: createHash('sha256').update(fs.readFileSync(m.sqlPath)).digest('hex'),
    })));
    if (scripted) {
      const first = manifest.migrations.find(m => m.seq === 177)!;
      first.sqlHash = '6b4ca0236a6043d67a16d2d86b0da57e00288b7239c0bd8941cf95fcee392f61';
      first.scriptHash = 'ea6b10ccbe42659a79d80c5a7a8cc29370750ab0e538b9c86e5c3df66f0bea77';
      db.prepare('UPDATE migration_history SET content_hash=? WHERE seq=177').run(first.sqlHash);
    }
    const file = migrationRuntimeManifestPath(db.name);
    const start = (interrupt = false) => runSchemaStartupPolicy({
      sharedPassive: false, checkCompatibility: () => ({ compatible: true }),
      prepareRuntimeManifest: () => { prepareMigrationRuntimeManifest(db.name, drizzleDir, readSchemaVersion(db), false, undefined, db); },
      runMigrations: async () => {
        if (interrupt) throw new Error('interrupted after manifest');
        runMigrationReplay(db, { drizzleDir });
      },
      handleSchemaDrift: async () => {}, cleanupSchemaDdl: () => {},
    });
    const known = JSON.stringify(manifest);
    manifest.migrations.at(-1)!.scriptHash = 'invalid';
    fs.writeFileSync(file, JSON.stringify(manifest));
    await expect(start()).rejects.toThrow();
    fs.writeFileSync(file, known);
    const lastMigration = preview.at(-1)!;
    const hash = manifest.migrations.find(m => m.seq === lastMigration.seq)!.sqlHash;
    db.prepare('UPDATE migration_history SET content_hash=? WHERE seq=?').run('invalid', version);
    await expect(start()).rejects.toThrow('Unexpected team fork preview migration identity');
    expect(fs.readFileSync(file, 'utf8')).toBe(known);
    db.prepare('UPDATE migration_history SET content_hash=? WHERE seq=?').run(hash, version);
    await expect(start(true)).rejects.toThrow('interrupted after manifest');
    expect(readSchemaVersion(db)).toBe(version);
    expect((await start()).ready).toBe(true);
    expect((await start()).ready).toBe(true);
    expect(checkpoints.all()).toEqual(before);
    expect(db.prepare('SELECT file_name,content_hash FROM migration_history WHERE seq>=177 ORDER BY seq').all())
      .toEqual(migrations.filter(m => m.seq >= 177).map(m => ({
        file_name: m.fileName, content_hash: createHash('sha256').update(fs.readFileSync(m.sqlPath)).digest('hex'),
      })));
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND name LIKE 'review_start_receipts_%'").get()).toEqual({ n: 2 });
    expect(runMigrationReplay(db, { drizzleDir }).applied).toEqual([]);
  } finally {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

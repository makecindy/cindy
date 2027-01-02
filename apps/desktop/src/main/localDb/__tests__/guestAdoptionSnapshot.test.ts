import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, promises as fsPromises, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { memoryScopeDirName } from '@cindy/maker-core';
import { Scheduler } from '@cindy/maker-scheduler';
import { ownerScopedPath } from '../../dataOwnerPath.js';
import { copyGuestOwnerFiles } from '../../guestAdoptionFiles.js';
import { teammateWorkspaceDir } from '../../maker-ipc/botProjectMemory.js';
import { prepareBotWorkspaceRuntime } from '../../maker-ipc/botWorkspaceRuntime.js';
import type { MakerSessionCreateOpts } from '../../maker-ipc/sessionRequest.js';
import { ownTeammateProjectState, readOwnTeammateProject } from '../../scheduler-host/ownTeammateProject.js';
import { shellQuotePath } from '../../scheduler-host/hookCommandCore.js';
import { ProjectAutomationLoader } from '../../scheduler-host/project-automation-loader.js';
import { ScriptScheduleRunner } from '../../scheduler-host/script-runner.desktop.js';
import { executePreRunHook } from '../../scheduler-host/pre-run-hook.js';
import { DrizzleScheduleStorage } from '../../scheduler-host/storage.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../../shared/projectAutomationPaths.js';
import { withTeammateHomeGuard } from '../../scheduler-host/teammateHomeGuard.js';
import { scheduleToCamel } from '../mapper.js';
import { schedules } from '../schema.js';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { runMigrations } from '../migrate';
import { configureMigrationRuntime } from '../migrationRuntime';
import { registerCjkSeg } from '../registerCjkSeg';
import {
  assertCopiedProjectScheduleBindings,
  GUEST_ADOPTION_NEVER_ADOPTED_TABLES,
  GUEST_ADOPTION_TARGET_CONTENT_TABLES,
  isGuestAdoptionTargetDbEmpty,
  pruneGuestAdoptionSnapshot,
  readGuestAdoptionDbSummary,
} from '../guestAdoptionSnapshot';
import { loadSqliteVec } from './sqliteVecTestUtils';

const active = vi.hoisted(() => ({
  root: '',
  client: null as { drizzle: unknown } | null,
}));

vi.mock('electron', () => ({ app: { getPath: () => active.root } }));
vi.mock('../../appSessionState.js', () => ({ ownerScopedUserDataPath: () => active.root }));
vi.mock('../client/current.js', () => ({ getDbClient: () => active.client }));
vi.mock('../../scheduler-host/restore-target.desktop.js', () => {
  const unexpectedTargetRestore = () => { throw new Error('Fixture schedules have no existing target session'); };
  return { isManagedScheduledTarget: unexpectedTargetRestore, restoreScheduledTarget: unexpectedTargetRestore };
});
vi.mock('../../mcp-integrations/projectManagementCore.js', () => ({
  registeredTaskProject: vi.fn(async (directory: string) => directory),
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../backup', () => ({
  backupDb: vi.fn(async () => ({ noDb: true })),
  estimateDbSizeBytes: () => 0,
  getFreeDiskBytes: () => null,
  isoBackupTotalBudgetBytes: () => 0,
  pruneIsoBackupsToBudget: () => [],
}));

const REVIEWED_SESSION_REFERENCES = new Set([
  'sessions.sdk_session_id',
  'messages_fts.session_id',
  'media_refs.origin_session_id',
  'ghost_cards.session_id',
  'im_notification_origins.session_id',
  'bot_direct_messages.bridge_session_id',
  'orca_workers.remote_session_id',
  'orca_remote_opens.remote_session_id',
  'session_imports.source_session_id',
  'skill_usage_exposures.session_id',
  'skill_usage_exposures.sdk_session_id',
  'skill_usage_sources.session_id',
  'skill_usage_sources.sdk_session_id',
  'daily_session_usage.session_id',
  'plugin_usage_events.session_id',
  'pi_usage_receipts.session_id',
  'auxiliary_usage_receipts.session_id',
  'video_settlements.session_id',
]);

const ALL = { tasks: true, projects: true, schedules: true, partners: true, customProviders: true };

const NONE = { tasks: false, projects: false, schedules: false, partners: false, customProviders: false };

let dir = '';
let template = '';
let counter = 0;

function freshDb(): string {
  const file = path.join(dir, `snapshot-${counter++}.db`);
  copyFileSync(template, file);
  return file;
}

function seed(file: string): void {
  const db = createBetterSqliteDatabase(file);
  try {
    const now = 1_700_000_000_000;
    const session = db.prepare(
      `INSERT INTO sessions (id, status, source, parent_session_id, hidden_at, user_send_at, side_chat_promoted, orca_role, created_at, updated_at)
       VALUES (@id, @status, @source, @parent, @hidden, @sent, @promoted, @role, ${now}, ${now})`,
    );
    const base = { status: 'active', source: 'desktop', parent: null, hidden: null, sent: now, promoted: 0, role: null };
    session.run({ ...base, id: 's-visible' });
    session.run({ ...base, id: 's-second' });
    session.run({ ...base, id: 's-promoted', source: 'side-chat', parent: 's-visible', promoted: 1 });
    session.run({ ...base, id: 's-side', source: 'side-chat', parent: 's-visible' });
    session.run({ ...base, id: 's-hidden', hidden: now });
    session.run({ ...base, id: 's-deleted', status: 'deleted' });
    session.run({ ...base, id: 's-draft', sent: null });
    session.run({ ...base, id: 's-worker', role: 'worker' });
    db.prepare("INSERT INTO recent_workdirs (path, last_used_at) VALUES ('/fixture/a', ?), ('/fixture/b', ?)").run(now, now);
    db.prepare(
      "INSERT INTO schedules (id, name, prompt, cron_expr, timezone, agent_kind, status, source, created_at, updated_at) VALUES ('sch-bot', 'bot', 'run', '0 9 * * *', 'UTC', 'claude', 'active', 'bot', ?, ?)",
    ).run(now, now);
    db.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('m-1', 'c-1', 's-visible', 'user', 'hello guest', ?)",
    ).run(now);
    db.prepare(
      "INSERT INTO embedding_jobs (source, source_id, model_id, vec_table, scheduled_at) VALUES ('chat', 'm-1', 'fixture', 'chat_messages_vec_v1', ?)",
    ).run(now);
    db.prepare(
      "INSERT INTO schedules (id, name, prompt, cron_expr, timezone, agent_kind, status, target_session_id, created_at, updated_at) VALUES ('sch-1', 'daily', 'run', '0 9 * * *', 'UTC', 'claude', 'active', 's-visible', ?, ?)",
    ).run(now, now);
    db.prepare(
      "INSERT INTO schedule_runs (id, schedule_id, session_id, fired_at, status) VALUES ('run-1', 'sch-1', 's-visible', ?, 'success')",
    ).run(now);
    db.prepare(
      "INSERT INTO custom_providers (id, name, created_at, updated_at) VALUES ('cp-1', 'Fixture', ?, ?)",
    ).run(now, now);
    db.prepare(
      "INSERT INTO media_blobs (hash, ext, mime_type, bytes, created_at, last_access_at) VALUES ('h', 'png', 'image/png', 1, ?, ?)",
    ).run(now, now);
    db.prepare(
      "INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, created_at) VALUES ('mr-1', 'h', 'message', 'm-1', 's-visible', ?)",
    ).run(now);
  } finally {
    db.close();
  }
}

function seedPartner(file: string): void {
  const db = createBetterSqliteDatabase(file);
  try {
    const now = 1_700_000_000_000;
    const session = db.prepare(
      `INSERT INTO sessions (id, status, source, user_send_at, created_at, updated_at) VALUES (?, 'active', 'bot', ${now}, ${now}, ${now})`,
    );
    session.run('s-bot');
    session.run('s-bot-group');
    const profile = db.prepare(
      `INSERT INTO bot_profiles (id, display_name, status, hidden_at, canonical_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ${now}, ${now})`,
    );
    profile.run('bot-1', 'Fixture', 'active', null, 's-bot');
    profile.run('bot-archived', 'Archived', 'archived', null, null);
    profile.run('bot-hidden', 'Hidden', 'active', now, null);
    db.prepare(`INSERT INTO bot_profile_versions (id, bot_id, version, created_at) VALUES ('v-1', 'bot-1', 1, ${now})`).run();
    const link = db.prepare(
      `INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at) VALUES (?, 'bot-1', ?, ?, ?, ${now})`,
    );
    link.run('l-1', 's-bot', 'canonical', null);
    link.run('l-group', 's-bot-group', 'group', 'group:g-fixture');
    const message = db.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ${now})`,
    );
    message.run('m-bot', 'c-bot', 's-bot', 'hello buddy');
    message.run('m-group', 'c-group', 's-bot-group', 'fixture group chat copy');
    const job = db.prepare(
      `INSERT INTO embedding_jobs (source, source_id, model_id, vec_table, scheduled_at) VALUES ('chat', ?, 'fixture', 'chat_messages_vec_v1', ${now})`,
    );
    job.run('m-bot');
    job.run('m-group');
    const blob = db.prepare(
      'INSERT INTO media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at) VALUES (?, ?, ?, 1, 0, 1, 1)',
    );
    blob.run('h-avatar', 'png', 'image/png');
    blob.run('h-bot-file', 'png', 'image/png');
    const ref = db.prepare(
      'INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, created_at) VALUES (?, ?, ?, ?, ?, 1)',
    );
    ref.run('r-avatar', 'h-avatar', 'bot-avatar', 'bot-1', 's-visible');
    ref.run('r-bot-file', 'h-bot-file', 'session-attachment', 's-bot', null);
  } finally {
    db.close();
  }
}

function ids(file: string, sql: string): unknown[] {
  const db = createBetterSqliteDatabase(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(sql).pluck().all();
  } finally {
    db.close();
  }
}

function read<T>(file: string, sql: string): T {
  const db = createBetterSqliteDatabase(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(sql).pluck().get() as T;
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'guest-adoption-snapshot-'));
  configureMigrationRuntime({
    drizzleDir: fileURLToPath(new URL('../../../../drizzle', import.meta.url)),
    isPackaged: true,
  });
  template = path.join(dir, 'template.db');
  const db = createBetterSqliteDatabase(template);
  try {
    loadSqliteVec(db);
    registerCjkSeg(db);
    await runMigrations(db, template);
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
}, 30_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('guest adoption snapshot', () => {
  it.runIf(process.platform !== 'win32').each(['link', 'EXDEV', 'ENOTSUP'])('keeps an extensionless executable and its arguments on the adopted workspace (%s)', async (copyMethod) => {
    const userData = path.join(dir, 'extensionless-schedule-' + copyMethod);
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'bot-1', 'workspace');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'bot-1', 'workspace');
    const script = path.join(guest, 'job fixture');
    const unrelated = path.join(userData, 'unrelated directory');
    const suffix = ` "literal arg" ${shellQuotePath(unrelated)}`;
    const fixture = (label: string) => `#!${process.execPath}\nconsole.log(JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: ${JSON.stringify(label)} + ':' + process.argv.slice(2).join(':') }))\n`;
    mkdirSync(guest, { recursive: true });
    writeFileSync(script, fixture('guest'), { mode: 0o700 });
    const readme = path.join(guest, 'readme');
    writeFileSync(readme, 'non-executable', { mode: 0o600 });
    mkdirSync(owner, { recursive: true });
    const existing = path.join(owner, 'existing');
    writeFileSync(path.join(guest, 'existing'), 'guest-existing', { mode: 0o700 });
    writeFileSync(existing, 'account-existing', { mode: 0o600 });
    const target = freshDb();
    const db = createBetterSqliteDatabase(target);
    try {
      const storage = new DrizzleScheduleStorage(() => drizzle(db), vi.fn());
      const scheduler = new Scheduler({ storage, runner: { fire: vi.fn() } });
      const command = shellQuotePath(script) + suffix;
      const saved = await scheduler.create({
        name: 'Fixture', prompt: '', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true,
        agentKind: 'codex', workspaceKind: 'project', workingDir: guest, executionMode: 'script',
        useWorktree: false, manual: true, scriptConfig: { command, capabilities: [], timeoutMs: 3000 },
        notify: { desktop: false, feishu: false },
      });
      expect(saved.scriptConfig?.command).toBe(command);
      const adoptedScript = path.join(owner, 'job fixture');
      const adoptedReadme = path.join(owner, 'readme');
      let readmeStage: Parameters<typeof fsPromises.link>[0] | undefined;
      let reportedReadmeMode: bigint | undefined;
      const nativeStat = fsPromises.stat.bind(fsPromises);
      const stat = vi.spyOn(fsPromises, 'stat').mockImplementation(async (...args) => {
        const result = await nativeStat(...args);
        if (args[0] === readmeStage && result !== undefined && typeof result.mode === 'bigint') {
          result.mode |= 0o7000n;
          reportedReadmeMode = result.mode & 0o7777n;
        }
        return result;
      });
      const open = vi.spyOn(fsPromises, 'open');
      const nativeLink = fsPromises.link.bind(fsPromises);
      const link = vi.spyOn(fsPromises, 'link').mockImplementation(async (stage, destination) => {
        if (destination === adoptedScript) {
          expect(path.dirname(String(stage))).toBe(ownerScopedPath(userData, 'owner-a', 'guest-adoption-staging'));
          expect(lstatSync(stage).mode & 0o777).toBe(0o700);
        }
        if (copyMethod !== 'link' && (destination === adoptedScript || destination === adoptedReadme)) {
          if (destination === adoptedReadme) readmeStage = stage;
          throw Object.assign(new Error('fixture'), { code: copyMethod });
        }
        await nativeLink(stage, destination);
      });
      const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
        projects: false, memory: false, partners: true,
      }).then((copied) => {
        if (copyMethod !== 'link') {
          expect(reportedReadmeMode).toBe(0o7600n);
          expect(open).toHaveBeenCalledWith(adoptedReadme, 'wx', 0o600);
        }
        return copied;
      }).finally(() => {
        link.mockRestore();
        stat.mockRestore();
        open.mockRestore();
      });
      await pruneGuestAdoptionSnapshot(target, ALL, undefined, workspaces);
      writeFileSync(adoptedScript, fixture('account'));
      const schedule = scheduleToCamel(drizzle(db).select().from(schedules).get()!);
      const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
      expect(await runner.fire(schedule, {
        runId: 'fixture-direct', firedAt: 1, signal: new AbortController().signal,
      })).toMatchObject({ resultText: `account:literal arg:${unrelated}` });
      expect(schedule.scriptConfig?.command).toBe(shellQuotePath(adoptedScript) + suffix);
      expect(lstatSync(adoptedScript).mode & 0o7777).toBe(0o700);
      expect(lstatSync(adoptedReadme).mode & 0o7777).toBe(0o600);
      expect(readFileSync(adoptedReadme, 'utf8')).toBe('non-executable');
      expect(lstatSync(readme).mode & 0o7777).toBe(0o600);
      expect(readFileSync(readme, 'utf8')).toBe('non-executable');
      expect(lstatSync(existing).mode & 0o7777).toBe(0o600);
      expect(readFileSync(existing, 'utf8')).toBe('account-existing');
      expect(lstatSync(script).mode & 0o7777).toBe(0o700);
      expect(readFileSync(script, 'utf8')).toBe(fixture('guest'));
    } finally {
      db.close();
    }
  });

  it.runIf(process.platform !== 'win32').each([
    ['copied', ''], ['nested', ''], ['parent', ''], ['external', ''], ['collision', ''], ['symlink', ''],
    ['copied', '.sh'], ['nested', '.fixture'], ['absolute', '.sh'], ['external', '.sh'],
    ['directory', '.sh'], ['collision', '.sh'], ['symlink', '.sh'], ['non-executable', '.sh'], ['interpreter', '.cjs'],
    ['comma', ''], ['comma', '.sh'], ['unicode', ''],
    ['node-option', '.cjs'], ['node-preload', '.cjs'], ['guest-preload', '.cjs'],
    ['node-conditions', '.cjs'],
    ['aliased-collision', '.cjs'], ['hardlink-control', '.cjs'], ['percent', '.sh'],
  ])(
    'validates direct and interpreted script bindings before publishing (%s%s)', async (scenario, extension) => {
      const userData = path.join(dir, 'script-binding-' + scenario + extension);
      const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'bot-1', 'workspace');
      const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'bot-1', 'workspace');
      const external = path.join(userData, 'external', 'job' + extension);
      const operand = scenario === 'nested' ? 'bin/job fixture' + extension : scenario === 'parent' ? '../job' :
        scenario === 'external' ? path.relative(guest, external) : scenario === 'node-conditions' ? external :
          scenario === 'absolute' || scenario === 'node-option' || scenario === 'node-preload' || scenario === 'guest-preload'
            ? path.join(guest, 'job fixture' + extension) :
          scenario === 'comma' ? './job,local' + extension : scenario === 'unicode' ? './任务-📁' :
            scenario === 'aliased-collision' ? './JOB.cjs' : scenario === 'hardlink-control' ? './linked.cjs' : './job' + extension;
      const checksCollisionAlias = scenario === 'aliased-collision' || scenario === 'hardlink-control';
      const script = path.resolve(guest, checksCollisionAlias ? 'job.cjs' : operand);
      const adoptedScript = path.join(owner, path.relative(guest, path.resolve(guest, operand)));
      const preload = path.join(scenario === 'guest-preload' ? guest : userData, 'shared preload.cjs');
      const usesPreload = scenario === 'node-preload' || scenario === 'guest-preload';
      const interpreter = usesPreload ? `node --no-warnings --require ${shellQuotePath(preload)} ` :
        scenario === 'node-option' ? 'node --no-warnings ' :
          scenario === 'node-conditions' ? 'node --conditions development ' :
            scenario === 'interpreter' || checksCollisionAlias ? 'node ' : '';
      const mode = scenario === 'non-executable' || interpreter ? 0o600 : 0o700;
      const fixture = (label: string) => `#!${process.execPath}\nconsole.log(JSON.stringify({protocol:'cindy-script/1',type:'complete',resultText:${JSON.stringify(label)}+':'+process.argv[2]}))\n`;
      mkdirSync(guest, { recursive: true });
      if (usesPreload) writeFileSync(preload, 'module.exports = {};');
      mkdirSync(path.dirname(script), { recursive: true });
      if (scenario === 'symlink') {
        mkdirSync(path.dirname(external), { recursive: true });
        writeFileSync(external, fixture('external'), { mode: 0o700 });
        symlinkSync(external, script);
      } else {
        writeFileSync(script, fixture('source'), { mode });
      }
      const aliasesSkippedName = scenario === 'aliased-collision' && existsSync(path.resolve(guest, operand));
      if (scenario === 'aliased-collision' && !aliasesSkippedName) {
        writeFileSync(path.resolve(guest, operand), fixture('independent'), { mode });
      }
      if (scenario === 'hardlink-control') linkSync(script, path.resolve(guest, operand));
      const existingScript = path.join(owner, 'job.cjs');
      if (checksCollisionAlias) {
        mkdirSync(owner, { recursive: true });
        writeFileSync(existingScript, fixture('existing'));
      }
      if (scenario === 'collision') {
        mkdirSync(owner, { recursive: true });
        writeFileSync(adoptedScript, fixture('collision'), { mode: 0o700 });
      }
      if (scenario === 'directory') mkdirSync(adoptedScript, { recursive: true });
      const literalArg = scenario === 'node-conditions' ? path.join(guest, 'user data.json') :
        scenario === 'percent' ? '100%' : 'literal arg';
      const suffix = scenario === 'node-conditions' || scenario === 'percent' ? ' ' + shellQuotePath(literalArg) : ' "literal arg"';
      const command = interpreter +
        (scenario === 'comma' || scenario === 'unicode' || scenario === 'percent' ? operand : shellQuotePath(operand)) + suffix;
      const target = freshDb();
      const db = createBetterSqliteDatabase(target);
      try {
        const storage = new DrizzleScheduleStorage(() => drizzle(db), vi.fn());
        const scheduler = new Scheduler({ storage, runner: { fire: vi.fn() } });
        const saved = await scheduler.create({
          name: 'Fixture', prompt: '', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true,
          agentKind: 'codex', workspaceKind: 'project', workingDir: guest, executionMode: 'script',
          useWorktree: false, manual: true,
          scriptConfig: { command, capabilities: [], timeoutMs: 3000 }, notify: { desktop: false, feishu: false },
        });
        expect(saved.scriptConfig?.command).toBe(command);
        const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
          projects: false, memory: false, partners: true,
        });
        const prune = () => pruneGuestAdoptionSnapshot(target, ALL, undefined, workspaces);
        if (checksCollisionAlias) expect(workspaces[0]?.uncopiedFiles).toContain(script);
        if (aliasesSkippedName) {
          await expect(prune()).rejects.toThrow(/cannot publish/i);
          expect(drizzle(db).select().from(schedules).get()?.workingDir).toBe(guest);
          expect(readFileSync(existingScript, 'utf8')).toBe(fixture('existing'));
          return;
        }
        if (['collision', 'symlink', 'directory', 'non-executable', 'guest-preload'].includes(scenario)) {
          await expect(prune()).rejects.toThrow(/cannot publish/i);
          expect(drizzle(db).select().from(schedules).get()?.workingDir).toBe(guest);
          if (scenario === 'collision') expect(readFileSync(adoptedScript, 'utf8')).toBe(fixture('collision'));
          else if (scenario === 'symlink') expect(existsSync(adoptedScript)).toBe(false);
          else if (scenario === 'directory') expect(lstatSync(adoptedScript).isDirectory()).toBe(true);
          else expect(lstatSync(adoptedScript).mode & 0o111).toBe(0);
          return;
        }
        await prune();
        const sharedScript = scenario === 'external' || scenario === 'node-conditions';
        if (!sharedScript) writeFileSync(adoptedScript, fixture('adopted'));
        const schedule = scheduleToCamel(drizzle(db).select().from(schedules).get()!);
        expect(schedule.workingDir).toBe(owner);
        const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
        expect(await runner.fire(schedule, {
          runId: 'fixture-relative', firedAt: 1, signal: new AbortController().signal,
        })).toMatchObject({ resultText: `${sharedScript ? 'source' : 'adopted'}:${literalArg}` });
        if (checksCollisionAlias) expect(readFileSync(existingScript, 'utf8')).toBe(fixture('existing'));
        expect(schedule.scriptConfig?.command).toBe(path.isAbsolute(operand) ? interpreter + shellQuotePath(adoptedScript) + suffix : command);
        expect(readFileSync(script, 'utf8')).toBe(fixture('source'));
        expect(lstatSync(adoptedScript).mode & 0o777).toBe(mode);
      } finally {
        db.close();
      }
    },
  );

  it('checks mixed-case project configs only when the actual loader reaches them', async () => {
    const userData = path.join(dir, 'case-spelled-project');
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'bot-1', 'workspace');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'bot-1', 'workspace');
    const canonical = path.join(guest, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const alias = path.join(guest, '.CINDY', 'Automations', 'Schedules.json');
    mkdirSync(path.dirname(alias), { recursive: true });
    const script = path.join(guest, 'check.cjs');
    writeFileSync(script, 'fixture');
    const raw = JSON.stringify({ version: 1, schedules: [{
      id: 'fixture', name: 'Fixture', prompt: 'Fixture', cronExpr: '0 9 * * *',
      preRunHook: { command: `node ${shellQuotePath(script)}` },
    }] });
    writeFileSync(alias, raw);
    const caseInsensitive = existsSync(canonical);
    if (!caseInsensitive) {
      mkdirSync(path.dirname(canonical), { recursive: true });
      writeFileSync(canonical, '{"version":1,"schedules":[]}');
    }
    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: false, memory: false, partners: true,
    });
    const db = createBetterSqliteDatabase(freshDb());
    const loader = new ProjectAutomationLoader({
      scheduler: {} as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
      storage: { list: async () => [] }, getDb: () => drizzle(db), logger: {},
    });
    try {
      const loaded = await loader.loadProjectSchedules(owner);
      expect(loaded?.length).toBe(caseInsensitive ? 1 : 0);
      const check = () => assertCopiedProjectScheduleBindings(workspaces, ownerScopedPath(userData, 'local-v1', 'bots'));
      if (caseInsensitive) expect(check).toThrow(/cannot publish/i);
      else expect(check).not.toThrow();
      expect(readFileSync(alias, 'utf8')).toBe(raw);
      if (caseInsensitive) {
        const other = path.join(owner, 'other-file');
        writeFileSync(other, raw);
        const { dev, ino } = lstatSync(other, { bigint: true });
        const distinct = workspaces.map((workspace) => ({
          ...workspace,
          projectAutomationFiles: [{
            source: alias, target: path.join(owner, '.CINDY', 'Automations', 'Schedules.json'),
            staged: other, identity: `${dev}:${ino}`,
          }],
        }));
        expect(() => assertCopiedProjectScheduleBindings(distinct, ownerScopedPath(userData, 'local-v1', 'bots')))
          .not.toThrow();
      }
      const existing = ownerScopedPath(userData, 'owner-b', 'bots', 'bot-1', 'workspace', ...PROJECT_AUTOMATION_REL_SEGMENTS);
      mkdirSync(path.dirname(existing), { recursive: true });
      writeFileSync(existing, '{"version":1,"schedules":[]}');
      const retained = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-b', {
        projects: false, memory: false, partners: true,
      });
      expect(() => assertCopiedProjectScheduleBindings(retained, ownerScopedPath(userData, 'local-v1', 'bots')))
        .not.toThrow();
      expect(readFileSync(existing, 'utf8')).toBe('{"version":1,"schedules":[]}');
    } finally {
      db.close();
    }
  });

  it('runs a retained script-mode schedule against the independently copied script', async () => {
    const userData = path.join(dir, 'script-schedule-accounts');
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'bot-1', 'workspace');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'bot-1', 'workspace');
    const script = path.join(guest, 'job fixture.cjs');
    const fixture = (text: string) => `console.log(JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: ${JSON.stringify(text)} + ':' + process.argv[2] }))`;
    mkdirSync(guest, { recursive: true });
    writeFileSync(script, fixture('guest'));
    const scriptConfig = { command: `node ${shellQuotePath(script)} "literal arg"`, capabilities: [], timeoutMs: 3000 };
    const target = freshDb();
    const db = createBetterSqliteDatabase(target);
    try {
      const storage = new DrizzleScheduleStorage(() => drizzle(db), vi.fn());
      const scheduler = new Scheduler({ storage, runner: { fire: vi.fn() } });
      const saved = await scheduler.create({
        name: 'Fixture', prompt: '', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: true,
        agentKind: 'codex', workspaceKind: 'project', workingDir: guest, executionMode: 'script',
        useWorktree: false, manual: true, scriptConfig, notify: { desktop: false, feishu: false },
      });
      expect(saved.scriptConfig).toEqual(scriptConfig);
      const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
        projects: false, memory: false, partners: true,
      });
      await pruneGuestAdoptionSnapshot(target, ALL, undefined, workspaces);
      const adoptedScript = path.join(owner, 'job fixture.cjs');
      writeFileSync(adoptedScript, fixture('account'));
      const schedule = scheduleToCamel(drizzle(db).select().from(schedules).get()!);
      expect(schedule.workingDir).toBe(owner);
      const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
      expect(await runner.fire(schedule, {
        runId: 'fixture-run', firedAt: 1, signal: new AbortController().signal,
      })).toMatchObject({ resultText: 'account:literal arg' });
      expect(schedule.scriptConfig).toEqual({
        command: `node ${shellQuotePath(adoptedScript)} "literal arg"`, capabilities: [], timeoutMs: 3000,
      });
      expect(readFileSync(script, 'utf8')).toBe(fixture('guest'));
    } finally {
      db.close();
    }
  });

  it('blocks a copied project automation that would reload its old guest hook after schedule pruning', async () => {
    const userData = path.join(dir, 'project-hook-accounts');
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'bot-1', 'workspace');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'bot-1', 'workspace');
    const config = path.join(guest, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const script = path.join(guest, 'fixture.cjs');
    mkdirSync(path.dirname(config), { recursive: true });
    writeFileSync(script, 'fixture');
    const command = `node --no-warnings ${shellQuotePath(script)}`;
    const raw = JSON.stringify({ version: 1, schedules: [{
      id: 'project-hook', name: 'Fixture', prompt: 'Fixture', cronExpr: '0 9 * * *', preRunHook: { command },
    }] });
    writeFileSync(config, raw);
    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: false, memory: false, partners: true,
    });
    const target = freshDb();
    const db = createBetterSqliteDatabase(target);
    const create = vi.fn();
    const loader = new ProjectAutomationLoader({
      scheduler: { create } as unknown as ConstructorParameters<typeof ProjectAutomationLoader>[0]['scheduler'],
      storage: { list: async () => [] },
      getDb: () => drizzle(db),
      logger: {},
      getTeammateProjectState: async () => 'active',
    });
    try {
      expect(await loader.reconcile(owner)).toMatchObject({ inserted: 1 });
      expect(create).toHaveBeenCalledWith(expect.objectContaining({ workingDir: owner, preRunHook: { command, timeoutMs: undefined } }));
      expect(readFileSync(path.join(owner, ...PROJECT_AUTOMATION_REL_SEGMENTS), 'utf8')).toBe(raw);
      await pruneGuestAdoptionSnapshot(target, { ...ALL, schedules: false }, undefined, workspaces);
      expect(() => assertCopiedProjectScheduleBindings(workspaces, ownerScopedPath(userData, 'local-v1', 'bots')))
        .toThrow(/cannot publish/i);
      expect(readFileSync(config, 'utf8')).toBe(raw);
    } finally {
      db.close();
    }
  });

  it.runIf(process.platform !== 'win32').each([
    ['direct', './.cindy/hooks/probe.sh', 'ok'],
    ['quoted', `'./.cindy/hooks/probe.sh' --label 'two words'`, 'ok'],
    ['bare-relative', '.cindy/hooks/probe.sh --label "two words"', 'ok'],
    ['interpreter', 'sh ./.cindy/hooks/probe.sh', 'ok'],
    ['absolute', null, 'blocked'],
    ['compound', './.cindy/hooks/probe.sh && true', 'blocked'],
    ['expansion', './.cindy/hooks/probe.sh "$HOME"', 'blocked'],
    ['parent-relative', '../app/.cindy/hooks/probe.sh', 'ok'],
    ['relative-into-guest', null, 'blocked'],
    ['symlink', './.cindy/hooks/probe.sh', 'blocked'],
    ['missing', './.cindy/hooks/absent.sh', 'blocked'],
    ['non-executable', './.cindy/hooks/probe.sh', 'blocked'],
    ['legacy-module', './.cindy/hooks/probe.mjs', 'ok'],
    ['legacy-command', './.cindy/hooks/probe.cmd', 'ok'],
    ['bash', 'bash ./.cindy/hooks/probe.sh', 'ok'],
    ['collision', './.cindy/hooks/probe.sh', 'blocked'],
    ['bash-collision', 'bash ./.cindy/hooks/probe.sh', 'blocked'],
  ] as const)('validates a project pre-run hook before publishing (%s)', async (scenario, command, expected) => {
    const userData = path.join(dir, 'project-relative-hook-' + scenario);
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'bot-1', 'workspace', 'app');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'bot-1', 'workspace', 'app');
    const config = path.join(guest, ...PROJECT_AUTOMATION_REL_SEGMENTS);
    const scriptName = scenario === 'legacy-module' ? 'probe.mjs' : scenario === 'legacy-command' ? 'probe.cmd' : 'probe.sh';
    const relative = path.join('.cindy', 'hooks', scriptName);
    const script = path.join(guest, relative);
    const hook = command ?? (scenario === 'absolute' ? shellQuotePath(script) : shellQuotePath(
      '../'.repeat(5) + path.relative(path.dirname(ownerScopedPath(userData, 'local-v1')), script),
    ));
    const raw = JSON.stringify({ version: 1, schedules: [{
      id: 'project-hook', name: 'Fixture', prompt: 'Fixture', cronExpr: '0 9 * * *', preRunHook: { command: hook },
    }] });
    mkdirSync(path.dirname(config), { recursive: true });
    mkdirSync(path.dirname(script), { recursive: true });
    writeFileSync(config, raw);
    const body = '#!/bin/sh\necho "guest:$2"\n';
    if (scenario === 'symlink') {
      const external = path.join(userData, 'external.sh');
      writeFileSync(external, body, { mode: 0o700 });
      symlinkSync(external, script);
    } else {
      const executable = !['non-executable', 'legacy-module', 'legacy-command', 'bash'].includes(scenario);
      writeFileSync(script, body, { mode: executable ? 0o700 : 0o644 });
    }
    if (scenario === 'collision' || scenario === 'bash-collision') {
      mkdirSync(path.dirname(path.join(owner, relative)), { recursive: true });
      writeFileSync(path.join(owner, relative), '#!/bin/sh\necho existing\n', { mode: 0o700 });
    }
    const target = freshDb();
    const db = createBetterSqliteDatabase(target);
    try {
      db.prepare(`INSERT INTO schedules
        (id, name, prompt, cron_expr, timezone, agent_kind, status, source, project_config_id, working_dir, pre_run_hook_command, created_at, updated_at)
        VALUES ('sch-project', 'Fixture', 'Fixture', '0 9 * * *', 'UTC', 'codex', 'active', 'project', 'project-hook', ?, ?, 1, 1)`)
        .run(guest, hook);
    } finally {
      db.close();
    }
    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: false, memory: false, partners: true,
    });
    const guestPartnerRoot = ownerScopedPath(userData, 'local-v1', 'bots');
    const outcome = async (publish: () => unknown) => {
      try {
        await publish();
        return 'ok';
      } catch (error) {
        if (error instanceof Error && /cannot publish/i.test(error.message)) return 'blocked';
        throw error;
      }
    };
    const partnersOnly = freshDb();
    copyFileSync(target, partnersOnly);
    await pruneGuestAdoptionSnapshot(partnersOnly, { ...NONE, partners: true }, undefined, workspaces, guestPartnerRoot);
    expect(ids(partnersOnly, 'SELECT id FROM schedules')).toEqual([]);
    expect({
      config: await outcome(() => assertCopiedProjectScheduleBindings(workspaces, guestPartnerRoot)),
      retained: await outcome(() => pruneGuestAdoptionSnapshot(
        target, { ...NONE, partners: true, schedules: true, tasks: true }, undefined, workspaces, guestPartnerRoot,
      )),
    }).toEqual({ config: expected, retained: expected });
    expect(readFileSync(config, 'utf8')).toBe(raw);
    if (expected !== 'ok') return;
    expect(readFileSync(path.join(owner, ...PROJECT_AUTOMATION_REL_SEGMENTS), 'utf8')).toBe(raw);
    expect([
      read(target, 'SELECT working_dir FROM schedules'),
      read(target, 'SELECT project_config_id FROM schedules'),
      read(target, 'SELECT pre_run_hook_command FROM schedules'),
    ]).toEqual([owner, 'project-hook', hook]);
    if (scenario === 'legacy-module' || scenario === 'legacy-command') return;
    writeFileSync(path.join(owner, relative), '#!/bin/sh\necho "account:$2"\n');
    const output = await executePreRunHook({
      command: hook, cwd: owner,
      stdinPayload: { event: 'schedule-pre-run', scheduleId: 'sch-project', scheduleName: 'Fixture', runId: 'fixture', firedAt: 1 },
    });
    expect(output.stdout.trim()).toMatch(/^account:/);
  });

  it('rebinds only the script operand of retained local user and bot hooks', async () => {
    const userData = path.join(dir, 'hook-accounts');
    const guest = ownerScopedPath(userData, 'local-v1', 'bots', 'bot-1', 'workspace');
    const owner = ownerScopedPath(userData, 'owner-a', 'bots', 'bot-1', 'workspace');
    const relative = path.join('check scripts', 'fixture.cjs');
    const script = path.join(guest, relative);
    mkdirSync(path.dirname(script), { recursive: true });
    writeFileSync(script, "console.log('guest')");
    const outside = path.join(ownerScopedPath(userData, 'local-v1') + '-outside', 'bots', relative);
    const suffix = `  --literal ${shellQuotePath(script)}  "two words"`;
    const absoluteCommand = `node ${shellQuotePath(script)}${suffix}`;
    const relativeCommand = `node ${shellQuotePath(relative)}${suffix}`;
    const externalCommand = `node ${shellQuotePath(outside)}${suffix}`;
    const managedCommand = `cindy-node-script "${script}"`;
    const source = freshDb();
    const target = path.join(dir, 'adopted-hooks.db');
    const prunedTarget = path.join(dir, 'adopted-without-hooks.db');
    const unselectedPartners = path.join(dir, 'adopted-without-partners.db');
    const guestDb = createBetterSqliteDatabase(source);
    const fixtures = [
      ['absolute', 'user', absoluteCommand],
      ['bot', 'bot', absoluteCommand],
      ['bot-outside', 'bot', externalCommand],
      ['relative', 'user', relativeCommand],
      ['outside', 'user', externalCommand],
      ['managed', 'user', managedCommand],
      ['project', 'project', externalCommand],
    ] as const;
    try {
      const insert = guestDb.prepare(`INSERT INTO schedules
        (id, name, prompt, cron_expr, timezone, agent_kind, status, source, working_dir, pre_run_hook_command, created_at, updated_at)
        VALUES (?, 'Fixture', 'Fixture', '0 9 * * *', 'UTC', 'codex', 'active', ?, ?, ?, 1, 1)`);
      for (const [id, type, command] of fixtures) insert.run(id, type, id === 'bot-outside' ? path.dirname(outside) : guest, command);
      await guestDb.backup(target);
      await guestDb.backup(prunedTarget);
      await guestDb.backup(unselectedPartners);
    } finally {
      guestDb.close();
    }
    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: true, memory: false, partners: true,
    });
    const commands = (dbFile: string) => {
      const db = createBetterSqliteDatabase(dbFile, { readonly: true });
      try {
        return db.prepare('SELECT id, pre_run_hook_command AS command FROM schedules ORDER BY id').all();
      } finally {
        db.close();
      }
    };
    const guestPartnerRoot = ownerScopedPath(userData, 'local-v1', 'bots');
    await pruneGuestAdoptionSnapshot(target, ALL, undefined, workspaces, guestPartnerRoot);
    const copiedScript = path.join(owner, relative);
    writeFileSync(copiedScript, "console.log('account')");
    const adopted = createBetterSqliteDatabase(target);
    try {
      const storage = new DrizzleScheduleStorage(() => drizzle(adopted), vi.fn());
      const schedule = (await storage.listActive()).find(({ id }) => id === 'bot');
      expect(schedule?.workingDir).toBe(owner);
      if (!schedule?.preRunHook) throw new Error('Missing retained bot hook');
      const output = await executePreRunHook({
        command: schedule.preRunHook.command, cwd: schedule.workingDir,
        stdinPayload: { event: 'schedule-pre-run', scheduleId: 'bot', scheduleName: 'Fixture', runId: 'bot-fixture', firedAt: 1 },
      });
      expect(output.stdout.trim()).toBe('account');
      expect(readFileSync(script, 'utf8')).toBe("console.log('guest')");
    } finally {
      adopted.close();
    }
    expect(commands(target)).toEqual([
      { id: 'absolute', command: `node ${shellQuotePath(path.join(owner, relative))}${suffix}` },
      { id: 'bot', command: `node ${shellQuotePath(copiedScript)}${suffix}` },
      { id: 'bot-outside', command: externalCommand },
      { id: 'managed', command: `cindy-node-script "${path.join(owner, relative)}"` },
      { id: 'outside', command: externalCommand },
      { id: 'project', command: externalCommand },
      { id: 'relative', command: relativeCommand },
    ]);
    await pruneGuestAdoptionSnapshot(prunedTarget, { ...ALL, schedules: false }, undefined, workspaces, guestPartnerRoot);
    expect(commands(prunedTarget)).toEqual([
      { id: 'bot', command: `node ${shellQuotePath(copiedScript)}${suffix}` },
      { id: 'bot-outside', command: externalCommand },
    ]);
    await pruneGuestAdoptionSnapshot(unselectedPartners, { ...ALL, partners: false });
    expect(commands(unselectedPartners)).not.toContainEqual(expect.objectContaining({ id: 'bot' }));
    expect(commands(source)).toEqual([...fixtures].sort(([a], [b]) => a.localeCompare(b))
      .map(([id, , command]) => ({ id, command })));
  });

  it('continues chat and dispatches both schedule sources on the adopted buddy workspace', async () => {
    const userData = path.join(dir, 'two-accounts');
    const guest = ownerScopedPath(userData, 'local-v1');
    const owner = ownerScopedPath(userData, 'owner-a');
    const from = teammateWorkspaceDir(guest, 'bot-1');
    const to = teammateWorkspaceDir(owner, 'bot-1');
    const external = path.join(userData, 'external');
    const moved = path.join(guest, 'bots', 'moved');
    const movedBotDir = path.join(guest, 'bots', 'bot-moved');
    const movedBotWorkspace = path.join(movedBotDir, 'workspace');
    const movedBotWorkspaceSub = path.join(movedBotWorkspace, 'sub');
    const movedBotKey = `local:${movedBotWorkspace.replaceAll(path.sep, '/')}`;
    const worktree = path.join(external, 'worktree');
    const oldMemory = path.join(guest, 'maker-memory', memoryScopeDirName(from));
    const newMemory = path.join(owner, 'maker-memory', memoryScopeDirName(to));
    const fromKey = `local:${from.replaceAll(path.sep, '/')}`;
    const toKey = `local:${to.replaceAll(path.sep, '/')}`;
    mkdirSync(path.join(from, '.git', 'refs'), { recursive: true });
    mkdirSync(movedBotDir, { recursive: true });
    mkdirSync(oldMemory, { recursive: true });
    mkdirSync(external);
    symlinkSync(external, moved, 'junction');
    symlinkSync(external, movedBotWorkspace, 'junction');
    writeFileSync(path.join(movedBotDir, 'SOUL.md'), 'moved buddy soul');
    writeFileSync(path.join(movedBotDir, 'workbench.json'), JSON.stringify({
      directories: [{ path: movedBotDir }, { path: movedBotWorkspace }],
    }));
    writeFileSync(path.join(from, 'Cargo.lock'), 'locked');
    writeFileSync(path.join(oldMemory, 'meta.json'), JSON.stringify({ absPath: from }));
    writeFileSync(path.join(oldMemory, 'project_notes.md'), 'guest memory');
    writeFileSync(path.join(guest, 'project-icons.json'), JSON.stringify({ icons: { [fromKey]: 'folder', [movedBotKey]: 'link' } }));
    const identities = { [fromKey]: [{ path: from, ino: '1' }], [movedBotKey]: [{ path: movedBotWorkspace, ino: '2' }] };
    writeFileSync(path.join(guest, 'project-directories.json'), JSON.stringify({ directoryIdentities: identities }));

    const source = freshDb();
    seed(source);
    seedPartner(source);
    const target = path.join(dir, 'adopted-account.db');
    const guestDb = createBetterSqliteDatabase(source);
    try {
      guestDb.prepare("UPDATE bot_profile_versions SET capabilities_json = ? WHERE bot_id = 'bot-1'").run('{"projectMode":true}');
      guestDb.prepare("UPDATE sessions SET working_dir = ?, project_dir = ?, extra_dirs = ?, writable_dirs = ?, worktree_path = ?, workspace_kind = 'project' WHERE id = 's-bot'")
        .run(from, from, JSON.stringify([moved, movedBotWorkspace, from]), JSON.stringify([external, movedBotWorkspaceSub, from]), worktree);
      guestDb.prepare("UPDATE sessions SET working_dir = ?, project_dir = ? WHERE id = 's-visible'")
        .run(movedBotWorkspace, movedBotWorkspaceSub);
      guestDb.prepare("UPDATE schedules SET working_dir = ?, inherited_project_dir = ?, source = 'project' WHERE id = 'sch-1'").run(from, from);
      guestDb.prepare("UPDATE schedules SET working_dir = ?, inherited_project_dir = ? WHERE id = 'sch-bot'").run(from, from);
      guestDb.prepare("INSERT INTO schedules (id, name, prompt, cron_expr, timezone, agent_kind, status, source, working_dir, inherited_project_dir, created_at, updated_at) VALUES ('sch-moved', 'moved', 'run', '0 9 * * *', 'UTC', 'claude', 'active', 'project', ?, ?, 1, 1)")
        .run(movedBotWorkspace, movedBotWorkspaceSub);
      guestDb.prepare('INSERT INTO recent_workdirs VALUES (?, 1), (?, 2), (?, 3), (?, 4)').run(from, to, moved, movedBotWorkspace);
      guestDb.prepare('INSERT INTO project_aliases VALUES (?, ?, 1), (?, ?, 1)').run(fromKey, 'Buddy', movedBotKey, 'Moved Buddy');
      guestDb.prepare('INSERT INTO project_automation_consents VALUES (?, 1, ?), (?, 1, ?)').run(from, 'config', movedBotWorkspace, 'moved-config');
      guestDb.prepare(`INSERT INTO bot_runtime_snapshots
        (id, bot_id, session_id, profile_version, agent_kind, working_dir, memory_scope_key, status)
        VALUES ('runtime', 'bot-1', 's-bot', 1, 'codex', ?, ?, 'applied')`).run(from, from);
      guestDb.prepare(`INSERT INTO bot_runtime_snapshots
        (id, bot_id, session_id, profile_version, agent_kind, working_dir, memory_scope_key, status)
        VALUES ('runtime-moved', 'bot-1', 's-visible', 1, 'codex', ?, ?, 'applied')`).run(movedBotWorkspace, movedBotWorkspace);
      guestDb.prepare("INSERT INTO bot_groups (id, name, project_dir, created_at, updated_at) VALUES ('g-workspace', 'Fixture', ?, 1, 1)").run(from);
      await guestDb.backup(target);
    } finally {
      guestDb.close();
    }

    const workspaces = await copyGuestOwnerFiles(userData, 'local-v1', 'owner-a', {
      projects: true, memory: true, partners: true,
    });
    await pruneGuestAdoptionSnapshot(target, ALL, undefined, workspaces);
    const targetDb = createBetterSqliteDatabase(target);
    const targetDrizzle = drizzle(targetDb);
    try {
      expect(targetDb.prepare('SELECT project_dir FROM bot_groups').all()).toEqual([]);
      active.root = owner;
      active.client = { drizzle: targetDrizzle };
      expect(targetDb.prepare("SELECT working_dir, project_dir, extra_dirs, writable_dirs, worktree_path FROM sessions WHERE id = 's-bot'").get()).toEqual({
        working_dir: to, project_dir: to, extra_dirs: JSON.stringify([moved, movedBotWorkspace, to]),
        writable_dirs: JSON.stringify([external, movedBotWorkspaceSub, to]), worktree_path: worktree,
      });
      expect(targetDb.prepare("SELECT working_dir, project_dir FROM sessions WHERE id = 's-visible'").get()).toEqual({
        working_dir: movedBotWorkspace, project_dir: movedBotWorkspaceSub,
      });
      expect(ids(target, 'SELECT path FROM recent_workdirs WHERE last_used_at <= 4 ORDER BY last_used_at')).toEqual([to, moved, movedBotWorkspace]);
      expect(targetDb.prepare("SELECT working_dir, memory_scope_key FROM bot_runtime_snapshots WHERE id = 'runtime'").get())
        .toEqual({ working_dir: to, memory_scope_key: to });
      expect(targetDb.prepare("SELECT working_dir, memory_scope_key FROM bot_runtime_snapshots WHERE id = 'runtime-moved'").get())
        .toEqual({ working_dir: movedBotWorkspace, memory_scope_key: movedBotWorkspace });
      expect(ids(target, 'SELECT project_key FROM project_aliases ORDER BY project_key')).toEqual([toKey, movedBotKey].sort());
      expect(ids(target, 'SELECT working_dir FROM project_automation_consents ORDER BY working_dir')).toEqual([to, movedBotWorkspace].sort());
      const opts = { id: 's-bot', workingDir: to, workspaceKind: 'project' } as MakerSessionCreateOpts;
      await prepareBotWorkspaceRuntime(opts);
      expect(opts).toMatchObject({ workingDir: to, projectDir: to, workspaceKind: 'project' });
      expect(await readOwnTeammateProject(to)).toEqual({ botId: 'bot-1', state: 'active' });
      expect(await readOwnTeammateProject(from)).toBeNull();
      const fire = vi.fn(async () => ({ sessionId: 's-bot' }));
      const runner = withTeammateHomeGuard({ fire }, () => [], ownTeammateProjectState,
        async () => ({ canDispatch: () => true, confirmDispatch: async () => true }));
      const adoptedSchedules = targetDrizzle.select().from(schedules).all().map(scheduleToCamel);
      const movedSchedule = adoptedSchedules.find(({ id }) => id === 'sch-moved');
      expect(movedSchedule).toMatchObject({ workingDir: movedBotWorkspace, inheritedProjectDir: movedBotWorkspaceSub });
      const activeSchedules = adoptedSchedules.filter(({ id }) => id !== 'sch-moved');
      expect(activeSchedules.map(({ source }) => source).sort()).toEqual(['bot', 'project']);
      for (const schedule of activeSchedules) {
        expect(schedule).toMatchObject({ workingDir: to, inheritedProjectDir: to });
        await expect(runner.fire(schedule, { runId: schedule.id, firedAt: 1, signal: new AbortController().signal }))
          .resolves.toEqual({ sessionId: 's-bot' });
      }
      expect(fire).toHaveBeenCalledTimes(2);
      expect(readFileSync(path.join(to, 'Cargo.lock'), 'utf8')).toBe('locked');
      expect(readFileSync(path.join(newMemory, 'project_notes.md'), 'utf8')).toBe('guest memory');
      expect(JSON.parse(readFileSync(path.join(newMemory, 'meta.json'), 'utf8'))).toEqual({ absPath: to });
      expect(JSON.parse(readFileSync(path.join(owner, 'project-icons.json'), 'utf8'))).toEqual({ icons: { [toKey]: 'folder', [movedBotKey]: 'link' } });
      expect(JSON.parse(readFileSync(path.join(owner, 'project-directories.json'), 'utf8'))).toEqual({
        directoryIdentities: { [movedBotKey]: [{ path: movedBotWorkspace, ino: '2' }] },
      });
      expect(readFileSync(path.join(owner, 'bots', 'bot-moved', 'SOUL.md'), 'utf8')).toBe('moved buddy soul');
      expect(JSON.parse(readFileSync(path.join(owner, 'bots', 'bot-moved', 'workbench.json'), 'utf8'))).toEqual({
        directories: [{ path: path.join(owner, 'bots', 'bot-moved') }, { path: movedBotWorkspace }],
      });
      expect(() => readFileSync(path.join(owner, 'bots', 'bot-moved', 'workspace'))).toThrow(/ENOENT/);
      expect(() => readFileSync(path.join(owner, 'bots', 'moved'))).toThrow(/ENOENT/);
    } finally {
      active.client = null;
      targetDb.close();
    }
    const original = createBetterSqliteDatabase(source);
    try {
      expect(original.prepare("SELECT project_dir FROM bot_groups WHERE id = 'g-workspace'").get()).toEqual({ project_dir: from });
      active.root = guest;
      active.client = { drizzle: drizzle(original) };
      expect(await readOwnTeammateProject(from)).toEqual({ botId: 'bot-1', state: 'active' });
      expect(original.prepare("SELECT working_dir, worktree_path FROM sessions WHERE id = 's-bot'").get())
        .toEqual({ working_dir: from, worktree_path: worktree });
      expect(readFileSync(path.join(from, 'Cargo.lock'), 'utf8')).toBe('locked');
      expect(JSON.parse(readFileSync(path.join(oldMemory, 'meta.json'), 'utf8'))).toEqual({ absPath: from });
    } finally {
      active.client = null;
      original.close();
    }
  });

  it('reviews every task reference that SQLite does not clean up on its own', () => {
    const db = createBetterSqliteDatabase(template, { readonly: true, fileMustExist: true });
    try {
      loadSqliteVec(db);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .pluck()
        .all() as string[];
      const unreviewed: string[] = [];
      for (const table of tables) {
        const columns = db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table) as string[];
        const sessionKeys = new Set(
          (db.prepare('SELECT "from", "table" FROM pragma_foreign_key_list(?)').all(table) as {
            from: string;
            table: string;
          }[])
            .filter((fk) => fk.table === 'sessions')
            .map((fk) => fk.from),
        );
        for (const column of columns) {
          if (!/(^|_)session_id$/.test(column) || sessionKeys.has(column)) continue;
          const key = `${table}.${column}`;
          if (!REVIEWED_SESSION_REFERENCES.has(key)) unreviewed.push(key);
        }
      }
      expect(unreviewed).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('only lets session and schedule children follow their parent through delete actions', () => {
    const db = createBetterSqliteDatabase(template, { readonly: true, fileMustExist: true });
    try {
      loadSqliteVec(db);
      const parents = new Set([
        'sessions',
        'schedules',
        'custom_providers',
        'recent_workdirs',
        'messages',
        'embedding_jobs',
        'bot_profiles',
        ...GUEST_ADOPTION_NEVER_ADOPTED_TABLES,
      ]);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
      const blocking: string[] = [];
      for (const table of tables) {
        const keys = db.prepare('SELECT "table", "from", on_delete FROM pragma_foreign_key_list(?)').all(table) as {
          table: string;
          from: string;
          on_delete: string;
        }[];
        for (const key of keys) {
          if (parents.has(key.table) && !['CASCADE', 'SET NULL'].includes(key.on_delete)) {
            blocking.push(`${table}.${key.from}`);
          }
        }
      }
      expect(blocking).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('counts only tasks a person can see', () => {
    const file = freshDb();
    seed(file);
    expect(readGuestAdoptionDbSummary(file)).toEqual({
      tasks: 3,
      projects: 2,
      schedules: 1,
      partners: 0,
      customProviders: 1,
    });
  });

  it('offers partners as their own item, apart from tasks and schedules', () => {
    const file = freshDb();
    seed(file);
    seedPartner(file);
    expect(readGuestAdoptionDbSummary(file)).toEqual({
      tasks: 3,
      projects: 2,
      schedules: 1,
      partners: 1,
      customProviders: 1,
    });
  });

  it('leaves partners behind with their chats and routines when unchecked, keeping the person’s own tasks', async () => {
    const file = freshDb();
    seed(file);
    seedPartner(file);
    await pruneGuestAdoptionSnapshot(file, { ...ALL, partners: false });
    for (const table of ['bot_profiles', 'bot_profile_versions', 'bot_session_links']) {
      expect(read<number>(file, `SELECT count(*) FROM ${table}`)).toBe(0);
    }
    expect(read<number>(file, "SELECT count(*) FROM sessions WHERE source = 'bot'")).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM sessions')).toBe(8);
    expect(ids(file, 'SELECT id FROM messages ORDER BY id')).toEqual(['m-1']);
    expect(ids(file, "SELECT source_id FROM embedding_jobs WHERE source = 'chat'")).toEqual(['m-1']);
    expect(read<number>(file, 'SELECT count(*) FROM deleted_chat_vector_rows')).toBe(2);
    expect(ids(file, 'SELECT id FROM schedules ORDER BY id')).toEqual(['sch-1']);
    expect(ids(file, 'SELECT id FROM media_refs ORDER BY id')).toEqual(['mr-1']);
    expect(ids(file, 'SELECT hash FROM media_blobs ORDER BY hash')).toEqual(['h']);
    const db = createBetterSqliteDatabase(file, { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('keeps partners with their chats and routines when only tasks and schedules are unchecked', async () => {
    const file = freshDb();
    seed(file);
    seedPartner(file);
    await pruneGuestAdoptionSnapshot(file, { ...ALL, tasks: false, schedules: false });
    expect(ids(file, 'SELECT id FROM bot_profiles ORDER BY id')).toEqual(['bot-1', 'bot-archived', 'bot-hidden']);
    expect(read<number>(file, 'SELECT count(*) FROM bot_session_links')).toBe(1);
    expect(ids(file, 'SELECT id FROM sessions')).toEqual(['s-bot']);
    expect(read<string | null>(file, "SELECT canonical_session_id FROM bot_profiles WHERE id = 'bot-1'")).toBe('s-bot');
    expect(ids(file, 'SELECT id FROM messages')).toEqual(['m-bot']);
    expect(read<number>(file, 'SELECT count(*) FROM messages_fts')).toBe(1);
    expect(ids(file, "SELECT source_id FROM embedding_jobs WHERE source = 'chat'")).toEqual(['m-bot']);
    expect(read<number>(file, 'SELECT count(*) FROM deleted_chat_vector_rows')).toBe(2);
    expect(ids(file, 'SELECT id FROM schedules')).toEqual(['sch-bot']);
    expect(ids(file, 'SELECT id FROM media_refs ORDER BY id')).toEqual(['r-avatar', 'r-bot-file']);
    const db = createBetterSqliteDatabase(file, { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('never carries the copies of group chats kept in partner sessions, whatever is picked', async () => {
    for (const selection of [ALL, { ...ALL, tasks: false }, { ...ALL, partners: false }]) {
      const file = freshDb();
      seed(file);
      seedPartner(file);
      await pruneGuestAdoptionSnapshot(file, selection);
      expect(read<number>(file, "SELECT count(*) FROM sessions WHERE id = 's-bot-group'")).toBe(0);
      expect(read<number>(file, "SELECT count(*) FROM messages WHERE id = 'm-group'")).toBe(0);
      expect(read<number>(file, "SELECT count(*) FROM messages_fts WHERE content MATCH 'fixture'")).toBe(0);
      expect(read<number>(file, "SELECT count(*) FROM embedding_jobs WHERE source_id = 'm-group'")).toBe(0);
      expect(read<number>(file, "SELECT count(*) FROM bot_session_links WHERE role = 'group'")).toBe(0);
      if (selection.partners) {
        expect(ids(file, "SELECT id FROM sessions WHERE source = 'bot'")).toEqual(['s-bot']);
        expect(ids(file, 'SELECT id FROM bot_session_links')).toEqual(['l-1']);
      }
    }
  });

  it('treats a migrated database without user content as empty', () => {
    const file = freshDb();
    expect(isGuestAdoptionTargetDbEmpty(file)).toBe(true);
    seed(file);
    expect(isGuestAdoptionTargetDbEmpty(file)).toBe(false);
  });

  it('offers projects the guest only named or allowed, counting each project once', () => {
    const file = freshDb();
    const db = createBetterSqliteDatabase(file);
    try {
      db.prepare("INSERT INTO project_aliases (project_key, alias, updated_at) VALUES ('device:fixture:/remote/app', 'App', 1)").run();
      db.prepare("INSERT INTO project_automation_consents (working_dir, consented_at, config_hash) VALUES ('/fixture/c', 1, 'h')").run();
    } finally {
      db.close();
    }
    expect(readGuestAdoptionDbSummary(file).projects).toBe(2);

    seed(file);
    const named = createBetterSqliteDatabase(file);
    try {
      named.prepare("INSERT INTO project_aliases (project_key, alias, updated_at) VALUES ('local:/fixture/a', 'A', 1)").run();
    } finally {
      named.close();
    }
    expect(readGuestAdoptionDbSummary(file).projects).toBe(4);
  });

  it('treats tags the person made or changed as existing account content, but not untouched built-in tags', () => {
    const file = freshDb();
    expect(read<number>(file, 'SELECT count(*) FROM task_tags')).toBeGreaterThan(0);
    expect(isGuestAdoptionTargetDbEmpty(file)).toBe(true);

    const renamed = freshDb();
    const db = createBetterSqliteDatabase(renamed);
    try {
      db.prepare('UPDATE task_tags SET name = name || ?, name_customized = 1, revision = revision + 1 WHERE rowid = (SELECT min(rowid) FROM task_tags)').run(' (mine)');
    } finally {
      db.close();
    }
    expect(isGuestAdoptionTargetDbEmpty(renamed)).toBe(false);

    const created = freshDb();
    const added = createBetterSqliteDatabase(created);
    try {
      added.prepare("INSERT INTO task_tags (id, name, color) VALUES ('tag-fixture', 'Fixture', 'blue')").run();
    } finally {
      added.close();
    }
    expect(isGuestAdoptionTargetDbEmpty(created)).toBe(false);
  });

  it('carries only media that belongs to picked content, never plugin galleries or grants', async () => {
    const insertMedia = (file: string) => {
      const db = createBetterSqliteDatabase(file);
      try {
        const blob = db.prepare(
          'INSERT INTO media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at) VALUES (?, ?, ?, 1, 0, 1, 1)',
        );
        const ref = db.prepare(
          'INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, created_at) VALUES (?, ?, ?, ?, ?, 1)',
        );
        for (const hash of ['h-gallery', 'h-grant', 'h-attachment', 'h-message', 'h-avatar']) blob.run(hash, 'png', 'image/png');
        ref.run('r-gallery', 'h-gallery', 'ghost-gallery', 'plugin-fixture', null);
        ref.run('r-grant', 'h-grant', 'ghost-grant', 'plugin-fixture', null);
        ref.run('r-attachment', 'h-attachment', 'session-attachment', 's-visible', null);
        ref.run('r-message', 'h-message', 'message', 'm-fixture', 's-visible');
        ref.run('r-avatar', 'h-avatar', 'bot-avatar', 'bot-fixture', null);
      } finally {
        db.close();
      }
    };
    const kinds = (file: string) => {
      const db = createBetterSqliteDatabase(file, { readonly: true });
      try {
        return db.prepare('SELECT ref_kind FROM media_refs ORDER BY ref_kind').pluck().all();
      } finally {
        db.close();
      }
    };
    const blobs = (file: string) => read<number>(file, 'SELECT count(*) FROM media_blobs');

    const memoryOnly = freshDb();
    seed(memoryOnly);
    insertMedia(memoryOnly);
    await pruneGuestAdoptionSnapshot(memoryOnly, NONE);
    expect(kinds(memoryOnly)).toEqual([]);
    expect(blobs(memoryOnly)).toBe(0);

    const partnersOnly = freshDb();
    seed(partnersOnly);
    insertMedia(partnersOnly);
    await pruneGuestAdoptionSnapshot(partnersOnly, { ...NONE, partners: true });
    expect(kinds(partnersOnly)).toEqual(['bot-avatar']);
    expect(blobs(partnersOnly)).toBe(1);

    const everything = freshDb();
    seed(everything);
    insertMedia(everything);
    await pruneGuestAdoptionSnapshot(everything, ALL);
    expect(kinds(everything)).toEqual(['bot-avatar', 'message', 'message', 'session-attachment']);
    expect(blobs(everything)).toBe(4);
  });

  it('treats media the account saved as existing content, but not caches or a profile picture', () => {
    const add = (kind: string, cache: number) => {
      const file = freshDb();
      const db = createBetterSqliteDatabase(file);
      try {
        db.prepare(
          'INSERT INTO media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at) VALUES (?, ?, ?, 1, ?, 1, 1)',
        ).run('h-1', 'png', 'image/png', cache);
        db.prepare(
          'INSERT INTO media_refs (id, hash, ref_kind, ref_id, created_at) VALUES (?, ?, ?, ?, 1)',
        ).run('r-1', 'h-1', kind, 'owner-fixture');
      } finally {
        db.close();
      }
      return isGuestAdoptionTargetDbEmpty(file);
    };
    expect(add('ghost-gallery', 0)).toBe(false);
    expect(add('ghost-gallery', 1)).toBe(true);
    expect(add('integration-cache', 0)).toBe(true);
    expect(add('profile-avatar', 0)).toBe(true);
  });

  it('treats media still being made or charged as existing account content', () => {
    const withInvocation = (state: string) => {
      const file = freshDb();
      const db = createBetterSqliteDatabase(file);
      try {
        db.prepare(
          `INSERT INTO media_invocations (id, owner, model_id, capability, guide_revision, guide_json, state, task_id,
             response_json, created_at, updated_at) VALUES ('i-1', 'owner-fixture', 'model', 'image', 'r', '{}', ?, 't-1', NULL, 1, 1)`,
        ).run(state);
      } finally {
        db.close();
      }
      return isGuestAdoptionTargetDbEmpty(file);
    };
    const withSettlement = (state: string) => {
      const file = freshDb();
      const db = createBetterSqliteDatabase(file);
      try {
        db.prepare(
          `INSERT INTO video_settlements (ref, owner, task_id, gateway_origin, poll_path, model, created_at, observed_at,
             attempt, currency, state) VALUES ('v-1', 'owner-fixture', 't-1', 'https://gateway.invalid', '/poll', 'model', 1, 1, 0, 'USD', ?)`,
        ).run(state);
      } finally {
        db.close();
      }
      return isGuestAdoptionTargetDbEmpty(file);
    };
    for (const state of ['prepared', 'submitting', 'pending', 'unknown']) expect(withInvocation(state)).toBe(false);
    for (const state of ['complete', 'failed']) expect(withInvocation(state)).toBe(true);
    expect(withSettlement('pending')).toBe(false);
    expect(withSettlement('complete')).toBe(true);
  });

  it('treats saved project names as existing account content', () => {
    const file = freshDb();
    const db = createBetterSqliteDatabase(file);
    try {
      db.prepare("INSERT INTO project_aliases (project_key, alias, updated_at) VALUES ('device:fixture:/work', 'Work', 1)").run();
    } finally {
      db.close();
    }
    expect(isGuestAdoptionTargetDbEmpty(file)).toBe(false);
  });

  it('keeps every offered item when all are selected, but never carries MCP connections or private chats', async () => {
    for (const selection of [ALL, NONE]) {
      const file = freshDb();
      seed(file);
      const db = createBetterSqliteDatabase(file);
      try {
        db.prepare(
          "INSERT INTO custom_mcp_servers (id, name, transport, url, headers, created_at, updated_at) VALUES ('mcp-1', 'Fixture', 'http', 'https://mcp.example.test', '{\"Authorization\":\"fixture\"}', 1, 1)",
        ).run();
        db.prepare("INSERT INTO bot_groups (id, name, created_at, updated_at) VALUES ('g-1', 'Fixture', 1, 1)").run();
        db.prepare(
          "INSERT INTO bot_group_messages (id, group_id, sequence, author_kind, content, created_at) VALUES ('gm-1', 'g-1', 1, 'user', 'fixture group chat', 1)",
        ).run();
        db.prepare(
          "INSERT INTO bot_direct_message_threads (id, bot_a_id, bot_b_id, max_messages, expires_at, created_at, updated_at) VALUES ('dt-1', 'bot-a', 'bot-b', 10, 9999999999999, 1, 1)",
        ).run();
        db.prepare(
          "INSERT INTO bot_direct_messages (id, thread_id, sequence, sender_bot_id, recipient_bot_id, content, created_at) VALUES ('dm-1', 'dt-1', 1, 'bot-a', 'bot-b', 'fixture direct chat', 1)",
        ).run();
        db.prepare(
          "INSERT INTO hook_group_messages (provider, chat_id, message_id, author, text, sent_at, created_at) VALUES ('fixture', 'chat-1', 'msg-1', 'Fixture', 'fixture captured chat', 1, 1)",
        ).run();
      } finally {
        db.close();
      }
      const progress = vi.fn();
      await pruneGuestAdoptionSnapshot(file, selection, progress);
      expect(progress).toHaveBeenLastCalledWith(1);
      for (const table of [
        'custom_mcp_servers',
        'bot_groups',
        'bot_group_messages',
        'bot_direct_message_threads',
        'bot_direct_messages',
        'hook_group_messages',
      ]) {
        expect(read<number>(file, `SELECT count(*) FROM ${table}`)).toBe(0);
      }
      expect(
        read<number>(file, "SELECT count(*) FROM hook_group_messages_fts WHERE hook_group_messages_fts MATCH 'captured'"),
      ).toBe(0);
      if (selection === ALL) {
        expect(read<number>(file, 'SELECT count(*) FROM sessions')).toBe(8);
        expect(read<number>(file, 'SELECT count(*) FROM schedules')).toBe(2);
        expect(read<number>(file, 'SELECT count(*) FROM recent_workdirs')).toBe(2);
        expect(read<number>(file, 'SELECT count(*) FROM custom_providers')).toBe(1);
      }
    }
  });

  it('drops tasks with their history while keeping schedules and settings', async () => {
    const file = freshDb();
    seed(file);
    const progress = vi.fn();
    await pruneGuestAdoptionSnapshot(file, { ...ALL, tasks: false }, progress);
    expect(read<number>(file, 'SELECT count(*) FROM sessions')).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM messages')).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM messages_fts')).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM media_refs')).toBe(0);
    expect(read<number>(file, "SELECT count(*) FROM embedding_jobs WHERE source = 'chat'")).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM deleted_chat_vector_rows')).toBe(1);
    expect(read<string | null>(file, "SELECT target_session_id FROM schedules WHERE id = 'sch-1'")).toBeNull();
    expect(read<number>(file, 'SELECT count(*) FROM schedule_runs')).toBe(1);
    expect(read<number>(file, 'SELECT count(*) FROM recent_workdirs')).toBe(2);
    expect(read<number>(file, 'SELECT count(*) FROM custom_providers')).toBe(1);
    expect(read<number>(file, 'SELECT count(*) FROM task_tags')).toBeGreaterThan(0);
    expect(read<string>(file, 'PRAGMA journal_mode')).toBe('delete');
    const fractions = progress.mock.calls.map(([fraction]) => fraction as number);
    expect(fractions.at(-1)).toBe(1);
    expect(fractions).toEqual([...fractions].sort((a, b) => a - b));
    const db = createBetterSqliteDatabase(file, { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('drops schedules, projects and custom model services on request', async () => {
    const file = freshDb();
    seed(file);
    await pruneGuestAdoptionSnapshot(file, { ...ALL, projects: false, schedules: false, partners: false, customProviders: false });
    expect(read<number>(file, 'SELECT count(*) FROM schedules')).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM schedule_runs')).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM recent_workdirs')).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM custom_providers')).toBe(0);
    expect(read<number>(file, 'SELECT count(*) FROM sessions')).toBe(8);
    expect(read<number>(file, 'SELECT count(*) FROM messages')).toBe(1);
  });

  it('never carries WeChat state, IM inbox media, plugin requests, or chat caches', async () => {
    for (const selection of [ALL, NONE]) {
      const file = freshDb();
      seed(file);
      const db = createBetterSqliteDatabase(file);
      try {
        db.prepare(
          "INSERT INTO wechat_sync_state (binding_epoch, is_active, sync_cursor, updated_at) VALUES ('ep-1', 1, 'cur-1', 1)",
        ).run();
        db.prepare(
          "INSERT INTO wechat_inbox (id, binding_epoch, platform_message_id, platform_seq, peer_id, received_at, platform_created_at, expires_at, payload_json, context_nonce, context_ciphertext, context_tag) VALUES ('wi-1', 'ep-1', 'pm-1', 1, 'peer-1', 1, 1, 9999999999, '{}', 'n', 'c', 't')",
        ).run();
        db.prepare(
          "INSERT INTO wechat_outbox (id, binding_epoch, task_id, client_id, kind, chunk_index, text, next_retry_at, created_at) VALUES ('wo-1', 'ep-1', 'wi-1', 'cid-1', 'final', 0, 'reply', 1, 1)",
        ).run();
        db.prepare(
          "INSERT INTO wechat_file_attachments (id, binding_epoch, task_id, abs_path, original_name, mime_type, bytes, created_at) VALUES ('wf-1', 'ep-1', 'wi-1', '/tmp/a.txt', 'a.txt', 'text/plain', 4, 1)",
        ).run();
        db.prepare(
          "INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, created_at) VALUES ('ptr-1', 'plugin-fixture', 'imPermission', 'target-1', 'req-1', 'fp-1', '{\"token\":\"secret\"}', 1)",
        ).run();
        db.prepare(
          "INSERT INTO chat_cache_rooms (namespace, room_id, state, version) VALUES ('ns-1', 'room-1', '{}', 1)",
        ).run();
        db.prepare(
          "INSERT INTO chat_cache_messages (namespace, room_id, message_id, payload) VALUES ('ns-1', 'room-1', 'cm-1', '{\"text\":\"private\"}')",
        ).run();
        db.prepare(
          "INSERT INTO github_observations (key, state, updated_at) VALUES ('repo/pr/1', '{\"title\":\"private\"}', 1)",
        ).run();
        db.prepare(
          "INSERT INTO hook_group_message_stats (provider, row_count, text_bytes) VALUES ('feishu', 3, 120)",
        ).run();
        const blob = db.prepare(
          'INSERT INTO media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at) VALUES (?, ?, ?, 1, 0, 1, 1)',
        );
        const ref = db.prepare(
          'INSERT INTO media_refs (id, hash, ref_kind, ref_id, origin_session_id, created_at) VALUES (?, ?, ?, ?, NULL, 1)',
        );
        blob.run('h-im-inbox', 'png', 'image/png');
        blob.run('h-wechat-inbox', 'png', 'image/png');
        blob.run('h-profile-avatar', 'png', 'image/png');
        ref.run('r-im-inbox', 'h-im-inbox', 'im-inbox', 'wi-1');
        ref.run('r-wechat-inbox', 'h-wechat-inbox', 'wechat-inbox', 'wi-1');
        ref.run('r-profile-avatar', 'h-profile-avatar', 'profile-avatar', 'guest-owner');
      } finally {
        db.close();
      }
      await pruneGuestAdoptionSnapshot(file, selection);
      for (const table of [
        'wechat_file_attachments',
        'wechat_outbox',
        'wechat_inbox',
        'wechat_sync_state',
        'plugin_task_requests',
        'chat_cache_messages',
        'chat_cache_rooms',
        'github_observations',
        'hook_group_message_stats',
      ]) {
        expect(read<number>(file, `SELECT count(*) FROM ${table}`)).toBe(0);
      }
      expect(
        read<number>(
          file,
          "SELECT count(*) FROM media_refs WHERE ref_kind IN ('im-inbox', 'wechat-inbox', 'profile-avatar')",
        ),
      ).toBe(0);
      expect(
        read<number>(
          file,
          "SELECT count(*) FROM media_blobs WHERE hash IN ('h-im-inbox', 'h-wechat-inbox', 'h-profile-avatar')",
        ),
      ).toBe(0);
      const checkDb = createBetterSqliteDatabase(file, { readonly: true, fileMustExist: true });
      try {
        expect(checkDb.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      } finally {
        checkDb.close();
      }
    }
  });

  it('treats WeChat bindings, partner groups, direct threads, and plugin requests as existing target content', () => {
    const check = (setup: (db: ReturnType<typeof createBetterSqliteDatabase>) => void) => {
      const file = freshDb();
      const db = createBetterSqliteDatabase(file);
      try {
        setup(db);
      } finally {
        db.close();
      }
      return isGuestAdoptionTargetDbEmpty(file);
    };
    expect(
      check((db) => {
        db.prepare(
          "INSERT INTO wechat_sync_state (binding_epoch, is_active, sync_cursor, updated_at) VALUES ('ep-target', 1, '', 1)",
        ).run();
      }),
    ).toBe(false);
    expect(
      check((db) => {
        db.prepare("INSERT INTO bot_groups (id, name, created_at, updated_at) VALUES ('g-target', 'Team', 1, 1)").run();
      }),
    ).toBe(false);
    expect(
      check((db) => {
        db.prepare(
          "INSERT INTO bot_direct_message_threads (id, bot_a_id, bot_b_id, max_messages, expires_at, created_at, updated_at) VALUES ('dt-target', 'a', 'b', 10, 9999999999, 1, 1)",
        ).run();
      }),
    ).toBe(false);
    expect(
      check((db) => {
        db.prepare(
          "INSERT INTO plugin_task_requests (id, plugin_id, operation, target_id, request_key, fingerprint, payload, created_at) VALUES ('ptr-target', 'plugin-fixture', 'imPermission', 'target-1', 'req-1', 'fp-1', '{}', 1)",
        ).run();
      }),
    ).toBe(false);
  });

  it.each([true, false])('keeps plugin receipts only with their original tasks (tasks=%s)', async tasks => {
    const file = freshDb();
    seed(file);
    const db = createBetterSqliteDatabase(file);
    try {
      db.exec(`INSERT INTO plugin_call_records
        (session_id, call_id, ghost_id, logical_ghost_id, plugin_name, tool_name, status, boot_generation, created_at, updated_at)
        VALUES ('s-visible', 'receipt', 'art', 'art', 'Art', 'draw', 'delivery_stopped', 'boot', 1, 1)`);
    } finally {
      db.close();
    }
    await pruneGuestAdoptionSnapshot(file, { ...NONE, tasks });
    expect(ids(file, 'SELECT call_id FROM plugin_call_records')).toEqual(tasks ? ['receipt'] : []);
  });

  it('classifies every business table in the migrated database for guest adoption review', () => {
    const reviewedTables = new Set<string>([
      ...GUEST_ADOPTION_NEVER_ADOPTED_TABLES,
      ...GUEST_ADOPTION_TARGET_CONTENT_TABLES,
      'messages',
      'messages_fts',
      'messages_fts_rows',
      'hook_group_messages_fts',
      'embedding_jobs',
      'deleted_chat_vector_rows',
      'shared_task_events',
      'review_start_receipts',
      'mcp_app_view_states',
      'subagent_runs',
      'subagent_transcript_entries',
      'subagent_run_aliases',
      'session_pr_refs',
      'session_imports',
      'auto_review_projections',
      'session_goals',
      'right_sidebar_tabs',
      'agent_input_queue_snapshots',
      'session_task_tags',
      'task_tags',
      'orca_workers',
      'orca_worker_creation_reservations',
      'orca_remote_opens',
      'orca_team_links',
      'orca_team_messages',
      'im_notification_origins',
      'ghost_cards',
      'schedule_runs',
      'schedule_session_latest_runs',
      'bot_profile_versions',
      'bot_session_links',
      'bot_runtime_snapshots',
      'bot_lifecycle_events',
      'bot_delegations',
      'bot_group_members',
      'bot_group_plans',
      'bot_group_plan_steps',
      'media_blobs',
      'media_refs',
      'media_invocations',
      'video_settlements',
      'migration_meta',
      'migration_history',
      'vec_table_meta',
      'embedding_meta',
      'account_usage_snapshots',
      'daily_spend',
      'auxiliary_usage_receipts',
      'pi_usage_receipts',
      'daily_model_usage',
      'daily_token_attribution',
      'token_reporting_window',
      'token_reporting_first_day',
      'daily_session_usage',
      'skill_usage_sources',
      'skill_usage_exposures',
      'plugin_usage_subjects',
      'plugin_usage_events',
      'plugin_call_records',
      'device_link_ownership',
    ]);
    const db = createBetterSqliteDatabase(template, { readonly: true, fileMustExist: true });
    try {
      loadSqliteVec(db);
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .pluck()
        .all() as string[];
      const unreviewed = tables.filter(
        (name) =>
          !name.startsWith('sqlite_') &&
          !name.startsWith('messages_fts_') &&
          !name.startsWith('hook_group_messages_fts_') &&
          !name.startsWith('chat_messages_vec') &&
          !name.startsWith('__drizzle') &&
          !reviewedTables.has(name),
      );
      expect(unreviewed).toEqual([]);
    } finally {
      db.close();
    }
  });
});

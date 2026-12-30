import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BOT_TEMPLATE_PRESET_AVATARS, CINDY_DEFAULT_IDENTITY, inferBotTemplatePresetId } from '../../../shared/botTemplatePreset';
import { normalizeBotName } from '../../../shared/botCreation';
import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { runMigrations } from '../migrate';
import { configureMigrationRuntime } from '../migrationRuntime';
import { registerCjkSeg } from '../registerCjkSeg';
import {
  GUEST_ADOPTION_NEVER_ADOPTED_TABLES,
  GUEST_ADOPTION_TARGET_CONTENT_TABLES,
  isDbFreeOfUserData,
  isGuestAdoptionTargetDbEmpty,
  pruneGuestAdoptionSnapshot,
  readGuestAdoptionDbSummary,
} from '../guestAdoptionSnapshot';
import { createBotProfileTransactions } from '../worker/opHandlers/botCreateProfileTx';
import { loadSqliteVec } from './sqliteVecTestUtils';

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

const { botsCreateProfile } = createBotProfileTransactions({
  asRecord: (value) => value as Record<string, unknown>,
  expectString: (value) => value as string,
  expectNumber: (value) => value as number,
  invalidArgs: (message) => new Error(message),
  normalizeBotName,
  inferBotTemplatePresetId,
});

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

describe('whole database replacement', () => {
  it('treats a freshly migrated database as replaceable, including automatic system state', () => {
    const file = freshDb();
    expect(isDbFreeOfUserData(file)).toBe(true);
    const db = createBetterSqliteDatabase(file);
    try {
      db.exec(`
        INSERT INTO embedding_meta (key, value) VALUES ('cutoff', '1');
        INSERT INTO account_usage_snapshots (agent_kind, snapshot, updated_at) VALUES ('codex', '{}', 1);
        INSERT INTO token_reporting_window (id, generation, day, starts_at) VALUES (1, 'g', '2026-01-01', 1);
      `);
    } finally {
      db.close();
    }
    expect(isDbFreeOfUserData(file)).toBe(true);
  });

  it.each(['auxiliary_usage_receipts', 'daily_spend', 'daily_model_usage', 'plugin_usage_events'])(
    'keeps a database that has rows only in %s',
    (table) => {
      const file = freshDb();
      const db = createBetterSqliteDatabase(file);
      try {
        const columns = db.prepare('SELECT name, type, "notnull" AS required, dflt_value AS fallback FROM pragma_table_info(?)')
          .all(table) as { name: string; type: string; required: number; fallback: unknown }[];
        const filled = columns.filter((column) => column.required && column.fallback === null);
        db.pragma('foreign_keys = OFF');
        db.pragma('ignore_check_constraints = ON');
        db.prepare(
          `INSERT INTO ${table} (${filled.map((column) => column.name).join(', ')}) VALUES (${filled.map(() => '?').join(', ')})`,
        ).run(...filled.map((column) => (column.type.toUpperCase() === 'TEXT' ? 'x' : 1)));
      } finally {
        db.close();
      }
      expect(isDbFreeOfUserData(file)).toBe(false);
      expect(isGuestAdoptionTargetDbEmpty(file)).toBe(true);
    },
  );

  it('does not treat a database it cannot read as replaceable', () => {
    expect(() => isDbFreeOfUserData(path.join(dir, 'missing.db'))).toThrow();
  });
});

function withDefaultCompanion(...statements: string[]): string {
  const file = freshDb();
  const db = createBetterSqliteDatabase(file);
  try {
    registerCjkSeg(db);
    loadSqliteVec(db);
    botsCreateProfile(db, {
      id: 'cindy-default', displayName: 'Cindy', description: '', avatar: BOT_TEMPLATE_PRESET_AVATARS.cindy,
      avatarColor: 'violet', identitySource: CINDY_DEFAULT_IDENTITY, now: 1,
      capabilitiesJson: JSON.stringify({ templateId: 'cindy', permissions: 'auto', memory: true, modelOverride: null }),
    });
    for (const statement of statements) db.exec(statement);
  } finally {
    db.close();
  }
  return file;
}

const nextVersion = (capabilities: string, identity = 'identity_source') => `
  INSERT INTO bot_profile_versions SELECT 'cindy-default:v2', bot_id, 2, ${identity}, ${capabilities}, 2
    FROM bot_profile_versions WHERE version = 1;
  UPDATE bot_profiles SET current_version = 2;
`;
const alias = (name: string, key = 'local:/data/bots/cindy-default/workspace') =>
  `INSERT INTO project_aliases (project_key, alias, updated_at) VALUES ('${key}', '${name}', 1)`;

describe('whole database replacement with the default companion', () => {
  it.each([
    ['as created', []],
    ['after the app recorded its own setup', [
      nextVersion(`json_set(capabilities_json, '$.invitation.stage', 'welcome', '$.projectMode', json('true'))`),
      alias('Buddy Cindy'),
    ]],
    ['named as a project on Windows', [alias('Buddy Cindy', 'local:C:\\data\\bots\\cindy-default\\workspace')]],
    ['with statistics written while opening', ['ANALYZE']],
  ])('replaces a database whose default companion is %s', (_case, statements) => {
    expect(isDbFreeOfUserData(withDefaultCompanion(...statements))).toBe(true);
  });

  const deleteCompanion = `
    DELETE FROM bot_profiles;
    DELETE FROM bot_profile_versions;
    DELETE FROM bot_lifecycle_events;
  `;

  it.each([
    ['with its project alias left', [deleteCompanion, alias('Buddy Cindy')]],
    ['with the Windows project alias left', [deleteCompanion, alias('Buddy Cindy', 'local:C:\\data\\bots\\cindy-default\\workspace')]],
    ['with no alias left', [deleteCompanion]],
  ])('replaces a database after the default companion was deleted %s', (_case, statements) => {
    expect(isDbFreeOfUserData(withDefaultCompanion(...statements))).toBe(true);
  });

  it.each([
    ['renamed companion', "UPDATE bot_profiles SET display_name = 'Momo'"],
    ['new avatar', "UPDATE bot_profiles SET avatar = 'x'"],
    ['new description', "UPDATE bot_profiles SET description = 'x'"],
    ['pinned companion', 'UPDATE bot_profiles SET pinned_at = 1'],
    ['changed permission', nextVersion(`json_set(capabilities_json, '$.permissions', 'ask')`)],
    ['chosen model', nextVersion(`json_set(capabilities_json, '$.modelOverride', 'x')`)],
    ['changed identity', nextVersion('capabilities_json', "'mine'")],
    ['setting turned off', nextVersion(`json_set(capabilities_json, '$.projectMode', json('false'))`)],
    ['unknown setting', `UPDATE bot_profile_versions SET capabilities_json = json_set(capabilities_json, '$.later', 1)`],
    ['missing version', 'UPDATE bot_profiles SET current_version = 2'],
    ['second companion', `INSERT INTO bot_profiles (id, display_name, created_at, updated_at) VALUES ('mine', 'Mine', 1, 1)`],
    ['lifecycle change', `INSERT INTO bot_lifecycle_events (id, bot_id, event_type, payload_json, created_at) VALUES ('e2', 'cindy-default', 'updated', '{}', 2)`],
    ['renamed project', alias('Mine')],
    ['another project name', alias('Buddy Cindy', 'local:/work/app')],
    ['single message', `INSERT INTO sessions (id, created_at, updated_at) VALUES ('s', 1, 1);
      INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('m', 'm', 's', 'user', 'hi', 1)`],
    ['usage record', `INSERT INTO daily_spend (day, updated_at) VALUES ('2026-01-01', 1)`],
    ['row in a table added later', `CREATE TABLE added_later (id TEXT); INSERT INTO added_later VALUES ('r')`],
  ])('keeps a database with a %s', (_case, statement) => {
    expect(isDbFreeOfUserData(withDefaultCompanion(statement))).toBe(false);
  });

  it.each([
    ['renamed project', [deleteCompanion, alias('Mine')]],
    ['another project directory', [deleteCompanion, alias('Buddy Cindy', 'local:/work/app')]],
    ['extra project alias', [deleteCompanion, alias('Buddy Cindy'), alias('Buddy Cindy', 'local:/other/bots/cindy-default/workspace')]],
    ['leftover profile versions', [`PRAGMA foreign_keys = OFF; DELETE FROM bot_profiles; DELETE FROM bot_lifecycle_events; PRAGMA foreign_keys = ON;`, alias('Buddy Cindy')]],
    ['leftover lifecycle events', [`PRAGMA foreign_keys = OFF; DELETE FROM bot_profiles; DELETE FROM bot_profile_versions; PRAGMA foreign_keys = ON;`, alias('Buddy Cindy')]],
    ['tasks', [deleteCompanion, alias('Buddy Cindy'), `INSERT INTO sessions (id, created_at, updated_at) VALUES ('s', 1, 1);
      INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('m', 'm', 's', 'user', 'hi', 1)`]],
  ])('keeps a database after the default companion was deleted with %s', (_case, statements) => {
    expect(isDbFreeOfUserData(withDefaultCompanion(...statements))).toBe(false);
  });
});

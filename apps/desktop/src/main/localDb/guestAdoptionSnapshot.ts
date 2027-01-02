import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { guestAdoptionPathMapper, guestAdoptionPathMatcher, UnmigratedGuestCheckoutError, type GuestAdoptionWorkspace } from '../guestAdoptionPaths.js';
import { projectIdentityKey, projectKeyComparisonKey } from '../../shared/projectKeys.js';
import { DESKTOP_TASK_LIST_SESSION_SOURCES } from '../../shared/sessionSource.js';
import type { MediaRefKind } from '../cindy-media/ledger.js';
import { rebindPreRunHookScript } from '../scheduler-host/hookCommandCore.js';
import { isProjectAutomationsFile } from '../scheduler-host/project-automation-config.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths.js';
import { createBetterSqliteDatabase } from './betterSqliteFactory.js';
import { BUILT_IN_TASK_TAG_IDS } from './taskTagPresets.js';

export interface GuestAdoptionDbSelection {
  tasks: boolean;
  projects: boolean;
  schedules: boolean;
  partners: boolean;
  customProviders: boolean;
}

export interface GuestAdoptionDbSummary {
  tasks: number;
  projects: number;
  schedules: number;
  partners: number;
  customProviders: number;
}

export type GuestAdoptionPruneProgress = (fraction: number) => void;

type SnapshotDb = ReturnType<typeof createBetterSqliteDatabase>;
type MediaRefAdoptionClass = 'never' | 'task' | 'partner';

const PRUNE_BATCH_ROWS = 2_000;

const PROJECT_TABLES = ['recent_workdirs', 'project_aliases', 'project_automation_consents'] as const;

export const GUEST_ADOPTION_TARGET_CONTENT_TABLES = [
  'sessions',
  'schedules',
  ...PROJECT_TABLES,
  'custom_providers',
  'custom_mcp_servers',
  'bot_profiles',
  'bot_groups',
  'bot_direct_message_threads',
  'im_bindings',
  'orca_teams',
  'hook_group_messages',
  'wechat_sync_state',
  'wechat_inbox',
  'plugin_task_requests',
] as const;

export const GUEST_ADOPTION_NEVER_ADOPTED_TABLES = [
  'custom_mcp_servers',
  'bot_group_messages',
  'bot_groups',
  'bot_direct_messages',
  'bot_direct_message_threads',
  'hook_group_messages',
  'hook_group_message_stats',
  'hook_group_context_cursors',
  'wechat_file_attachments',
  'wechat_outbox',
  'wechat_inbox',
  'wechat_sync_state',
  'plugin_task_requests',
  'chat_cache_messages',
  'chat_cache_rooms',
  'github_observations',
] as const;

const MEDIA_REF_KIND_POLICY = {
  'ghost-gallery': 'never',
  'ghost-grant': 'never',
  'ghost-tool-grant': 'never',
  'ghost-deposit': 'never',
  'bot-group-attachment': 'never',
  'integration-cache': 'never',
  'im-inbox': 'never',
  'profile-avatar': 'never',
  message: 'task',
  'session-attachment': 'task',
  import: 'task',
  'bot-avatar': 'partner',
} as const satisfies Record<MediaRefKind, MediaRefAdoptionClass>;

const LEGACY_NEVER_ADOPTED_MEDIA_REF_KINDS = ['wechat-inbox'] as const;

const NEVER_ADOPTED_MEDIA_REF_KINDS: readonly string[] = [
  ...(Object.keys(MEDIA_REF_KIND_POLICY) as MediaRefKind[]).filter(
    (kind) => MEDIA_REF_KIND_POLICY[kind] === 'never',
  ),
  ...LEGACY_NEVER_ADOPTED_MEDIA_REF_KINDS,
];

const TASK_MEDIA_REF_KINDS: readonly string[] = (
  Object.keys(MEDIA_REF_KIND_POLICY) as MediaRefKind[]
).filter((kind) => MEDIA_REF_KIND_POLICY[kind] === 'task');

const SESSION_KEYED_MEDIA_REF_KINDS = ['session-attachment', 'import'] as const;

const PARTNER_MEDIA_REF_KINDS: readonly string[] = (
  Object.keys(MEDIA_REF_KIND_POLICY) as MediaRefKind[]
).filter((kind) => MEDIA_REF_KIND_POLICY[kind] === 'partner');

const PARTNER_SOURCE = "source = 'bot'";

const OWN_SOURCE = "(source IS NULL OR source <> 'bot')";

const GROUP_CHAT_LANES = "id IN (SELECT session_id FROM bot_session_links WHERE role = 'group')";

const NOT_ACCOUNT_CONTENT_MEDIA_REF_KINDS = ['integration-cache', 'profile-avatar'] as const;

const TASK_ORIGIN_COLUMNS: readonly (readonly [string, string, string | null])[] = [
  ['plugin_call_records', 'session_id', null],
  ['media_refs', 'origin_session_id', `ref_kind NOT IN (${sqlList(PARTNER_MEDIA_REF_KINDS)})`],
  ['ghost_cards', 'session_id', null],
  ['im_notification_origins', 'session_id', null],
];

const TASK_DETACHED_COLUMNS = [['bot_direct_messages', 'bridge_session_id']] as const;

const TASK_INDEX_TABLES = ['messages_fts', 'messages_fts_rows'] as const;

function hasTable(db: SnapshotDb, table: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
    undefined
  );
}

function hasColumn(db: SnapshotDb, table: string, column: string): boolean {
  return db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column) !== undefined;
}

function quoted(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function countRows(db: SnapshotDb, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as { n: number | bigint } | undefined;
  return Number(row?.n ?? 0);
}

function countVisibleTasks(db: SnapshotDb): number {
  if (!hasTable(db, 'sessions')) return 0;
  const column = (name: string) => hasColumn(db, 'sessions', name);
  const conditions = ["status IN ('active', 'archived')"];
  const params: unknown[] = [];
  if (column('hidden_at')) conditions.push('hidden_at IS NULL');
  if (column('orca_role')) conditions.push("(orca_role IS NULL OR orca_role <> 'worker')");
  if (column('orca_remote_lead')) conditions.push('orca_remote_lead IS NULL');
  if (column('source')) {
    const sources = DESKTOP_TASK_LIST_SESSION_SOURCES.map(() => '?').join(', ');
    params.push(...DESKTOP_TASK_LIST_SESSION_SOURCES);
    conditions.push(
      column('side_chat_promoted')
        ? `(source IN (${sources}) OR (source = 'side-chat' AND side_chat_promoted = 1))`
        : `source IN (${sources})`,
    );
  }
  if (column('user_send_at') && hasTable(db, 'messages')) {
    conditions.push(
      '(user_send_at IS NOT NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.session_id = sessions.id))',
    );
  }
  return countRows(db, `SELECT count(*) AS n FROM sessions WHERE ${conditions.join(' AND ')}`, ...params);
}

function countSchedules(db: SnapshotDb): number {
  if (!hasTable(db, 'schedules')) return 0;
  return hasColumn(db, 'schedules', 'source')
    ? countRows(db, `SELECT count(*) AS n FROM schedules WHERE ${OWN_SOURCE}`)
    : countRows(db, 'SELECT count(*) AS n FROM schedules');
}

function countPartners(db: SnapshotDb): number {
  if (!hasTable(db, 'bot_profiles')) return 0;
  const conditions = [
    hasColumn(db, 'bot_profiles', 'status') ? "status IN ('active', 'paused', 'error')" : null,
    hasColumn(db, 'bot_profiles', 'hidden_at') ? 'hidden_at IS NULL' : null,
  ].filter((condition) => condition !== null);
  const filter = conditions.length > 0 ? ` WHERE ${conditions.join(' AND ')}` : '';
  return countRows(db, `SELECT count(*) AS n FROM bot_profiles${filter}`);
}

function countTable(db: SnapshotDb, table: string): number {
  return hasTable(db, table) ? countRows(db, `SELECT count(*) AS n FROM ${quoted(table)}`) : 0;
}

function columnValues(db: SnapshotDb, table: string, column: string): string[] {
  if (!hasTable(db, table) || !hasColumn(db, table, column)) return [];
  return db.prepare(`SELECT ${quoted(column)} FROM ${quoted(table)}`).pluck().all() as string[];
}

function countProjects(db: SnapshotDb): number {
  const keys = new Set<string>();
  const add = (key: string | null) => {
    if (key) keys.add(key);
  };
  const localDirs = [
    ...columnValues(db, 'recent_workdirs', 'path'),
    ...columnValues(db, 'project_automation_consents', 'working_dir'),
  ];
  for (const dir of localDirs) {
    add(projectKeyComparisonKey(projectIdentityKey('local', dir, null), process.platform));
  }
  for (const key of columnValues(db, 'project_aliases', 'project_key')) {
    add(projectKeyComparisonKey(key, process.platform));
  }
  return keys.size;
}

function sqlList(values: readonly string[]): string {
  return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(', ');
}

function hasMediaTables(db: SnapshotDb): boolean {
  return hasTable(db, 'media_refs') && hasColumn(db, 'media_refs', 'ref_kind');
}

function hasAccountMedia(db: SnapshotDb): boolean {
  if (!hasMediaTables(db)) return false;
  const cache =
    hasTable(db, 'media_blobs') && hasColumn(db, 'media_blobs', 'is_cache')
      ? 'AND NOT EXISTS (SELECT 1 FROM media_blobs b WHERE b.hash = r.hash AND b.is_cache <> 0)'
      : '';
  return (
    db
      .prepare(
        `SELECT 1 FROM media_refs r WHERE r.ref_kind NOT IN (${sqlList(NOT_ACCOUNT_CONTENT_MEDIA_REF_KINDS)}) ${cache} LIMIT 1`,
      )
      .get() !== undefined
  );
}

const UNFINISHED_WORK = [
  ['media_invocations', "state NOT IN ('complete', 'failed')"],
  ['video_settlements', "state = 'pending'"],
] as const;

function hasUnfinishedWork(db: SnapshotDb): boolean {
  return UNFINISHED_WORK.some(
    ([table, unfinished]) =>
      hasTable(db, table) &&
      hasColumn(db, table, 'state') &&
      db.prepare(`SELECT 1 FROM ${quoted(table)} WHERE ${unfinished} LIMIT 1`).get() !== undefined,
  );
}

function hasCustomTaskTags(db: SnapshotDb): boolean {
  if (!hasTable(db, 'task_tags')) return false;
  const edited = [
    hasColumn(db, 'task_tags', 'revision') ? 'revision > 1' : null,
    hasColumn(db, 'task_tags', 'name_customized') ? 'name_customized <> 0' : null,
  ].filter((condition) => condition !== null);
  const builtIn = [...BUILT_IN_TASK_TAG_IDS];
  const conditions = [`id NOT IN (${builtIn.map(() => '?').join(', ')})`, ...edited];
  return db.prepare(`SELECT 1 FROM task_tags WHERE ${conditions.join(' OR ')} LIMIT 1`).get(...builtIn) !== undefined;
}

export function readGuestAdoptionDbSummary(dbFile: string): GuestAdoptionDbSummary {
  const db = createBetterSqliteDatabase(dbFile, { readonly: true, fileMustExist: true });
  try {
    return {
      tasks: countVisibleTasks(db),
      projects: countProjects(db),
      schedules: countSchedules(db),
      partners: countPartners(db),
      customProviders: countTable(db, 'custom_providers'),
    };
  } finally {
    db.close();
  }
}

export function isGuestAdoptionTargetDbEmpty(dbFile: string): boolean {
  const db = createBetterSqliteDatabase(dbFile, { readonly: true, fileMustExist: true });
  try {
    return (
      GUEST_ADOPTION_TARGET_CONTENT_TABLES.every(
        (table) =>
          !hasTable(db, table) ||
          db.prepare(`SELECT 1 FROM ${quoted(table)} LIMIT 1`).get() === undefined,
      ) &&
      !hasCustomTaskTags(db) &&
      !hasAccountMedia(db) &&
      !hasUnfinishedWork(db)
    );
  } finally {
    db.close();
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

class PruneProgress {
  private done = 0;

  constructor(
    private readonly total: number,
    private readonly report: GuestAdoptionPruneProgress | undefined,
  ) {}

  advance(rows: number): void {
    this.done += rows;
    if (this.total > 0) this.report?.(Math.min(1, this.done / this.total));
  }
}

async function deleteInBatches(
  db: SnapshotDb,
  table: string,
  where: string | null,
  progress: PruneProgress,
): Promise<void> {
  const filter = where ? `WHERE ${where}` : '';
  const statement = db.prepare(
    `DELETE FROM ${quoted(table)} WHERE rowid IN (SELECT rowid FROM ${quoted(table)} ${filter} LIMIT ${PRUNE_BATCH_ROWS})`,
  );
  for (;;) {
    const { changes } = statement.run();
    progress.advance(changes);
    if (changes < PRUNE_BATCH_ROWS) return;
    await yieldToEventLoop();
  }
}

interface PrunedRows {
  where: string | null;
}

function splitByPartner(db: SnapshotDb, table: string, keepOwn: boolean, keepPartners: boolean): PrunedRows | null {
  if (!hasTable(db, table) || (keepOwn && keepPartners)) return null;
  if (!keepOwn && !keepPartners) return { where: null };
  if (!hasColumn(db, table, 'source')) return keepOwn ? null : { where: null };
  return { where: keepOwn ? PARTNER_SOURCE : OWN_SOURCE };
}

function prunedSessions(db: SnapshotDb, selection: GuestAdoptionDbSelection): PrunedRows | null {
  return splitByPartner(db, 'sessions', selection.tasks, selection.partners);
}

function groupChatLanes(db: SnapshotDb): PrunedRows | null {
  if (!hasTable(db, 'sessions') || !hasTable(db, 'bot_session_links')) return null;
  return hasColumn(db, 'bot_session_links', 'role') ? { where: GROUP_CHAT_LANES } : null;
}

function prunedSchedules(db: SnapshotDb, selection: GuestAdoptionDbSelection): PrunedRows | null {
  return splitByPartner(db, 'schedules', selection.schedules, selection.partners);
}

function sessionsWhere(where: string): string {
  return `SELECT id FROM sessions WHERE ${where}`;
}

function messagesOf(sessions: PrunedRows): string | null {
  return sessions.where === null ? null : `session_id IN (${sessionsWhere(sessions.where)})`;
}

function chatJobsOf(sessions: PrunedRows): string {
  const messages = messagesOf(sessions);
  return messages === null
    ? "source = 'chat'"
    : `source = 'chat' AND source_id IN (SELECT id FROM messages WHERE ${messages})`;
}

function countWhere(db: SnapshotDb, table: string, where: string | null): number {
  if (!hasTable(db, table)) return 0;
  return countRows(db, `SELECT count(*) AS n FROM ${quoted(table)}${where === null ? '' : ` WHERE ${where}`}`);
}

function removedMediaRefKinds(selection: GuestAdoptionDbSelection): string[] {
  return [
    ...NEVER_ADOPTED_MEDIA_REF_KINDS,
    ...(selection.tasks || selection.partners ? [] : TASK_MEDIA_REF_KINDS),
    ...(selection.partners ? [] : PARTNER_MEDIA_REF_KINDS),
  ];
}

async function removeUnofferedMedia(
  db: SnapshotDb,
  selection: GuestAdoptionDbSelection,
  progress: PruneProgress,
): Promise<void> {
  if (!hasMediaTables(db)) return;
  await deleteInBatches(db, 'media_refs', `ref_kind IN (${sqlList(removedMediaRefKinds(selection))})`, progress);
  if (hasTable(db, 'media_blobs') && hasColumn(db, 'media_refs', 'hash')) {
    await deleteInBatches(
      db,
      'media_blobs',
      'NOT EXISTS (SELECT 1 FROM media_refs r WHERE r.hash = media_blobs.hash)',
      new PruneProgress(0, undefined),
    );
  }
}

function estimatePruneRows(db: SnapshotDb, selection: GuestAdoptionDbSelection): number {
  let total = 0;
  for (const table of GUEST_ADOPTION_NEVER_ADOPTED_TABLES) total += countTable(db, table);
  if (hasMediaTables(db)) {
    total += countRows(
      db,
      `SELECT count(*) AS n FROM media_refs WHERE ref_kind IN (${sqlList(removedMediaRefKinds(selection))})`,
    );
  }
  for (const sessions of [groupChatLanes(db), prunedSessions(db, selection)]) {
    if (!sessions) continue;
    total += countWhere(db, 'sessions', sessions.where) + countWhere(db, 'messages', messagesOf(sessions));
    total += countWhere(db, 'embedding_jobs', chatJobsOf(sessions));
  }
  const schedules = prunedSchedules(db, selection);
  if (schedules) total += countWhere(db, 'schedules', schedules.where);
  if (!selection.partners) total += countTable(db, 'bot_profiles');
  if (!selection.projects) for (const table of PROJECT_TABLES) total += countTable(db, table);
  if (!selection.customProviders) total += countTable(db, 'custom_providers');
  return total;
}

async function removeSessions(db: SnapshotDb, sessions: PrunedRows, progress: PruneProgress): Promise<void> {
  const quiet = new PruneProgress(0, undefined);
  const refersToPruned = (column: string) =>
    sessions.where === null
      ? `${quoted(column)} IS NOT NULL`
      : `${quoted(column)} IN (${sessionsWhere(sessions.where)})`;
  if (hasTable(db, 'embedding_jobs')) {
    const chatJobs = chatJobsOf(sessions);
    if (hasTable(db, 'deleted_chat_vector_rows')) {
      db.exec(`INSERT OR IGNORE INTO deleted_chat_vector_rows (rowid) SELECT rowid FROM embedding_jobs WHERE ${chatJobs}`);
    }
    await deleteInBatches(db, 'embedding_jobs', chatJobs, progress);
  }
  if (hasTable(db, 'messages')) await deleteInBatches(db, 'messages', messagesOf(sessions), progress);
  if (sessions.where === null) {
    for (const table of TASK_INDEX_TABLES) {
      if (hasTable(db, table)) await deleteInBatches(db, table, null, quiet);
    }
  } else if (hasMediaTables(db) && hasColumn(db, 'media_refs', 'ref_id')) {
    await deleteInBatches(
      db,
      'media_refs',
      `ref_kind IN (${sqlList(SESSION_KEYED_MEDIA_REF_KINDS)}) AND ${refersToPruned('ref_id')}`,
      quiet,
    );
  }
  for (const [table, column, kept] of TASK_ORIGIN_COLUMNS) {
    if (hasTable(db, table) && hasColumn(db, table, column)) {
      const pruned = refersToPruned(column);
      await deleteInBatches(db, table, kept === null ? pruned : `${pruned} AND ${kept}`, quiet);
    }
  }
  for (const [table, column] of TASK_DETACHED_COLUMNS) {
    if (hasTable(db, table) && hasColumn(db, table, column)) {
      db.exec(`UPDATE ${quoted(table)} SET ${quoted(column)} = NULL WHERE ${refersToPruned(column)}`);
    }
  }
  await deleteInBatches(db, 'sessions', sessions.where, progress);
}

const WORKSPACE_COLUMNS = {
  sessions: ['working_dir', 'project_dir', 'extra_dirs', 'writable_dirs'],
  schedules: ['working_dir', 'inherited_project_dir'],
  bot_runtime_snapshots: ['working_dir', 'memory_scope_key'],
  recent_workdirs: ['path'],
  project_aliases: ['project_key'],
  project_automation_consents: ['working_dir'],
} as const;

function parseDirectoryList(value: string): unknown[] | null {
  let entries: unknown;
  try {
    entries = JSON.parse(value);
  } catch {
    return null;
  }
  return Array.isArray(entries) ? entries : null;
}

function rewriteDirectoryList(value: string, map: (entry: string) => string): string {
  const entries = parseDirectoryList(value);
  if (!entries) return value;
  const mapped = entries.map((entry: unknown) => typeof entry === 'string' ? map(entry) : entry);
  return mapped.some((entry, index) => entry !== entries[index]) ? JSON.stringify(mapped) : value;
}

function assertNoUnmigratedCheckoutBindings(
  db: SnapshotDb,
  workspaces: readonly GuestAdoptionWorkspace[],
): void {
  const checkouts = workspaces.flatMap(({ linkedCheckouts }) => linkedCheckouts ?? []);
  if (!checkouts.length) return;
  const lexicalMatch = guestAdoptionPathMatcher(checkouts);
  const realPaths = new Map<string, string | null>();
  const real = (value: string): string | null => {
    if (!path.isAbsolute(value) || value.startsWith('\\\\')) return null;
    if (!realPaths.has(value)) {
      try {
        realPaths.set(value, realpathSync.native(value));
      } catch {
        realPaths.set(value, null);
      }
    }
    return realPaths.get(value) ?? null;
  };
  const physicalMatch = guestAdoptionPathMatcher(checkouts.map((file) => real(file) ?? file));
  const matches = (value: string): boolean => {
    if (lexicalMatch(value)) return true;
    const resolved = real(value);
    return resolved !== null && physicalMatch(resolved);
  };
  for (const [table, candidates] of [
    ['sessions', [...WORKSPACE_COLUMNS.sessions, 'worktree_path']],
    ['schedules', WORKSPACE_COLUMNS.schedules],
  ] as const) {
    if (!hasTable(db, table)) continue;
    const columns = candidates.filter((column) => hasColumn(db, table, column));
    if (!columns.length) continue;
    const filters = hasColumn(db, table, 'remote_host_id') ? ['remote_host_id IS NULL'] : [];
    if (table === 'sessions' && hasColumn(db, table, 'status')) {
      const scheduled = hasColumn(db, 'schedules', 'target_session_id')
        ? ' OR EXISTS (SELECT 1 FROM schedules WHERE schedules.target_session_id = sessions.id)'
        : '';
      filters.push(`(status IS NULL OR status <> 'deleted'${scheduled})`);
    }
    const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT ${columns.map(quoted).join(', ')} FROM ${quoted(table)}${where}`).iterate();
    for (const row of rows as Iterable<Record<string, unknown>>) {
      for (const column of columns) {
        const value = row[column];
        if (typeof value !== 'string') continue;
        const blocked = column === 'extra_dirs' || column === 'writable_dirs'
          ? parseDirectoryList(value)?.some((entry) => typeof entry === 'string' && matches(entry))
          : matches(value);
        if (blocked) throw new UnmigratedGuestCheckoutError();
      }
    }
  }
}

function rewriteWorkspacePaths(db: SnapshotDb, workspaces: readonly GuestAdoptionWorkspace[]): void {
  const map = guestAdoptionPathMapper(workspaces);
  db.transaction(() => {
    for (const [table, candidates] of Object.entries(WORKSPACE_COLUMNS)) {
      if (!hasTable(db, table)) continue;
      const columns = candidates.filter((column) => hasColumn(db, table, column));
      if (!columns.length) continue;
      const names = columns.map(quoted);
      const local = table === 'sessions' && hasColumn(db, table, 'remote_host_id') ? ' WHERE remote_host_id IS NULL' : '';
      const rows = db.prepare(`SELECT rowid AS adoption_rowid, ${names.join(', ')} FROM ${quoted(table)}${local}`).all() as
        Array<{ adoption_rowid: number } & Record<string, unknown>>;
      const deduplicate = PROJECT_TABLES.some((projectTable) => projectTable === table);
      const update = db.prepare(`UPDATE ${deduplicate ? 'OR IGNORE ' : ''} ${quoted(table)} SET ${names.map((name) => `${name} = ?`).join(', ')} WHERE rowid = ?`);
      const removeDuplicate = db.prepare(`DELETE FROM ${quoted(table)} WHERE rowid = ?`);
      for (const row of rows) {
        const values = columns.map((column) => {
          const value = row[column];
          if (typeof value !== 'string') return value;
          return column === 'extra_dirs' || column === 'writable_dirs' ? rewriteDirectoryList(value, map) : map(value);
        });
        if (values.every((value, index) => value === row[columns[index]!])) continue;
        const { changes } = update.run(...values, row.adoption_rowid);
        if (!changes && deduplicate) removeDuplicate.run(row.adoption_rowid);
      }
    }
  })();
}

const unavailableScheduleBinding = () =>
  new UnmigratedGuestCheckoutError('Guest adoption cannot publish a schedule bound to unavailable workspace content');

function workspaceScheduleCommandRebinder(
  workspaces: readonly GuestAdoptionWorkspace[],
  guestPartnerRoot?: string,
) {
  const map = guestAdoptionPathMapper(workspaces);
  const guestRoots = guestPartnerRoot ? [guestPartnerRoot] : workspaces.map(({ source }) => source);
  const inGuestWorkspace = guestAdoptionPathMatcher(guestRoots);
  const realLocalPath = (value: string): string | null => {
    if (value.startsWith('\\\\')) return null;
    try {
      return realpathSync.native(value);
    } catch {
      return null;
    }
  };
  const inPhysicalGuestWorkspace = guestAdoptionPathMatcher(guestRoots.map((root) => realLocalPath(root) ?? root));
  const guestProfile = guestPartnerRoot ? path.dirname(guestPartnerRoot) : undefined;
  const inGuestProfile = guestAdoptionPathMatcher(guestProfile ? [guestProfile, realLocalPath(guestProfile) ?? guestProfile] : []);
  const skippedFiles = [...new Set(workspaces.flatMap(({ uncopiedFiles }) => uncopiedFiles ?? []))];
  const leftInPlace = guestAdoptionPathMatcher(skippedFiles);
  let skippedCanonicalNames: Set<string | null> | undefined;
  return (command: string, cwd: string | null, allowDirectExecutable = false) =>
    rebindPreRunHookScript(command, (script, canRewrite, requiresExecutable) => {
      const absolute = path.isAbsolute(script);
      if (!absolute && (!cwd || !path.isAbsolute(cwd))) return script;
      const source = absolute ? script : cwd! + path.sep + script;
      const physicalSource = realLocalPath(source);
      if (!inGuestWorkspace(source)) {
        if (inGuestProfile(source) ||
            (physicalSource && (inGuestProfile(physicalSource) || inPhysicalGuestWorkspace(physicalSource)))) throw unavailableScheduleBinding();
        if (!absolute && cwd) {
          const adoptedCwd = map(cwd);
          if (adoptedCwd !== cwd &&
              (!physicalSource || realLocalPath(adoptedCwd + path.sep + script) !== physicalSource)) throw unavailableScheduleBinding();
        }
        return script;
      }
      const target = map(source);
      if (!canRewrite || target === source || leftInPlace(source) || /["\r\n]/.test(target) ||
          (process.platform === 'win32' && /[%!]/.test(target))) throw unavailableScheduleBinding();
      const physicalTarget = realLocalPath(target);
      if (!physicalSource || !physicalTarget || inPhysicalGuestWorkspace(physicalTarget) ||
          physicalSource !== realLocalPath(path.resolve(source))) throw unavailableScheduleBinding();
      if (skippedFiles.length && (skippedCanonicalNames ??= new Set(skippedFiles.map(realLocalPath))).has(physicalSource)) {
        throw unavailableScheduleBinding();
      }
      try {
        if (!lstatSync(target, { bigint: true }).isFile()) throw unavailableScheduleBinding();
        if (requiresExecutable) {
          accessSync(physicalSource, constants.X_OK);
          accessSync(target, constants.X_OK);
        }
      } catch {
        throw unavailableScheduleBinding();
      }
      const unchanged = !absolute && path.resolve(map(cwd!), script) === target;
      if (requiresExecutable && !allowDirectExecutable && !unchanged) throw unavailableScheduleBinding();
      return unchanged ? script : target;
    }, allowDirectExecutable || 'relative');
}

function projectAutomationLookup(root: string, segments: readonly string[]) {
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isDirectory()) return null;
  }
  return lstatSync(path.join(current, segments[segments.length - 1]!), { bigint: true, throwIfNoEntry: false });
}

export function assertCopiedProjectScheduleBindings(
  workspaces: readonly GuestAdoptionWorkspace[],
  guestPartnerRoot: string,
): void {
  const configs = workspaces.flatMap(({ projectAutomationFiles }) => projectAutomationFiles ?? []);
  if (!configs.length) return;
  const rebind = workspaceScheduleCommandRebinder(workspaces, guestPartnerRoot);
  const projectDir = (file: string) => path.resolve(file, '../../..');
  for (const { source, target, staged, identity } of configs) {
    const cwd = projectDir(source);
    const targetRoot = projectDir(target);
    const canonical = projectAutomationLookup(targetRoot, PROJECT_AUTOMATION_REL_SEGMENTS);
    const legacy = path.basename(path.dirname(path.dirname(source))).toLowerCase() === '.xdmaker';
    if (legacy && canonical !== undefined) continue;
    const selected = legacy
      ? projectAutomationLookup(targetRoot, ['.xdmaker', ...PROJECT_AUTOMATION_REL_SEGMENTS.slice(1)])
      : canonical;
    if (!selected?.isFile() || `${selected.dev}:${selected.ino}` !== identity) continue;
    const raw = readFileSync(staged, 'utf8');
    let config: unknown;
    try {
      config = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isProjectAutomationsFile(config)) continue;
    for (const { preRunHook } of config.schedules) {
      if (preRunHook?.command && rebind(preRunHook.command, cwd) !== preRunHook.command) throw unavailableScheduleBinding();
    }
  }
}

function rewriteWorkspaceScheduleBindings(
  db: SnapshotDb,
  workspaces: readonly GuestAdoptionWorkspace[],
  guestPartnerRoot?: string,
): void {
  if ((!guestPartnerRoot && !workspaces.length) || !hasTable(db, 'schedules')) return;
  const hasHook = hasColumn(db, 'schedules', 'pre_run_hook_command');
  const hasScript = hasColumn(db, 'schedules', 'execution_mode') && hasColumn(db, 'schedules', 'script_config');
  if (!hasHook && !hasScript) return;
  const rebind = workspaceScheduleCommandRebinder(workspaces, guestPartnerRoot);
  const map = guestAdoptionPathMapper(workspaces);
  const scheduleDir = hasColumn(db, 'schedules', 'working_dir') ? 'schedules.working_dir' : 'NULL';
  const sessionDir = hasColumn(db, 'schedules', 'target_session_id') && hasTable(db, 'sessions') &&
    hasColumn(db, 'sessions', 'id') && hasColumn(db, 'sessions', 'working_dir')
    ? "(SELECT sessions.working_dir FROM sessions WHERE sessions.id = schedules.target_session_id AND TRIM(sessions.working_dir) <> '')"
    : 'NULL';
  const script = hasScript ? "CASE WHEN execution_mode = 'script' THEN script_config END" : 'NULL';
  const hook = hasHook ? 'pre_run_hook_command' : 'NULL';
  const source = hasColumn(db, 'schedules', 'source') ? 'source' : 'NULL';
  const local = hasColumn(db, 'schedules', 'remote_host_id') ? ' AND remote_host_id IS NULL' : '';
  const rows = db.prepare(`SELECT rowid, ${hook} AS command, ${script} AS script, ${source} AS source,
    ${scheduleDir} AS scriptCwd, COALESCE(${sessionDir}, ${scheduleDir}) AS cwd
    FROM schedules WHERE (${hook} IS NOT NULL OR (${script}) IS NOT NULL)${local}`).all() as
    Array<{ rowid: number; command: string | null; script: string | null; source: string | null; scriptCwd: string | null; cwd: string | null }>;
  const updateHook = hasHook ? db.prepare('UPDATE schedules SET pre_run_hook_command = ? WHERE rowid = ?') : null;
  const updateScript = hasScript ? db.prepare('UPDATE schedules SET script_config = ? WHERE rowid = ?') : null;
  db.transaction(() => {
    for (const row of rows) {
      const hookCwd = row.script ? row.scriptCwd : row.cwd;
      if (row.command && (row.source !== 'bot' || (hookCwd && map(hookCwd) !== hookCwd))) {
        const command = rebind(row.command, hookCwd);
        if (command !== row.command) {
          if (row.source === 'project') throw unavailableScheduleBinding();
          updateHook?.run(command, row.rowid);
        }
      }
      if (!row.script) continue;
      let config: { command?: unknown } | null;
      try {
        config = JSON.parse(row.script);
      } catch {
        continue;
      }
      if (typeof config?.command !== 'string') continue;
      const command = rebind(config.command, row.scriptCwd, true);
      if (command !== config.command) {
        if (row.source === 'project') throw unavailableScheduleBinding();
        updateScript?.run(JSON.stringify({ ...config, command }), row.rowid);
      }
    }
  })();
}

export async function pruneGuestAdoptionSnapshot(
  dbFile: string,
  selection: GuestAdoptionDbSelection,
  onProgress?: GuestAdoptionPruneProgress,
  workspaces: readonly GuestAdoptionWorkspace[] = [],
  guestPartnerRoot?: string,
): Promise<void> {
  const db = createBetterSqliteDatabase(dbFile, { fileMustExist: true });
  try {
    if (db.pragma('journal_mode = DELETE', { simple: true }) !== 'delete') {
      throw new Error('guest adoption snapshot could not leave WAL mode');
    }
    db.pragma('journal_mode = MEMORY');
    db.pragma('synchronous = OFF');
    db.pragma('foreign_keys = ON');
    const progress = new PruneProgress(estimatePruneRows(db, selection), onProgress);
    for (const table of GUEST_ADOPTION_NEVER_ADOPTED_TABLES) {
      if (hasTable(db, table)) await deleteInBatches(db, table, null, progress);
    }
    const lanes = groupChatLanes(db);
    if (lanes) await removeSessions(db, lanes, progress);
    const schedules = prunedSchedules(db, selection);
    if (schedules) await deleteInBatches(db, 'schedules', schedules.where, progress);
    if (!selection.projects) {
      for (const table of PROJECT_TABLES) {
        if (hasTable(db, table)) await deleteInBatches(db, table, null, progress);
      }
    }
    if (!selection.customProviders && hasTable(db, 'custom_providers')) {
      await deleteInBatches(db, 'custom_providers', null, progress);
    }
    if (!selection.partners && hasTable(db, 'bot_profiles')) {
      await deleteInBatches(db, 'bot_profiles', null, progress);
    }
    const sessions = prunedSessions(db, selection);
    if (sessions) await removeSessions(db, sessions, progress);
    await removeUnofferedMedia(db, selection, progress);
    if (selection.schedules || selection.partners) rewriteWorkspaceScheduleBindings(db, workspaces, guestPartnerRoot);
    if (workspaces.length) {
      assertNoUnmigratedCheckoutBindings(db, workspaces);
      rewriteWorkspacePaths(db, workspaces);
    }
    db.pragma('journal_mode = DELETE');
    onProgress?.(1);
  } finally {
    db.close();
  }
}

import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { chatAttachmentOwnerCacheRoot } from '../../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { groupAttachmentLinks, pendingGroupAttachments } from '../../../../desktop/src/main/maker-ipc/botGroupAttachmentUseCore.js';
import { activeGroupOutboxLinks } from '../../../../desktop/src/main/maker-ipc/botGroupOutboxCore.js';
import { parseAttachments } from '../../../../desktop/src/main/maker-ipc/botGroupChatService.js';
import { createImageCacheStore } from '../../../../desktop/src/main/imageCacheStore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { createLogger, type Logger } from '../../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { readBoundedFileNoFollowSyncWithStat } from '../../../../desktop/src/main/utils/readBoundedFile.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { ownerDatabasePath } from '../../profile-path.mjs';
import { isHostLeaseDatabaseName, knownHostLeaseFileState } from '../../runtime-lock.js';
import { getHostProtectedDraftMediaUrlsSync } from '../composer-drafts.js';
import type { MediaDocument, MediaDraftPorts } from './mediaDraftProtector.js';
import { createMediaProtectionInventory } from './mediaProtectionInventory.js';
import { readMediaRoster } from './mediaRosterCore.js';
import type { Wave4Scope } from './runtimeOwners.js';

type Request = HostIpcHandlerContext;
type Ports = Pick<MediaDraftPorts, 'profile' | 'admission' | 'authority'> & {
  capture(ctx: Request): Wave4Scope;
  log?: Pick<Logger, 'warn'>;
  now?: () => number;
  pin?: typeof pinDirectory;
};
type RecordOfFile = { file: string; identity: string };
type Check = () => void;
type InspectFailureStage = 'stat_cache_root' | 'pin_cache_root' | 'stat_session_dir' | 'pin_session_dir' | 'read_session_dir';
type RecordInspectFailure = (stage: InspectFailureStage, error: unknown) => void;

const legacy = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})-\d+\.(png|jpg|jpeg|webp|gif)$/;
const uuidToken = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const anyUuid = /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi;
const escapedUnicode = /\\u[0-9a-f]{4}/i;
const encodedAscii = /%[0-7][0-9a-f]/i;
const maxEntryBytes = 8 * 1024 * 1024;
const messageScanChunkSize = 512;
const messageScanChunkBytes = 2 * 1024 * 1024;
const maxMessageScanAttempts = 3;
const inspectOperation = 'attachment_cleanup.inspect_session_cache';
const inspectDiagnosticIntervalMs = 60_000;
const inspectDiagnosticMaxKeys = 64;
const controlledInspectCodes = new Set([
  'EACCES', 'EPERM', 'EMFILE', 'ENFILE', 'ENOTDIR', 'ELOOP', 'EIO', 'EBADF',
  'ENAMETOOLONG', 'EROFS', 'EBUSY', 'EXDEV', 'ESTALE', 'PRECONDITION_FAILED',
]);
const suffix = '.xdt-meta.json';
const safeSession = /^[a-zA-Z0-9_-]{1,256}$/;
const incomplete = 'attachment-inventory:incomplete';
type ReferenceTargets = { ids: ReadonlySet<string>; session: string | null };
type HistoryScanSnapshot = {
  connection: Database.Database;
  stamp: string;
  protectedIds: Set<string>;
  protectedSession: boolean;
};
export const cleanupChannels = ['chat-attachment:cleanup', 'image-cache:cleanup-files', 'image-cache:cleanup-session'] as const;

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Attachment references unavailable');
}

function identity(stat: fs.BigIntStats) {
  if (!stat.ino || !stat.isFile() || stat.nlink !== 1n) unavailable();
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.size].join('/');
}

function databaseIdentity(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) unavailable();
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

function verifySingleOwner(profile: string, database: string) {
  const names = new Set(fs.readdirSync(profile));
  if (names.has('profiles') || !names.has(path.basename(database))) unavailable();
  for (const name of names) {
    const base = name.replace(/-(?:wal|shm|journal)$/, '');
    if (!/^(?:cindy|xdt)-.+\.db$/i.test(base) || base === path.basename(database)) continue;
    if (!names.has(base) || !isHostLeaseDatabaseName(base)) unavailable();
    const file = path.join(profile, base);
    if (!knownHostLeaseFileState(file, fs.lstatSync(file, { bigint: true }))) unavailable();
  }
}

function databaseStamp(db: Database.Database) {
  const dataVersion = db.pragma('data_version', { simple: true });
  const schemaVersion = db.pragma('schema_version', { simple: true });
  const changes = db.prepare('SELECT total_changes()').pluck().get();
  return [dataVersion, schemaVersion, changes].join('/');
}

function unescapeSlashes(text: string) {
  let slash = text.indexOf('\\/');
  if (slash === -1) return text;
  let out = '';
  let cursor = 0;
  while (slash !== -1) {
    let start = slash;
    while (start > cursor && text.charCodeAt(start - 1) === 92) start--;
    out += text.slice(cursor, start) + '/';
    cursor = slash + 2;
    slash = text.indexOf('\\/', cursor);
  }
  return out + text.slice(cursor);
}

function createReferenceMatcher(targets: ReferenceTargets) {
  const targetIds = new Set<string>();
  for (const id of targets.ids) {
    const normalized = id.toLowerCase();
    if (uuidToken.test(normalized)) targetIds.add(normalized);
  }
  const targetSession = targets.session ? targets.session.toLowerCase() : null;
  if (targetSession !== null && !safeSession.test(targetSession)) unavailable();
  const sessionPattern = targetSession !== null ? new RegExp('xdt-image://' + targetSession + '/', 'i') : null;
  const idPattern = targetIds.size === 0 ? null
    : targetIds.size <= 512 ? new RegExp([...targetIds].join('|'), 'gi') : anyUuid;
  const protectedIds = new Set<string>();
  let protectedSession = false;

  function scan(value: unknown) {
    if (typeof value !== 'string') unavailable();
    if (value.length > maxEntryBytes / 3 && Buffer.byteLength(value) > maxEntryBytes) unavailable();
    const needSession = sessionPattern !== null && !protectedSession;
    const needIds = idPattern !== null && protectedIds.size < targetIds.size;
    if (!needSession && !needIds) return;
    let text = value;
    if (escapedUnicode.test(text)) {
      text = text.replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
    }
    if (text.includes('\\/')) {
      text = unescapeSlashes(text);
    }
    if (encodedAscii.test(text)) {
      text = text.replace(/(?:%[0-7][0-9a-f])+/gi, part => decodeURIComponent(part));
    }
    if (needSession && sessionPattern.test(text)) protectedSession = true;
    if (needIds) {
      for (const token of text.match(idPattern) ?? []) {
        const id = token.toLowerCase();
        if (targetIds.has(id)) protectedIds.add(id);
      }
    }
  }

  return {
    protectedIds,
    isSessionProtected: () => protectedSession,
    merge(snapshot: HistoryScanSnapshot) {
      if (snapshot.protectedSession) protectedSession = true;
      for (const id of snapshot.protectedIds) {
        if (targetIds.has(id)) protectedIds.add(id);
      }
    },
    scan,
    result() {
      return {
        file: (file: string) => {
          const id = path.basename(file).slice(0, 36).toLowerCase();
          if (!targetIds.has(id)) unavailable();
          return protectedIds.has(id);
        },
        session: (id: string) => {
          if (targetSession !== id.toLowerCase()) unavailable();
          return protectedSession;
        },
      };
    },
  };
}

async function scanHistorySnapshot(
  withMemberDatabase: <T>(fn: (db: Database.Database) => T) => T,
  file: string,
  targets: ReferenceTargets,
  check: Check,
): Promise<HistoryScanSnapshot | null> {
  const matcher = createReferenceMatcher(targets);
  let connection: Database.Database | null = null;
  let startStamp = '';

  async function scanTable<Row extends { rowid: bigint }>(
    firstSql: string,
    nextSql: string,
    visit: (row: Row) => number,
  ): Promise<boolean> {
    let lastRowId: bigint | null = null;
    while (true) {
      check();
      const state = withMemberDatabase(db => {
        if (!db.open || fs.realpathSync.native(db.name) !== file || db.inTransaction) unavailable();
        const stamp = databaseStamp(db);
        if (connection === null) {
          connection = db;
          startStamp = stamp;
        } else if (db !== connection) {
          unavailable();
        } else if (stamp !== startStamp) {
          return 'changed' as const;
        }
        const stmt = db.prepare(lastRowId === null ? firstSql : nextSql).safeIntegers(true);
        const iter = (lastRowId === null ? stmt.iterate() : stmt.iterate(lastRowId)) as IterableIterator<Row>;
        let rows = 0;
        let bytes = 0;
        let yielded = false;
        try {
          for (const row of iter) {
            bytes += visit(row);
            lastRowId = row.rowid;
            if (++rows >= messageScanChunkSize || bytes >= messageScanChunkBytes) {
              yielded = true;
              break;
            }
          }
        } finally {
          iter.return?.();
        }
        if (databaseStamp(db) !== startStamp) return 'changed' as const;
        return yielded ? ('more' as const) : ('done' as const);
      });
      if (state === 'changed') return false;
      if (state === 'done') return true;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  const groupEmpty = "typeof(attachments_json) = 'text' AND attachments_json = '[]' AND typeof(files_json) = 'text' AND files_json = '[]'";
  const groupSelect =
    'SELECT rowid, CASE WHEN ' + groupEmpty + ' THEN 0 ELSE 1 END AS has_media, ' +
    'CASE WHEN ' + groupEmpty + ' THEN NULL ' +
    "WHEN typeof(attachments_json) = 'text' AND length(CAST(attachments_json AS BLOB)) <= 8388608 THEN attachments_json END AS items, " +
    'CASE WHEN ' + groupEmpty + ' THEN NULL ' +
    "WHEN typeof(files_json) = 'text' AND length(CAST(files_json AS BLOB)) <= 8388608 THEN files_json END AS files " +
    'FROM bot_group_messages';
  const groupMessagesOk = await scanTable<{
    rowid: bigint;
    has_media: bigint;
    items: string | null;
    files: string | null;
  }>(
    groupSelect + ' ORDER BY rowid',
    groupSelect + ' WHERE rowid > ? ORDER BY rowid',
    row => {
      if (row.has_media === 0n) return 0;
      if (typeof row.items !== 'string' || typeof row.files !== 'string') unavailable();
      const values = JSON.parse(row.items);
      const paths = JSON.parse(row.files);
      if (!Array.isArray(values) || parseAttachments(row.items).length !== values.length ||
          !Array.isArray(paths) || paths.some(item => typeof item !== 'string')) unavailable();
      for (const link of groupAttachmentLinks(values)) matcher.scan(link);
      for (const item of paths) matcher.scan(item);
      return Buffer.byteLength(row.items) + Buffer.byteLength(row.files);
    },
  );
  if (!groupMessagesOk) return null;

  const messageSelect =
    "SELECT rowid, CASE WHEN typeof(content) = 'text' AND length(CAST(content AS BLOB)) + " +
    'coalesce(length(CAST(agent_meta AS BLOB)), 0) <= 8388608 THEN content END AS content, ' +
    'typeof(agent_meta) AS meta_type, ' +
    "CASE WHEN typeof(agent_meta) = 'text' AND length(CAST(agent_meta AS BLOB)) <= 8388608 THEN agent_meta END AS agent_meta " +
    'FROM messages';
  const messagesOk = await scanTable<{
    rowid: bigint;
    content: string | null;
    meta_type: string;
    agent_meta: string | null;
  }>(
    messageSelect + ' ORDER BY rowid',
    messageSelect + ' WHERE rowid > ? ORDER BY rowid',
    row => {
      matcher.scan(row.content);
      if (row.meta_type !== 'null') matcher.scan(row.agent_meta);
      return (row.content ? Buffer.byteLength(row.content) : 0) + (row.agent_meta ? Buffer.byteLength(row.agent_meta) : 0);
    },
  );
  if (!messagesOk) return null;
  if (!connection) unavailable();

  return {
    connection,
    stamp: startStamp,
    protectedIds: matcher.protectedIds,
    protectedSession: matcher.isSessionProtected(),
  };
}

function references(
  db: Database.Database,
  links: readonly string[],
  ownerRoot: string,
  ownerId: string,
  targets: ReferenceTargets,
  historySnapshot: HistoryScanSnapshot,
) {
  if (db !== historySnapshot.connection || databaseStamp(db) !== historySnapshot.stamp) unavailable();
  const matcher = createReferenceMatcher(targets);
  matcher.merge(historySnapshot);
  let lockedRemaining = maxEntryBytes;
  let lockedRows = 0;
  function chargeLocked(value: unknown): string {
    if (typeof value !== 'string') unavailable();
    lockedRemaining -= Buffer.byteLength(value);
    if (lockedRemaining < 0 || ++lockedRows > 8192) unavailable();
    return value;
  }

  for (const item of links) {
    if (item === incomplete) unavailable();
    matcher.scan(chargeLocked(item));
  }
  for (const link of pendingGroupAttachments(ownerRoot, ownerId)) matcher.scan(chargeLocked(link));
  for (const link of activeGroupOutboxLinks(path.join(ownerRoot, 'bot-group-outbox'))) matcher.scan(chargeLocked(link));
  const plans = db.prepare(
    "SELECT CASE WHEN typeof(attachments_json) = 'text' AND length(CAST(attachments_json AS BLOB)) <= 8388608 THEN attachments_json END AS items " +
    "FROM bot_group_plans WHERE attachments_json <> '[]' OR attachments_json IS NULL",
  );
  for (const { items } of plans.iterate() as Iterable<{ items: string }>) {
    const raw = chargeLocked(items);
    const values = JSON.parse(raw);
    if (!Array.isArray(values) || parseAttachments(raw).length !== values.length) unavailable();
    for (const link of groupAttachmentLinks(values)) matcher.scan(chargeLocked(link));
  }
  const queued = db.prepare(
    "SELECT CASE WHEN typeof(payload) = 'text' AND length(CAST(payload AS BLOB)) <= 8388608 THEN payload END FROM agent_input_queue_snapshots",
  ).pluck();
  for (const payload of queued.iterate()) {
    const raw = chargeLocked(payload);
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items) || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) unavailable();
    matcher.scan(raw);
  }
  return matcher.result();
}

function cacheEntries(directory: string, session: string, selected: ReadonlySet<string> | null,
  referenced: (file: string) => boolean) {
  const names = new Set(fs.readdirSync(directory));
  if (names.size > 512) unavailable();
  const result: RecordOfFile[] = [];
  for (const name of selected ?? names) {
    if (!selected && name.endsWith(suffix) && names.has(name.slice(0, -suffix.length))) continue;
    if (!legacy.test(name)) unavailable();
    if (referenced(name)) {
      if (selected) continue;
      return null;
    }
    const file = path.join(directory, name);
    if (!names.has(name) && selected) continue;
    const body = fs.lstatSync(file, { bigint: true });
    const meta = readBoundedFileNoFollowSyncWithStat(file + suffix, 4096);
    if (!meta || names.has(name + '.contents')) unavailable();
    const value = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(meta.bytes));
    if (value?.version !== 1 || value.filename !== name || value.sessionId !== session ||
        !Number.isFinite(value.createdAt) || !Number.isFinite(value.updatedAt)) unavailable();
    if (value.lifecycle !== 'draft') {
      if (selected && value.lifecycle === 'committed') continue;
      return null;
    }
    result.push({ file, identity: identity(body) }, { file: file + suffix, identity: identity(meta.stat) });
  }
  return result;
}

function discard(records: readonly RecordOfFile[], check: Check) {
  for (const item of records) {
    check();
    if (identity(fs.lstatSync(item.file, { bigint: true })) !== item.identity) unavailable();
    fs.unlinkSync(item.file);
  }
}

function inspectDiagnosticCode(error: unknown): string | null {
  const raw = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : null;
  if (raw === 'ENOENT') return null;
  return raw && controlledInspectCodes.has(raw) ? raw : 'UNKNOWN_ERROR';
}

function createInspectFailureLogger(warn: (message: string) => void, now: () => number): RecordInspectFailure {
  const state = new Map<string, { lastLoggedAt: number; suppressed: number }>();
  return (stage, error) => {
    const diagnosticCode = inspectDiagnosticCode(error);
    if (!diagnosticCode) return;
    const key = `${stage}:${diagnosticCode}`;
    const currentTime = now();
    const entry = state.get(key);
    if (entry && currentTime - entry.lastLoggedAt < inspectDiagnosticIntervalMs) {
      entry.suppressed++;
      return;
    }
    const suppressed = entry?.suppressed ?? 0;
    if (entry) {
      state.delete(key);
    } else if (state.size >= inspectDiagnosticMaxKeys) {
      state.delete(state.keys().next().value!);
    }
    state.set(key, { lastLoggedAt: currentTime, suppressed: 0 });
    warn(
      suppressed > 0
        ? `${inspectOperation} stage=${stage} code=${diagnosticCode} suppressed=${suppressed}`
        : `${inspectOperation} stage=${stage} code=${diagnosticCode}`,
    );
  };
}

function inspectSessionCache(
  profile: string,
  store: ReturnType<typeof createImageCacheStore>,
  session: string,
  recordInspectFailure: RecordInspectFailure,
  pinDir: typeof pinDirectory,
) {
  const ids = new Set<string>();
  const cacheRoot = store.getCacheRoot();
  try {
    if (!fs.lstatSync(cacheRoot, { bigint: true, throwIfNoEntry: false })) {
      return { present: false, ids };
    }
  } catch (error) {
    recordInspectFailure('stat_cache_root', error);
    return { present: true, ids };
  }
  let parent: ReturnType<typeof pinDirectory>;
  try {
    parent = pinDir(profile, cacheRoot, { allowChildChanges: true });
  } catch (error) {
    recordInspectFailure('pin_cache_root', error);
    return { present: true, ids };
  }
  let stage: InspectFailureStage = 'stat_session_dir';
  try {
    const entry = path.join(parent.path, session);
    const stat = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { present: false, ids };
    if (!stat.ino || !stat.isDirectory()) return { present: true, ids };
    stage = 'pin_session_dir';
    const pin = pinDir(profile, store.getSessionDir(session));
    try {
      stage = 'read_session_dir';
      const names = fs.readdirSync(pin.path);
      if (names.length > 512) return { present: true, ids };
      for (const name of names) {
        if (legacy.test(name)) ids.add(name.slice(0, 36).toLowerCase());
      }
    } finally { pin.close(); }
  } catch (error) {
    recordInspectFailure(stage, error);
    return { present: true, ids };
  } finally {
    parent.close();
  }
  return { present: true, ids };
}

function prepareImageCleanup(
  profile: string,
  db: Database.Database,
  value: unknown,
  sessionOnly: boolean,
  recordInspectFailure: RecordInspectFailure,
  pinDir: typeof pinDirectory,
) {
  const store = createImageCacheStore(() => profile);
  const sessions = new Map<string, Set<string>>();
  const ids = new Set<string>();
  let targetSession: string | null = null;
  if (sessionOnly) {
    if (typeof value !== 'string') unavailable();
    sessions.set(value, new Set());
    targetSession = value;
  } else {
    if (!Array.isArray(value)) unavailable();
    for (const url of value) {
      const parsed = store.parseSessionImageUrl(url);
      if (!parsed || !legacy.test(parsed.filename) || url !== 'xdt-image://' + parsed.sessionId + '/' + parsed.filename) continue;
      const names = sessions.get(parsed.sessionId) ?? new Set();
      names.add(parsed.filename);
      sessions.set(parsed.sessionId, names);
      ids.add(parsed.filename.slice(0, 36).toLowerCase());
    }
  }
  const owns = db.prepare('SELECT 1 FROM sessions WHERE id = ?');
  for (const session of sessions.keys()) {
    if (!safeSession.test(session) || !owns.get(session) || store.isReservedImageUrl('xdt-image://' + session + '/x.png')) unavailable();
  }
  if (sessionOnly && targetSession !== null) {
    const inspected = inspectSessionCache(profile, store, targetSession, recordInspectFailure, pinDir);
    if (!inspected.present) {
      return { store, sessions: new Map<string, Set<string>>(), targets: { ids, session: null } satisfies ReferenceTargets };
    }
    for (const id of inspected.ids) ids.add(id);
  }
  return { store, sessions, targets: { ids, session: targetSession } satisfies ReferenceTargets };
}

function cleanupImages(
  profile: string,
  store: ReturnType<typeof createImageCacheStore>,
  sessions: ReadonlyMap<string, ReadonlySet<string>>,
  sessionOnly: boolean,
  referenced: ReturnType<typeof references>,
  check: Check,
  pinDir: typeof pinDirectory,
) {
  for (const [session, files] of sessions) {
    if (sessionOnly && referenced.session(session)) continue;
    const dir = store.getSessionDir(session);
    const parent = pinDir(profile, store.getCacheRoot(), { allowChildChanges: true });
    try {
      const entry = path.join(parent.path, session);
      const stat = fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.ino || !stat.isDirectory() || !fs.readdirSync(parent.path).includes(session)) unavailable();
      const verify = () => {
        check();
        const live = fs.lstatSync(entry, { bigint: true });
        if (stat.ino !== live.ino || stat.dev !== live.dev || stat.birthtimeNs !== live.birthtimeNs) unavailable();
      };
      const pin = pinDir(profile, dir);
      try {
        if (pin.stat.ino !== stat.ino || pin.stat.dev !== stat.dev) unavailable();
        const records = cacheEntries(pin.path, session, sessionOnly ? null : files, referenced.file);
        if (!records) continue;
        discard(records, verify);
      } finally { pin.close(); }
      if (sessionOnly) {
        verify();
        fs.rmdirSync(entry);
      }
    } finally { parent.close(); }
  }
}

function inventoryFor(
  ports: Ports,
  first: Wave4Scope,
  roster: ReturnType<typeof readMediaRoster>,
  unwrapRequest: (ctx: Request) => Request,
) {
  const docs = new WeakMap<object, MediaDocument>();
  const current = (scope: Wave4Scope, request: Request) => {
    const life = getHostDocumentLifetime(request);
    if (readMediaRoster(life) !== roster) unavailable();
    docs.set(life, scope.document);
    return scope.document;
  };
  const inventory = createMediaProtectionInventory({
    ...ports, captureDocument: ctx => {
      const original = unwrapRequest(ctx);
      return current(ports.capture(original), original);
    },
    activeDocuments() {
      const { revision, entries } = roster();
      const documents = entries.map(entry => docs.get(entry.signal) ?? {
        documentId: entry.document, generation: 0, identity: entry, signal: entry.signal, owner: entry.owner,
        assertCurrent: () => entry.signal.throwIfAborted(),
      });
      return { revision, documents };
    },
  });
  return { inventory, current, roster, client: getCurrentDbClientSnapshot(), lease: ports.admission(),
    hold: ports.authority.profileHoldGeneration(), owner: first.registration.owner };
}

export function createAttachmentCleanup(ports: Ports) {
  const profile = ports.profile;
  const log = ports.log ?? createLogger('host:attachment-cleanup');
  const pinDir = ports.pin ?? pinDirectory;
  const recordInspectFailure = createInspectFailureLogger(message => log.warn(message), ports.now ?? Date.now);
  const staged = new WeakMap<object, Map<string, string>>();
  const wrappedRequests = new WeakMap<Request, Request>();
  const unwrapRequest = (ctx: Request) => wrappedRequests.get(ctx) ?? ctx;
  let shared: ReturnType<typeof inventoryFor> | undefined;
  let historyScanQueue = Promise.resolve();
  async function runSerializedHistoryScan<T>(work: () => Promise<T>): Promise<T> {
    const previous = historyScanQueue;
    let release!: () => void;
    historyScanQueue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await work();
    } finally {
      release();
    }
  }
  function capture(scope: Wave4Scope, request: Request) {
    const roster = readMediaRoster(getHostDocumentLifetime(request));
    if (!shared || shared.roster !== roster ||
        shared.client !== getCurrentDbClientSnapshot() || shared.lease !== ports.admission() ||
        shared.hold !== ports.authority.profileHoldGeneration() ||
        shared.owner.ownerGeneration !== scope.registration.owner.ownerGeneration) {
      shared = inventoryFor(ports, scope, roster, unwrapRequest);
    }
    return shared;
  }

  async function cleanup(channel: typeof cleanupChannels[number], value: unknown, request: Request) {
    const scope = ports.capture(request);
    scope.assertBeforeCommit();
    request.registerReplyCheck?.(() => {
      try { scope.assertCurrent(); return true; } catch { return false; }
    });
    if (channel === 'image-cache:cleanup-files' && Array.isArray(value) &&
        value.every(url => typeof url === 'string' && url.startsWith('cindy-media://'))) return;
    const { inventory, client } = capture(scope, request);
    if (!client || !client.client.withMemberDatabase) unavailable();
    const file = ownerDatabasePath(profile, client.userId);
    const original = databaseIdentity(file);
    const checkDatabase = () => {
      scope.assertBeforeCommit();
      if (client !== getCurrentDbClientSnapshot() || databaseIdentity(file) !== original) unavailable();
      verifySingleOwner(profile, file);
    };
    let activeReplyChecks: Array<() => boolean> = [];
    request.registerReplyCheck?.(() => activeReplyChecks.every(fn => fn()));
    for (let attempt = 0; attempt < maxMessageScanAttempts; attempt++) {
      checkDatabase();
      const sessionOnly = channel === 'image-cache:cleanup-session';
      const prepared = channel !== 'chat-attachment:cleanup'
        ? client.client.withMemberDatabase(db => {
          if (!db.open || fs.realpathSync.native(db.name) !== file || db.inTransaction) unavailable();
          return prepareImageCleanup(profile, db, value, sessionOnly, recordInspectFailure, pinDir);
        })
        : null;
      const receipts = channel === 'chat-attachment:cleanup' ? staged.get(scope.registration) : undefined;
      const candidates = channel === 'chat-attachment:cleanup' && receipts && Array.isArray(value)
        ? [...new Set(value)].filter((item): item is string => typeof item === 'string' && receipts.has(item))
        : [];
      const targets: ReferenceTargets = prepared
        ? prepared.targets
        : { ids: new Set(candidates.map(item => path.basename(item).slice(0, 36).toLowerCase())), session: null };
      const hasTargets = targets.ids.size > 0 || targets.session !== null;
      const historySnapshot = hasTargets
        ? await runSerializedHistoryScan(() => scanHistorySnapshot(client.client.withMemberDatabase!, file, targets, checkDatabase))
        : null;
      if (hasTargets && !historySnapshot) continue;
      let stale = false;
      const attemptReplyChecks: Array<() => boolean> = [];
      const attemptRequest: Request = request.registerReplyCheck
        ? {
          ...request,
          registerReplyCheck: fn => {
            attemptReplyChecks.push(fn);
          },
        }
        : request;
      if (attemptRequest !== request) wrappedRequests.set(attemptRequest, request);
      await inventory.withSnapshot(attemptRequest, async snapshot => {
        if (!snapshot.complete) unavailable();
        const check = () => {
          checkDatabase();
          snapshot.assertCurrent();
        };
        check();
        const links = [...snapshot.urls, ...snapshot.stagedPaths, ...snapshot.groupLinks,
          ...getHostProtectedDraftMediaUrlsSync(client.userId)];
        if (!hasTargets) {
          for (const item of links) if (typeof item !== 'string' || item === incomplete) unavailable();
          return;
        }
        client.client.withMemberDatabase!(db => {
          if (!db.open || fs.realpathSync.native(db.name) !== file || db.inTransaction) unavailable();
          db.transaction(() => {
            check();
            if (db !== historySnapshot!.connection) unavailable();
            if (databaseStamp(db) !== historySnapshot!.stamp) {
              stale = true;
              return;
            }
            const ownerRoot = ownerScopedPath(profile, client.userId);
            const referenced = references(db, links, ownerRoot, client.userId, targets, historySnapshot!);
            if (prepared) {
              const owns = db.prepare('SELECT 1 FROM sessions WHERE id = ?');
              for (const session of prepared.sessions.keys()) {
                if (!owns.get(session)) unavailable();
              }
              cleanupImages(profile, prepared.store, prepared.sessions, sessionOnly, referenced, check, pinDir);
              return;
            }
            if (candidates.length === 0) return;
            const directory = chatAttachmentOwnerCacheRoot(profile, client.userId);
            for (const candidate of candidates) {
              const expectedIdentity = receipts!.get(candidate);
              if (!expectedIdentity || referenced.file(candidate)) continue;
              if (path.dirname(candidate) !== directory) unavailable();
              const pin = pinDir(profile, directory);
              try {
                const target = path.join(pin.path, path.basename(candidate));
                discard([{ file: target, identity: expectedIdentity }], check);
                receipts!.delete(candidate);
              } finally { pin.close(); }
            }
          }).immediate();
        });
      });
      if (!stale) {
        activeReplyChecks = attemptReplyChecks;
        scope.assertCurrent();
        return;
      }
    }
    unavailable();
  }

  return {
    cleanup,
    report(scope: Wave4Scope, request: Request, value: unknown) {
      const { inventory, current } = capture(scope, request);
      inventory.reportDraftUrls(current(scope, request), value);
    },
    captureOutbox(request: Request, root: string, owner: Parameters<ReturnType<typeof createMediaProtectionInventory>['captureOutbox']>[1]) {
      const scope = ports.capture(request);
      const { inventory, current } = capture(scope, request);
      current(scope, request);
      return inventory.captureOutbox(root, owner);
    },
    published(scope: Wave4Scope, file: string, stat: fs.BigIntStats) {
      const receipts = staged.get(scope.registration) ?? new Map<string, string>();
      if (receipts.size >= 1024) receipts.delete(receipts.keys().next().value!);
      receipts.set(file, identity(stat));
      staged.set(scope.registration, receipts);
    },
  };
}

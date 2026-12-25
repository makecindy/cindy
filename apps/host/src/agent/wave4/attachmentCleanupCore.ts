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
};
type RecordOfFile = { file: string; identity: string };
type Check = () => void;

const legacy = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})-\d+\.(png|jpg|jpeg|webp|gif)$/;
const suffix = '.xdt-meta.json';
const safeSession = /^[a-zA-Z0-9_-]{1,256}$/;
const incomplete = 'attachment-inventory:incomplete';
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

function references(db: Database.Database, links: readonly string[], ownerRoot: string, ownerId: string) {
  const protectedSessions = new Set<string>();
  const protectedIds = new Set<string>();
  let remaining = 8 * 1024 * 1024;
  let rows = 0;
  function collect(value: unknown) {
    if (typeof value !== 'string' || value === incomplete) unavailable();
    remaining -= Buffer.byteLength(value);
    if (remaining < 0 || ++rows > 8192) unavailable();
    let text = value;
    text = text.replace(/\\u([0-9a-f]{4})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))).replace(/\\\//g, '/');
    if (text.includes('%')) {
      text = text.replace(/(?:%[0-9a-fA-F]{2})+/g, part => decodeURIComponent(part));
    }
    for (const match of text.matchAll(/xdt-image:\/\/([a-z0-9_-]+)\//gi)) protectedSessions.add(match[1].toLowerCase());
    for (const token of text.match(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gi) ?? []) {
      protectedIds.add(token.toLowerCase());
    }
  }
  for (const item of links) collect(item);
  for (const link of pendingGroupAttachments(ownerRoot, ownerId)) collect(link);
  for (const link of activeGroupOutboxLinks(path.join(ownerRoot, 'bot-group-outbox'))) collect(link);
  const groups = db.prepare(`
    SELECT CASE WHEN length(CAST(attachments_json AS BLOB)) <= 8388608 THEN attachments_json END AS items,
           CASE WHEN length(CAST(files_json AS BLOB)) <= 8388608 THEN files_json END AS files
    FROM bot_group_messages WHERE attachments_json <> '[]' OR files_json <> '[]'
      OR attachments_json IS NULL OR files_json IS NULL
    UNION ALL
    SELECT CASE WHEN length(CAST(attachments_json AS BLOB)) <= 8388608 THEN attachments_json END, '[]'
    FROM bot_group_plans WHERE attachments_json <> '[]' OR attachments_json IS NULL`);
  for (const { items, files } of groups.iterate() as Iterable<{ items: string; files: string }>) {
    if (typeof items !== 'string' || typeof files !== 'string') unavailable();
    remaining -= Buffer.byteLength(items) + Buffer.byteLength(files);
    if (remaining < 0 || ++rows > 8192) unavailable();
    const values = JSON.parse(items);
    const paths = JSON.parse(files);
    if (!Array.isArray(values) || parseAttachments(items).length !== values.length ||
        !Array.isArray(paths) || paths.some(item => typeof item !== 'string')) unavailable();
    for (const link of groupAttachmentLinks(values)) collect(link);
    for (const file of paths) collect(file);
  }
  const queued = db.prepare('SELECT CASE WHEN length(CAST(payload AS BLOB)) <= 8388608 THEN payload END FROM agent_input_queue_snapshots').pluck();
  for (const payload of queued.iterate()) {
    collect(payload);
    const items: unknown = JSON.parse(String(payload));
    if (!Array.isArray(items) || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) unavailable();
  }
  const messages = db.prepare('SELECT CASE WHEN length(CAST(content AS BLOB)) + ' +
    'coalesce(length(CAST(agent_meta AS BLOB)), 0) <= 8388608 THEN content END AS content, ' +
    'CASE WHEN length(CAST(agent_meta AS BLOB)) <= 8388608 THEN agent_meta END AS agent_meta FROM messages');
  for (const { content, agent_meta } of messages.iterate() as Iterable<{ content: string; agent_meta: string | null }>) {
    collect(content);
    if (agent_meta !== null) collect(agent_meta);
  }
  return {
    file: (file: string) => protectedIds.has(path.basename(file).slice(0, 36).toLowerCase()),
    session: (id: string) => protectedSessions.has(id.toLowerCase()),
  };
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

function cleanupImages(profile: string, db: Database.Database, value: unknown, sessionOnly: boolean,
  referenced: ReturnType<typeof references>, check: Check) {
  const store = createImageCacheStore(() => profile);
  const sessions = new Map<string, Set<string>>();
  if (sessionOnly) {
    if (typeof value !== 'string') unavailable();
    sessions.set(value, new Set());
  } else {
    if (!Array.isArray(value)) unavailable();
    for (const url of value) {
      const parsed = store.parseSessionImageUrl(url);
      if (!parsed || !legacy.test(parsed.filename) || url !== 'xdt-image://' + parsed.sessionId + '/' + parsed.filename) continue;
      const names = sessions.get(parsed.sessionId) ?? new Set();
      names.add(parsed.filename);
      sessions.set(parsed.sessionId, names);
    }
  }
  const owns = db.prepare('SELECT 1 FROM sessions WHERE id = ?');
  for (const [session, files] of sessions) {
    if (!safeSession.test(session) || !owns.get(session) || store.isReservedImageUrl('xdt-image://' + session + '/x.png')) unavailable();
    if (sessionOnly && referenced.session(session)) continue;
    const dir = store.getSessionDir(session);
    const parent = pinDirectory(profile, store.getCacheRoot(), { allowChildChanges: true });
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
      const pin = pinDirectory(profile, dir);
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

function inventoryFor(ports: Ports, first: Wave4Scope, roster: ReturnType<typeof readMediaRoster>) {
  const docs = new WeakMap<object, MediaDocument>();
  const current = (scope: Wave4Scope, request: Request) => {
    const life = getHostDocumentLifetime(request);
    if (readMediaRoster(life) !== roster) unavailable();
    docs.set(life, scope.document);
    return scope.document;
  };
  const inventory = createMediaProtectionInventory({
    ...ports, captureDocument: ctx => current(ports.capture(ctx), ctx),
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
  const staged = new WeakMap<object, Map<string, string>>();
  let shared: ReturnType<typeof inventoryFor> | undefined;
  function capture(scope: Wave4Scope, request: Request) {
    const roster = readMediaRoster(getHostDocumentLifetime(request));
    if (!shared || shared.roster !== roster ||
        shared.client !== getCurrentDbClientSnapshot() || shared.lease !== ports.admission() ||
        shared.hold !== ports.authority.profileHoldGeneration() ||
        shared.owner.ownerGeneration !== scope.registration.owner.ownerGeneration) {
      shared = inventoryFor(ports, scope, roster);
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
    await inventory.withSnapshot(request, async snapshot => {
      if (!snapshot.complete) unavailable();
      const check = () => {
        scope.assertBeforeCommit();
        snapshot.assertCurrent();
        if (client !== getCurrentDbClientSnapshot() || databaseIdentity(file) !== original) unavailable();
        verifySingleOwner(profile, file);
      };
      check();
      const links = [...snapshot.urls, ...snapshot.stagedPaths, ...snapshot.groupLinks,
        ...getHostProtectedDraftMediaUrlsSync(client.userId)];
      client.client.withMemberDatabase!(db => {
        if (fs.realpathSync.native(db.name) !== file || db.inTransaction) unavailable();
        db.transaction(() => {
          check();
          const referenced = references(db, links, ownerScopedPath(profile, client.userId), client.userId);
          if (channel !== 'chat-attachment:cleanup') {
            cleanupImages(profile, db, value, channel === 'image-cache:cleanup-session', referenced, check);
            return;
          }
          const receipts = staged.get(scope.registration);
          if (!receipts || !Array.isArray(value)) return;
          const directory = chatAttachmentOwnerCacheRoot(profile, client.userId);
          for (const candidate of new Set(value)) {
            if (typeof candidate !== 'string' || !receipts.has(candidate) || referenced.file(candidate)) continue;
            if (path.dirname(candidate) !== directory) unavailable();
            const pin = pinDirectory(profile, directory);
            try {
              const target = path.join(pin.path, path.basename(candidate));
              discard([{ file: target, identity: receipts.get(candidate)! }], check);
              receipts.delete(candidate);
            } finally { pin.close(); }
          }
        }).immediate();
      });
    });
    scope.assertCurrent();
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseComposerDraftRecord } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { groupAttachmentLinks } from '../../../../desktop/src/main/maker-ipc/botGroupAttachmentUseCore.js';
import { storedGroupOutboxLinks } from '../../../../desktop/src/main/maker-ipc/botGroupOutboxCore.js';
import { composerDraftMediaUrls } from '../../../../desktop/src/main/maker-host/composerDraftsCore.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { readBoundedFileNoFollowSyncWithStat } from '../../../../desktop/src/main/utils/readBoundedFile.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../provisional-session-commit.js';
import { captureSenderOutbox, type MediaDocument, type MediaDraftPorts } from './mediaDraftProtector.js';

const queue = 'desktop-remote-outbox.json';
const composer = 'composer-drafts.json';
type Source = Readonly<{ path: string; revision: string | null; kind: 'root' | 'outbox' | 'composer' | 'publication' | 'group' | 'journal' }>;
type Inputs = Pick<MediaDraftPorts, 'profile' | 'authority' | 'admission' | 'captureDocument'> & {
  activeDocuments(): { revision: number; documents: readonly MediaDocument[] };
};
type Report = { document: MediaDocument; urls: readonly string[] };
function stale(): never {
  throw new Error('[PRECONDITION_FAILED] Incomplete or changed media inventory');
}

function stamp(info: fs.BigIntStats, directory: boolean) {
  if (!info.ino || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)) stale();
  const identity = [info.dev, info.ino, info.birthtimeNs];
  return (directory ? identity : [...identity, info.ctimeNs, info.mtimeNs, info.size]).join('/');
}

function inspect(file: string, directory: boolean) {
  const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return null;
  if (directory && path.relative(file, fs.realpathSync.native(file))) stale();
  return stamp(info, directory);
}

function discover(profile: string, publication: string) {
  const sources: Source[] = [];
  function add(file: string, kind: Source['kind']) {
    const revision = inspect(file, kind === 'root');
    sources.push(Object.freeze({ path: file, kind, revision }));
    return revision;
  }
  function groupDirectory(directory: string, kind: 'group' | 'journal' | 'endpoints') {
    if (!add(directory, 'root')) return;
    const pin = pinDirectory(directory, directory, { allowChildChanges: true });
    try {
      const names = fs.readdirSync(pin.path).sort();
      if (sources.length + names.length > 2048) stale();
      for (const name of names) {
        const file = path.join(directory, name);
        if (kind === 'endpoints') {
          if (!/^[a-f0-9]{64}$/.test(name)) stale();
          groupDirectory(file, 'journal');
        } else if (!/^[a-f0-9]{64}\.json(?:\.bak)?$/.test(name) || !add(file, kind)) stale();
      }
    } finally { pin.close(); }
  }
  function visit(root: string) {
    if (!add(root, 'root')) stale();
    add(path.join(root, queue), 'outbox');
    add(path.join(root, composer), 'composer');
    groupDirectory(path.join(root, 'bot-group-outbox'), 'group');
    groupDirectory(path.join(root, 'chat-send-journal'), 'endpoints');
  }
  visit(profile);
  add(publication, 'publication');
  const temp = fs.realpathSync.native(os.tmpdir());
  for (const parent of [path.join(profile, 'owners'), path.join(temp, 'cindy-no-session')]) {
    if (!add(parent, 'root')) continue;
    const pin = pinDirectory(parent, parent, { allowChildChanges: true });
    try {
      for (const name of fs.readdirSync(pin.path).sort()) visit(path.join(parent, name));
    } finally { pin.close(); }
  }
  return Object.freeze(sources);
}

function read(source: Source, limit: number) {
  const parent = path.dirname(source.path);
  const pin = pinDirectory(parent, parent, { allowChildChanges: true });
  try {
    const result = readBoundedFileNoFollowSyncWithStat(path.join(pin.path, path.basename(source.path)), limit);
    if (!result || stamp(result.stat, false) !== source.revision) stale();
    return new TextDecoder('utf8', { fatal: true }).decode(result.bytes);
  } finally { pin.close(); }
}

function collect(sources: readonly Source[], ownerFile: string) {
  const queues = sources.filter(file => file.kind === 'outbox' && file.revision).map(file => file.path);
  const saved = captureSenderOutbox(queues);
  const urls = new Set(saved.urls);
  const stagedPaths = new Set(saved.stagedPaths);
  const groupLinks = new Set<string>();
  let remaining = 8 * 1024 * 1024;
  for (const source of sources) {
    if (!source.revision) continue;
    if (source.kind === 'publication' && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(read(source, 36))) stale();
    if (source.kind === 'group' || source.kind === 'journal') {
      const text = read(source, remaining);
      remaining -= Buffer.byteLength(text);
      const row = JSON.parse(text);
      if (source.kind === 'group') {
        for (const link of storedGroupOutboxLinks(path.basename(source.path, '.bak'), row)) groupLinks.add(link);
      } else {
        if (row?.version !== 1 || typeof row.signature !== 'string' || !row.signature) stale();
        if ('intent' in row) {
          if ('receipt' in row || !Array.isArray(row.intent?.attachments)) stale();
          for (const link of groupAttachmentLinks(row.intent.attachments)) groupLinks.add(link);
        } else if (typeof row.receipt !== 'string' || !row.receipt) stale();
      }
      continue;
    }
    if (source.kind !== 'composer') continue;
    const raw = JSON.parse(read(source, 64 * 1024 * 1024));
    for (const url of composerDraftMediaUrls(raw)) urls.add(url);
    for (const value of Object.values(raw.drafts)) {
      const draft = parseComposerDraftRecord(value) ?? stale();
      for (const [i, attachment] of draft.attachments.entries()) {
        const item = (value as { attachments: typeof draft.attachments }).attachments[i];
        if (item.stagedPath !== attachment.stagedPath || item.mediaUrl !== attachment.mediaUrl) stale();
        if (attachment.stagedPath) stagedPaths.add(attachment.stagedPath);
      }
    }
  }
  return { saved, urls, stagedPaths, groupLinks, found: saved.complete && queues.includes(ownerFile) };
}

function same(a: MediaDocument, b: MediaDocument) {
  return a.identity === b.identity && a.documentId === b.documentId && a.generation === b.generation &&
    a.signal === b.signal && matchesHostIpcOwnerStamp(a.owner, b.owner);
}

export function createMediaProtectionInventory(ports: Inputs) {
  const profile = fs.realpathSync.native(ports.profile);
  const physical = inspect(profile, true);
  const publication = createMediaPublicationLock(() => profile);
  const owner = { ...ports.authority.readOwnerStamp() };
  const lease = ports.admission() ?? stale();
  const database = getCurrentDbClientSnapshot();
  if (!physical || lease.profile !== profile || !database || database.userId !== owner.dataOwnerId) stale();
  const ownerFile = ownerScopedPath(profile, database.userId, queue);
  const reports = new Map<object, Report>();
  let revision = 0;

  function delivery() {
    assertHostTaskOwner(ports.authority, owner);
    if (getCurrentDbClientSnapshot() !== database || ports.admission() !== lease || inspect(profile, true) !== physical) stale();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  }
  function live() {
    delivery();
    const { documents, revision } = ports.activeDocuments();
    if (!Number.isSafeInteger(revision) || revision < 0) stale();
    const entries = new Map<object, MediaDocument>();
    for (const doc of documents) {
      doc.signal.throwIfAborted();
      doc.assertCurrent();
      if (!doc.identity || !doc.documentId || !Number.isSafeInteger(doc.generation) || doc.generation < 0 ||
          entries.has(doc.identity) || !matchesHostIpcOwnerStamp(owner, doc.owner)) stale();
      entries.set(doc.identity, { ...doc, owner: { ...doc.owner } });
    }
    return { entries, revision };
  }
  function reportDraftUrls(doc: MediaDocument, value: unknown) {
    const { entries } = live();
    if (!same(entries.get(doc.identity) ?? stale(), doc)) stale();
    ports.authority.assertWritable();
    lease.assertCurrent();
    const previous = reports.get(doc.identity);
    if (!previous) doc.signal.addEventListener('abort', () => {
      if (reports.delete(doc.identity)) revision++;
    }, { once: true });
    revision++;
    if (!Array.isArray(value) || value.length > 1000 || !value.every(url => typeof url === 'string')) {
      reports.delete(doc.identity);
      stale();
    }
    reports.set(doc.identity, { document: { ...doc, owner: { ...doc.owner } }, urls: Object.freeze([...value]) });
  }

  function lockIdentity() {
    const record = readBoundedFileNoFollowSyncWithStat(path.join(profile, '.outbox-media.lock'), 4096) ?? stale();
    const { stat, bytes } = record;
    const { pid, nonce } = JSON.parse(bytes.toString('utf8'));
    if (pid !== process.pid || typeof nonce !== 'string' || !nonce || !stat.ino || stat.nlink !== 1n) stale();
    return [stat.dev, stat.ino, stat.birthtimeNs, nonce].join('/');
  }

  function captureOutbox(root: string, stamp: HostIpcOwnerStamp) {
    if (root !== profile || !matchesHostIpcOwnerStamp(stamp, owner)) stale();
    const write = captureHostTaskWriteAdmission(ports.authority, { owner });
    write();
    lease.assertCurrent();
    const lock = lockIdentity();
    const before = live();
    const reportsRevision = revision;
    const file = publication.revisionPath();
    const sources = discover(profile, file);
    const { saved, urls, stagedPaths, groupLinks, found } = collect(sources, ownerFile);
    let complete = found && before.entries.size > 0 && before.entries.size === reports.size;
    for (const [identity, doc] of before.entries) {
      const report = reports.get(identity);
      if (!report || !same(report.document, doc)) complete = false;
      else for (const url of report.urls) urls.add(url);
    }
    const verify = () => {
      const now = live();
      if (revision !== reportsRevision || now.revision !== before.revision || now.entries.size !== before.entries.size) stale();
      for (const [id, old] of before.entries) if (!same(old, now.entries.get(id) ?? stale())) stale();
      saved.assertCurrent();
      const current = discover(profile, file);
      if (sources.length !== current.length || sources.some((s, i) =>
        s.path !== current[i].path || s.revision !== current[i].revision)) stale();
    };
    verify();
    return Object.freeze({
      groupLinks: Object.freeze([...groupLinks]),
      complete, sources, reportsRevision, windowsRevision: before.revision,
      urls: Object.freeze([...urls]), stagedPaths: Object.freeze([...stagedPaths]),
      assertCurrent() {
        if (!complete) stale();
        verify();
        if (lockIdentity() !== lock) stale();
        write();
        lease.assertCurrent();
      },
      assertDeliveryCurrent: verify,
    });
  }

  async function withSnapshot<T>(ctx: HostIpcHandlerContext, work: (snapshot: ReturnType<typeof captureOutbox>) => Promise<T>) {
    const doc = ports.captureDocument(ctx);
    if (!doc || ctx.caller !== 'local' || ctx.callerDocument !== doc.documentId || !ctx.assertCallerAuthorized ||
        !ctx.registerReplyCheck || !matchesHostIpcOwnerStamp(ctx.owner, owner)) stale();
    const write = captureHostTaskWriteAdmission(ports.authority, ctx);
    const check = () => {
      ctx.signal.throwIfAborted();
      ctx.assertCallerAuthorized!();
      if (!same(doc, live().entries.get(doc.identity) ?? stale())) stale();
    };
    check();
    write();
    lease.assertCurrent();
    let validate = check;
    const result = await publication.withRootLock(async () => {
      check();
      write();
      lease.assertCurrent();
      const snapshot = captureOutbox(profile, owner);
      const deliver = () => { check(); snapshot.assertDeliveryCurrent(); };
      validate = deliver;
      ctx.registerReplyCheck!(() => { try { deliver(); return true; } catch { return false; } });
      let locked = true;
      try {
        const value = await work(Object.freeze({ ...snapshot, assertCurrent() {
          if (!locked) stale();
          check();
          write();
          snapshot.assertCurrent();
        } }));
        deliver();
        return value;
      } finally { locked = false; }
    });
    validate();
    return result;
  }
  return { captureOutbox, reportDraftUrls, withSnapshot };
}

import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { bindOutboxFile, outboxMediaUrls } from '../../../../desktop/src/main/maker-host/remoteOutboxStoreCore.js';
import { createImageCacheStore } from '../../../../desktop/src/main/imageCacheStore.js';
import { createDraftProtection, createMediaMaintenanceBindings } from '../../assembly/media-maintenance-stage5.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { hostBlobStore } from '../../media-store.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type MediaRequest = ReturnType<Parameters<typeof createMediaMaintenanceBindings>[0]>;
type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
type Check = () => void;

export interface MediaDocument {
  readonly owner: HostIpcOwnerStamp;
  readonly documentId: string;
  readonly generation: number;
  readonly identity: object;
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export interface SenderMediaSnapshot {
  readonly complete: boolean;
  readonly urls: readonly string[];
  readonly stagedPaths: readonly string[];
  assertCurrent(): void;
}

export interface MediaDraftPorts {
  profile: string;
  authority: HostTaskWriteAdmissionDeps;
  admission(): Lease | null;
  captureDocument(ctx: HostIpcHandlerContext): MediaDocument | null;
  captureOutbox(profile: string, owner: HostIpcOwnerStamp): SenderMediaSnapshot;
  captureMedia(document: MediaDocument, ctx: HostIpcHandlerContext): Omit<MediaRequest,
    'profile' | 'owner' | 'check' | 'reportDraft' | 'captureProtection'>;
}

function changed(): never {
  throw new Error('[PRECONDITION_FAILED] Original media scope changed');
}

function ownerKey(owner: HostIpcOwnerStamp) {
  if (!owner.dataOwnerId || !Number.isSafeInteger(owner.ownerGeneration)) changed();
  return JSON.stringify([owner.dataOwnerId, owner.ownerGeneration]);
}

function profileIdentity(profile: string) {
  const stat = lstatSync(profile, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || realpathSync.native(profile) !== profile) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

function revision(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.size].join('/');
}

export function captureSenderOutbox(files: readonly string[]): SenderMediaSnapshot {
  const urls = new Set<string>();
  const stagedPaths = new Set<string>();
  const checks = files.map(file => {
    const disk = bindOutboxFile(file);
    const before = revision(file);
    const { raw } = disk.read();
    for (const url of outboxMediaUrls(raw)) urls.add(url);
    for (const record of raw.records) {
      const payload = record.kind === 'message' ? record.queued : record.firstMessage;
      for (const attachment of payload.attachments ?? []) {
        if (attachment.path) stagedPaths.add(attachment.path);
        if (attachment.url) urls.add(attachment.url);
        if (attachment.annotationSourceUrl) urls.add(attachment.annotationSourceUrl);
      }
    }
    return () => {
      disk.checkRoot();
      if (revision(file) !== before) changed();
    };
  });
  const assertCurrent = () => { for (const check of checks) check(); };
  assertCurrent();
  return { complete: files.length > 0, urls: [...urls], stagedPaths: [...stagedPaths], assertCurrent };
}

function delivery(lease: Lease) {
  if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
  else lease.assertCurrent();
}

interface Entry {
  owner: string;
  identity: object;
  generation: number;
  lease: Lease;
  check: Check;
  close: Check;
  report(urls: unknown): void;
}

function createRegistry(profile: string) {
  return {
    documents: new Map<string, Entry>(),
    drafts: createDraftProtection(),
    publication: createMediaPublicationLock(() => profile),
    nextId: 0,
  };
}

const profiles = new Map<string, ReturnType<typeof createRegistry>>();

function pathKey(file: string) {
  const normalized = path.resolve(file).normalize('NFC');
  return process.platform === 'linux' ? normalized : normalized.toLowerCase();
}

export function createMediaDraftProtector(ports: MediaDraftPorts) {
  const profile = realpathSync.native(ports.profile);
  const physical = profileIdentity(profile);
  const registry = profiles.get(physical) ?? createRegistry(profile);
  profiles.set(physical, registry);
  const { documents, drafts, publication } = registry;
  const images = createImageCacheStore(() => profile);

  function assertProfile(lease: Lease) {
    if (ports.admission() !== lease || lease.profile !== profile || profileIdentity(profile) !== physical) changed();
  }

  function key(doc: MediaDocument) {
    return JSON.stringify([ownerKey(doc.owner), doc.documentId]);
  }

  function enrollDocument(doc: MediaDocument) {
    const lease = ports.admission();
    const { signal, identity, documentId, generation } = doc;
    const owner = { ...doc.owner };
    if (!lease || !identity || !documentId || !Number.isSafeInteger(generation) || generation < 0) changed();
    const id = key(doc);
    const check = () => {
      signal.throwIfAborted();
      doc.assertCurrent();
      assertHostTaskOwner(ports.authority, owner);
      assertProfile(lease);
      delivery(lease);
    };
    check();
    const account = ownerKey(owner);
    for (const existing of documents.values()) {
      if (existing.owner !== account || existing.lease !== lease) existing.close();
    }
    const previous = documents.get(id);
    if (previous && previous.generation >= generation) {
      if (previous.generation === generation && previous.identity === identity && previous.lease === lease) return previous.close;
      changed();
    }
    previous?.close();
    const registration = drafts.enroll(++registry.nextId, ownerKey(owner), identity);
    let sequence = 0;
    const close = () => {
      if (documents.get(id) !== entry) return;
      signal.removeEventListener('abort', close);
      documents.delete(id);
      registration.close();
    };
    const entry: Entry = { owner: account, lease, generation, identity, check, close, report: urls => registration.report(++sequence, urls) };
    documents.set(id, entry);
    signal.addEventListener('abort', close, { once: true });
    return close;
  }

  function current(doc: MediaDocument) {
    const entry = documents.get(key(doc));
    if (!entry || entry.identity !== doc.identity || entry.generation !== doc.generation) changed();
    doc.signal.throwIfAborted();
    doc.assertCurrent();
    entry.check();
    if (entry.lease !== ports.admission()) changed();
    return entry;
  }

  function reportDraftUrls(scope: MediaDocument, urls: unknown) {
    let entry: Entry;
    try { entry = current(scope); } catch { return false; }
    entry.report(urls);
    return true;
  }

  function snapshot(owner: HostIpcOwnerStamp, check: Check) {
    check();
    const live = drafts.snapshot();
    const file = publication.revisionPath();
    const stamp = revision(file);
    const saved = ports.captureOutbox(profile, owner);
    const hashes = new Set<string>();
    const sessions = new Set<string>();
    const files = new Set<string>();
    const paths = new Set<string>();
    for (const url of [...live.urls, ...saved.urls, ...saved.stagedPaths]) {
      const blob = hostBlobStore.parseBlobUrl(url);
      if (blob) hashes.add(blob.hash);
      const image = images.parseSessionImageUrl(url);
      if (image) {
        sessions.add(pathKey(images.getSessionDir(image.sessionId)));
        files.add(pathKey(images.resolveSafe(url).absPath));
      }
      const local = url.startsWith('file:') ? fileURLToPath(url) : url;
      if (path.isAbsolute(local)) {
        const file = pathKey(local);
        paths.add(file);
        files.add(file);
        if (file.startsWith(pathKey(images.getCacheRoot()) + path.sep)) sessions.add(path.dirname(file));
      }
    }
    const assertCurrent = () => {
      saved.assertCurrent();
      check();
      if (!live.isCurrent() || stamp !== revision(file)) changed();
    };
    assertCurrent();
    return { complete: live.complete && saved.complete, hashes, sessions, files, paths, assertCurrent };
  }

  function captureRequest(ctx: HostIpcHandlerContext) {
    const doc = ports.captureDocument(ctx);
    const { signal, assertCallerAuthorized, callerDocument } = ctx;
    const owner = { ...ctx.owner };
    if (ctx.caller !== 'local' || !assertCallerAuthorized || !doc || doc.documentId !== callerDocument ||
        !owner.dataOwnerId || ownerKey(doc.owner) !== ownerKey(owner)) changed();
    const entry = current(doc);
    const write = captureHostTaskWriteAdmission(ports.authority, { owner, signal });
    const assertDeliveryCurrent = () => {
      signal.throwIfAborted();
      assertCallerAuthorized();
      assertHostTaskOwner(ports.authority, owner);
      if (current(doc) !== entry) changed();
    };
    const assertCurrent = () => {
      assertDeliveryCurrent();
      entry.lease.assertCurrent();
      write();
    };
    assertCurrent();
    const base = ports.captureMedia(doc, ctx);
    async function open<T extends { close(): Promise<void> }>(acquire: () => Promise<T>) {
      assertCurrent();
      const handle = await acquire();
      try { assertCurrent(); return handle; }
      catch (error) { await handle.close(); throw error; }
    }
    function checkedRead<T>(read: (file: string) => Promise<T>) {
      return async (file: string) => {
        assertCurrent();
        const result = await read.call(base.source, file);
        assertCurrent();
        return result;
      };
    }
    const source: MediaRequest['source'] = {
      isPathAllowed(file) { assertCurrent(); return base.source.isPathAllowed(file); },
      realpath: checkedRead(base.source.realpath),
      stat: checkedRead(base.source.stat),
      openSource: file => open(() => base.source.openSource(file)),
    };
    const progress: MediaRequest['progress'] = event => {
      assertDeliveryCurrent();
      base.progress?.(event);
    };
    function protection() {
      return snapshot(owner, assertCurrent);
    }
    const request: MediaRequest = {
      ...base, profile, owner: owner.dataOwnerId, check: assertCurrent, source, progress,
      openGrantedImage: file => open(() => base.openGrantedImage(file)),
      reportDraft(urls) { assertCurrent(); reportDraftUrls(doc, urls); },
      captureProtection: async () => {
        const { complete, hashes, assertCurrent } = protection();
        return { complete, hashes, assertCurrent };
      },
      maintenance: () => base.maintenance(assertCurrent),
    };
    return { request, protection, assertCurrent, assertDeliveryCurrent };
  }

  function capture(ctx: HostIpcHandlerContext) {
    const { request, assertCurrent, assertDeliveryCurrent } = captureRequest(ctx);
    async function withOutboxMediaLock<T>(work: (beforePublish: Check) => Promise<T>): Promise<T> {
      assertCurrent();
      const result = await publication.withMediaLock(async publish => {
        assertCurrent();
        return work(() => { assertCurrent(); publish(); });
      });
      assertDeliveryCurrent();
      return result;
    }
    return {
      assertCurrent, assertDeliveryCurrent, withOutboxMediaLock,
      openGrantedImage: request.openGrantedImage, progress: request.progress, captureProtection: request.captureProtection,
    };
  }

  const requests = new WeakMap<HostIpcHandlerContext, MediaRequest>();
  const handlers = createMediaMaintenanceBindings(ctx => requests.get(ctx) ?? changed());
  const bindings: Record<string, HostIpcBinding> = {};
  for (const [channel, invoke] of Object.entries(handlers)) {
    bindings[channel] = async (args, ctx) => {
      const { request, protection, assertCurrent, assertDeliveryCurrent } = captureRequest(ctx);
      const original = { ...ctx };
      if (channel.startsWith('appearance-settings:ensure-wallpaper-')) {
        const wallpaper = request.wallpaper;
        request.wallpaper = { ...wallpaper, async publish(bytes, kind, ext, guard) {
          assertCurrent();
          const url = await wallpaper.publish(bytes, kind, ext, () => { guard?.(); assertCurrent(); });
          request.check = assertDeliveryCurrent;
          return url;
        } };
      }
      requests.set(original, request);
      const cache = channel === 'image-cache:cleanup-files' || channel === 'image-cache:cleanup-session';
      const staged = channel === 'chat-attachment:cleanup';
      const clearChatAttachments = channel === 'cindy-media:chat-attachments-clear';
      if (cache || staged || channel === 'cindy-media:storage-cleanup' || channel === 'cindy-media:storage-scan' ||
          channel === 'cindy-media:report-draft-urls') request.check = assertDeliveryCurrent;
      const execute = async () => {
        assertCurrent();
        if (!cache && !staged) return invoke(args, original);
        const protectedMedia = protection();
        if (!protectedMedia.complete) return;
        const canDiscard = request.canDiscard.bind(request);
        const ownsSession = request.ownsSession.bind(request);
        request.canDiscard = file => {
          const allowed = canDiscard(file);
          protectedMedia.assertCurrent();
          return allowed && !protectedMedia.paths.has(pathKey(file));
        };
        request.ownsSession = id => {
          const allowed = ownsSession(id);
          protectedMedia.assertCurrent();
          return allowed;
        };
        const [input] = args;
        if (channel === 'image-cache:cleanup-files' && Array.isArray(input)) {
          const safe = input.filter(url => images.parseSessionImageUrl(url) &&
            !protectedMedia.files.has(pathKey(images.resolveSafe(url).absPath)));
          return invoke([safe], original);
        }
        if (channel === 'image-cache:cleanup-session' && typeof input === 'string' &&
            protectedMedia.sessions.has(pathKey(images.getSessionDir(input)))) return;
        return invoke(args, original);
      };
      try {
        const result = await (cache || staged || clearChatAttachments ? publication.withRootLock(execute) : execute());
        request.check = assertDeliveryCurrent;
        assertDeliveryCurrent();
        return result;
      } finally { requests.delete(original); }
    };
  }
  return { enrollDocument, reportDraftUrls, capture, bindings };
}

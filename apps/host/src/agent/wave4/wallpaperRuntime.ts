import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { WallpaperDownloadProgress } from '../../../../desktop/src/shared/appearanceSettings.js';
import manifest from '../../../../desktop/src/shared/wallpaper-video-manifest.json';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { assertSameMediaDirectory } from '../../../../desktop/src/main/cindy-media/mediaDirectory.js';
import { createProfileWallpaperLock } from '../../../../desktop/src/main/companionWallpaperCommandsCore.js';
import { createDownloader } from '../../../../desktop/src/main/downloader/service.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { createWallpaperAssets } from '../../../../desktop/src/main/wallpaperAssetCore.js';
import {
  createWallpaperPublisher, createWallpaperSettingsOwner, type WallpaperAppearance,
} from '../../../../desktop/src/main/wallpaperSettingsOwnerCore.js';
import { readPrivacyScreenImageReferences } from '../../../../desktop/src/main/privacyScreenImageReferencesCore.js';
import type { hostOutbound } from '../../outbound.mjs';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
type Check = () => void;
type Settings = ReturnType<typeof createWallpaperSettingsOwner>;
type Progress = (value: WallpaperDownloadProgress) => void;
type Kind = 'image' | 'video';
type Request = { scope: string; check: Check; deliver: Check; progress: Progress; signal: AbortSignal };
type Writer = Settings & {
  ensure(id: unknown, kind: Kind, request: Request): Promise<string | null>;
};
type Source = { mode: 'desktop'; writer: Writer } | {
  mode: 'host';
  appearance: WallpaperAppearance;
  temp: string;
  cdn(): string | undefined | null;
  guardedFetch: typeof hostOutbound.guardedOutboundFetch;
};

export interface WallpaperRuntimePorts {
  profile: string;
  authority: HostTaskWriteAdmissionDeps;
  admission(): Lease | null;
  source: Source;
  assertWriterCurrent(): void;
  progress(document: string, value: WallpaperDownloadProgress): void;
}

function changed(): never {
  throw new Error('[PRECONDITION_FAILED] Wallpaper owner changed');
}

function identity(directory: string) {
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || realpathSync.native(directory) !== directory) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

type OfficialWallpaper = keyof typeof manifest;

function assetTarget(id: unknown, kind: Kind): { id: OfficialWallpaper; key: string } | null {
  if (typeof id !== 'string' || !Object.hasOwn(manifest, id)) {
    throwIpcError('INVALID_PARAMS', 'Unsupported wallpaper');
  }
  const official = id as OfficialWallpaper;
  const entry = manifest[official];
  if (entry.delivery !== 'cdn') return null;
  const asset = kind === 'image' ? entry.image : 'sha256' in entry ? entry : null;
  return asset ? { id: official, key: asset.sha256 + (kind === 'image' ? '.webp' : '.mp4') } : null;
}

function hostWriter(profile: string, source: Extract<Source, { mode: 'host' }>): Writer {
  const cache = createBlobStore({ getUserDataDir: () => profile, pinnedMaintenance: true });
  const recycle = async (keepUrls: string[], check?: Check) => {
    const keep = new Set(keepUrls.map(url => cache.parseClientWallpaperUrl(url)?.hash).filter(Boolean));
    for (const ext of ['.webp', '.mp4'] as const) {
      check?.();
      for (const entry of (await cache.listBlobFiles('client-wallpaper')).entries) {
        if (entry.ext === ext && !keep.has(entry.hash)) await cache.deleteBlobFile(entry.hash, entry.ext, 'client-wallpaper', check);
      }
    }
    check?.();
    await cache.cleanupTmpFiles(24 * 60 * 60 * 1000, 'client-wallpaper', check);
  };
  const settings = createWallpaperSettingsOwner(profile, source.appearance, cache.blobUrl, {
    writeBlob: input => cache.writeBlob({ ...input, scope: 'client-wallpaper' }), recycle,
  }, () => readPrivacyScreenImageReferences(profile));
  const download = createDownloader();
  const lock = createProfileWallpaperLock(() => profile);
  const temp = realpathSync.native(source.temp);
  const original = identity(temp);
  const log = createLogger('host-wallpaper-assets');
  type Participant = { id: OfficialWallpaper; request: Request };
  type Transfer = {
    promise: Promise<string | null>;
    published: boolean;
    last?: WallpaperDownloadProgress;
    participants: Set<Participant>;
    abort: AbortController;
    checkDirectory: Check;
  };
  const transfers = new Map<string, Transfer>();

  function startTransfer(key: string, initial: Participant, kind: Kind): Transfer {
    const participants = new Set<Participant>([initial]);
    const abort = new AbortController();
    let pinned: ReturnType<typeof pinDirectory> | undefined;
    let staging: ReturnType<typeof pinDirectory> | undefined;
    let parent: string | undefined;
    const checkDirectory = () => {
      if (staging && identity(temp) !== original) changed();
      if (parent) {
        if (!pinned) {
          if (!lstatSync(parent, { bigint: true, throwIfNoEntry: false })) return;
          pinned = pinDirectory(profile, parent, { allowChildChanges: true });
        }
        assertSameMediaDirectory(pinned.stat, lstatSync(parent, { bigint: true }));
        if (realpathSync.native(parent) !== parent) changed();
      }
    };
    const checkAny = () => {
      let lastError: unknown;
      for (const participant of participants) {
        try { participant.request.check(); return; } catch (error) { lastError = error; }
      }
      throw lastError ?? changed();
    };
    const deliverAny = () => {
      let lastError: unknown;
      for (const participant of participants) {
        try { participant.request.deliver(); return; } catch (error) { lastError = error; }
      }
      throw lastError ?? changed();
    };
    const transfer: Transfer = {
      promise: Promise.resolve(null),
      published: false,
      participants,
      abort,
      checkDirectory,
    };
    const current = () => {
      if (transfer.published) deliverAny();
      else checkAny();
      checkDirectory();
    };
    const publish = createWallpaperPublisher(lock,
      input => cache.writeBlob({ ...input, scope: 'client-wallpaper' }), undefined, deliverAny);
    const assets = createWallpaperAssets({
      log,
      cdn: () => source.cdn(),
      temp() {
        checkAny();
        if (identity(temp) !== original) changed();
        staging = pinDirectory(temp, temp, { allowChildChanges: true });
        return staging.path;
      },
      cached(hash, ext) {
        current();
        const file = cache.resolveHashRef(hash, ext, 'client-wallpaper').absPath;
        const url = cache.blobUrl(hash, ext, 'client-wallpaper');
        parent = path.dirname(file);
        current();
        return { url, file: pinned ? path.join(pinned.path, path.basename(file)) : '' };
      },
      download(options) {
        current();
        return download({ ...options, signal: abort.signal, assertBeforeWrite: current });
      },
      request: (_id, _kind, target) => (url, init) => {
        current();
        if (url !== target.href) changed();
        return source.guardedFetch(url, { ...init, credentials: 'omit', redirect: 'error' }, current,
          { targetUrl: target.href, allowBenchmarkFakeIp: true }, current);
      },
      async publish(bytes, assetKind, ext, guard) {
        const url = await publish(bytes, assetKind, ext, guard);
        transfer.published = true;
        return url;
      },
    });
    const emit: Progress = event => {
      transfer.last = event;
      for (const participant of participants) {
        try {
          if (transfer.published) participant.request.deliver();
          else participant.request.check();
          checkDirectory();
          participant.request.progress({ ...event, wallpaperId: participant.id });
        } catch {}
      }
    };
    transfer.promise = assets.ensureWallpaperAsset(initial.id, kind, emit, current).finally(() => {
      if (transfers.get(key) === transfer) transfers.delete(key);
      staging?.close();
      pinned?.close();
    });
    transfers.set(key, transfer);
    return transfer;
  }

  async function ensure(id: unknown, kind: Kind, request: Request) {
    request.check();
    const target = assetTarget(id, kind);
    if (!target) return null;
    const transferKey = `${request.scope}\0${target.key}`;
    const participant: Participant = { id: target.id, request };
    let transfer = transfers.get(transferKey);
    if (transfer && !transfer.abort.signal.aborted) {
      transfer.participants.add(participant);
      if (transfer.last) {
        try {
          if (transfer.published) request.deliver();
          else request.check();
          transfer.checkDirectory();
          request.progress({ ...transfer.last, wallpaperId: participant.id });
        } catch {}
      }
    } else {
      transfer = startTransfer(transferKey, participant, kind);
    }
    let settled = false;
    let earlyReject: ((error: unknown) => void) | undefined;
    const wait = new Promise<string | null>((resolve, reject) => {
      earlyReject = reject;
      transfer.promise.then(resolve, reject);
    });
    const onAbort = () => {
      if (settled) return;
      const othersAlive = [...transfer.participants].some(other => {
        if (other === participant || other.request.signal.aborted) return false;
        try {
          if (transfer.published) other.request.deliver();
          else other.request.check();
          return true;
        } catch {
          return false;
        }
      });
      if (othersAlive) {
        transfer.participants.delete(participant);
        earlyReject?.(request.signal.reason ?? new Error('Aborted'));
      } else {
        if (transfers.get(transferKey) === transfer) transfers.delete(transferKey);
        transfer.abort.abort(request.signal.reason);
      }
    };
    request.signal.addEventListener('abort', onAbort, { once: true });
    if (request.signal.aborted) onAbort();
    try {
      const result = await wait;
      settled = true;
      if (transfer.published) request.deliver();
      else request.check();
      return result;
    } finally {
      settled = true;
      request.signal.removeEventListener('abort', onAbort);
      transfer.participants.delete(participant);
      if (transfer.participants.size === 0) {
        if (transfers.get(transferKey) === transfer) transfers.delete(transferKey);
        transfer.abort.abort();
      }
    }
  }
  return { ...settings, ensure };
}

const writers = new Set<string>();

export function createWallpaperRuntime(ports: WallpaperRuntimePorts) {
  const profile = realpathSync.native(ports.profile);
  const physical = identity(profile);
  const lease = ports.admission() ?? changed();
  if (lease.profile !== profile || writers.has(physical)) changed();
  ports.assertWriterCurrent();
  lease.assertCurrent();
  const source = ports.source;
  const writer = source.mode === 'desktop' ? source.writer : hostWriter(profile, source);
  let closed = false;
  writers.add(physical);

  function capture(ctx: HostIpcHandlerContext) {
    const { callerDocument, signal, assertCallerAuthorized } = ctx;
    const owner = { ...ctx.owner };
    if (ctx.caller !== 'local' || !callerDocument || !assertCallerAuthorized || !owner.dataOwnerId) changed();
    const holdGeneration = ports.authority.profileHoldGeneration();
    const write = captureHostTaskWriteAdmission(ports.authority, { owner, signal });
    const scope = `${owner.dataOwnerId}\0${owner.ownerGeneration}\0${holdGeneration}`;
    const deliver = () => {
      signal.throwIfAborted();
      assertCallerAuthorized();
      assertHostTaskOwner(ports.authority, owner);
      if (closed || ctx.callerDocument !== callerDocument || ports.source !== source ||
          ports.admission() !== lease || identity(profile) !== physical) changed();
      ports.assertWriterCurrent();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const check = () => {
      deliver();
      lease.assertCurrent();
      write();
    };
    check();
    ctx.registerReplyCheck?.(() => {
      try { deliver(); return true; } catch { return false; }
    });
    const progress: Progress = event => { deliver(); ports.progress(callerDocument, event); };
    return {
      async companion(action: Parameters<Settings['companion']>[0], key: unknown, raw?: unknown) {
        check();
        const result = await writer.companion(action, key, raw, check, deliver);
        deliver();
        return result;
      },
      async remove() {
        check();
        const result = await writer.remove(check, deliver);
        deliver();
        return result;
      },
      async importGlobal(payload: unknown) { check(); const r = await writer.importGlobal(payload, check, deliver); deliver(); return r; },
      async importCompanion(key: unknown, payload: unknown) { check(); const r = await writer.importCompanion(key, payload, check, deliver); deliver(); return r; },
      async resetFields(fields: unknown) { check(); const r = await writer.resetFields(fields, check, deliver); deliver(); return r; },
      async selectTheme(payload: unknown) { check(); const r = await writer.selectTheme(payload, check, deliver); deliver(); return r; },
      references() {
        deliver();
        const result = writer.references();
        deliver();
        return result;
      },
      async ensure(id: unknown, kind: Kind) {
        check();
        const result = await writer.ensure(id, kind, { scope, check, deliver, progress, signal });
        deliver();
        return result;
      },
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    if (source.mode === 'host') source.appearance.setThemeProjection?.(undefined);
    writers.delete(physical);
  }
  return { capture, close };
}

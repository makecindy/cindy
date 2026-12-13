import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { WallpaperDownloadProgress } from '../../../../desktop/src/shared/appearanceSettings.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { assertSameMediaDirectory } from '../../../../desktop/src/main/cindy-media/mediaDirectory.js';
import { createProfileWallpaperLock } from '../../../../desktop/src/main/companionWallpaperCommandsCore.js';
import { createDownloader } from '../../../../desktop/src/main/downloader/service.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { pinDirectory } from '../../../../desktop/src/main/utils/pinnedDirectory.js';
import { createWallpaperAssets } from '../../../../desktop/src/main/wallpaperAssetCore.js';
import {
  createWallpaperPublisher, createWallpaperSettingsOwner, type WallpaperAppearance,
} from '../../../../desktop/src/main/wallpaperSettingsOwnerCore.js';
import type { hostOutbound } from '../../outbound.mjs';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type Lease = AdmissionLease & { assertDeliveryCurrent?(): void };
type Check = () => void;
type Settings = ReturnType<typeof createWallpaperSettingsOwner>;
type Progress = (value: WallpaperDownloadProgress) => void;
type Kind = 'image' | 'video';
type Request = { check: Check; deliver: Check; progress: Progress; signal: AbortSignal };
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

function hostWriter(profile: string, source: Extract<Source, { mode: 'host' }>): Writer {
  const cache = createBlobStore({ getUserDataDir: () => profile, pinnedMaintenance: true });
  const settings = createWallpaperSettingsOwner(profile, source.appearance, cache.blobUrl);
  const download = createDownloader();
  const lock = createProfileWallpaperLock(() => profile);
  const temp = realpathSync.native(source.temp);
  const original = identity(temp);
  const log = createLogger('host-wallpaper-assets');

  async function ensure(id: unknown, kind: Kind, { check, deliver, progress, signal }: Request) {
    let published = false;
    let pinned: ReturnType<typeof pinDirectory> | undefined;
    let staging: ReturnType<typeof pinDirectory> | undefined;
    let parent: string | undefined;
    const current = () => {
      if (published) deliver();
      else check();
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
    const publish = createWallpaperPublisher(lock,
      input => cache.writeBlob({ ...input, scope: 'client-wallpaper' }), undefined, deliver);
    const assets = createWallpaperAssets({
      log,
      cdn: () => source.cdn(),
      temp() {
        check();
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
        return download({ ...options, signal, assertBeforeWrite: current });
      },
      request: (_id, _kind, target) => (url, init) => {
        current();
        if (url !== target.href) changed();
        return source.guardedFetch(url, { ...init, credentials: 'omit', redirect: 'error' }, current,
          { targetUrl: target.href, allowBenchmarkFakeIp: true }, current);
      },
      async publish(bytes, assetKind, ext, guard) {
        const url = await publish(bytes, assetKind, ext, guard);
        published = true;
        return url;
      },
    });
    try {
      return await assets.ensureWallpaperAsset(id, kind, progress, current);
    } finally {
      staging?.close();
      pinned?.close();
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
    const write = captureHostTaskWriteAdmission(ports.authority, { owner, signal });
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
        return action === 'delete-entry' ? undefined : result;
      },
      async remove() {
        check();
        const result = await writer.remove(check, deliver);
        deliver();
        return result;
      },
      references() {
        deliver();
        const result = writer.references();
        deliver();
        return result;
      },
      async ensure(id: unknown, kind: Kind) {
        check();
        const result = await writer.ensure(id, kind, { check, deliver, progress, signal });
        deliver();
        return result;
      },
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    writers.delete(physical);
  }
  return { capture, close };
}

import { createHash, randomUUID } from 'node:crypto';

import type { RemoteAgentPersonalFileCacheCaps } from '@cindy/device-link';

import {
  MAX_MANAGED_SKILL_BYTES,
  REMOTE_AGENT_SYNC_FILE_BYTES,
  REMOTE_AGENT_SYNC_TOTAL_BYTES,
  type RemoteAgentPersonalFileCacheReceipt,
  type RemoteAgentWireFile,
  type RemoteAgentWirePersonal,
  type RemoteAgentWirePersonalFileEntry,
} from '../wire.js';

export const PERSONAL_FILE_CACHE_VERSION = 1 as const;
export const PERSONAL_FILE_CACHE_MAX_CONTROLLER_BYTES = 20 * 1024 * 1024;
export const PERSONAL_FILE_CACHE_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const PERSONAL_FILE_CACHE_IDLE_MS = 30 * 60 * 1000;
export const PERSONAL_FILE_CACHE_MAX_ENTRIES_PER_CONTROLLER = 4096;
export const PERSONAL_FILE_CACHE_ENTRY_OVERHEAD_BYTES = 128;

export type PersonalFileCacheScope = 'files' | 'managedFiles';

export interface HostPersonalFileCacheOptions {
  isOwnerCurrent(owner: unknown): boolean;
  isControllerAuthorized?(controller: string): boolean;
  now?: () => number;
  newId?: () => string;
  maxControllerBytes?: number;
  maxTotalBytes?: number;
  idleMs?: number;
  maxEntriesPerController?: number;
}

interface CachedFileEntry {
  key: string;
  scope: PersonalFileCacheScope;
  path: string;
  sha256: string;
  bytes: Buffer;
  accountedBytes: number;
  touchedAt: number;
}

interface ControllerBucket {
  controller: string;
  owner: unknown;
  bucketId: string;
  evictionSeq: number;
  totalBytes: number;
  touchedAt: number;
  entries: Map<string, CachedFileEntry>;
}

interface PreparedCommitItem {
  key: string;
  scope: PersonalFileCacheScope;
  path: string;
  sha256: string;
  bytes: Buffer;
  accountedBytes: number;
}

function entryKey(scope: PersonalFileCacheScope, filePath: string, sha256: string): string {
  return `${scope}\0${filePath}\0${sha256}`;
}

function accountedSize(filePath: string, byteLength: number): number {
  return byteLength + Buffer.byteLength(filePath, 'utf8') + PERSONAL_FILE_CACHE_ENTRY_OVERHEAD_BYTES;
}

function hasRefEntry(entries: readonly RemoteAgentWirePersonalFileEntry[] | undefined): boolean {
  return entries?.some((entry) => entry.kind === 'ref') === true;
}

function reconstructInlineOnly(
  manifest: readonly RemoteAgentWirePersonalFileEntry[] | undefined,
  inline: readonly RemoteAgentWireFile[],
): RemoteAgentWireFile[] {
  if (!manifest) return [...inline];
  return manifest.map((entry) => {
    if (entry.kind !== 'inline') throw new Error('[REMOTE_AGENT_INVALID] unexpected cache reference');
    return inline[entry.index]!;
  });
}

export class HostPersonalFileCache {
  private readonly buckets = new Map<string, ControllerBucket>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly maxControllerBytes: number;
  private readonly maxTotalBytes: number;
  private readonly idleMs: number;
  private readonly maxEntriesPerController: number;
  private readonly isOwnerCurrent: (owner: unknown) => boolean;
  private readonly isControllerAuthorized?: (controller: string) => boolean;
  private totalAccountedBytes = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: HostPersonalFileCacheOptions) {
    this.isOwnerCurrent = options.isOwnerCurrent;
    this.isControllerAuthorized = options.isControllerAuthorized;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.maxControllerBytes = options.maxControllerBytes ?? PERSONAL_FILE_CACHE_MAX_CONTROLLER_BYTES;
    this.maxTotalBytes = options.maxTotalBytes ?? PERSONAL_FILE_CACHE_MAX_TOTAL_BYTES;
    this.idleMs = options.idleMs ?? PERSONAL_FILE_CACHE_IDLE_MS;
    this.maxEntriesPerController = options.maxEntriesPerController ?? PERSONAL_FILE_CACHE_MAX_ENTRIES_PER_CONTROLLER;
  }

  get totalBytes(): number {
    return this.totalAccountedBytes;
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  get entryCount(): number {
    let count = 0;
    for (const bucket of this.buckets.values()) count += bucket.entries.size;
    return count;
  }

  describeForCaps(controller: string): RemoteAgentPersonalFileCacheCaps {
    const bucket = this.liveBucket(controller);
    if (bucket && bucket.entries.size > 0) {
      return {
        version: PERSONAL_FILE_CACHE_VERSION,
        bucketId: bucket.bucketId,
        evictionSeq: bucket.evictionSeq,
        maxBytes: this.maxControllerBytes,
      };
    }
    return {
      version: PERSONAL_FILE_CACHE_VERSION,
      maxBytes: this.maxControllerBytes,
    };
  }

  resolve(
    controller: string,
    personal: RemoteAgentWirePersonal,
  ): { personal: RemoteAgentWirePersonal; usedRefs: number } | { miss: true } {
    if (!personal.fileCache) return { personal, usedRefs: 0 };
    const { fileCache, ...restPersonal } = personal;
    const filesHasRefs = hasRefEntry(fileCache.files);
    const managedHasRefs = hasRefEntry(fileCache.managedFiles);
    if (!filesHasRefs && !managedHasRefs) {
      const files = reconstructInlineOnly(fileCache.files, personal.files);
      const managedFiles = fileCache.managedFiles
        ? reconstructInlineOnly(fileCache.managedFiles, personal.managedFiles ?? [])
        : personal.managedFiles;
      const reconstructed: RemoteAgentWirePersonal = {
        ...restPersonal,
        files,
      };
      if (managedFiles && managedFiles.length > 0) reconstructed.managedFiles = managedFiles;
      else delete reconstructed.managedFiles;
      return { personal: reconstructed, usedRefs: 0 };
    }

    const bucket = this.liveBucket(controller);
    if (!bucket || !fileCache.bucketId || bucket.bucketId !== fileCache.bucketId) {
      return { miss: true };
    }

    const t = this.now();
    const matchedEntries: CachedFileEntry[] = [];
    const validateSection = (
      scope: PersonalFileCacheScope,
      manifest: readonly RemoteAgentWirePersonalFileEntry[] | undefined,
      inline: readonly RemoteAgentWireFile[],
      maxSectionBytes: number,
    ): { ok: true; refCount: number } | { ok: false } => {
      if (!manifest) return { ok: true, refCount: 0 };
      let sectionBytes = 0;
      let refCount = 0;
      for (const item of manifest) {
        if (item.kind === 'inline') {
          const inlineFile = inline[item.index];
          if (!inlineFile) throw new Error('[REMOTE_AGENT_INVALID] invalid inline file index');
          const rawLen = Buffer.byteLength(inlineFile.data, 'base64');
          if (rawLen > REMOTE_AGENT_SYNC_FILE_BYTES) {
            throw new Error('[REMOTE_AGENT_INVALID] inline personal file exceeds limit');
          }
          sectionBytes += rawLen;
        } else {
          const cached = bucket.entries.get(entryKey(scope, item.path, item.sha256));
          if (
            !cached
            || t - cached.touchedAt > this.idleMs
            || cached.path !== item.path
            || cached.sha256 !== item.sha256
            || cached.bytes.length !== item.bytes
          ) {
            return { ok: false };
          }
          matchedEntries.push(cached);
          sectionBytes += cached.bytes.length;
          refCount += 1;
        }
        if (sectionBytes > maxSectionBytes) {
          throw new Error('[REMOTE_AGENT_INVALID] reconstructed personal files exceed budget');
        }
      }
      return { ok: true, refCount };
    };

    const filesCheck = validateSection('files', fileCache.files, personal.files, REMOTE_AGENT_SYNC_TOTAL_BYTES);
    if (!filesCheck.ok) return { miss: true };
    const managedCheck = validateSection(
      'managedFiles',
      fileCache.managedFiles,
      personal.managedFiles ?? [],
      MAX_MANAGED_SKILL_BYTES,
    );
    if (!managedCheck.ok) return { miss: true };

    for (const cached of matchedEntries) {
      this.touchEntry(bucket, cached, t);
    }
    bucket.touchedAt = t;

    const materializeSection = (
      scope: PersonalFileCacheScope,
      manifest: readonly RemoteAgentWirePersonalFileEntry[] | undefined,
      inline: readonly RemoteAgentWireFile[],
    ): RemoteAgentWireFile[] => {
      if (!manifest) return [...inline];
      return manifest.map((item) => {
        if (item.kind === 'inline') return inline[item.index]!;
        const cached = bucket.entries.get(entryKey(scope, item.path, item.sha256))!;
        return { path: cached.path, data: cached.bytes.toString('base64') };
      });
    };

    const files = materializeSection('files', fileCache.files, personal.files);
    const managedFiles = fileCache.managedFiles
      ? materializeSection('managedFiles', fileCache.managedFiles, personal.managedFiles ?? [])
      : personal.managedFiles;
    const reconstructed: RemoteAgentWirePersonal = {
      ...restPersonal,
      files,
    };
    if (managedFiles && managedFiles.length > 0) reconstructed.managedFiles = managedFiles;
    else delete reconstructed.managedFiles;

    this.scheduleExpiryTimer();
    return {
      personal: reconstructed,
      usedRefs: filesCheck.refCount + managedCheck.refCount,
    };
  }

  commit(
    controller: string,
    owner: unknown,
    personal: RemoteAgentWirePersonal,
  ): RemoteAgentPersonalFileCacheReceipt | undefined {
    if (this.disposed || !this.isOwnerCurrent(owner)) return undefined;
    this.sweep();
    const existing = this.liveBucket(controller);
    const unique = new Map<string, PreparedCommitItem>();
    let neededBytes = 0;

    const collect = (scope: PersonalFileCacheScope, list: readonly RemoteAgentWireFile[] | undefined): boolean => {
      if (!list) return true;
      for (const file of list) {
        const bytes = Buffer.from(file.data, 'base64');
        if (bytes.length > REMOTE_AGENT_SYNC_FILE_BYTES) return false;
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const key = entryKey(scope, file.path, sha256);
        if (unique.has(key)) continue;
        const accountedBytes = accountedSize(file.path, bytes.length);
        unique.set(key, { key, scope, path: file.path, sha256, bytes, accountedBytes });
        neededBytes += accountedBytes;
      }
      return true;
    };

    if (!collect('files', personal.files) || !collect('managedFiles', personal.managedFiles)) {
      return {
        version: PERSONAL_FILE_CACHE_VERSION,
        ...(existing ? { bucketId: existing.bucketId } : {}),
        evictionSeq: existing?.evictionSeq ?? 0,
        complete: false,
      };
    }

    if (unique.size === 0) {
      if (!existing) return undefined;
      return {
        version: PERSONAL_FILE_CACHE_VERSION,
        bucketId: existing.bucketId,
        evictionSeq: existing.evictionSeq,
        complete: true,
      };
    }

    if (
      neededBytes > this.maxControllerBytes
      || neededBytes > this.maxTotalBytes
      || unique.size > this.maxEntriesPerController
    ) {
      return {
        version: PERSONAL_FILE_CACHE_VERSION,
        ...(existing ? { bucketId: existing.bucketId } : {}),
        evictionSeq: existing?.evictionSeq ?? 0,
        complete: false,
      };
    }

    const t = this.now();
    let bucket = existing;
    if (!bucket) {
      bucket = {
        controller,
        owner,
        bucketId: this.newId(),
        evictionSeq: 0,
        totalBytes: 0,
        touchedAt: t,
        entries: new Map(),
      };
      this.buckets.set(controller, bucket);
    }

    const protectedKeys = new Set(unique.keys());
    for (const key of protectedKeys) {
      const present = bucket.entries.get(key);
      if (present) this.touchEntry(bucket, present, t);
    }

    for (const item of unique.values()) {
      if (bucket.entries.has(item.key)) continue;
      while (
        bucket.totalBytes + item.accountedBytes > this.maxControllerBytes
        || bucket.entries.size >= this.maxEntriesPerController
      ) {
        if (!this.evictOldestFromBucket(bucket, protectedKeys)) {
          this.scheduleExpiryTimer();
          return {
            version: PERSONAL_FILE_CACHE_VERSION,
            bucketId: bucket.bucketId,
            evictionSeq: bucket.evictionSeq,
            complete: false,
          };
        }
      }
      while (this.totalAccountedBytes + item.accountedBytes > this.maxTotalBytes) {
        if (!this.evictOldestGlobally(bucket, protectedKeys)) {
          this.scheduleExpiryTimer();
          return {
            version: PERSONAL_FILE_CACHE_VERSION,
            bucketId: bucket.bucketId,
            evictionSeq: bucket.evictionSeq,
            complete: false,
          };
        }
      }
      const entry: CachedFileEntry = {
        key: item.key,
        scope: item.scope,
        path: item.path,
        sha256: item.sha256,
        bytes: item.bytes,
        accountedBytes: item.accountedBytes,
        touchedAt: t,
      };
      bucket.entries.set(entry.key, entry);
      bucket.totalBytes += entry.accountedBytes;
      this.totalAccountedBytes += entry.accountedBytes;
    }

    bucket.touchedAt = t;
    this.scheduleExpiryTimer();
    return {
      version: PERSONAL_FILE_CACHE_VERSION,
      bucketId: bucket.bucketId,
      evictionSeq: bucket.evictionSeq,
      complete: true,
    };
  }

  sweep(): void {
    const t = this.now();
    for (const [controller, bucket] of [...this.buckets.entries()]) {
      if (!this.isOwnerCurrent(bucket.owner)
        || (this.isControllerAuthorized && !this.isControllerAuthorized(controller))
        || t - bucket.touchedAt > this.idleMs) {
        this.deleteBucket(controller, bucket);
        continue;
      }
      for (const entry of [...bucket.entries.values()]) {
        if (t - entry.touchedAt > this.idleMs) {
          this.deleteEntry(bucket, entry);
        } else {
          break;
        }
      }
      if (bucket.entries.size === 0) {
        this.deleteBucket(controller, bucket);
      }
    }
    this.scheduleExpiryTimer();
  }

  evictControllers(match: (controller: string) => boolean): void {
    for (const [controller, bucket] of [...this.buckets.entries()]) {
      if (match(controller)) this.deleteBucket(controller, bucket);
    }
    this.scheduleExpiryTimer();
  }

  clear(): void {
    this.buckets.clear();
    this.totalAccountedBytes = 0;
    this.clearExpiryTimer();
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private liveBucket(controller: string): ControllerBucket | undefined {
    const bucket = this.buckets.get(controller);
    if (!bucket) return undefined;
    const t = this.now();
    if (!this.isOwnerCurrent(bucket.owner)
      || (this.isControllerAuthorized && !this.isControllerAuthorized(controller))
      || t - bucket.touchedAt > this.idleMs) {
      this.deleteBucket(controller, bucket);
      this.scheduleExpiryTimer();
      return undefined;
    }
    return bucket;
  }

  private touchEntry(bucket: ControllerBucket, entry: CachedFileEntry, t: number): void {
    bucket.entries.delete(entry.key);
    entry.touchedAt = t;
    bucket.entries.set(entry.key, entry);
  }

  private deleteEntry(bucket: ControllerBucket, entry: CachedFileEntry): void {
    if (!bucket.entries.delete(entry.key)) return;
    bucket.totalBytes -= entry.accountedBytes;
    this.totalAccountedBytes -= entry.accountedBytes;
    bucket.evictionSeq += 1;
  }

  private deleteBucket(controller: string, bucket: ControllerBucket): void {
    if (!this.buckets.delete(controller)) return;
    this.totalAccountedBytes -= bucket.totalBytes;
    bucket.entries.clear();
    bucket.totalBytes = 0;
  }

  private evictOldestFromBucket(bucket: ControllerBucket, protectedKeys: ReadonlySet<string>): boolean {
    for (const entry of bucket.entries.values()) {
      if (protectedKeys.has(entry.key)) continue;
      this.deleteEntry(bucket, entry);
      return true;
    }
    return false;
  }

  private evictOldestGlobally(currentBucket: ControllerBucket, protectedKeys: ReadonlySet<string>): boolean {
    let victimBucket: ControllerBucket | null = null;
    let victimEntry: CachedFileEntry | null = null;
    for (const bucket of this.buckets.values()) {
      for (const entry of bucket.entries.values()) {
        if (bucket === currentBucket && protectedKeys.has(entry.key)) continue;
        if (!victimEntry || entry.touchedAt < victimEntry.touchedAt) {
          victimBucket = bucket;
          victimEntry = entry;
        }
        break;
      }
    }
    if (!victimBucket || !victimEntry) return false;
    this.deleteEntry(victimBucket, victimEntry);
    if (victimBucket !== currentBucket && victimBucket.entries.size === 0) {
      this.deleteBucket(victimBucket.controller, victimBucket);
    }
    return true;
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  private scheduleExpiryTimer(): void {
    this.clearExpiryTimer();
    if (this.disposed || this.buckets.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const bucket of this.buckets.values()) {
      const oldestEntry = bucket.entries.values().next().value as CachedFileEntry | undefined;
      const candidate = oldestEntry ? oldestEntry.touchedAt : bucket.touchedAt;
      if (candidate < earliest) earliest = candidate;
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(1, earliest + this.idleMs + 1 - this.now());
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.sweep();
    }, delayMs);
    (this.expiryTimer as { unref?: () => void }).unref?.();
  }
}

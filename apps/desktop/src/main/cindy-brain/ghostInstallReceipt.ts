import { validByokDownloadHosts } from '../../shared/byokBridgeDownloadHosts.js';
import { validMarketRouteChange, type MarketRouteChange } from '../plugin-market/ledger.js';
import { samePersistedDigest } from '../restartStableIdentityCore.js';
import { acquireApprovalLockSync, withApprovalLock } from './ghostApprovalLock.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  readBoundedFileNoFollowWithStat,
  readBoundedFileNoFollowSync,
  readBoundedFileNoFollowSyncWithStat,
  type BoundedFileRead,
} from '../utils/readBoundedFile.js';
import { composerPetApproval, getGhostSelfUpdateRepository, getPluginHostUi, isValidPluginNamespace, isValidPluginResourceId, messageActionApproval } from '@cindy/plugin-protocol';
import { validSimulatorMigration } from '../../shared/simulatorIdentityMigration.js';

import {
  createPluginLogicalIdentity,
  hasDeliveryNamespace,
  isValidPluginInstallRelId,
  isValidPluginStoragePart,
  parsePluginInstallRelId,
  parsePluginStoragePart,
  PLUGIN_NS_INSTALL_ROOT,
  pluginInstanceInstallRelId,
  pluginInstallRelId,
  pluginInstallStoragePart,
  pluginStoragePart,
} from '../../shared/pluginIdentity.js';
import {
  GHOST_ICON_MAX_DATA_URL_BYTES,
  GHOST_LOCALE_MAX_BYTES,
  GHOST_SKILL_MD_MAX_BYTES,
  declaredAutoApproveTools,
  declaredGhostCindyModelActions,
  declaredGhostHarnesses,
  type GhostCindyModelsAction,
  isGhostRuntimeControlPoint,
  ghostManifestToAuthorFormat,
  isValidGhostId,
  isGhostInstallApprovalToken,
  validateGhostManifestLocaleResource,
  validateNormalizedGhostManifest,
  type GhostManifest,
  type GhostManifestLocaleResource,
  type GhostTrustInfo,
} from '../../shared/ghost.js';
import {
  classifyGhostDirEntry,
  classifyGhostDirEntrySync,
  collectGhostContentFiles,
  hashGhostContentFiles,
  isRegularGhostDirEntry,
  resolveGhostContentPath,
} from './ghostContentTree.js';
import { isPathInsideDir } from './dirDeposit.js';
import { checkSkillMdConsistency } from './skillSlot.js';
import {
  mutateGhostSnapshotWithStableParent,
  type GhostSnapshotMutationRequest,
} from './ghostSnapshotCapability.js';

const RECEIPT_SCHEMA_VERSION = 2;
const MAX_RECEIPT_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_MUTATION_BYTES = 64 * 1024;
const MAX_ICON_DATA_URL_BYTES = GHOST_ICON_MAX_DATA_URL_BYTES;
const MAX_MIGRATION_LEDGER_BYTES = 64 * 1024;

export interface ApprovedPluginSkillSnapshot {
  relId: string;
  revision: string;
  root: string;
  skillContentSha256: Readonly<Record<string, string>>;
}

export function assertManagedPluginParentSync(
  root: string,
  relPath: string,
  createMissing = false,
): boolean {
  const segments = relPath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' ||
      segment.includes('\\') || segment.includes(path.sep))) {
    throw new Error('invalid managed plugin path');
  }
  let parent = root;
  for (const segment of segments.slice(0, -1)) {
    parent = path.join(parent, segment);
    try {
      const kind = classifyGhostDirEntrySync(parent);
      if (kind !== 'directory') throw new Error('managed plugin parent is not a real directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!createMissing) return false;
      try {
        fs.mkdirSync(parent);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST' ||
            classifyGhostDirEntrySync(parent) !== 'directory') throw mkdirError;
      }
    }
  }
  return true;
}
const ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_CACHED_ICON_DATA_URLS = 64;
const MAX_CACHED_ICON_DATA_URL_BYTES = 4 * 1024 * 1024;
const validatedIconDataUrls = new Set<string>();
let cachedIconDataUrlBytes = 0;

function isValidIconDataUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (validatedIconDataUrls.has(value)) {
    validatedIconDataUrls.delete(value);
    validatedIconDataUrls.add(value);
    return true;
  }
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MAX_ICON_DATA_URL_BYTES || !ICON_DATA_URL_RE.test(value)) return false;
  while (validatedIconDataUrls.size >= MAX_CACHED_ICON_DATA_URLS ||
      cachedIconDataUrlBytes + bytes > MAX_CACHED_ICON_DATA_URL_BYTES) {
    const oldest = validatedIconDataUrls.values().next().value;
    if (oldest === undefined) break;
    validatedIconDataUrls.delete(oldest);
    cachedIconDataUrlBytes -= Buffer.byteLength(oldest, 'utf8');
  }
  validatedIconDataUrls.add(value);
  cachedIconDataUrlBytes += bytes;
  return true;
}

const MAX_PARSED_RECEIPT_CACHE_ENTRIES = 64;
const MAX_PARSED_RECEIPT_CACHE_BYTES = 24 * 1024 * 1024;
interface CachedParsedReceipt {
  expectedGhostId: string;
  rawBytes: Buffer;
  receipt: GhostInstallReceipt;
  retainedBytes: number;
}
const parsedReceiptCache = new Map<string, CachedParsedReceipt>();
let cachedParsedReceiptBytes = 0;

let syncReceiptScratchBuffer: Buffer | null = null;
let syncReceiptScratchInUse = false;

function acquireSyncReceiptScratchBuffer(size: number): Buffer {
  if (size <= 0) return Buffer.alloc(0);
  if (!syncReceiptScratchBuffer || syncReceiptScratchBuffer.byteLength < size) {
    let nextSize = 64 * 1024;
    while (nextSize < size && nextSize < MAX_RECEIPT_BYTES) nextSize *= 2;
    syncReceiptScratchBuffer = Buffer.allocUnsafe(Math.min(nextSize, MAX_RECEIPT_BYTES));
  }
  return syncReceiptScratchBuffer;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value as Record<string, unknown>)) {
    deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

function evictParsedReceipt(cacheKey: string): void {
  const existing = parsedReceiptCache.get(cacheKey);
  if (!existing) return;
  parsedReceiptCache.delete(cacheKey);
  cachedParsedReceiptBytes -= existing.retainedBytes;
}

function storeParsedReceipt(
  cacheKey: string,
  expectedGhostId: string,
  rawBytes: Buffer,
  receipt: GhostInstallReceipt,
): void {
  evictParsedReceipt(cacheKey);
  const iconBytes = receipt.iconDataUrl ? Buffer.byteLength(receipt.iconDataUrl, 'utf8') : 0;
  const retainedBytes = rawBytes.byteLength + iconBytes;
  if (retainedBytes > MAX_PARSED_RECEIPT_CACHE_BYTES) return;
  while (
    parsedReceiptCache.size >= MAX_PARSED_RECEIPT_CACHE_ENTRIES ||
    cachedParsedReceiptBytes + retainedBytes > MAX_PARSED_RECEIPT_CACHE_BYTES
  ) {
    const oldest = parsedReceiptCache.keys().next().value;
    if (oldest === undefined) break;
    evictParsedReceipt(oldest);
  }
  parsedReceiptCache.set(cacheKey, {
    expectedGhostId,
    rawBytes: Buffer.from(rawBytes),
    receipt: deepFreeze(receipt),
    retainedBytes,
  });
  cachedParsedReceiptBytes += retainedBytes;
}

export interface GhostInstallReceipt {
  simulatorPreviousRelId?: string;
  simulatorMarketRelease?: { pluginId: string; releaseId: string; previousPackageSha256: string };
  taskCapabilityApproved?: true;
  targetCapabilityApproved?: true;
  uiCapabilityApproved?: true;
  unavailableUiResources?: true;
  delegationCapabilityApproved?: true;
  approvedControlPoints?: string[];
  approvedAutoTools?: string[];
  observeCapabilityApproved?: true;
  companionsCapabilityApproved?: true;
  approvedCindyModelActions?: GhostCindyModelsAction[];
  approvedHarnesses?: string[];
  approvedByokModelRelay?: string[];
  declaredDownloadHosts?: string[];
  approvedRuntimeDefaultOn?: boolean;
  approvedComposerPet?: string;
  approvedMessageActions?: string;
  approvedFileOpenerExtensions?: string[];
  approvedSelfUpdate?: string;
  checksCapabilityApproved?: true;
  schemaVersion: typeof RECEIPT_SCHEMA_VERSION;
  id: string;
  namespace?: string | null;
  revision: string;
  manifest: GhostManifest;
  localeResources: Record<string, GhostManifestLocaleResource>;
  enabled: boolean;
  trust: GhostTrustInfo;
  packageSha256?: string;
  installOrigin?: string;
  legacyFirstPartyEligible?: boolean;
  skillContentSha256: Record<string, string>;
  iconDataUrl?: string;
}

export type GhostInstallReceiptReadResult =
  | { state: 'approved'; receipt: GhostInstallReceipt }
  | { state: 'legacy-unapproved' }
  | { state: 'invalid'; reason: string; fingerprint?: string; legacyFingerprint?: string };

export type GhostInstallReceiptRecoveryReadResult =
  | { state: 'approved'; receipt: GhostInstallReceipt }
  | { state: 'missing' }
  | Extract<GhostInstallReceiptReadResult, { state: 'invalid' }>
  | { state: 'unreadable'; reason: string };

export function matchesUninstallApproval(
  current: GhostInstallReceiptRecoveryReadResult, approval?: string, fingerprint?: string, allowMissing = true,
): boolean {
  if (current.state === 'missing') return allowMissing;
  if (current.state === 'approved') return approval === 'approved:' + current.receipt.revision;
  if (current.state !== 'invalid' || approval !== 'invalid' || !current.fingerprint) return false;
  return samePersistedDigest(
    current.fingerprint,
    current.legacyFingerprint ?? current.fingerprint,
    fingerprint,
  );
}

export interface GhostLegacyMigrationLedger {
  version: 1;
  migratedAt: string;
  migratedIds: string[];
  failedIds?: string[];
  state?: 'in-progress' | 'completed';
  pendingIds?: string[];
  recoveryApprovalProjectionSha256ById?: Record<string, string>;
}

export type GhostPendingMutation =
  | {
      kind: 'install';
      packageSha256: string;
      receiptRevision?: string;
      clearBuiltinTombstone?: boolean;
      marketRouteChange?: MarketRouteChange;
    }
  | {
      kind: 'update';
      packageSha256: string;
      backupDirName: string;
      receiptRevision?: string;
      phase?: 'prepared' | 'backed-up' | 'published';
      oldPackageSha256?: string;
      sourceStateArchiveId?: string;
      marketRouteChange?: MarketRouteChange;
      simulatorPreviousRelId?: string;
    }
  | { kind: 'uninstall'; builtinTombstone?: boolean; privateStateStoragePart?: string; trashId?: string; approval?: string; approvalFingerprint?: string };

function validUninstallApprovalFingerprint(approval: unknown, fingerprint: unknown): fingerprint is string {
  return approval === 'invalid' && typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint);
}

function validUninstallStoragePart(id: string, value: unknown): value is string {
  const target = parsePluginInstallRelId(id);
  return target !== null && isValidPluginStoragePart(value) && (
    value === pluginInstallStoragePart(id) ||
    validSimulatorMigration(pluginInstanceInstallRelId(value), target.ghostId, target.namespace)
  );
}

export type GhostPendingMutationReadResult =
  | { state: 'valid'; mutation: GhostPendingMutation }
  | { state: 'missing' }
  | { state: 'invalid'; reason: string }
  | { state: 'unreadable'; reason: string };

export function isValidGhostSourceStateArchiveId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (/^arch_[a-f0-9]{32}$/.test(value)) return true;
  const identity = parsePluginStoragePart(value);
  return identity !== null && pluginStoragePart(identity) === value &&
    identity.namespace !== null && identity.namespace.startsWith('cindy-archive-') &&
    isRevision(identity.namespace.slice('cindy-archive-'.length));
}

export type GhostPendingMutationListResult =
  { state: 'ok'; ids: string[]; blocked: boolean } | { state: 'unreadable'; reason: string };

export class GhostInstallReceiptStore {
  constructor(
    private readonly getRootDir: () => string,
    private readonly mutateSnapshot: (
      request: GhostSnapshotMutationRequest,
      assertCurrent?: () => void,
    ) => Promise<void> = mutateGhostSnapshotWithStableParent,
  ) {}

  rootDir(): string {
    return path.resolve(this.getRootDir());
  }

  private assertPathParentSync(absPath: string, createMissing = false, root = this.rootDir()): boolean {
    return assertManagedPluginParentSync(
      root,
      path.relative(root, absPath).split(path.sep).join('/'),
      createMissing,
    );
  }

  private receiptRelId(receipt: { id: string; namespace?: string | null }): string {
    return pluginInstallRelId(
      createPluginLogicalIdentity(
        hasDeliveryNamespace(receipt) ? receipt.namespace : null,
        receipt.id,
      ),
    );
  }

  private realRootDirSync(): string {
    return fs.realpathSync(this.rootDir());
  }

  read(id: string, observeFile?: (file: string, stat: fs.BigIntStats) => void): GhostInstallReceiptReadResult {
    const result = this.readForRecovery(id, observeFile, true);
    if (result.state === 'approved') return result;
    if (result.state === 'missing') return { state: 'legacy-unapproved' };
    return result.state === 'invalid' ? result : { state: 'invalid', reason: result.reason };
  }

  async readAsync(id: string): Promise<GhostInstallReceiptReadResult> {
    const root = this.rootDir();
    const receiptPath = this.receiptPath(id, root);
    let read: BoundedFileRead | null;
    let cacheKey: string | undefined;
    try {
      let parent = root;
      for (const segment of id.split('/').slice(0, -1)) {
        parent = path.join(parent, segment);
        if (await classifyGhostDirEntry(parent) !== 'directory') {
          throw new Error('managed plugin parent is not a real directory');
        }
      }
      const realRoot = await fs.promises.realpath(root);
      cacheKey = `${realRoot}\0${id}`;
      read = await readBoundedFileNoFollowWithStat(receiptPath, MAX_RECEIPT_BYTES, {
        nonBlocking: true,
        containWithin: realRoot,
      });
      return this.parseReceiptRead(id, receiptPath, read, cacheKey);
    } catch (error) {
      if (cacheKey) evictParsedReceipt(cacheKey);
      return (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? { state: 'legacy-unapproved' }
        : { state: 'invalid', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  captureLegacyFirstPartyEligibilitySync(id: string, expectedRevision: string): void {
    const identity = parsePluginInstallRelId(id);
    using lock = acquireApprovalLockSync(this.rootDir(), id);
    const read = this.readForRecovery(id);
    if (!identity || identity.namespace !== null || read.state !== 'approved' ||
        read.receipt.revision !== expectedRevision || hasDeliveryNamespace(read.receipt)) {
      throw new Error('legacy qualification requires the exact censused root approval');
    }
    const target = this.receiptPath(id);
    this.assertPathParentSync(target);
    const root = this.realRootDirSync();
    const temp = path.join(root, '.legacy-qualification-' + crypto.randomBytes(12).toString('hex') + '.tmp');
    const receipt = {
      ...read.receipt, legacyFirstPartyEligible: true,
      manifest: ghostManifestToAuthorFormat(read.receipt.manifest),
    };
    try {
      fs.writeFileSync(temp, JSON.stringify(receipt, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      fs.renameSync(temp, target);
    } finally {
      try {
        fs.rmSync(temp, { force: true });
      } catch (error) {
        void error;
      }
    }
  }

  readForRecovery(
    id: string,
    observeFile?: (file: string, stat: fs.BigIntStats) => void,
    fingerprintInvalid = false,
  ): GhostInstallReceiptRecoveryReadResult {
    const root = this.rootDir();
    const receiptPath = this.receiptPath(id, root);
    let cacheKey: string | undefined;
    let sawFile = false;
    const useScratch = !syncReceiptScratchInUse;
    if (useScratch) syncReceiptScratchInUse = true;
    try {
      if (!this.assertPathParentSync(receiptPath, false, root)) {
        return { state: 'missing' };
      }
      if (fingerprintInvalid) {
        const kind = classifyCleanupEntrySync(receiptPath);
        if (kind === 'missing') return { state: 'missing' };
        if (kind !== 'file') {
          return { state: 'unreadable', reason: 'receipt path is not a regular file' };
        }
        sawFile = true;
      }
      const realRoot = fs.realpathSync(root);
      cacheKey = `${realRoot}\0${id}`;
      const read = readBoundedFileNoFollowSyncWithStat(receiptPath, MAX_RECEIPT_BYTES, {
        containWithin: realRoot,
        ...(useScratch ? { acquireBuffer: acquireSyncReceiptScratchBuffer } : {}),
      });
      if (!read) {
        if (fingerprintInvalid && classifyCleanupEntrySync(receiptPath) !== 'file') {
          return { state: 'unreadable', reason: 'receipt path is not a regular file' };
        }
        return this.parseReceiptBytes(id, null, cacheKey);
      }
      observeFile?.(receiptPath, read.stat);
      return fingerprintInvalid
        ? this.parseReceiptRead(id, receiptPath, read, cacheKey)
        : this.parseReceiptBytes(id, read.bytes, cacheKey);
    } catch (error) {
      if (cacheKey) evictParsedReceipt(cacheKey);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return sawFile
          ? { state: 'unreadable', reason: 'receipt changed while reading' }
          : { state: 'missing' };
      }
      return {
        state: 'unreadable',
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (useScratch) syncReceiptScratchInUse = false;
    }
  }

  private parseReceiptRead(id: string, file: string, read: BoundedFileRead | null, cacheKey?: string) {
    const parsed = this.parseReceiptBytes(id, read?.bytes ?? null, cacheKey);
    if (parsed.state !== 'invalid' || !read) return parsed;
    const stat = fs.lstatSync(file, { bigint: true });
    const { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs } = read.stat;
    if (!stat.isFile() || !dev || !ino || stat.dev !== dev || stat.ino !== ino || stat.size !== size ||
        stat.mtimeNs !== mtimeNs || stat.ctimeNs !== ctimeNs || stat.birthtimeNs !== birthtimeNs) return parsed;
    const legacyFingerprint = crypto.createHash('sha256')
      .update([dev, ino, size, ''].join(':'))
      .update(read.bytes)
      .digest('hex');
    const fingerprint = process.platform !== 'win32' && birthtimeNs > 0n
      ? crypto.createHash('sha256')
        .update(['v2', ino, birthtimeNs, size, ''].join(':'))
        .update(read.bytes)
        .digest('hex')
      : legacyFingerprint;
    return { ...parsed, fingerprint, legacyFingerprint };
  }

  private parseReceiptBytes(
    id: string,
    bytes: Buffer | null,
    cacheKey?: string,
  ): Extract<GhostInstallReceiptReadResult, { state: 'approved' | 'invalid' }> {
    if (!bytes) {
      if (cacheKey) evictParsedReceipt(cacheKey);
      return { state: 'invalid', reason: 'receipt 不是普通文件或超过大小上限' };
    }
    const expectedGhostId = parsePluginInstallRelId(id)?.ghostId ?? id;
    if (cacheKey) {
      const cached = parsedReceiptCache.get(cacheKey);
      if (
        cached &&
        cached.expectedGhostId === expectedGhostId &&
        cached.rawBytes.byteLength === bytes.byteLength &&
        cached.rawBytes.equals(bytes)
      ) {
        parsedReceiptCache.delete(cacheKey);
        parsedReceiptCache.set(cacheKey, cached);
        return { state: 'approved', receipt: cached.receipt };
      }
    }
    const text = bytes.toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      if (cacheKey) evictParsedReceipt(cacheKey);
      return { state: 'invalid', reason: error instanceof Error ? error.message : String(error) };
    }
    const validated = validateReceipt(parsed, expectedGhostId);
    if (!validated.ok) {
      if (cacheKey) evictParsedReceipt(cacheKey);
      return { state: 'invalid', reason: validated.reason };
    }
    if (cacheKey) {
      storeParsedReceipt(cacheKey, expectedGhostId, bytes, validated.receipt);
    }
    return { state: 'approved', receipt: validated.receipt };
  }

  async write(
    receipt: GhostInstallReceipt,
    options: { skillSourceDir?: string; requireSkillSnapshot?: boolean; relId?: string; assertCurrent?: () => void;
      publishWithPackage?: (publishReceipt: () => void) => void } = {},
  ): Promise<void> {
    const validated = validateReceipt(receipt, receipt.id);
    if (!validated.ok)
      throw new Error(`refusing to write invalid ghost receipt: ${validated.reason}`);

    const root = this.rootDir();
    const relId = options.relId ?? this.receiptRelId(receipt);
    if (parsePluginInstallRelId(relId)?.ghostId !== receipt.id) {
      throw new Error('ghost receipt relId does not match receipt id');
    }
    const receiptFile = this.receiptPath(relId);
    options.assertCurrent?.();
    fs.mkdirSync(root, { recursive: true });
    this.assertPathParentSync(receiptFile, true);
    const target = receiptFile;
    const temp = path.join(
      root,
      `.${this.receiptRelId(receipt).replaceAll('/', '.')}-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    const persistedReceipt = {
      ...validated.receipt,
      manifest: ghostManifestToAuthorFormat(validated.receipt.manifest),
    };
    try {
      await withApprovalLock(root, relId, async () => {
        options.assertCurrent?.();
        if (validated.receipt.enabled || options.requireSkillSnapshot !== false) {
          try {
            await this.ensureSkillSnapshot(receipt, relId, options.skillSourceDir, options.assertCurrent);
          } catch (error) {
            if (options.requireSkillSnapshot !== false) throw error;
          }
        }
        options.assertCurrent?.();
        if (!this.hasMigrationLedger()) {
          await this.ensureMigrationMarker(relId);
        }
        options.assertCurrent?.();
        await fs.promises.writeFile(temp, `${JSON.stringify(persistedReceipt, null, 2)}\n`, {
          encoding: 'utf8',
          flag: 'wx',
          mode: 0o600,
        });
        if (options.assertCurrent) {
          options.assertCurrent();
          const publish = () => fs.renameSync(temp, target);
          if (options.publishWithPackage) options.publishWithPackage(publish);
          else publish();
        } else await fs.promises.rename(temp, target);
      });
    } finally {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    }
    await this.pruneStaleSkillSnapshots(receipt);
  }

  async remove(
    id: string,
    expectedApproval?: string,
    fingerprint?: string,
    expectedSameRunLegacyFingerprint?: string,
  ): Promise<void> {
    if (expectedApproval !== undefined) {
      const root = this.rootDir();
      return withApprovalLock(root, id, async () => {
        const readCurrent = () => {
          if (this.rootDir() !== root) throw new Error('Plugin approval root changed');
          const current = this.readForRecovery(id, undefined, true);
          const confirmed = expectedApproval.startsWith('approved:') || expectedApproval === 'invalid';
          if (!matchesUninstallApproval(current, expectedApproval, fingerprint, !confirmed) ||
              (expectedSameRunLegacyFingerprint !== undefined && current.state === 'invalid' &&
                current.legacyFingerprint !== expectedSameRunLegacyFingerprint)) {
            throw new Error('Cannot identify the installed approval');
          }
          return current;
        };
        const current = readCurrent();
        if (current.state === 'missing') return;
        const assertCurrent = () => { readCurrent(); };
        await this.removeSkillSnapshots(id, current.state === 'approved' ? current.receipt.revision : undefined, assertCurrent);
        assertCurrent();
        this.removeSync(id);
      });
    }
    const root = this.rootDir();
    return withApprovalLock(root, id, async () => {
      const receiptPath = this.receiptPath(id);
      if (!this.assertPathParentSync(receiptPath)) return;
      const receiptKind = await classifyCleanupEntry(receiptPath);
      if (receiptKind === 'missing') {
      } else if (receiptKind !== 'file') {
        throw new Error(`ghost receipt path is not a regular file: ${receiptPath}`);
      } else {
        await fs.promises.rm(receiptPath, { force: true });
        try {
          evictParsedReceipt(`${await fs.promises.realpath(this.rootDir())}\0${id}`);
        } catch {
        }
      }
      await this.removeSkillSnapshots(id);
    });
  }

  private async removeSkillSnapshots(id: string, revision?: string, assertCurrent?: () => void): Promise<void> {
    const snapshotPath = await this.assertManagedSnapshotParent(id, { createMissing: false, assertCurrent });
    if (!snapshotPath) return;
    if (revision && await classifyCleanupEntry(path.join(snapshotPath, revision)) === 'missing') return;
    const parentDir = revision ? snapshotPath : path.dirname(snapshotPath);
    const parentStats = await fs.promises.lstat(parentDir, { bigint: true });
    await this.mutateSnapshot({
      parentDir,
      expectedParent: {
        realPath: await fs.promises.realpath(parentDir),
        dev: parentStats.dev,
        ino: parentStats.ino,
      },
      operation: 'remove',
      targetName: revision ?? id.split('/').at(-1)!,
    }, assertCurrent);
  }

  removeSync(id: string): void {
    const receiptPath = this.receiptPath(id);
    if (!this.assertPathParentSync(receiptPath)) return;
    const receiptKind = classifyCleanupEntrySync(receiptPath);
    if (receiptKind === 'missing') {
    } else if (receiptKind !== 'file') {
      throw new Error(`ghost receipt path is not a regular file: ${receiptPath}`);
    } else {
      fs.rmSync(receiptPath, { force: true });
      try {
        evictParsedReceipt(`${this.realRootDirSync()}\0${id}`);
      } catch {
      }
    }
    const snapshotPath = this.assertManagedSnapshotParentSync(id, { createMissing: false });
    if (!snapshotPath) return;
  }

  skillSnapshotRoot(id: string, revision: string): string {
    if (!isValidPluginInstallRelId(id) || !isRevision(revision)) {
      throw new Error('invalid ghost skill snapshot identity');
    }
    return path.join(this.rootDir(), 'skill-snapshots', ...id.split('/'), revision);
  }

  private async assertManagedSnapshotParent(
    id: string,
    opts: { createMissing: boolean; assertCurrent?: () => void },
  ): Promise<string | null> {
    if (!isValidPluginInstallRelId(id)) throw new Error('invalid ghost id for snapshot path');
    const root = this.rootDir();
    let current = root;
    for (const segment of ['skill-snapshots', ...id.split('/')]) {
      current = path.join(current, segment);
      let kind: Awaited<ReturnType<typeof classifyGhostDirEntry>> | null;
      try {
        kind = await classifyGhostDirEntry(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        kind = null;
      }
      if (kind === null) {
        if (!opts.createMissing) return null;
        opts.assertCurrent?.();
        await fs.promises.mkdir(current);
        continue;
      }
      if (kind !== 'directory') {
        throw new Error(
          `skill snapshot path segment is not a real directory: ${segment} (${kind})`,
        );
      }
    }
    const [realRoot, realParent] = await Promise.all([
      fs.promises.realpath(root),
      fs.promises.realpath(current),
    ]);
    if (!isPathInsideDir(realRoot, realParent)) {
      throw new Error('skill snapshot parent escaped the approval state root');
    }
    return current;
  }

  private assertManagedSnapshotParentSync(
    id: string,
    opts: { createMissing: boolean },
  ): string | null {
    if (!isValidPluginInstallRelId(id)) throw new Error('invalid ghost id for snapshot path');
    const root = this.rootDir();
    let current = root;
    for (const segment of ['skill-snapshots', ...id.split('/')]) {
      current = path.join(current, segment);
      let kind: ReturnType<typeof classifyGhostDirEntrySync> | null;
      try {
        kind = classifyGhostDirEntrySync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        kind = null;
      }
      if (kind === null) {
        if (!opts.createMissing) return null;
        fs.mkdirSync(current);
        continue;
      }
      if (kind !== 'directory') {
        throw new Error(
          `skill snapshot path segment is not a real directory: ${segment} (${kind})`,
        );
      }
    }
    const realRoot = fs.realpathSync(root);
    const realParent = fs.realpathSync(current);
    if (!isPathInsideDir(realRoot, realParent)) {
      throw new Error('skill snapshot parent escaped the approval state root');
    }
    return current;
  }

  private migrationLedgerPath(): string {
    return path.join(this.rootDir(), '.legacy-migration.json');
  }

  readMigrationLedger(): GhostLegacyMigrationLedger | null {
    try {
      const bytes = readBoundedFileNoFollowSync(
        this.migrationLedgerPath(),
        MAX_MIGRATION_LEDGER_BYTES,
        { containWithin: this.realRootDirSync() },
      );
      if (bytes === null) return null;
      const raw = JSON.parse(
        bytes.toString('utf8'),
      ) as GhostLegacyMigrationLedger;
      if (
        !raw ||
        raw.version !== 1 ||
        typeof raw.migratedAt !== 'string' ||
        !isValidUniqueGhostIdArray(raw.migratedIds)
      ) {
        return null;
      }
      if (raw.state !== undefined && raw.state !== 'in-progress' && raw.state !== 'completed') {
        return null;
      }
      if (raw.failedIds !== undefined && !isValidUniqueGhostIdArray(raw.failedIds)) return null;
      if (
        raw.state === 'in-progress' &&
        (!isValidUniqueGhostIdArray(raw.pendingIds) || raw.pendingIds.length === 0)
      ) {
        return null;
      }
      if (raw.state !== 'in-progress' && raw.pendingIds !== undefined) return null;
      if (
        raw.recoveryApprovalProjectionSha256ById !== undefined &&
        (typeof raw.recoveryApprovalProjectionSha256ById !== 'object' ||
          raw.recoveryApprovalProjectionSha256ById === null ||
          Array.isArray(raw.recoveryApprovalProjectionSha256ById) ||
          Object.keys(raw.recoveryApprovalProjectionSha256ById).some(
            (k) => !isValidGhostId(k) || !/^[a-f0-9]{64}$/.test(raw.recoveryApprovalProjectionSha256ById![k]),
          ))
      ) {
        return null;
      }
      return raw;
    } catch {
      return null;
    }
  }

  migrationDoorClosed(): boolean {
    if (!this.hasMigrationLedger()) return false;
    const ledger = this.readMigrationLedger();
    return ledger === null || ledger.state !== 'in-progress';
  }

  hasMigrationLedger(): boolean {
    try {
      fs.lstatSync(this.migrationLedgerPath());
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  private migrationMarkerPath(id: string): string {
    if (!isValidPluginInstallRelId(id)) throw new Error('invalid ghost id for migration marker path');
    return path.join(this.rootDir(), `.migrated-${id.replaceAll('/', '.')}`);
  }

  async ensureMigrationMarker(id: string): Promise<boolean> {
    const initialState = this.migrationMarkerState(id);
    if (initialState.state === 'present') return false;
    if (initialState.state === 'unavailable') throw initialState.error;
    const root = this.rootDir();
    await fs.promises.mkdir(root, { recursive: true });
    const target = this.migrationMarkerPath(id);
    const temp = path.join(root, `.migrated-${id.replaceAll('/', '.')}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(temp, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      try {
        await fs.promises.link(temp, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          return false;
        }
        if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
          const stateBeforeRename = this.migrationMarkerState(id);
          if (stateBeforeRename.state === 'present') return false;
          if (stateBeforeRename.state === 'unavailable') throw stateBeforeRename.error;
          await fs.promises.rename(temp, target);
        } else {
          throw error;
        }
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw error;
    } finally {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    }
  }

  hasMigrationMarker(id: string): boolean {
    return this.migrationMarkerState(id).state !== 'missing';
  }

  private migrationMarkerState(
    id: string,
  ):
    | { state: 'present' }
    | { state: 'missing' }
    | { state: 'unavailable'; error: unknown } {
    try {
      fs.lstatSync(this.migrationMarkerPath(id));
      return { state: 'present' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { state: 'missing' };
      }
      return { state: 'unavailable', error };
    }
  }

  async removeMigrationMarker(id: string): Promise<void> {
    await fs.promises.rm(this.migrationMarkerPath(id), { force: true });
  }

  async writeMigrationLedger(ledger: GhostLegacyMigrationLedger, assertCurrent?: () => void): Promise<void> {
    assertCurrent?.();
    const root = this.rootDir();
    await fs.promises.mkdir(root, { recursive: true });
    const target = this.migrationLedgerPath();
    const temp = path.join(
      root,
      `.legacy-migration-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    try {
      await fs.promises.writeFile(temp, `${JSON.stringify(ledger, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      assertCurrent?.();
      await fs.promises.rename(temp, target);
    } finally {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    }
  }

  pendingMutationPath(id: string): string {
    const identity = parsePluginInstallRelId(id);
    if (!identity) throw new Error('invalid ghost id for pending mutation path');
    return path.join(
      this.rootDir(),
      ...id.split('/').slice(0, -1),
      `.pending-${identity.ghostId}.json`,
    );
  }

  async writePendingMutation(id: string, entry: GhostPendingMutation): Promise<void> {
    if (entry.kind === 'uninstall' && entry.approvalFingerprint !== undefined &&
        !validUninstallApprovalFingerprint(entry.approval, entry.approvalFingerprint)) {
      throw new Error('journal uninstall approval fingerprint is invalid');
    }
    if (entry.kind === 'uninstall' && entry.trashId !== undefined && !isRevision(entry.trashId)) {
      throw new Error('journal uninstall trash identity is invalid');
    }
    if (entry.kind === 'uninstall' && entry.privateStateStoragePart !== undefined &&
        !validUninstallStoragePart(id, entry.privateStateStoragePart)) {
      throw new Error('journal uninstall storage identity is invalid');
    }
    if (entry.kind === 'update' && entry.sourceStateArchiveId !== undefined &&
        (!isValidGhostSourceStateArchiveId(entry.sourceStateArchiveId) ||
          entry.receiptRevision === undefined)) {
      throw new Error('journal source state archive identity is invalid');
    }
    if (entry.kind !== 'uninstall' && entry.marketRouteChange !== undefined &&
        (!entry.receiptRevision || !validMarketRouteChange(entry.marketRouteChange, id, entry.packageSha256))) {
      throw new Error('Invalid market installation intent');
    }
    const root = this.rootDir();
    const target = this.pendingMutationPath(id);
    fs.mkdirSync(root, { recursive: true });
    this.assertPathParentSync(target, true);
    const temp = path.join(
      root,
      `.pending-${id.replaceAll('/', '.')}-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    if (entry.kind === 'uninstall' && entry.approval === undefined) {
      const current = this.readForRecovery(id, undefined, true);
      if (current.state === 'unreadable') throw new Error('Cannot identify the installed approval');
      entry = { ...entry, approval: current.state === 'approved' ? 'approved:' + current.receipt.revision :
        current.state === 'missing' ? 'legacy-unapproved' : current.state };
    }
    const version = entry.kind === 'uninstall' && entry.trashId !== undefined ? 2 : 1;
    try {
      await fs.promises.writeFile(temp, `${JSON.stringify({ version, id, ...entry })}\n`, {
        encoding: 'utf8',
        flag: 'wx',
        mode: 0o600,
      });
      await fs.promises.rename(temp, target);
    } finally {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
    }
  }

  async clearPendingMutation(id: string): Promise<void> {
    const target = this.pendingMutationPath(id);
    if (this.assertPathParentSync(target)) {
      await fs.promises.rm(target, { force: true });
    }
  }

  clearPendingMutationSync(id: string): void {
    const target = this.pendingMutationPath(id);
    if (this.assertPathParentSync(target)) {
      fs.rmSync(target, { force: true });
    }
  }

  readPendingMutationSync(id: string): GhostPendingMutationReadResult {
    let raw: Record<string, unknown>;
    const markerPath = this.pendingMutationPath(id);
    let bytes: Buffer | null;
    try {
      if (!this.assertPathParentSync(markerPath)) {
        return { state: 'missing' };
      }
      bytes = readBoundedFileNoFollowSync(markerPath, MAX_PENDING_MUTATION_BYTES, {
        containWithin: this.realRootDirSync(),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
      return {
        state: 'unreadable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (!bytes) {
      return { state: 'invalid', reason: 'journal is not a regular file or exceeds size limit' };
    }
    const text = bytes.toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      return { state: 'invalid', reason: error instanceof Error ? error.message : String(error) };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { state: 'invalid', reason: 'journal must be an object' };
    }
    raw = parsed as Record<string, unknown>;
    const trashId = raw.trashId;
    const detachedUninstall = raw.kind === 'uninstall' && typeof trashId === 'string' && isRevision(trashId);
    if (raw.version !== (detachedUninstall ? 2 : 1) || raw.id !== id || (trashId !== undefined && !detachedUninstall)) {
      return { state: 'invalid', reason: 'journal version/id mismatch' };
    }
    if (raw.kind === 'uninstall') {
      if (raw.builtinTombstone !== undefined && typeof raw.builtinTombstone !== 'boolean') {
        return { state: 'invalid', reason: 'journal builtinTombstone is invalid' };
      }
      if (raw.approval !== undefined && !isGhostInstallApprovalToken(raw.approval)) {
        return { state: 'invalid', reason: 'journal uninstall approval is invalid' };
      }
      const fingerprint = raw.approvalFingerprint;
      if (fingerprint !== undefined && !validUninstallApprovalFingerprint(raw.approval, fingerprint)) {
        return { state: 'invalid', reason: 'journal uninstall approval fingerprint is invalid' };
      }
      const part = raw.privateStateStoragePart;
      if (part !== undefined && !validUninstallStoragePart(id, part)) {
        return { state: 'invalid', reason: 'journal uninstall storage identity is invalid' };
      }
      return {
        state: 'valid',
        mutation: {
          kind: 'uninstall',
          ...(raw.builtinTombstone === true ? { builtinTombstone: true } : {}),
          ...(part !== undefined ? { privateStateStoragePart: part } : {}),
          ...(detachedUninstall ? { trashId } : {}),
          ...(typeof raw.approval === 'string' ? { approval: raw.approval } : {}),
          ...(fingerprint !== undefined ? { approvalFingerprint: fingerprint } : {}),
        },
      };
    }
    if (typeof raw.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.packageSha256)) {
      return { state: 'invalid', reason: 'journal packageSha256 is invalid' };
    }
    const marketRouteChange = raw.marketRouteChange;
    if (marketRouteChange !== undefined && (typeof raw.receiptRevision !== 'string' ||
        !validMarketRouteChange(marketRouteChange, id, raw.packageSha256))) {
      return { state: 'invalid', reason: 'Invalid market installation intent' };
    }
    if (raw.kind === 'install') {
      if (
        raw.receiptRevision !== undefined &&
        (typeof raw.receiptRevision !== 'string' || !isRevision(raw.receiptRevision))
      ) {
        return { state: 'invalid', reason: 'journal receiptRevision is invalid' };
      }
      if (
        raw.clearBuiltinTombstone !== undefined &&
        typeof raw.clearBuiltinTombstone !== 'boolean'
      ) {
        return { state: 'invalid', reason: 'journal clearBuiltinTombstone is invalid' };
      }
      return {
        state: 'valid',
        mutation: {
          kind: 'install',
          packageSha256: raw.packageSha256,
          ...(marketRouteChange !== undefined ? { marketRouteChange } : {}),
          ...(typeof raw.receiptRevision === 'string'
            ? { receiptRevision: raw.receiptRevision }
            : {}),
          ...(raw.clearBuiltinTombstone === true ? { clearBuiltinTombstone: true } : {}),
        },
      };
    }
    if (
      raw.kind === 'update' &&
      typeof raw.backupDirName === 'string' &&
      isManagedBackupDirName(id, raw.backupDirName)
    ) {
      const phase = raw.phase === undefined ? undefined : raw.phase;
      if (
        phase !== undefined &&
        phase !== 'prepared' &&
        phase !== 'backed-up' &&
        phase !== 'published'
      ) {
        return { state: 'invalid', reason: 'journal update phase is invalid' };
      }
      const oldPackageSha256 = raw.oldPackageSha256;
      const receiptRevision = raw.receiptRevision;
      const sourceStateArchiveId = raw.sourceStateArchiveId;
      const simulatorPreviousRelId = raw.simulatorPreviousRelId;
      if (simulatorPreviousRelId !== undefined &&
          (!validSimulatorMigration(simulatorPreviousRelId, parsePluginInstallRelId(id)?.ghostId ?? '',
            parsePluginInstallRelId(id)?.namespace) || sourceStateArchiveId !== undefined || receiptRevision === undefined)) {
        return { state: 'invalid', reason: 'journal simulator migration identity is invalid' };
      }
      if (sourceStateArchiveId !== undefined &&
          (!isValidGhostSourceStateArchiveId(sourceStateArchiveId) || receiptRevision === undefined)) {
        return { state: 'invalid', reason: 'journal source state archive identity is invalid' };
      }
      if (
        receiptRevision !== undefined &&
        (typeof receiptRevision !== 'string' || !isRevision(receiptRevision))
      ) {
        return { state: 'invalid', reason: 'journal receiptRevision is invalid' };
      }
      if (
        oldPackageSha256 !== undefined &&
        (typeof oldPackageSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(oldPackageSha256))
      ) {
        return { state: 'invalid', reason: 'journal oldPackageSha256 is invalid' };
      }
      return {
        state: 'valid',
        mutation: {
          kind: 'update',
          packageSha256: raw.packageSha256,
          ...(marketRouteChange !== undefined ? { marketRouteChange } : {}),
          backupDirName: raw.backupDirName,
          ...(receiptRevision !== undefined ? { receiptRevision } : {}),
          ...(phase !== undefined ? { phase } : {}),
          ...(oldPackageSha256 !== undefined ? { oldPackageSha256 } : {}),
          ...(sourceStateArchiveId !== undefined ? { sourceStateArchiveId } : {}),
          ...(typeof simulatorPreviousRelId === 'string' ? { simulatorPreviousRelId } : {}),
        },
      };
    }
    return { state: 'invalid', reason: 'journal kind/backupDirName is invalid' };
  }

  listPendingMutationIdsSync(observeDirectory?: (dir: string) => void): GhostPendingMutationListResult {
    let names: string[];
    try {
      observeDirectory?.(this.rootDir());
      names = fs.readdirSync(this.rootDir());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { state: 'ok', ids: [], blocked: false };
      }
      return {
        state: 'unreadable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    const ids: string[] = [];
    let blocked = false;
    for (const name of names) {
      const match = /^\.pending-(.+)\.json$/.exec(name);
      if (!match) continue;
      if (isValidGhostId(match[1])) ids.push(match[1]);
      else blocked = true;
    }
    try {
      const nsRoot = path.join(this.rootDir(), PLUGIN_NS_INSTALL_ROOT);
      observeDirectory?.(nsRoot);
      if (this.assertPathParentSync(path.join(nsRoot, '.pending-scan'))) {
        for (const nsEntry of fs.readdirSync(nsRoot, { withFileTypes: true })) {
          if (!nsEntry.isDirectory() && !nsEntry.isSymbolicLink()) continue;
          const parent = path.join(nsRoot, nsEntry.name);
          if (!this.assertPathParentSync(path.join(parent, '.pending-scan'))) continue;
          observeDirectory?.(parent);
          for (const name of fs.readdirSync(parent)) {
            if (!name.startsWith('.pending-') || !name.endsWith('.json')) continue;
            const ghostId = name.slice('.pending-'.length, -'.json'.length);
            const relId = PLUGIN_NS_INSTALL_ROOT + '/' + nsEntry.name + '/' + ghostId;
            if (isValidPluginInstallRelId(relId)) ids.push(relId);
            else blocked = true;
          }
        }
      }
    } catch (error) {
      return {
        state: 'unreadable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    return { state: 'ok', ids, blocked };
  }

  private receiptPath(id: string, root = this.rootDir()): string {
    if (!isValidPluginInstallRelId(id)) throw new Error('invalid ghost id for receipt path');
    return path.join(root, ...id.split('/').slice(0, -1), `${id.split('/').at(-1)}.json`);
  }

  private async ensureSkillSnapshot(
    receipt: GhostInstallReceipt,
    relId: string,
    skillSourceDir: string | undefined,
    assertCurrent?: () => void,
  ): Promise<void> {
    const items = receipt.manifest.skill?.items ?? [];
    if (items.length === 0) return;
    const snapshotsRoot = path.join(this.rootDir(), 'skill-snapshots');
    assertCurrent?.();
    try { await fs.promises.mkdir(snapshotsRoot, { recursive: false }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const snapshotParent = await this.assertManagedSnapshotParent(relId, { createMissing: true, assertCurrent });
    if (!snapshotParent) throw new Error('skill snapshot parent unavailable');
    const parentDir = path.dirname(snapshotParent);
    const rootStats = await fs.promises.lstat(parentDir, { bigint: true });
    if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) throw new Error('skill snapshot root unavailable');
    const realPath = await fs.promises.realpath(parentDir);
    assertCurrent?.();
    await this.mutateSnapshot({
      parentDir,
      expectedParent: { realPath, dev: rootStats.dev, ino: rootStats.ino },
      operation: 'ensure',
      targetName: `${relId.split('/').at(-1)}/${receipt.revision}`,
      receipt,
      ...(skillSourceDir ? { sourceDir: skillSourceDir } : {}),
    }, assertCurrent);
  }

  async skillSnapshotMatchesReceipt(
    receipt: GhostInstallReceipt,
    snapshotDir: string,
  ): Promise<boolean> {
    if (await classifyGhostDirEntry(snapshotDir).catch(() => null) !== 'directory') return false;
    const actual = await hashApprovedSkillContent(receipt.manifest, snapshotDir).catch(() => null);
    if (!actual) return false;
    if (await classifyGhostDirEntry(snapshotDir).catch(() => null) !== 'directory') return false;
    return (receipt.manifest.skill?.items ?? []).every(
      (item) => actual[item.dir] === receipt.skillContentSha256[item.dir],
    );
  }

  private async pruneStaleSkillSnapshots(receipt: GhostInstallReceipt): Promise<void> {
    void receipt;
    return;
  }
}

function isValidUniqueGhostIdArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((id) => isValidGhostId(id)) &&
    new Set(value).size === value.length
  );
}

function isManagedBackupDirName(id: string, name: string): boolean {
  if (!isValidPluginInstallRelId(id)) return false;
  return new RegExp(`^\\.cindy-updating-${escapeRegExp(pluginInstallStoragePart(id))}-[0-9a-f]{8}$`).test(name);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type CleanupEntryKind = 'missing' | 'file' | 'directory' | 'link' | 'other';

async function classifyCleanupEntry(absPath: string): Promise<CleanupEntryKind> {
  try {
    return await classifyGhostDirEntry(absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

function classifyCleanupEntrySync(absPath: string): CleanupEntryKind {
  try {
    return classifyGhostDirEntrySync(absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

export function readLegacyInstallTrust(dir: string): GhostTrustInfo | null {
  const file = path.join(dir, '.cindy-trust.json');
  try {
    const realDir = fs.realpathSync(dir);
    const bytes = readBoundedFileNoFollowSync(file, MAX_RECEIPT_BYTES, { containWithin: realDir });
    if (bytes === null) return null;
    try {
      const trust = validateTrust(JSON.parse(bytes.toString('utf8')));
      if (!trust || trust.level === 'cindy-official') return null;
      return trust;
    } catch {
      return null;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EIO') throw error;
    return null;
  }
}

function approvedAutoToolsField(raw: unknown, manifest: GhostManifest): { approvedAutoTools?: string[] } {
  if (!Array.isArray(raw)) return {};
  const declared = new Set(declaredAutoApproveTools(manifest));
  const tools = [...new Set(raw.filter((item): item is string => typeof item === 'string' && declared.has(item)))];
  return tools.length > 0 ? { approvedAutoTools: tools.sort() } : {};
}

function approvedControlPointsField(raw: unknown, manifest: GhostManifest): { approvedControlPoints?: string[] } {
  if (!Array.isArray(raw)) return {};
  const declared = new Set(manifest.subscribe?.hooks ?? []);
  const points = [...new Set(raw.filter((item): item is string => typeof item === 'string'
    && !isGhostRuntimeControlPoint(item) && declared.has(item as never)))];
  return points.length > 0 ? { approvedControlPoints: points.sort() } : {};
}

export function approvedCindyModelActionsField(raw: unknown, manifest: GhostManifest): { approvedCindyModelActions?: GhostCindyModelsAction[] } {
  const approved = Array.isArray(raw) ? declaredGhostCindyModelActions(manifest).filter(action => raw.includes(action)) : [];
  return approved.length ? { approvedCindyModelActions: approved } : {};
}

export function approvedHarnessesField(raw: unknown, manifest: GhostManifest): { approvedHarnesses?: string[] } {
  if (!Array.isArray(raw)) return {};
  const approved = declaredGhostHarnesses(manifest).map((harness) => harness.id).filter((id) => raw.includes(id));
  return approved.length > 0 ? { approvedHarnesses: approved } : {};
}

export function approvedByokModelRelayField(raw: unknown, manifest: GhostManifest): { approvedByokModelRelay?: string[] } {
  if (!Array.isArray(raw)) return {};
  const approved = declaredGhostHarnesses(manifest)
    .filter(harness => harness.byokModelRelay && raw.includes(harness.id))
    .map(harness => harness.id);
  return approved.length ? { approvedByokModelRelay: approved } : {};
}

export function runtimeDefaultOnField(raw: unknown, manifest: GhostManifest): { approvedRuntimeDefaultOn?: true } {
  return manifest.subscribe?.defaultOn === true && raw === true ? { approvedRuntimeDefaultOn: true } : {};
}

function approvedMessageActionsField(raw: unknown, manifest: GhostManifest) {
  return typeof raw === 'string' && raw === messageActionApproval(getPluginHostUi(manifest)) ? { approvedMessageActions: raw } : {};
}

function approvedComposerPetField(raw: unknown, manifest: GhostManifest) {
  return typeof raw === 'string' && raw === composerPetApproval(getPluginHostUi(manifest)) ? { approvedComposerPet: raw } : {};
}

function approvedSelfUpdateField(raw: unknown, manifest: GhostManifest) {
  return typeof raw === 'string' && raw === getGhostSelfUpdateRepository(manifest) ? { approvedSelfUpdate: raw } : {};
}

export function approvedFileOpenerExtensionsField(raw: unknown, manifest: GhostManifest): {
  approvedFileOpenerExtensions?: string[];
} {
  if (!Array.isArray(raw)) return {};
  const approved = manifest.fileOpener?.extensions.filter(extension => raw.includes(extension));
  return approved?.length ? { approvedFileOpenerExtensions: approved } : {};
}

function networkManifestWithoutDeferredHosts(manifest: GhostManifest, deferred?: readonly string[]): GhostManifest {
  if (!deferred?.length) return manifest;
  if (!validByokDownloadHosts(deferred) || deferred.some(host => !manifest.network?.hosts.includes(host))
      || manifest.network?.secrets?.length || manifest.network?.connections?.length) {
    throw new Error('Invalid deferred download hosts');
  }
  const { network, ...rest } = manifest;
  const hosts = network!.hosts.filter(host => !deferred.includes(host));
  return hosts.length ? { ...rest, network: { ...network, hosts } } : rest;
}

export function createGhostInstallReceipt(input: {
  approvedHarnesses?: readonly string[];
  approvedByokModelRelay?: readonly string[];
  deferredDownloadHosts?: readonly string[];
  approvedRuntimeDefaultOn?: boolean;
  approvedComposerPet?: string;
  approvedMessageActions?: string;
  approvedFileOpenerExtensions?: readonly string[];
  approvedSelfUpdate?: string;
  approvedCindyModelActions?: readonly string[];
  simulatorPreviousRelId?: string;
  simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
  taskCapabilityApproved?: true;
  targetCapabilityApproved?: true;
  uiCapabilityApproved?: true;
  unavailableUiResources?: true;
  delegationCapabilityApproved?: true;
  approvedControlPoints?: readonly string[];
  approvedAutoTools?: readonly string[];
  observeCapabilityApproved?: true;
  companionsCapabilityApproved?: true;
  checksCapabilityApproved?: true;
  manifest: GhostManifest;
  localeResources: Record<string, GhostManifestLocaleResource>;
  enabled: boolean;
  trust: GhostTrustInfo;
  skillContentSha256: Record<string, string>;
  packageSha256?: string;
  revision?: string;
  iconDataUrl?: string;
  installOrigin?: string;
  namespace?: string | null;
  legacyFirstPartyEligible?: boolean;
}): GhostInstallReceipt {
  if (input.installOrigin !== undefined && !isPersistableInstallOrigin(input.installOrigin)) {
    throw new Error('receipt installOrigin 不合法');
  }
  return {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    id: input.manifest.id,
    ...(input.simulatorPreviousRelId ? { simulatorPreviousRelId: input.simulatorPreviousRelId } : {}),
    ...(input.simulatorMarketRelease ? { simulatorMarketRelease: input.simulatorMarketRelease } : {}),
    ...(hasDeliveryNamespace(input)
      ? { namespace: input.namespace ?? null }
      : {}),
    revision: input.revision ?? crypto.randomUUID(),
    manifest: networkManifestWithoutDeferredHosts(input.manifest, input.deferredDownloadHosts),
    ...(input.deferredDownloadHosts?.length ? { declaredDownloadHosts: [...input.manifest.network!.hosts] } : {}),
    localeResources: input.localeResources,
    enabled: input.enabled,
    trust: input.trust,
    skillContentSha256: input.skillContentSha256,
    ...(input.unavailableUiResources === true ? { unavailableUiResources: true as const } : {}),
    ...(input.uiCapabilityApproved === true ? { uiCapabilityApproved: true as const } : {}),
    ...(input.taskCapabilityApproved === true ? { taskCapabilityApproved: true as const } : {}),
    ...(input.targetCapabilityApproved === true ? { targetCapabilityApproved: true as const } : {}),
    ...(input.delegationCapabilityApproved === true ? { delegationCapabilityApproved: true as const } : {}),
    ...approvedControlPointsField(input.approvedControlPoints, input.manifest),
    ...approvedAutoToolsField(input.approvedAutoTools, input.manifest),
    ...(input.observeCapabilityApproved === true ? { observeCapabilityApproved: true as const } : {}),
    ...(input.companionsCapabilityApproved === true ? { companionsCapabilityApproved: true as const } : {}),
    ...approvedCindyModelActionsField(input.approvedCindyModelActions, input.manifest),
    ...approvedHarnessesField(input.approvedHarnesses, input.manifest),
    ...approvedByokModelRelayField(input.approvedByokModelRelay, input.manifest),
    ...runtimeDefaultOnField(input.approvedRuntimeDefaultOn, input.manifest),
    ...approvedComposerPetField(input.approvedComposerPet, input.manifest),
    ...approvedMessageActionsField(input.approvedMessageActions, input.manifest),
    ...approvedFileOpenerExtensionsField(input.approvedFileOpenerExtensions, input.manifest),
    ...approvedSelfUpdateField(input.approvedSelfUpdate, input.manifest),
    ...(input.checksCapabilityApproved === true ? { checksCapabilityApproved: true as const } : {}),
    ...(input.packageSha256 ? { packageSha256: input.packageSha256 } : {}),
    ...(input.iconDataUrl ? { iconDataUrl: input.iconDataUrl } : {}),
    ...(input.installOrigin !== undefined ? { installOrigin: input.installOrigin } : {}),
    ...(input.legacyFirstPartyEligible === true ? { legacyFirstPartyEligible: true } : {}),
  };
}

const MAX_INSTALL_ORIGIN_CHARS = 64;
const INSTALL_ORIGIN_PATTERN = /^[a-z0-9-]+$/;

function isPersistableInstallOrigin(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_INSTALL_ORIGIN_CHARS &&
    INSTALL_ORIGIN_PATTERN.test(value)
  );
}

export function effectiveInstallOrigin(
  receipt: Pick<GhostInstallReceipt, 'installOrigin'>,
): 'manual' | 'agent-forge' {
  return receipt.installOrigin === 'agent-forge' ? 'agent-forge' : 'manual';
}

export function legacyFirstPartyEligibilityAfterUpdate(
  receipt: Pick<GhostInstallReceipt, 'legacyFirstPartyEligible'>,
  sourceChanged: boolean,
): boolean {
  return !sourceChanged && receipt.legacyFirstPartyEligible === true;
}

export async function hashApprovedSkillContent(
  manifest: GhostManifest,
  sourceDir: string | undefined,
): Promise<Record<string, string>> {
  const items = manifest.skill?.items ?? [];
  if (items.length === 0) return {};
  if (!sourceDir) throw new Error('skill content hash requires a source directory');
  const result: Record<string, string> = {};
  for (const item of items) {
    const itemRoot = await resolveGhostContentPath(sourceDir, item.dir, {
      expect: 'directory',
      label: 'approved skill',
    });
    const tree = await collectGhostContentFiles(itemRoot, {
      dotEntries: 'include',
      nonRegular: 'throw',
      label: `approved skill ${item.dir}`,
    });
    result[item.dir] = await hashGhostContentFiles(itemRoot, tree.files, tree.rootIdentity);
  }
  return result;
}

function validateReceipt(
  raw: unknown,
  expectedId: string,
): { ok: true; receipt: GhostInstallReceipt } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'receipt 必须是对象' };
  }
  const value = raw as Record<string, unknown>;
  if (value.schemaVersion !== RECEIPT_SCHEMA_VERSION) {
    return { ok: false, reason: 'receipt schemaVersion 不受支持' };
  }
  if (value.id !== expectedId || !isValidGhostId(expectedId)) {
    return { ok: false, reason: 'receipt id 与安装目录不一致' };
  }
  if (typeof value.revision !== 'string' || !isRevision(value.revision)) {
    return { ok: false, reason: 'receipt revision 不合法' };
  }
  const manifestResult = validateNormalizedGhostManifest(value.manifest);
  if (!manifestResult.ok || manifestResult.manifest.id !== expectedId) {
    return {
      ok: false,
      reason: manifestResult.ok ? 'receipt manifest id 不一致' : manifestResult.reason,
    };
  }
  if (typeof value.enabled !== 'boolean') {
    return { ok: false, reason: 'receipt enabled 不合法' };
  }
  const trust = validateTrust(value.trust);
  if (!trust) return { ok: false, reason: 'receipt trust 不合法' };
  if (
    value.packageSha256 !== undefined &&
    (typeof value.packageSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.packageSha256))
  ) {
    return { ok: false, reason: 'receipt packageSha256 不合法' };
  }
  const skillContentSha256: Record<string, string> = {};
  {
    const raw = value.skillContentSha256;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'receipt skillContentSha256 不合法' };
    }
    const expectedDirs = (manifestResult.manifest.skill?.items ?? [])
      .map((item) => item.dir)
      .sort();
    const actualDirs = Object.keys(raw as Record<string, unknown>).sort();
    if (
      expectedDirs.length !== actualDirs.length ||
      expectedDirs.some((dir, index) => dir !== actualDirs[index])
    ) {
      return { ok: false, reason: 'receipt skillContentSha256 与 manifest 声明不一致' };
    }
    for (const [dir, digest] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
        return { ok: false, reason: `receipt skillContentSha256 不合法:${dir}` };
      }
      skillContentSha256[dir] = digest;
    }
  }
  if (
    value.iconDataUrl !== undefined &&
    !isValidIconDataUrl(value.iconDataUrl)
  ) {
    return { ok: false, reason: 'receipt iconDataUrl 不合法' };
  }
  if (
    !value.localeResources ||
    typeof value.localeResources !== 'object' ||
    Array.isArray(value.localeResources)
  ) {
    return { ok: false, reason: 'receipt localeResources 不合法' };
  }
  const expectedLocalePaths = [
    ...new Set(Object.values(manifestResult.manifest.locales ?? {})),
  ].sort();
  const actualLocalePaths = Object.keys(value.localeResources as Record<string, unknown>).sort();
  if (
    expectedLocalePaths.length !== actualLocalePaths.length ||
    expectedLocalePaths.some((localePath, index) => localePath !== actualLocalePaths[index])
  ) {
    return { ok: false, reason: 'receipt localeResources 与 manifest 声明不一致' };
  }
  const localeResources: Record<string, GhostManifestLocaleResource> = {};
  for (const [localePath, resource] of Object.entries(
    value.localeResources as Record<string, unknown>,
  )) {
    if (Buffer.byteLength(JSON.stringify(resource), 'utf8') > GHOST_LOCALE_MAX_BYTES) {
      return { ok: false, reason: `receipt locale 超过大小上限:${localePath}` };
    }
    const validated = validateGhostManifestLocaleResource(resource, manifestResult.manifest);
    if (!validated.ok) return { ok: false, reason: `receipt locale 不合法:${localePath}` };
    localeResources[localePath] = validated.resource;
  }
  let namespace: string | null | undefined;
  if (hasDeliveryNamespace(value)) {
    if (value.namespace !== null && !isValidPluginNamespace(value.namespace)) {
      return { ok: false, reason: 'receipt namespace 不合法' };
    }
    namespace = value.namespace === null ? null : value.namespace;
  }
  const declaredDownloadHosts = value.declaredDownloadHosts;
  if (declaredDownloadHosts !== undefined) {
    const network = manifestResult.manifest.network;
    if (!Array.isArray(declaredDownloadHosts)
      || !declaredDownloadHosts.every((host): host is string => typeof host === 'string')
      || !validByokDownloadHosts(declaredDownloadHosts)
      || !declaredDownloadHosts.some(host => !network?.hosts.includes(host))
      || network?.hosts.some(host => !declaredDownloadHosts.includes(host))
      || network?.secrets?.length || network?.connections?.length) {
      return { ok: false, reason: 'Invalid deferred download hosts' };
    }
  }
  if (value.legacyFirstPartyEligible !== undefined &&
      typeof value.legacyFirstPartyEligible !== 'boolean') {
    return { ok: false, reason: 'receipt legacyFirstPartyEligible 不合法' };
  }
  if (value.simulatorPreviousRelId !== undefined &&
      !validSimulatorMigration(value.simulatorPreviousRelId, expectedId, namespace)) {
    return { ok: false, reason: 'receipt simulator migration identity is invalid' };
  }
  let simulatorMarketRelease: GhostInstallReceipt['simulatorMarketRelease'];
  if (value.simulatorMarketRelease !== undefined) {
    const release = value.simulatorMarketRelease as Record<string, unknown> | null;
    if (!value.simulatorPreviousRelId || !release || typeof release !== 'object' ||
        !isValidPluginResourceId(release.pluginId) || !isValidPluginResourceId(release.releaseId) ||
        typeof release.previousPackageSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(release.previousPackageSha256) ||
        typeof value.packageSha256 !== 'string') {
      return { ok: false, reason: 'receipt simulator market release is invalid' };
    }
    simulatorMarketRelease = { pluginId: release.pluginId, releaseId: release.releaseId,
      previousPackageSha256: release.previousPackageSha256 };
  }
  let installOrigin: string | undefined;
  if (value.installOrigin !== undefined) {
    if (
      typeof value.installOrigin !== 'string' ||
      !isPersistableInstallOrigin(value.installOrigin)
    ) {
      return { ok: false, reason: 'receipt installOrigin 不合法' };
    }
    installOrigin = value.installOrigin;
  }
  return {
    ok: true,
    receipt: {
      schemaVersion: RECEIPT_SCHEMA_VERSION,
      id: expectedId,
      ...(typeof value.simulatorPreviousRelId === 'string' ? { simulatorPreviousRelId: value.simulatorPreviousRelId } : {}),
      ...(simulatorMarketRelease ? { simulatorMarketRelease } : {}),
      revision: value.revision,
      manifest: manifestResult.manifest,
      localeResources,
      enabled: value.enabled,
      trust,
      skillContentSha256,
      ...(value.unavailableUiResources === true ? { unavailableUiResources: true as const } : {}),
      ...(value.uiCapabilityApproved === true ? { uiCapabilityApproved: true as const } : {}),
      ...(value.taskCapabilityApproved === true ? { taskCapabilityApproved: true as const } : {}),
      ...(value.targetCapabilityApproved === true ? { targetCapabilityApproved: true as const } : {}),
      ...(value.delegationCapabilityApproved === true ? { delegationCapabilityApproved: true as const } : {}),
      ...approvedControlPointsField(value.approvedControlPoints, manifestResult.manifest),
      ...approvedAutoToolsField(value.approvedAutoTools, manifestResult.manifest),
      ...(value.observeCapabilityApproved === true ? { observeCapabilityApproved: true as const } : {}),
      ...(value.companionsCapabilityApproved === true ? { companionsCapabilityApproved: true as const } : {}),
      ...approvedCindyModelActionsField(value.approvedCindyModelActions, manifestResult.manifest),
      ...approvedHarnessesField(value.approvedHarnesses, manifestResult.manifest),
      ...approvedByokModelRelayField(value.approvedByokModelRelay, manifestResult.manifest),
      ...(declaredDownloadHosts ? { declaredDownloadHosts } : {}),
      ...runtimeDefaultOnField(value.approvedRuntimeDefaultOn, manifestResult.manifest),
      ...approvedComposerPetField(value.approvedComposerPet, manifestResult.manifest),
      ...approvedMessageActionsField(value.approvedMessageActions, manifestResult.manifest),
      ...approvedFileOpenerExtensionsField(value.approvedFileOpenerExtensions, manifestResult.manifest),
      ...approvedSelfUpdateField(value.approvedSelfUpdate, manifestResult.manifest),
      ...(value.checksCapabilityApproved === true ? { checksCapabilityApproved: true as const } : {}),
      ...(typeof value.packageSha256 === 'string' ? { packageSha256: value.packageSha256 } : {}),
      ...(typeof value.iconDataUrl === 'string' ? { iconDataUrl: value.iconDataUrl } : {}),
      ...(installOrigin !== undefined ? { installOrigin } : {}),
      ...(value.legacyFirstPartyEligible === true ? { legacyFirstPartyEligible: true } : {}),
      ...(namespace !== undefined ? { namespace } : {}),
    },
  };
}

function isRevision(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

async function copyRegularDirectory(source: string, target: string): Promise<void> {
  if ((await classifyGhostDirEntry(source)) !== 'directory') {
    throw new Error(`skill source is not a directory: ${source}`);
  }
  await fs.promises.mkdir(target, { recursive: true });
  const entries = await fs.promises.readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    const kind = await classifyGhostDirEntry(from);
    if (!isRegularGhostDirEntry(kind)) {
      throw new Error(
        `skill snapshot rejects ${kind === 'link' ? 'link' : 'non-regular'} entry: ${from}`,
      );
    }
    if (kind === 'directory') {
      await copyRegularDirectory(from, to);
    } else {
      await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    }
  }
}

function validateTrust(raw: unknown): GhostTrustInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (
    !['cindy-official', 'reviewed', 'verified-publisher', 'unverified'].includes(
      String(value.level),
    ) ||
    typeof value.publisherSigned !== 'boolean' ||
    typeof value.publisherVerified !== 'boolean' ||
    typeof value.reviewed !== 'boolean'
  ) {
    return null;
  }
  const optionalStrings = ['publisherName', 'publisherKeyId', 'reviewerName'] as const;
  for (const key of optionalStrings) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return null;
  }
  if (value.unknownReviewer !== undefined && typeof value.unknownReviewer !== 'boolean') {
    return null;
  }
  return value as unknown as GhostTrustInfo;
}

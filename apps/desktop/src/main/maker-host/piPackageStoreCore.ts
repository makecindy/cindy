/**
 * Cindy-owned Pi package store.
 *
 * Pi's own package CLI owns source parsing, downloads, dependency installation,
 * updates, and removal. Cindy gives it an isolated PI_CODING_AGENT_DIR under
 * userData. Normal local runtimes receive installed roots as native Pi package
 * settings; Cindy inspection supplies advisory UI metadata, never an allowlist.
 */

import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs, statSync, unwatchFile, watch, watchFile, type FSWatcher, type Stats } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import type {
  PiPackageCommandDiagnostic,
  PiNativeManagementCommand,
  PiManagedCommandFailure,
  PiNativePackageEntry,
} from '@cindy/maker-core';
import matter from 'gray-matter';

import { createIpcError, isIpcError } from '../../shared/ipc-errors.js';
import {
  isRelativeLocalPiPackageSource,
  type PiPackageListResult,
  type PiPackageMutationRequest,
  type PiPackageMutationResult,
  type PiPackageResourceKind,
  type PiPackageResourceView,
  type PiPackageView,
} from '../../shared/piPackages.js';
import { createLogger } from '../logger.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import {
  analyzePiExtensionCompatibility,
  evaluatePiRuntimeRequirements,
  hasPiRuntimeRequirements,
} from './pi-package-compatibility.js';
import {
  assertStableTreeParent,
  isWithinConfinement,
  openCanonicalRegularFile,
  openConstrainedRegularFile,
  resolveStablePackagePath,
  resolveStableTreeEntry,
  sameStableFileIdentity,
} from './pi-package-file-boundary.js';
import {
  consumePiPackageMutationGrant,
  piPackageMutationNeedsGrant,
  type PiPackageMutationGrant,
} from './pi-package-mutation-grant.js';
import { killProcessTree } from '../scheduler-host/proc-util.js';

import { createPiPackageCommandError, piPackageCommandDiagnostic, piPackageMutationFailureCategory } from './pi-package-diagnostic.js';

export type PiPackagesChangeOrigin = 'local' | 'external' | 'external-runtime';
export interface PiManagedPackageSkill {
  path: string;
  name: string;
  description?: string;
}
export interface PiManagedPackageResources {
  extensions: string[];
  skills: PiManagedPackageSkill[];
  promptTemplates: string[];
  /** Canonical package roots used to authenticate get_commands provenance. */
  packageRoots: string[];
}
export interface PiPackageSnapshotLimits {
  maxEntries: number;
  maxBytes: number;
  maxDurationMs: number;
}
export type PiPackageRuntimeInvalidationPhase = 'commit' | 'post-build';
export interface PiPackageMutationHooks {
  /** Host callers may retire local runtimes immediately after each package-byte edge. */
  onRuntimeInvalidationPublished?: (
    phase?: PiPackageRuntimeInvalidationPhase,
  ) => void | Promise<void>;
}

/** What the Pi package store reads from its host (desktop: pi-package-store.ts binds Electron and agent-binaries). */
export interface PiPackageStorePorts {
  /** The profile directory holding pi-package-home and its mutation lock. */
  getUserDataDir(): string;
  /** The ready Pi binary of this process (desktop: agent-binaries getReadyBinaryPath). */
  getReadyBinaryPath(kind: 'pi'): string | undefined;
  /** Install a new Pi binary into its own directory and publish it (desktop: agent-binaries). */
  updateReadyPiBinary(force: boolean): Promise<string>;
  /** Which stage of that update failed, for the failure record (desktop: pi-self-update.ts). */
  piBinaryUpdateFailureStage(error: unknown): PiManagedCommandFailure['hostStage'];
  /** Optional write guard (e.g. Node Host profileHold) re-checked before and inside the mutation lock. */
  assertWritable?: () => void;
  /** Optional read-only hold probe (e.g. Node Host profileHold): forbids mkdir/spawn during reads. */
  isProfileHeld?: () => boolean;
}

/**
 * The Pi package store without Electron, moved verbatim from pi-package-store.ts. All its state
 * (change listeners and the change-token watcher, the mutation queue, inspection caches, the version
 * probe) lives in one instance; the desktop builds exactly one at load, and the change-token watcher
 * starts only when the first listener subscribes, not when the instance is built.
 */
export function createPiPackageStore(ports: PiPackageStorePorts) {
const { getUserDataDir, getReadyBinaryPath, updateReadyPiBinary, piBinaryUpdateFailureStage, assertWritable, isProfileHeld } = ports;

const log = createLogger('pi-package-store');
interface PicomatchOptions {
  dot?: boolean;
}
type Picomatch = (pattern: string, options?: PicomatchOptions) => (value: string) => boolean;
const picomatch = createRequire(import.meta.url)('picomatch') as Picomatch;
const COMMAND_TIMEOUT_MS = 120_000;
const COMMAND_FORCE_SETTLE_MS = 1_000;
const PACKAGE_MUTATION_LOCK_WAIT_MS = COMMAND_TIMEOUT_MS + 60_000;
const MAX_COMMAND_OUTPUT_BYTES = 128 * 1024;
const MAX_SOURCE_LENGTH = 2_048;
const PACKAGE_MUTATION_TARGET_PREFIX = 'cindy-pi-package:';
const MAX_DISPLAY_NAME_BYTES = 256;
const MAX_DISPLAY_VERSION_BYTES = 128;
const MAX_DISPLAY_DESCRIPTION_BYTES = 1_024;
const DISPLAY_TRUNCATION_MARKER = '…';
const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const MAX_INSPECTION_METADATA_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_ENTRIES = 256;
const MAX_INSPECTION_ENTRIES = 4_096;
const MAX_INSPECTION_DEPTH = 32;
const MAX_INSPECTION_MS = 2_000;
const MAX_INSPECTED_PACKAGES = 128;
// A whole-store inspection is bounded by the fingerprint budget, not by a
// shorter global cut: stopping early used to mark every later package as
// `inspection-limit`, so Settings silently reported a store it never finished.
const MAX_ALL_INSPECTION_MS = 30_000;
const MAX_EXTENSION_FILES = 128;
// A fresh inspection walks the whole managed package tree (~8s on a real
// store), so consecutive startups need to reuse it. The cache identity below
// binds every mutation edge to the value; a changed token or explicit
// invalidation wins over this TTL.
const INSPECTION_CACHE_MS = 30_000;
const SNAPSHOT_UNAVAILABLE_RETRY_MS = 6 * 60 * 60 * 1_000;
const SNAPSHOT_COPY_CHUNK_BYTES = 256 * 1024;
// Measured on the real managed store (10,918 files / 79 MiB, median of 3):
// tree walk serial 2773ms / 4-way 1491ms / 8-way 1240ms / 16-way 1025ms;
// full read + SHA-256 serial 2457ms / 4-way 1007ms / 8-way 732ms / 16-way 554ms.
// Past 8 the extra gain is marginal, so fingerprint I/O is bounded at 8.
const PI_PACKAGE_FINGERPRINT_CONCURRENCY = 8;
// Entry metadata (lstat + parent proof) is far cheaper than an open handle, so
// it is prepared in wider batches; reads stay bounded by the constant above.
const PI_PACKAGE_FINGERPRINT_METADATA_BATCH = 32;
// Reads are also bounded by buffered bytes: a wave of 8 small files still
// overlaps, but a directory of large files cannot buffer more than this at
// once. Bytes are reserved against the package budget before reading.
const PI_PACKAGE_FINGERPRINT_IN_FLIGHT_BYTES = 8 * 1024 * 1024;
// A managed npm store keeps every Pi package in one hoisted resolver tree, and
// `snapshotRootForInstalledPackage` hands that whole tree to inspection, the
// approval fingerprint and the launch copy. The ceilings therefore cover a
// realistic multi-package closure rather than one package: three ordinary
// packages (context-mode + pi-web-access + @ff-labs/pi-fff) already weigh ~12k
// entries / 75 MiB, and the old 10k-entry ceiling made every inspection and
// snapshot of the store fail with `inspection-limit`, hiding those packages'
// commands and dropping their launch resources. The byte and duration ceilings
// keep the copy bounded for larger stores.
const DEFAULT_SNAPSHOT_LIMITS: PiPackageSnapshotLimits = {
  maxEntries: 50_000,
  maxBytes: 256 * 1024 * 1024,
  maxDurationMs: 30_000,
};
/**
 * Identity of the budgets above. A persisted snapshot failure only describes the
 * budget that produced it: after an upgrade changes these limits the failure is
 * retried instead of hiding the package until its six-hour retry window ends.
 */
const SNAPSHOT_BUDGET_IDENTITY = [
  DEFAULT_SNAPSHOT_LIMITS.maxEntries,
  DEFAULT_SNAPSHOT_LIMITS.maxBytes,
  DEFAULT_SNAPSHOT_LIMITS.maxDurationMs,
].join(':');
// Analysis metadata is additive: older Cindy instances must still read user preferences.
const STATE_VERSION = 3;
// Token edges come from other Cindy Main processes sharing this userData. The
// directory watcher delivers them promptly; the stat poll only backs up events a
// watcher cannot deliver (package home not created yet, watcher error), so it
// does not need to wake an otherwise idle Main several times per second.
const CHANGE_TOKEN_POLL_MS = 2_000;
const CHANGE_TOKEN_FILE_NAMES = [
  'cindy-package-runtime-change-token',
  'cindy-package-change-token',
  'cindy-package-view-change-token',
] as const;
const changeListeners = new Set<(origin: PiPackagesChangeOrigin) => void>();
const packageMutationMayHaveChangedErrors = new WeakSet<object>();
let changeTokenWatcherActive = false;
let changeTokenWatcherStartedAtMs: number | undefined;
let lastObservedRuntimeChangeToken: string | null | undefined;
let runtimeChangeTokenReadFailedBeforeBaseline = false;
let runtimeRecoveryLegacyBaseline: string | null = null;
let runtimeRecoveryLegacyBaselineInitialized = false;
let lastObservedLegacyChangeToken: string | null | undefined;
let lastObservedViewChangeToken: string | null | undefined;
let lastNotifiedRuntimeChangeToken: string | null | undefined;
let lastExternallyNotifiedRuntimeChangeToken: string | null | undefined;
let changeTokenReadInFlight: Promise<void> | undefined;
let changeTokenReadQueued = false;
let changeTokenDirectoryWatcher: FSWatcher | undefined;
// Identity of the directory the watcher was attached to (dev:ino).
let changeTokenDirectoryIdentity: string | undefined;
const changeTokenWatchListener = () => {
  // A token that just appeared means the package home now exists.
  detachReplacedChangeTokenDirectoryWatcher();
  watchPiPackageChangeTokenDirectory();
  void observePiPackageChangeToken();
};
// Remove userinfo before token projection. The authority match is deliberately
// quote-tolerant because apostrophes and JSON quotes can occur around valid URLs.
const PACKAGE_URL_USERINFO_PATTERN = /((?:git:)?[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi;
const PACKAGE_URL_PATTERN = /(?:git:)?[a-z][a-z0-9+.-]*:\/\/\S+/gi;

function onPiPackagesChanged(
  listener: (origin: PiPackagesChangeOrigin) => void,
): () => void {
  changeListeners.add(listener);
  startPiPackageChangeTokenWatcher();
  return () => {
    changeListeners.delete(listener);
    if (changeListeners.size === 0) stopPiPackageChangeTokenWatcher();
  };
}

function notifyPiPackagesChanged(origin: PiPackagesChangeOrigin): void {
  for (const listener of changeListeners) {
    try {
      listener(origin);
    } catch (error) {
      log.warn('Pi package change listener failed', {
        failureCategory: piPackageMutationFailureCategory(error),
        diagnostic: piPackageCommandDiagnostic(error),
      });
    }
  }
}

async function readPiPackageChangeToken(tokenPath: string): Promise<string | null> {
  try {
    const handle = await fs.open(tokenPath, 'r');
    try {
      const stat = await handle.stat();
      if (stat.size > 512) throw new Error('Pi package change token is invalid');
      return (await handle.readFile('utf8')).trim() || null;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function changeTokenReadFailureCategory(error: unknown): 'access-denied' | 'io-failure' | 'invalid-token' | 'unavailable' {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'access-denied';
  if (code === 'EIO') return 'io-failure';
  if (error instanceof Error && error.message === 'Pi package change token is invalid') return 'invalid-token';
  return 'unavailable';
}

function runtimeTokenWasPublishedAfterWatcherStarted(token: string | null): boolean {
  if (!token || changeTokenWatcherStartedAtMs === undefined) return false;
  const match = token.match(/^runtime:(\d+)-/);
  if (!match) return false;
  const publishedAtMs = Number(match[1]);
  return Number.isSafeInteger(publishedAtMs)
    && publishedAtMs >= changeTokenWatcherStartedAtMs;
}

function observePiPackageChangeToken(): Promise<void> {
  if (changeTokenReadInFlight) {
    changeTokenReadQueued = true;
    return changeTokenReadInFlight;
  }
  const runtimeBaselineAtReadStart = lastObservedRuntimeChangeToken;
  const legacyBaselineAtReadStart = lastObservedLegacyChangeToken;
  const viewBaselineAtReadStart = lastObservedViewChangeToken;
  const pending = Promise.allSettled([
    readPiPackageChangeToken(runtimeChangeTokenPath()),
    readPiPackageChangeToken(changeTokenPath()),
    readPiPackageChangeToken(viewChangeTokenPath()),
  ]).then(([runtimeResult, legacyResult, viewResult]) => {
    // A local publication may rebase observations while async reads are open.
    // Ignore that stale batch per token and immediately read the published edge.
    const runtimeObservationCurrent = lastObservedRuntimeChangeToken === runtimeBaselineAtReadStart;
    const legacyObservationCurrent = lastObservedLegacyChangeToken === legacyBaselineAtReadStart;
    const viewObservationCurrent = lastObservedViewChangeToken === viewBaselineAtReadStart;
    if (!runtimeObservationCurrent || !legacyObservationCurrent || !viewObservationCurrent) {
      changeTokenReadQueued = true;
    }
    for (const [tokenKind, result] of [
      ['runtime', runtimeResult],
      ['legacy', legacyResult],
      ['view', viewResult],
    ] as const) {
      if (result.status === 'rejected') {
        if (tokenKind === 'runtime'
          && runtimeObservationCurrent
          && lastObservedRuntimeChangeToken === undefined) {
          runtimeChangeTokenReadFailedBeforeBaseline = true;
        }
        log.warn('Pi package change token read failed', {
          tokenKind,
          failureCategory: changeTokenReadFailureCategory(result.reason),
        });
      }
    }

    let runtimeChanged = false;
    let legacyChanged = false;
    let viewChanged = false;
    let runtimeToken: string | null = null;
    let legacyToken: string | null = null;
    let viewToken: string | null = null;
    if (runtimeResult.status === 'fulfilled' && runtimeObservationCurrent) {
      runtimeToken = runtimeResult.value;
      if (lastObservedRuntimeChangeToken === undefined) {
        // A first successful read is a cold-start baseline only when runtime
        // observation has never failed. After a failed read, an initialized
        // legacy baseline lets us distinguish a peer runtime edge from the
        // token that this Main had already observed.
        runtimeChanged = runtimeTokenWasPublishedAfterWatcherStarted(runtimeToken)
          || (runtimeChangeTokenReadFailedBeforeBaseline
            && runtimeRecoveryLegacyBaselineInitialized
            && runtimeToken !== runtimeRecoveryLegacyBaseline);
        runtimeChangeTokenReadFailedBeforeBaseline = false;
        runtimeRecoveryLegacyBaseline = null;
        runtimeRecoveryLegacyBaselineInitialized = false;
        lastObservedRuntimeChangeToken = runtimeToken;
        if (!runtimeChanged && lastNotifiedRuntimeChangeToken === undefined) {
          lastNotifiedRuntimeChangeToken = runtimeToken;
        }
      } else {
        runtimeChanged = runtimeToken !== lastObservedRuntimeChangeToken;
        lastObservedRuntimeChangeToken = runtimeToken;
      }
    }
    if (legacyResult.status === 'fulfilled' && legacyObservationCurrent) {
      legacyToken = legacyResult.value;
      if (lastObservedLegacyChangeToken === undefined) {
        legacyChanged = runtimeTokenWasPublishedAfterWatcherStarted(legacyToken);
        lastObservedLegacyChangeToken = legacyToken;
        if (!runtimeChanged && !legacyChanged && lastNotifiedRuntimeChangeToken === undefined) {
          lastNotifiedRuntimeChangeToken = legacyToken?.startsWith('view:') ? null : legacyToken;
        }
      } else {
        legacyChanged = legacyToken !== lastObservedLegacyChangeToken;
        lastObservedLegacyChangeToken = legacyToken;
      }
    }
    if (runtimeResult.status === 'rejected'
      && runtimeObservationCurrent
      && lastObservedRuntimeChangeToken === undefined
      && !runtimeRecoveryLegacyBaselineInitialized
      && !legacyChanged
      && lastObservedLegacyChangeToken !== undefined
      && (lastObservedLegacyChangeToken === null
        || (!lastObservedLegacyChangeToken.startsWith('view:')
          && lastObservedLegacyChangeToken !== lastExternallyNotifiedRuntimeChangeToken))) {
      // Freeze the first trustworthy runtime-style legacy observation available
      // during the outage. A missing legacy token is a valid null baseline, not
      // an uninitialized one. Later legacy edges converge independently and must
      // not move this recovery comparison point.
      runtimeRecoveryLegacyBaseline = lastObservedLegacyChangeToken;
      runtimeRecoveryLegacyBaselineInitialized = true;
    }
    if (viewResult.status === 'fulfilled' && viewObservationCurrent) {
      viewToken = viewResult.value;
      if (lastObservedViewChangeToken === undefined) {
        lastObservedViewChangeToken = viewToken;
      } else {
        viewChanged = viewToken !== lastObservedViewChangeToken;
        lastObservedViewChangeToken = viewToken;
      }
    }
    if (!runtimeChanged && !legacyChanged && !viewChanged) return;
    invalidateInspectionCache();
    const runtimeCandidate = runtimeChanged && runtimeToken
      ? runtimeToken
      : legacyChanged && legacyToken && !legacyToken.startsWith('view:')
        ? legacyToken
        : null;
    if (runtimeCandidate && runtimeCandidate !== lastNotifiedRuntimeChangeToken) {
      lastNotifiedRuntimeChangeToken = runtimeCandidate;
      lastExternallyNotifiedRuntimeChangeToken = runtimeCandidate;
      notifyPiPackagesChanged('external-runtime');
    } else if (viewChanged || (legacyChanged && legacyToken?.startsWith('view:'))) {
      notifyPiPackagesChanged('external');
    }
  }).catch(() => {
    log.warn('Pi package change token observation failed', {
      failureCategory: 'observer-failed',
    });
  }).finally(() => {
    if (changeTokenReadInFlight === pending) changeTokenReadInFlight = undefined;
    // A replaced package home can be recreated after its watcher already
    // failed to reattach, or while the watcher is still bound to the old
    // directory, and this read may have seen the new one. Reattach now instead
    // of waiting for the poll, then read once more for an edge that landed
    // between this read and the attach.
    detachReplacedChangeTokenDirectoryWatcher();
    if (!changeTokenDirectoryWatcher) {
      watchPiPackageChangeTokenDirectory();
      if (changeTokenDirectoryWatcher) changeTokenReadQueued = true;
    }
    if (changeTokenReadQueued) {
      changeTokenReadQueued = false;
      void observePiPackageChangeToken();
    }
  });
  changeTokenReadInFlight = pending;
  return pending;
}

function startPiPackageChangeTokenWatcher(): void {
  if (changeTokenWatcherActive) return;
  changeTokenWatcherActive = true;
  changeTokenWatcherStartedAtMs ??= Date.now();
  watchPiPackageChangeTokenDirectory();
  void observePiPackageChangeToken();
  for (const tokenPath of [
    runtimeChangeTokenPath(),
    changeTokenPath(),
    viewChangeTokenPath(),
  ]) {
    watchFile(
      tokenPath,
      { interval: CHANGE_TOKEN_POLL_MS, persistent: false },
      changeTokenWatchListener,
    );
  }
}

function stopPiPackageChangeTokenWatcher(): void {
  if (!changeTokenWatcherActive) return;
  changeTokenWatcherActive = false;
  closePiPackageChangeTokenDirectoryWatcher();
  unwatchFile(runtimeChangeTokenPath(), changeTokenWatchListener);
  unwatchFile(changeTokenPath(), changeTokenWatchListener);
  unwatchFile(viewChangeTokenPath(), changeTokenWatchListener);
}

function watchPiPackageChangeTokenDirectory(): void {
  if (!changeTokenWatcherActive || changeTokenDirectoryWatcher) return;
  let watcher: FSWatcher;
  const directoryName = path.basename(packageHome());
  try {
    watcher = watch(packageHome(), { persistent: false }, (_event, fileName) => {
      const name = fileName ? String(fileName) : null;
      if (name === directoryName) {
        // The watched directory itself was removed or moved. Linux reports this
        // as a rename of the directory and never raises `error`, and the handle
        // stays bound to the old directory. Drop it and watch a recreated
        // directory right away; if none exists yet, the next token read or
        // the poll reattaches later.
        if (changeTokenDirectoryWatcher === watcher) {
          closePiPackageChangeTokenDirectoryWatcher();
          watchPiPackageChangeTokenDirectory();
        } else {
          watcher.close();
        }
        void observePiPackageChangeToken();
        return;
      }
      // Atomic writes rename `<token>.<uuid>.tmp` into place; some platforms
      // report only one side of the rename, so match the token prefix.
      if (name && !CHANGE_TOKEN_FILE_NAMES.some((token) => name.startsWith(token))) return;
      // A queued token event can belong to the replaced directory. Rebind
      // before observing its successor's token, not only on a directory-name
      // event or the fallback poll, so the following peer edge is watched too.
      detachReplacedChangeTokenDirectoryWatcher();
      watchPiPackageChangeTokenDirectory();
      void observePiPackageChangeToken();
    });
  } catch {
    // The package home does not exist until the first Pi package operation.
    // The stat poll keeps observing and attaches this watcher once a token appears.
    return;
  }
  watcher.on('error', () => {
    // E.g. the directory was removed. Fall back to the stat poll until a token reappears.
    if (changeTokenDirectoryWatcher === watcher) {
      changeTokenDirectoryWatcher = undefined;
      changeTokenDirectoryIdentity = undefined;
    }
    watcher.close();
  });
  changeTokenDirectoryWatcher = watcher;
  changeTokenDirectoryIdentity = readChangeTokenDirectoryIdentity();
}

function readChangeTokenDirectoryIdentity(): string | undefined {
  try {
    const stats = statSync(packageHome());
    // A recreated directory can reuse the old inode number (seen on Linux), so
    // the birth time is part of the identity where the filesystem reports it.
    return `${stats.dev}:${stats.ino}:${stats.birthtimeMs}`;
  } catch {
    return undefined;
  }
}

/**
 * Fallback for platforms that report a replaced package home neither as `error`
 * nor as a rename of the directory itself: the stat poll and each finished
 * token read run this before reattaching, so a handle bound to the old
 * directory is replaced instead of blocking reattachment.
 */
function detachReplacedChangeTokenDirectoryWatcher(): void {
  if (!changeTokenDirectoryWatcher) return;
  if (readChangeTokenDirectoryIdentity() === changeTokenDirectoryIdentity) return;
  closePiPackageChangeTokenDirectoryWatcher();
}

function closePiPackageChangeTokenDirectoryWatcher(): void {
  const watcher = changeTokenDirectoryWatcher;
  changeTokenDirectoryWatcher = undefined;
  changeTokenDirectoryIdentity = undefined;
  watcher?.close();
}

type SnapshotUnavailableWarning = 'inspection-failed' | 'inspection-limit';
type PiPackageSnapshotLimitReason = 'entries' | 'bytes' | 'duration';

interface SnapshotUnavailablePackageIdentity {
  source: string;
  installedRoot: string;
  installationIdentity: string;
  snapshotRoot: string;
}

interface SnapshotUnavailablePackageProjection extends SnapshotUnavailablePackageIdentity {
  warning: SnapshotUnavailableWarning;
  retryAfterEpochMs?: number;
}

/** Durable deterministic failure bound to one exact package installation. */
interface PersistedSnapshotUnavailablePackage extends SnapshotUnavailablePackageIdentity {
  warning: 'inspection-limit';
  retryAfterEpochMs: number;
  /** Limits that produced this failure; a changed budget retries it once. */
  snapshotBudget?: string;
}

interface SnapshotUnavailableRootProjection {
  warning: SnapshotUnavailableWarning;
  durable: boolean;
}

/**
 * Advisory projection of one completed inspection. It carries no approval proof:
 * Settings and snapshots still decide approvals from `approvedExtensionFingerprints`.
 */
interface PersistedInspectionProjection {
  savedAt: number;
  /** `inspectionIdentity()` at computation time; a mismatch means the store moved. */
  identity: string;
  packageCount: number;
  resources: PiManagedPackageResources;
  promptCommands: Array<{ name: string; description: string }>;
}

interface PiPackageState {
  version: typeof STATE_VERSION;
  disabledSources: string[];
  approvedExtensionSources: string[];
  approvedExtensionFingerprints: Record<string, string>;
  snapshotUnavailablePackages: PersistedSnapshotUnavailablePackage[];
  /** Last completed palette/session projection; additive and optional. */
  inspectionProjection?: PersistedInspectionProjection;
}

type PiPackageStateReadResult =
  | { ok: true; state: PiPackageState }
  | { ok: false; error: unknown };


class PiPackageStateUnavailableError extends Error {
  constructor() {
    super('Pi extension state is unavailable');
    this.name = 'PiPackageStateUnavailableError';
  }
}

interface ListedPackage {
  source: string;
  installedPath?: string;
  filtered?: boolean;
}

interface PackageManifest {
  name?: string;
  version?: string;
  pi?: Partial<Record<'extensions' | 'skills' | 'prompts' | 'themes', unknown>>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, unknown>;
}




const PI_PACKAGE_STARTUP_STAGES = [
  'package-list',
  'package-inspection',
  'package-compatibility',
  'package-fingerprint',
  'package-snapshot',
] as const;
type PiPackageStartupStage = typeof PI_PACKAGE_STARTUP_STAGES[number];

interface PiPackageStartupTiming {
  startupTraceId: string;
  durationsMs: Partial<Record<PiPackageStartupStage, number>>;
  packageCount: number;
  resourceCount: number;
  skippedPackageCount: number;
  degradedStages: Set<PiPackageStartupStage>;
}

function createPiPackageStartupTiming(startupTraceId: string | undefined): PiPackageStartupTiming | undefined {
  if (!startupTraceId || !/^[a-f0-9]{16}$/.test(startupTraceId)) return undefined;
  return {
    startupTraceId,
    durationsMs: {},
    packageCount: 0,
    resourceCount: 0,
    skippedPackageCount: 0,
    degradedStages: new Set(),
  };
}

function recordPiPackageStartupDuration(
  timing: PiPackageStartupTiming | undefined,
  stage: PiPackageStartupStage,
  startedAt: number,
): void {
  if (!timing) return;
  timing.durationsMs[stage] = (timing.durationsMs[stage] ?? 0) + Math.max(0, Date.now() - startedAt);
}

async function measurePiPackageStartupStage<T>(
  timing: PiPackageStartupTiming | undefined,
  stage: PiPackageStartupStage,
  operation: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    return await operation();
  } catch (error) {
    timing?.degradedStages.add(stage);
    throw error;
  } finally {
    recordPiPackageStartupDuration(timing, stage, startedAt);
  }
}

function emitPiPackageStartupTiming(timing: PiPackageStartupTiming | undefined): void {
  if (!timing) return;
  for (const stage of PI_PACKAGE_STARTUP_STAGES) {
    const durationMs = timing.durationsMs[stage];
    log.info('pi startup stage', {
      startupTraceId: timing.startupTraceId,
      stage,
      durationMs: durationMs ?? 0,
      status: durationMs === undefined ? 'skipped' : timing.degradedStages.has(stage) ? 'degraded' : 'ok',
      packageCount: timing.packageCount,
      resourceCount: timing.resourceCount,
      skippedPackageCount: timing.skippedPackageCount,
    });
  }
}

interface InspectedPackage {
  /** Original Pi-owned identifier. Never expose this field across IPC. */
  rawSource: string;
  view: PiPackageView;
  launch: PiManagedPackageResources;
  promptCommands: Array<{ name: string; description: string }>;
  /** Manifest explicitly declares Extension entries, but none exist after dependency install. */
  missingDeclaredExtensions?: boolean;
  /** User-authorized package build script available to repair missing generated entries. */
  buildScript?: string;
  /** Canonical installed path, retained even while the package is disabled. */
  installedRoot?: string;
  /** Complete content identity of the exact root that a session would copy. */
  contentFingerprint?: string;
  /** Persisted approval exists but no longer matches the current package tree. */
  staleApproval?: boolean;
  /** Deterministic snapshot failure reused without walking the package tree. */
  snapshotUnavailable?: PersistedSnapshotUnavailablePackage;
  installationIdentity?: string;
  snapshotRoot?: string;
}

interface PackageSourceProjection {
  displaySource: string;
  unsafe: boolean;
}

interface InspectionBudget {
  startedAt: number;
  entries: number;
  metadataBytes: number;
  walkedFiles: Map<string, string[]>;
}

class PiPackageInspectionLimitError extends Error {
  constructor(readonly reason: PiPackageSnapshotLimitReason = 'entries') {
    super('Pi package inspection limit exceeded');
    this.name = 'PiPackageInspectionLimitError';
  }
}

class PiPackageProfileHeldError extends Error {
  constructor() {
    super('Pi package probe skipped while profile is held');
    this.name = 'PiPackageProfileHeldError';
  }
}

let mutationTail: Promise<void> = Promise.resolve();
let pendingMutationCount = 0;
let storeClosed = false;

function assertMutationAdmitted(): void {
  if (storeClosed) {
    throw createIpcError('OWNER_CHANGED', 'Pi extension store is closed');
  }
  assertWritable?.();
}

function isReadProbeHeld(): boolean {
  return storeClosed || isProfileHeld?.() === true;
}

function hasActiveMutation(): boolean {
  return pendingMutationCount > 0;
}

async function whenMutationsIdle(): Promise<void> {
  while (pendingMutationCount > 0) {
    await mutationTail;
  }
}

async function close(): Promise<void> {
  storeClosed = true;
  changeListeners.clear();
  stopPiPackageChangeTokenWatcher();
  await whenMutationsIdle();
}
let inspectionPromise: Promise<InspectedPackage[]> | undefined;
// Advisory projection lane: the same walk without approval fingerprints, kept
// apart so a projection result can never answer a Settings or snapshot read.
let advisoryInspectionPromise: Promise<InspectedPackage[]> | undefined;
interface InspectionCacheEntry {
  /** Identity of the package/approval state the value was computed against. */
  readonly identity: string;
  readonly expiresAt: number;
  readonly value: InspectedPackage[];
}
let inspectionCache: InspectionCacheEntry | undefined;
let advisoryInspectionCache: InspectionCacheEntry | undefined;
let inspectionGeneration = 0;
const snapshotUnavailablePackages = new Map<string, SnapshotUnavailablePackageProjection>();
const pendingEnabledSources = new Set<string>();

function packageHome(): string {
  return path.join(getUserDataDir(), 'pi-package-home');
}

async function snapshotRootForInstalledPackage(
  source: string,
  installedRoot: string,
): Promise<string> {
  if (!source.startsWith('npm:')) return installedRoot;
  try {
    const npmRoot = await fs.realpath(path.join(packageHome(), 'npm'));
    const nodeModulesRoot = await fs.realpath(path.join(npmRoot, 'node_modules'));
    // Pi installs registry packages below one shared npm/node_modules tree.
    // Snapshot that resolver root so hoisted siblings remain reachable from
    // the copied extension. A forged/out-of-store list entry falls back to
    // its own package root instead of widening the copy boundary.
    return installedRoot !== nodeModulesRoot
      && isWithinConfinement(nodeModulesRoot, installedRoot)
      ? npmRoot
      : installedRoot;
  } catch {
    return installedRoot;
  }
}

async function packageInstallationIdentity(
  installedRoot: string,
  stat: Stats,
): Promise<string> {
  let manifestIdentity: readonly string[] = ['not-directory'];
  if (stat.isDirectory()) {
    try {
      const manifest = await readUtf8FileBounded(
        path.join(installedRoot, 'package.json'),
        MAX_PACKAGE_JSON_BYTES,
        installedRoot,
      );
      manifestIdentity = [
        'package-json',
        createHash('sha256').update(manifest.text).digest('hex'),
      ];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      manifestIdentity = ['package-json-missing'];
    }
  }
  return createHash('sha256')
    .update(
      JSON.stringify([
        'cindy-pi-package-installation-v2',
        stat.dev,
        stat.ino,
        stat.mode,
        stat.size,
        stat.birthtimeMs,
        stat.mtimeMs,
        stat.ctimeMs,
        manifestIdentity,
      ]),
    )
    .digest('hex');
}

function statePath(): string {
  return path.join(packageHome(), 'cindy-package-state.json');
}

function pendingEnablePath(): string {
  return path.join(packageHome(), 'cindy-package-pending-enable.json');
}

function changeTokenPath(): string {
  return path.join(packageHome(), 'cindy-package-change-token');
}

function runtimeChangeTokenPath(): string {
  return path.join(packageHome(), 'cindy-package-runtime-change-token');
}

function viewChangeTokenPath(): string {
  return path.join(packageHome(), 'cindy-package-view-change-token');
}

function changeTokenPublicationFailureCategory(
  error: unknown,
): 'access-denied' | 'io-failure' | 'unavailable' {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'EACCES' || code === 'EPERM') return 'access-denied';
  if (code === 'EIO') return 'io-failure';
  return 'unavailable';
}

function tryPublishPiPackageRuntimeChangeToken(
  tokenKind: 'runtime' | 'legacy',
  tokenPath: string,
  token: string,
): boolean {
  try {
    atomicWriteFileSync(tokenPath, `${token}\n`);
    return true;
  } catch (error) {
    log.warn('Pi package change token publication failed; local convergence continued', {
      tokenKind,
      failureCategory: 'runtime-token-publication-failed',
      causeCategory: changeTokenPublicationFailureCategory(error),
      recoveryAction: 'restart-cindy-to-refresh-packages',
    });
    return false;
  }
}

async function persistPiPackageChangeToken(runtimeInvalidation: boolean): Promise<void> {
  if (isProfileHeld?.() === true) return;
  const scope = runtimeInvalidation ? 'runtime' : 'view';
  const token = `${scope}:${Date.now()}-${process.pid}-${randomUUID()}`;
  // Set each local baseline before its synchronous atomic publication so this
  // Main never re-observes its own edge. Restore the old baseline when a write
  // fails; local convergence still proceeds, while a later real edge remains
  // observable.
  if (runtimeInvalidation) {
    const previousRuntime = lastObservedRuntimeChangeToken;
    lastObservedRuntimeChangeToken = token;
    const runtimePublished = tryPublishPiPackageRuntimeChangeToken(
      'runtime', runtimeChangeTokenPath(), token,
    );
    if (!runtimePublished) lastObservedRuntimeChangeToken = previousRuntime;

    const previousLegacy = lastObservedLegacyChangeToken;
    lastObservedLegacyChangeToken = token;
    const legacyPublished = tryPublishPiPackageRuntimeChangeToken(
      'legacy', changeTokenPath(), token,
    );
    if (!legacyPublished) lastObservedLegacyChangeToken = previousLegacy;
    if (runtimePublished || legacyPublished) lastNotifiedRuntimeChangeToken = token;
  } else {
    lastObservedViewChangeToken = token;
    atomicWriteFileSync(viewChangeTokenPath(), `${token}\n`);
  }
}

async function publishPiPackagesChanged(
  options: { invalidateCache?: boolean; runtimeInvalidation?: boolean } = {},
): Promise<void> {
  await persistPiPackageChangeToken(options.runtimeInvalidation === true);
  if (options.invalidateCache !== false) invalidateInspectionCache();
  notifyPiPackagesChanged('local');
}

function mutationLockPath(): string {
  return path.join(getUserDataDir(), 'pi-package-home.mutation.lock');
}

async function withPiPackageMutationLock<T>(
  operation: () => Promise<T>,
  waitMs = PACKAGE_MUTATION_LOCK_WAIT_MS,
): Promise<T> {
  assertMutationAdmitted();
  const lockPath = mutationLockPath();
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  return withSecurityBoundaryLock(
    lockPath,
    { label: 'pi-package-mutation', waitMs, beforeAttempt: assertMutationAdmitted },
    async (status) => {
      if (!status.held) {
        throw new Error('Pi extension store is busy or unavailable');
      }
      assertMutationAdmitted();
      return operation();
    },
  );
}

const INSPECTION_PROJECTION_MAX_ENTRIES = 5_000;
const INSPECTION_PROJECTION_MAX_FIELD = 4_096;

function projectionStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > INSPECTION_PROJECTION_MAX_ENTRIES) return undefined;
  if (!value.every((entry) => typeof entry === 'string'
    && entry.length > 0 && entry.length <= INSPECTION_PROJECTION_MAX_FIELD)) return undefined;
  return value as string[];
}

/** Validate the advisory projection without letting it break the disable ledger. */
function parseInspectionProjection(value: unknown): PersistedInspectionProjection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const rawResources = record.resources;
  if (!rawResources || typeof rawResources !== 'object' || Array.isArray(rawResources)) return undefined;
  const resources = rawResources as Record<string, unknown>;
  const extensions = projectionStringList(resources.extensions);
  const promptTemplates = projectionStringList(resources.promptTemplates);
  const packageRoots = projectionStringList(resources.packageRoots);
  if (!extensions || !promptTemplates || !packageRoots) return undefined;
  const rawSkills = resources.skills;
  if (!Array.isArray(rawSkills) || rawSkills.length > INSPECTION_PROJECTION_MAX_ENTRIES) return undefined;
  const skills: PiManagedPackageSkill[] = [];
  for (const entry of rawSkills) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const skill = entry as Record<string, unknown>;
    if (typeof skill.path !== 'string' || !skill.path
      || skill.path.length > INSPECTION_PROJECTION_MAX_FIELD) return undefined;
    if (typeof skill.name !== 'string' || !skill.name
      || skill.name.length > INSPECTION_PROJECTION_MAX_FIELD) return undefined;
    if (skill.description !== undefined && (typeof skill.description !== 'string'
      || skill.description.length > INSPECTION_PROJECTION_MAX_FIELD)) return undefined;
    skills.push({
      path: skill.path,
      name: skill.name,
      ...(typeof skill.description === 'string' ? { description: skill.description } : {}),
    });
  }
  const rawPrompts = record.promptCommands;
  if (!Array.isArray(rawPrompts) || rawPrompts.length > INSPECTION_PROJECTION_MAX_ENTRIES) return undefined;
  const promptCommands: Array<{ name: string; description: string }> = [];
  for (const entry of rawPrompts) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const prompt = entry as Record<string, unknown>;
    if (typeof prompt.name !== 'string' || !prompt.name
      || prompt.name.length > INSPECTION_PROJECTION_MAX_FIELD) return undefined;
    if (typeof prompt.description !== 'string'
      || prompt.description.length > INSPECTION_PROJECTION_MAX_FIELD) return undefined;
    promptCommands.push({ name: prompt.name, description: prompt.description });
  }
  const savedAt = typeof record.savedAt === 'number' && Number.isFinite(record.savedAt)
    ? record.savedAt
    : 0;
  const identity = typeof record.identity === 'string' && record.identity.length > 0
    && record.identity.length <= INSPECTION_PROJECTION_MAX_FIELD
    ? record.identity
    : undefined;
  const packageCount = typeof record.packageCount === 'number'
    && Number.isInteger(record.packageCount) && record.packageCount >= 0
    && record.packageCount <= INSPECTION_PROJECTION_MAX_ENTRIES
    ? record.packageCount
    : undefined;
  if (!identity || packageCount === undefined) return undefined;
  return {
    savedAt,
    identity,
    packageCount,
    resources: { extensions, skills, promptTemplates, packageRoots },
    promptCommands,
  };
}

function parseApprovedExtensionFingerprints(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (!entries.every(([source, fingerprint]) => (
    source.length > 0
    && typeof fingerprint === 'string'
    && /^[a-f0-9]{64}$/.test(fingerprint)
  ))) return undefined;
  return Object.fromEntries(entries) as Record<string, string>;
}

function parseSnapshotUnavailablePackages(
  value: unknown,
): PersistedSnapshotUnavailablePackage[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const entries = value as Array<Partial<PersistedSnapshotUnavailablePackage>>;
  if (
    entries.length > MAX_INSPECTED_PACKAGES
    || !entries.every((entry) => (
      entry !== null
      && typeof entry === 'object'
      && typeof entry.source === 'string'
      && entry.source.length > 0
      && entry.source.length <= MAX_SOURCE_LENGTH
      && typeof entry.installedRoot === 'string'
      && entry.installedRoot.length > 0
      && entry.installedRoot.length <= MAX_SOURCE_LENGTH
      && typeof entry.snapshotRoot === 'string'
      && entry.snapshotRoot.length > 0
      && entry.snapshotRoot.length <= MAX_SOURCE_LENGTH
      && typeof entry.installationIdentity === 'string'
      && /^[a-f0-9]{64}$/.test(entry.installationIdentity)
      && entry.warning === 'inspection-limit'
      && (
        entry.snapshotBudget === undefined
        || (typeof entry.snapshotBudget === 'string' && entry.snapshotBudget.length <= 64)
      )
      && (
        entry.retryAfterEpochMs === undefined
        || (
          typeof entry.retryAfterEpochMs === 'number'
          && Number.isSafeInteger(entry.retryAfterEpochMs)
          && entry.retryAfterEpochMs >= 0
        )
      )
    ))
  ) return undefined;
  return sortSnapshotUnavailablePackages(entries.map((entry) => ({
    ...entry,
    // v4 states written before this additive field retry once after upgrade.
    retryAfterEpochMs: entry.retryAfterEpochMs ?? 0,
  })) as PersistedSnapshotUnavailablePackage[]);
}

function sortSnapshotUnavailablePackages(
  entries: PersistedSnapshotUnavailablePackage[],
): PersistedSnapshotUnavailablePackage[] {
  return entries.toSorted((left, right) => (
    left.source.localeCompare(right.source)
      || left.installedRoot.localeCompare(right.installedRoot)
      || left.snapshotRoot.localeCompare(right.snapshotRoot)
  ));
}

function isSnapshotUnavailableRetryDue(
  entry: SnapshotUnavailablePackageProjection,
): boolean {
  return entry.retryAfterEpochMs !== undefined && Date.now() >= entry.retryAfterEpochMs;
}

function snapshotUnavailablePackageKey(
  entry: SnapshotUnavailablePackageIdentity,
): string {
  return JSON.stringify([
    entry.source,
    path.resolve(entry.installedRoot),
    entry.installationIdentity,
    path.resolve(entry.snapshotRoot),
  ]);
}

function applySharedSnapshotUnavailablePackages(
  packages: readonly SnapshotUnavailablePackageProjection[],
): void {
  snapshotUnavailablePackages.clear();
  for (const pkg of packages) {
    if (isSnapshotUnavailableRetryDue(pkg)) continue;
    snapshotUnavailablePackages.set(snapshotUnavailablePackageKey(pkg), pkg);
  }
}

function emptyState(): PiPackageState {
  return {
    version: STATE_VERSION,
    disabledSources: [],
    approvedExtensionSources: [],
    approvedExtensionFingerprints: {},
    snapshotUnavailablePackages: [],
  };
}

async function readState(): Promise<PiPackageStateReadResult> {
  try {
    const parsed = JSON.parse(await fs.readFile(statePath(), 'utf8')) as Record<string, unknown>;
    const fingerprints = parseApprovedExtensionFingerprints(
      parsed.approvedExtensionFingerprints,
    );
    // A damaged advisory cache must not make the disable ledger unreadable.
    // Failures produced under another inspection budget are advisory only: the
    // limits changed, so the package deserves a fresh attempt instead of staying
    // hidden for the rest of its retry window. States written before budgets were
    // recorded carry no marker and retry once after the upgrade.
    const unavailablePackages = (parseSnapshotUnavailablePackages(
      parsed.snapshotUnavailablePackages,
    ) ?? []).filter((entry) => entry.snapshotBudget === SNAPSHOT_BUDGET_IDENTITY);
    const inspectionProjection = parseInspectionProjection(parsed.inspectionProjection);
    if (
      (parsed.version === STATE_VERSION || parsed.version === 4)
      && Array.isArray(parsed.disabledSources)
      && parsed.disabledSources.every((source) => typeof source === 'string')
      && Array.isArray(parsed.approvedExtensionSources)
      && parsed.approvedExtensionSources.every((source) => typeof source === 'string')
      && fingerprints
    ) {
      const approvedExtensionSources = [...new Set(parsed.approvedExtensionSources)]
        .filter((source) => Object.hasOwn(fingerprints, source));
      return {
        ok: true,
        state: {
          version: STATE_VERSION,
          disabledSources: [...new Set(parsed.disabledSources)],
          approvedExtensionSources,
          approvedExtensionFingerprints: Object.fromEntries(
            approvedExtensionSources.map((source) => [source, fingerprints[source]!]),
          ),
          snapshotUnavailablePackages: unavailablePackages,
          ...(inspectionProjection ? { inspectionProjection } : {}),
        },
      };
    }
    if (
      (parsed.version === 1 || parsed.version === 2)
      && Array.isArray(parsed.disabledSources)
      && parsed.disabledSources.every((source) => typeof source === 'string')
    ) {
      // Pre-v3 approvals lacked byte identity; preserve explicit disable preferences.
      return {
        ok: true,
        state: { ...emptyState(), disabledSources: [...new Set(parsed.disabledSources)] },
      };
    }
    throw new Error('Pi extension state has an invalid structure');
  } catch (error) {
    // A missing file is the expected initial state before Cindy has persisted
    // any package preference. Every other read/parse failure is distinct: an
    // empty fallback there could silently re-enable a package the user disabled.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, state: emptyState() };
    }
    log.warn('failed to read Pi extension state', {
      failureCategory: 'state-unavailable',
    });
    return { ok: false, error };
  }
}

async function requireState(): Promise<PiPackageState> {
  const result = await readState();
  if (!result.ok) throw new PiPackageStateUnavailableError();
  return result.state;
}

async function disabledSourcesWithoutPendingAliases(
  disabledSources: string[],
  pending: ReadonlySet<string>,
): Promise<string[]> {
  const pendingAliases = new Set((await Promise.all(
    [...pending].map((source) => sourceAliasesWithCanonical(source)),
  )).flat());
  const remaining: string[] = [];
  for (const source of disabledSources) {
    const aliases = await sourceAliasesWithCanonical(source);
    if (!aliases.some((alias) => pendingAliases.has(alias))) remaining.push(source);
  }
  return remaining;
}

async function readStateWithoutBlockingPi(): Promise<PiPackageState> {
  const result = await readState();
  if (result.ok) {
    const pending = await readPendingEnabledSources();
    return {
      ...result.state,
      disabledSources: await disabledSourcesWithoutPendingAliases(
        result.state.disabledSources,
        pending,
      ),
    };
  }
  // An unavailable disable ledger cannot be projected as an empty ledger: that
  // would silently restore capabilities the user explicitly revoked. Native
  // mutations remain successful, but local startup/list projection must wait
  // until Cindy can determine the effective package state.
  throw new PiPackageStateUnavailableError();
}

async function writeState(state: PiPackageState): Promise<void> {
  assertMutationAdmitted();
  await fs.mkdir(packageHome(), { recursive: true, mode: 0o700 });
  const target = statePath();
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    assertMutationAdmitted();
    await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    assertMutationAdmitted();
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function readPendingEnabledSources(): Promise<Set<string>> {
  const pending = new Set(pendingEnabledSources);
  try {
    const parsed = JSON.parse(await fs.readFile(pendingEnablePath(), 'utf8')) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((source) => (
      typeof source === 'string' && source.length > 0 && source.length <= MAX_SOURCE_LENGTH
    ))) throw new Error('Invalid pending Pi enable reconciliation');
    for (const source of parsed) pending.add(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return pending;
    // A partial read cannot safely feed any read-modify-write caller: replacing
    // the journal would lose unseen sibling reconciliations after a restart.
    log.warn('Pi pending enable reconciliation unavailable', {
      failureCategory: 'state-unavailable',
    });
    throw new PiPackageStateUnavailableError();
  }
  return pending;
}

function replacePendingEnabledSourcesInMemory(sources: ReadonlySet<string>): void {
  pendingEnabledSources.clear();
  for (const source of sources) pendingEnabledSources.add(source);
}

async function writePendingEnabledSources(sources: ReadonlySet<string>): Promise<boolean> {
  assertMutationAdmitted();
  const durableSources = new Set([...sources].filter((source) => (
    !projectPackageSource(source).unsafe && !/[?#]/.test(source)
  )));
  if (durableSources.size === 0) {
    await fs.rm(pendingEnablePath(), { force: true });
    replacePendingEnabledSourcesInMemory(sources);
    return durableSources.size === sources.size;
  }
  await fs.mkdir(packageHome(), { recursive: true, mode: 0o700 });
  const target = pendingEnablePath();
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    assertMutationAdmitted();
    await fs.writeFile(temporary, `${JSON.stringify([...durableSources].sort())}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    assertMutationAdmitted();
    await fs.rename(temporary, target);
    replacePendingEnabledSourcesInMemory(sources);
    return durableSources.size === sources.size;
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function persistPendingEnabledSources(sources: Iterable<string>): Promise<void> {
  const previousMemory = new Set(pendingEnabledSources);
  const pending = await readPendingEnabledSources();
  for (const source of sources) pending.add(source);
  try {
    if (!await writePendingEnabledSources(pending)) throw new PiPackageStateUnavailableError();
  } catch (error) {
    // A non-durable attempt must not become an enable override visible only to
    // this Main. Preserve any overlay that predated this mutation.
    replacePendingEnabledSourcesInMemory(previousMemory);
    throw error;
  }
}

async function reconcilePendingEnabledSources(): Promise<void> {
  const pending = await readPendingEnabledSources();
  if (pending.size === 0) return;
  const state = await requireState();
  const disabledSources = await disabledSourcesWithoutPendingAliases(
    state.disabledSources,
    pending,
  );
  if (disabledSources.length !== state.disabledSources.length) {
    await writeState({ ...state, disabledSources });
  }
  await writePendingEnabledSources(new Set());
}

function boundedAppend(current: string, chunk: Buffer): string {
  const next = Buffer.concat([Buffer.from(current, 'utf8'), chunk]);
  return (next.length <= MAX_COMMAND_OUTPUT_BYTES
    ? next
    : next.subarray(next.length - MAX_COMMAND_OUTPUT_BYTES)
  ).toString('utf8');
}

interface RunPiPackageCommandOptions {
  /** Incremental native projection; returned diagnostic stdout remains bounded. */
  onStdoutChunk?: (chunk: Buffer) => void;
  command?: PiPackageCommandDiagnostic['command'];
  /** Mutating commands enforce assertWritable immediately before mkdir and process spawn. */
  requireWritable?: boolean;
}

function truncateDisplayField(value: string, maxBytes: number): string {
  const trimmed = value.trim();
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed;
  const budget = maxBytes - Buffer.byteLength(DISPLAY_TRUNCATION_MARKER, 'utf8');
  let bytes = 0;
  let truncated = '';
  for (const character of trimmed) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (bytes + characterBytes > budget) break;
    truncated += character;
    bytes += characterBytes;
  }
  return `${truncated}${DISPLAY_TRUNCATION_MARKER}`;
}

async function runPackageProcess(
  binaryPath: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  options: RunPiPackageCommandOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: packageHome(),
        PI_PACKAGE_DIR: undefined,
        PI_MANAGED_INSTALL_ROOT: undefined,
        NO_COLOR: '1',
        GIT_TERMINAL_PROMPT: '0',
        npm_config_yes: 'true',
        // This process exists only after the user explicitly requested the
        // exact package mutation. Do not inherit a parent-level scripts ban:
        // Git packages may need lifecycle hooks to install native dependencies
        // before their declared Extension entry can be built.
        npm_config_ignore_scripts: 'false',
        NPM_CONFIG_IGNORE_SCRIPTS: 'false',
      },
    });
    let stdout = '';
    let stderr = '';
    let observedExitCode: number | null = null;
    let observedSignal: PiPackageCommandDiagnostic['signal'];
    let settled = false;
    let timedOut = false;
    let childClosedAfterTimeout = false;
    let treeTerminationSettled = false;
    let forceSettleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearCommandTimers = (): void => {
      clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
    };
    const settleTimedOutCommand = (): void => {
      if (settled || !timedOut || !childClosedAfterTimeout || !treeTerminationSettled) return;
      settled = true;
      clearCommandTimers();
      reject(createPiPackageCommandError(redactPackageCommandMessage(
        ['Pi package command timed out', stderr, stdout].filter(Boolean).join('\n'),
      ), {
        command: options.command,
        phase: 'native-command', outcome: 'timed-out', exitCode: observedExitCode,
        ...(observedSignal ? { signal: observedSignal } : {}),
      }));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      // `close` follows inherited stdio release, so the mutation lock remains
      // held until Pi and npm/git descendants have stopped touching the store.
      killProcessTree(child.pid, child, () => {
        treeTerminationSettled = true;
        settleTimedOutCommand();
        if (settled || childClosedAfterTimeout) return;
        // A platform tree-termination routine that can prove descendants are
        // gone may still leave inherited stdio open. Give it one final grace
        // window, then reject so the cross-process mutation lock is released.
        forceSettleTimer = setTimeout(() => {
          childClosedAfterTimeout = true;
          settleTimedOutCommand();
        }, COMMAND_FORCE_SETTLE_MS);
        forceSettleTimer.unref?.();
      }, {
        // A timed-out package manager may outlive the direct Pi child while
        // retaining inherited stdio and write access to the shared store.
        // Windows strict mode never sends taskkill to a reusable PID; without
        // a launch-time Job Object it withholds onSettled so this mutation lock
        // remains fail closed until restart rather than risking another process.
        requireWindowsIdentityBoundTermination: true,
      });
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      options.onStdoutChunk?.(chunk);
      stdout = boundedAppend(stdout, chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr = boundedAppend(stderr, chunk); });
    child.once('error', (error) => {
      if (settled) return;
      if (timedOut) return;
      settled = true;
      clearCommandTimers();
      reject(createPiPackageCommandError(error.message, { command: options.command, phase: 'prepare', outcome: 'failed' }));
    });
    child.once('close', (code, signal) => {
      if (settled) return;
      observedExitCode = code;
      observedSignal = signal
        ? signal === 'SIGTERM' || signal === 'SIGKILL' || signal === 'SIGINT' ? signal : 'other'
        : undefined;
      if (timedOut) {
        childClosedAfterTimeout = true;
        settleTimedOutCommand();
        return;
      }
      settled = true;
      clearCommandTimers();
      if (code === 0) {
        resolve({ stdout, stderr });
      } else reject(createPiPackageCommandError(redactPackageCommandMessage(
        [stderr, stdout].filter(Boolean).join('\n').trim() || `Pi package command failed (${code ?? 'unknown'})`,
      ), {
        command: options.command,
        phase: 'native-command', outcome: code === null ? 'unknown' : 'failed', exitCode: code,
        ...(observedSignal ? { signal: observedSignal } : {}),
      }));
    });
  });
}

async function runPiPackageCommand(
  args: string[],
  timeoutMs = COMMAND_TIMEOUT_MS,
  options: RunPiPackageCommandOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const command = args[0] === '--version' ? 'version'
    : args[0] === 'install' || args[0] === 'update' || args[0] === 'remove' || args[0] === 'list' ? args[0] : undefined;
  const binaryPath = getReadyBinaryPath('pi');
  if (!binaryPath) throw createPiPackageCommandError('Pi is not installed in Cindy', { command, phase: 'prepare', outcome: 'failed' });
  const isMutating = options.requireWritable === true
    || command === 'install'
    || command === 'update'
    || command === 'remove';
  const checkGate = (): void => {
    if (isMutating) {
      assertMutationAdmitted();
    } else if (isReadProbeHeld()) {
      throw new PiPackageProfileHeldError();
    }
  };
  checkGate();
  try {
    await fs.mkdir(packageHome(), { recursive: true, mode: 0o700 });
    checkGate();
    return await runPackageProcess(binaryPath, args, packageHome(), timeoutMs, { ...options, command });
  } catch (error) {
    if (isIpcError(error) || error instanceof PiPackageProfileHeldError || piPackageCommandDiagnostic(error)) throw error;
    throw createPiPackageCommandError(error instanceof Error ? error.message : '', {
      command, phase: 'prepare', outcome: 'failed',
    });
  }
}

function parsePiVersionOutput(output: string): string | undefined {
  const match = output.match(/(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?=\s|$)/m);
  return match?.[1];
}

let currentPiVersionProbe: { identity: string; promise: Promise<string | undefined> } | undefined;

async function getCurrentPiVersion(force = false): Promise<string | undefined> {
  const binary = getReadyBinaryPath('pi');
  if (!binary) return undefined;
  const stat = await fs.stat(binary).catch(() => undefined);
  const identity = stat ? [binary, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':') : undefined;
  // Share inspection probes only while the executable identity is unchanged.
  // Explicit core-update verification always executes --version again.
  if (!force && identity && currentPiVersionProbe?.identity === identity) return currentPiVersionProbe.promise;
  const promise = runPiPackageCommand(['--version'], 10_000)
    .then(({ stdout }) => parsePiVersionOutput(stdout), () => undefined);
  if (identity) currentPiVersionProbe = { identity, promise };
  const version = await promise;
  if (!version && currentPiVersionProbe?.promise === promise) currentPiVersionProbe = undefined;
  return version;
}

function piNativeManagementArgs(command: PiNativeManagementCommand): string[] {
  switch (command.kind) {
    case 'self': case 'all': return ['update', `--${command.kind}`, ...(command.force ? ['--force'] : []), '--no-approve'];
    case 'extensions': case 'models': return ['update', `--${command.kind}`, '--no-approve'];
    case 'list': return ['list', '--no-approve'];
    case 'version': return ['--version'];
    case 'help': return [...(command.topic ? [command.topic] : []), '--help'];
  }
}

const commandFailures = new WeakMap<object, PiManagedCommandFailure>();
function piNativeManagementFailure(error: unknown): PiManagedCommandFailure | undefined {
  return error !== null && typeof error === 'object' ? commandFailures.get(error) : undefined;
}

/** Same process/lock as package mutations; core updates never retire live callers. */
async function executePiNativeManagementCommand(
  command: PiNativeManagementCommand,
): Promise<Record<string, unknown>> {
  if (command.kind === 'models') {
    // The managed package home intentionally contains no session provider credentials.
    // Refreshing it would falsely claim that Cindy's host-owned model catalog changed.
    throw new Error('Pi model catalogs are owned by Cindy providers; this command is not supported in the package home.');
  }
  return enqueueMutation(async () => {
    const core = command.kind === 'self' || command.kind === 'all';
    const packages = command.kind === 'extensions' || command.kind === 'all';
    const beforeVersion = core ? await getCurrentPiVersion(true) : undefined;
    let execution: 'native' | 'host-binary-update' = 'native';
    const progress: { phase: PiManagedCommandFailure['phase'] } = {
      phase: packages ? 'native-packages' : core ? 'native-core' : 'native-query',
    };
    let packagesUpdated = false;
    let output = { stdout: '', stderr: '' };
    let listedPackages: ListedPackage[] = [];
    try {
      // Pi --all updates packages first; a package failure never starts a core install.
      if (command.kind === 'all') {
        assertMutationAdmitted();
        await runPiPackageCommand(['update', '--extensions', '--no-approve'], COMMAND_TIMEOUT_MS, { requireWritable: true });
        packagesUpdated = true;
        progress.phase = 'native-core';
      }
      if (core) {
        // Never run an in-place native self-update against a directory used by live tasks.
        assertMutationAdmitted();
        progress.phase = 'host-binary-update';
        await updateReadyPiBinary(command.force);
        execution = 'host-binary-update';
      } else if (command.kind === 'list') {
        listedPackages = await runPiPackageListCommand({ bypassCoalesce: true });
      } else {
        if (packages) assertMutationAdmitted();
        output = await runPiPackageCommand(
          piNativeManagementArgs(command),
          COMMAND_TIMEOUT_MS,
          packages ? { requireWritable: true } : {},
        );
      }

    } catch (error) {
      const failure = error instanceof Error ? error : new Error('Pi management command failed');
      const { phase } = progress;
      if (packages || (core && phase === 'native-core')) packageMutationMayHaveChangedErrors.add(failure);
      commandFailures.set(failure, {
        phase, packagesUpdated,
        ...(phase === 'host-binary-update' ? { hostStage: piBinaryUpdateFailureStage(error) } : {}),
        recovery: phase === 'host-binary-update' ? 'check-host-update-and-retry-core'
          : packagesUpdated ? 'retry-core-only' : 'inspect-state-before-retry',
      });
      throw failure;
    } finally {
      if (core || packages) {
        // --all can update packages before core fails. Drop stale advisory
        // caches on both outcomes, without changing enablement or closing tasks.
        invalidateInspectionCache();
        try { await publishPiPackagesChanged({ invalidateCache: true }); }
        catch { log.warn('Pi command settled; package projection unavailable'); }
      }
    }
    const afterVersion = command.kind === 'version' ? parsePiVersionOutput(output.stdout)
      : core ? await getCurrentPiVersion(true) : undefined;
    return {
      kind: command.kind,
      nativeSucceeded: execution === 'native',
      execution,
      ...(core ? { beforeVersion, afterVersion,
        versionVerified: afterVersion !== undefined } : {}),
      ...(core || packages ? { activation: core ? 'new-root-tasks' : 'new-pi-processes', activeTasksPreserved: true } : {}),
      ...(command.kind === 'version' ? { version: afterVersion } : {}),
      ...(['help', 'list'].includes(command.kind)
        ? { output: command.kind === 'list'
          ? JSON.stringify(listedPackages.map(pkg => ({
              source: projectPiListSource(pkg.source),
              filtered: pkg.filtered === true,
            })))
          : redactPackageCommandMessage(output.stdout) } : {}),
    };
  });
}

function appendPiPackageListLine(
  rawLine: string,
  packages: ListedPackage[],
  current: ListedPackage | null,
): ListedPackage | null {
  if (!rawLine.trim() || /^(User|Project) packages:$/.test(rawLine.trim())) return current;
  const sourceMatch = rawLine.match(/^\s{2}(\S.*?)( \(filtered\))?\s*$/);
  if (sourceMatch?.[1]) {
    const next = { source: sourceMatch[1], ...(sourceMatch[2] ? { filtered: true } : {}) };
    packages.push(next);
    return next;
  }
  const pathMatch = rawLine.match(/^\s{4}(\S.*)\s*$/);
  if (current && pathMatch?.[1]) current.installedPath = pathMatch[1];
  return current;
}

function parsePiPackageListOutput(output: string): ListedPackage[] {
  const packages: ListedPackage[] = [];
  let current: ListedPackage | null = null;
  for (const rawLine of output.split(/\r?\n/)) {
    current = appendPiPackageListLine(rawLine, packages, current);
  }
  return packages;
}

let inFlightPackageList:
  | { home: string; binary: string; tokenIdentity: string; promise: Promise<ListedPackage[]> }
  | undefined;

async function runPiPackageListCommand(
  options: { bypassCoalesce?: boolean; tokenIdentity?: string } = {},
): Promise<ListedPackage[]> {
  const run = async (): Promise<ListedPackage[]> => {
    const decoder = new StringDecoder('utf8');
    const packages: ListedPackage[] = [];
    let current: ListedPackage | null = null;
    let pendingLine = '';
    const consume = (text: string, complete = false): void => {
      const lines = `${pendingLine}${text}`.split(/\r?\n/);
      pendingLine = complete ? '' : lines.pop() ?? '';
      for (const line of lines) current = appendPiPackageListLine(line, packages, current);
      if (complete && pendingLine) current = appendPiPackageListLine(pendingLine, packages, current);
    };
    await runPiPackageCommand(['list', '--no-approve'], COMMAND_TIMEOUT_MS, {
      onStdoutChunk: (chunk) => consume(decoder.write(chunk)),
    });
    consume(decoder.end(), true);
    return packages;
  };
  if (options.bypassCoalesce) return run();
  const home = packageHome();
  const binary = getReadyBinaryPath('pi') ?? '';
  const tokenIdentity = options.tokenIdentity ?? await inspectionIdentity();
  if (
    inFlightPackageList
    && inFlightPackageList.home === home
    && inFlightPackageList.binary === binary
    && inFlightPackageList.tokenIdentity === tokenIdentity
  ) {
    return inFlightPackageList.promise;
  }
  const entry = {
    home,
    binary,
    tokenIdentity,
    promise: run().finally(() => {
      if (inFlightPackageList === entry) inFlightPackageList = undefined;
    }),
  };
  inFlightPackageList = entry;
  return entry.promise;
}

function hasGlob(value: string): boolean {
  return /[*?[]/.test(value);
}

function createInspectionBudget(): InspectionBudget {
  return { startedAt: Date.now(), entries: 0, metadataBytes: 0, walkedFiles: new Map() };
}

function assertInspectionBudget(budget: InspectionBudget, depth = 0, increment = 0): void {
  budget.entries += increment;
  if (depth > MAX_INSPECTION_DEPTH || budget.entries > MAX_INSPECTION_ENTRIES) {
    throw new PiPackageInspectionLimitError('entries');
  }
  if (Date.now() - budget.startedAt > MAX_INSPECTION_MS) {
    throw new PiPackageInspectionLimitError('duration');
  }
}

async function readUtf8FileBounded(
  file: string,
  maxBytes: number,
  confinementRoot: string,
): Promise<{ text: string; bytes: number }> {
  const { handle, stat } = await openConstrainedRegularFile(
    confinementRoot,
    file,
    'Pi package metadata contains an escaped link',
    'Pi package metadata changed before reading',
  );
  try {
    if (stat.size > maxBytes) throw new PiPackageInspectionLimitError('bytes');
    const buffer = Buffer.allocUnsafe(Math.min(maxBytes + 1, stat.size + 1));
    let bytes = 0;
    while (bytes < buffer.length) {
      const result = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (result.bytesRead === 0) break;
      bytes += result.bytesRead;
    }
    if (bytes > maxBytes) throw new PiPackageInspectionLimitError('bytes');
    const after = await handle.stat();
    if (after.size > maxBytes) throw new PiPackageInspectionLimitError('bytes');
    if (!sameStableFileIdentity(stat, after) || bytes !== after.size) {
      throw new Error('Pi package metadata changed while reading');
    }
    return { text: buffer.subarray(0, bytes).toString('utf8'), bytes };
  } finally {
    await handle.close();
  }
}

async function readInspectionMetadata(
  file: string,
  budget: InspectionBudget,
  confinementRoot: string,
): Promise<string> {
  const remaining = MAX_INSPECTION_METADATA_BYTES - budget.metadataBytes;
  if (remaining < 0) throw new PiPackageInspectionLimitError('bytes');
  const result = await readUtf8FileBounded(file, remaining, confinementRoot);
  budget.metadataBytes += result.bytes;
  assertInspectionBudget(budget);
  return result.text;
}

function normalizeManifestEntries(value: unknown, fallback: string[]): string[] {
  if (value === undefined) return fallback;
  if (!Array.isArray(value)) throw new Error('Invalid Pi package manifest entries');
  if (value.length > MAX_MANIFEST_ENTRIES) throw new PiPackageInspectionLimitError('entries');
  const entries: string[] = [];
  for (const entry of value) {
    if (
      typeof entry !== 'string'
      || entry.length === 0
      || entry.length > MAX_SOURCE_LENGTH
      || /[\r\n\0]/.test(entry)
    ) {
      throw new Error('Invalid Pi package manifest entry');
    }
    entries.push(entry);
  }
  return entries;
}

function globMatcher(pattern: string): (value: string) => boolean {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  // Pi package manifests use standard glob semantics, including globstar
  // matching zero directory levels, braces, and character classes.
  return picomatch(normalized, { dot: false });
}

async function walkFiles(root: string, budget: InspectionBudget): Promise<string[]> {
  const files: string[] = [];
  const visitedDirectories = new Set<string>();
  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(root);
  } catch {
    return files;
  }
  const cached = budget.walkedFiles.get(canonicalRoot);
  if (cached) return cached;
  const rootPrefix = `${canonicalRoot}${path.sep}`;
  const visit = async (dir: string, depth: number): Promise<void> => {
    assertInspectionBudget(budget, depth, 1);
    let canonicalDir: string;
    try {
      canonicalDir = await fs.realpath(dir);
    } catch {
      return;
    }
    if (canonicalDir !== canonicalRoot && !canonicalDir.startsWith(rootPrefix)) return;
    if (visitedDirectories.has(canonicalDir)) return;
    visitedDirectories.add(canonicalDir);
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      assertInspectionBudget(budget, depth, 1);
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const candidate = path.join(dir, entry.name);
      let stat;
      try {
        stat = entry.isSymbolicLink() ? await fs.stat(candidate) : entry;
      } catch {
        continue;
      }
      if (stat.isDirectory()) await visit(candidate, depth + 1);
      else if (stat.isFile()) files.push(candidate);
    }
  };
  await visit(root, 0);
  budget.walkedFiles.set(canonicalRoot, files);
  return files;
}

async function confinedExistingPaths(root: string, candidates: string[]): Promise<string[]> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(root);
  } catch {
    return [];
  }
  const prefix = `${canonicalRoot}${path.sep}`;
  const accepted: string[] = [];
  for (const candidate of candidates) {
    try {
      const canonical = await fs.realpath(candidate);
      if (canonical === canonicalRoot || canonical.startsWith(prefix)) accepted.push(canonical);
    } catch {
      // Missing and broken-link resources are not projected.
    }
  }
  return [...new Set(accepted)];
}

async function expandManifestEntries(
  root: string,
  entries: string[],
  budget: InspectionBudget,
): Promise<string[]> {
  if (entries.length === 0) return [];
  const allFiles = entries.some(hasGlob) ? await walkFiles(root, budget) : [];
  const selected = new Set<string>();
  const addEntry = async (entry: string): Promise<void> => {
    if (hasGlob(entry)) {
      const matches = globMatcher(entry);
      for (const file of allFiles) {
        if (matches(path.relative(root, file).replaceAll('\\', '/'))) selected.add(file);
      }
      return;
    }
    const [candidate] = await confinedExistingPaths(root, [path.resolve(root, entry)]);
    if (!candidate) return;
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        for (const file of await walkFiles(candidate, budget)) selected.add(file);
      } else if (stat.isFile()) {
        selected.add(candidate);
      }
    } catch {
      // Missing and broken-link entries are ignored by Pi's loader as well.
    }
  };
  const removeEntry = (entry: string): void => {
    const pattern = entry.slice(1);
    if (hasGlob(pattern)) {
      const matches = globMatcher(pattern);
      for (const file of selected) {
        if (matches(path.relative(root, file).replaceAll('\\', '/'))) selected.delete(file);
      }
      return;
    }
    const excluded = path.resolve(root, pattern);
    for (const file of selected) {
      const relative = path.relative(excluded, file);
      if (file === excluded || (relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))) {
        selected.delete(file);
      }
    }
  };
  for (const entry of entries) {
    if (!entry || entry.startsWith('!') || entry.startsWith('-')) continue;
    await addEntry(entry.startsWith('+') ? entry.slice(1) : entry);
  }
  for (const entry of entries) {
    if (entry.startsWith('!') || entry.startsWith('-')) removeEntry(entry);
  }
  return confinedExistingPaths(root, [...selected]);
}

/**
 * Pi skills have one extra convention that differs from other resources:
 * nested directories contribute SKILL.md, while only Markdown files directly
 * under the selected skills directory are standalone skills. Keep that
 * distinction while still applying the manifest's exclusion filters.
 */
async function expandSkillManifestEntries(
  root: string,
  entries: string[],
  budget: InspectionBudget,
): Promise<string[]> {
  if (entries.length === 0) return [];
  const selected = new Set<string>();
  const addDirectory = async (directory: string): Promise<void> => {
    let files: string[];
    try { files = await walkFiles(directory, budget); } catch (error) {
      if (error instanceof PiPackageInspectionLimitError) throw error;
      return;
    }
    for (const file of files) {
      if (path.basename(file).toLowerCase() === 'skill.md') selected.add(file);
    }
    try {
      const directEntries = await fs.readdir(directory, { withFileTypes: true });
      for (const entry of directEntries) {
        assertInspectionBudget(budget, 0, 1);
        if (entry.isFile() && !entry.name.startsWith('.') && path.extname(entry.name).toLowerCase() === '.md') {
          selected.add(path.join(directory, entry.name));
        }
      }
    } catch (error) {
      if (error instanceof PiPackageInspectionLimitError) throw error;
      // Missing directories are ignored by Pi's loader.
    }
  };
  const allFiles = entries.some(hasGlob) ? await walkFiles(root, budget) : [];
  for (const rawEntry of entries) {
    if (!rawEntry || rawEntry.startsWith('!') || rawEntry.startsWith('-')) continue;
    const entry = rawEntry.startsWith('+') ? rawEntry.slice(1) : rawEntry;
    if (hasGlob(entry)) {
      const matches = globMatcher(entry);
      for (const file of allFiles) {
        const relative = path.relative(root, file).replaceAll('\\', '/');
        const relativeDir = path.posix.dirname(relative);
        const isSkillDirectory = path.basename(file).toLowerCase() === 'skill.md' && matches(relativeDir);
        const isDirectMarkdown = path.extname(file).toLowerCase() === '.md' && matches(relative);
        if (isSkillDirectory || isDirectMarkdown) selected.add(file);
      }
      continue;
    }
    const [candidate] = await confinedExistingPaths(root, [path.resolve(root, entry)]);
    if (!candidate) continue;
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) await addDirectory(candidate);
      else if (stat.isFile() && path.extname(candidate).toLowerCase() === '.md') selected.add(candidate);
    } catch {
      // Missing and broken-link entries are ignored by Pi's loader.
    }
  }
  for (const rawEntry of entries) {
    if (!rawEntry.startsWith('!') && !rawEntry.startsWith('-')) continue;
    const pattern = rawEntry.slice(1);
    const matches = hasGlob(pattern) ? globMatcher(pattern) : undefined;
    const excluded = matches ? undefined : path.resolve(root, pattern);
    for (const file of selected) {
      const relative = path.relative(root, file).replaceAll('\\', '/');
      const underExcluded = excluded && (file === excluded || (() => {
        const child = path.relative(excluded, file);
        return Boolean(child) && !child.startsWith(`..${path.sep}`) && !path.isAbsolute(child);
      })());
      if ((matches && matches(relative)) || underExcluded) selected.delete(file);
    }
  }
  return confinedExistingPaths(root, [...selected]);
}

async function collectFilesByExtension(
  input: string[],
  extensions: readonly string[],
  budget: InspectionBudget,
): Promise<string[]> {
  const out: string[] = [];
  for (const candidate of input) {
    let stat;
    try { stat = await fs.stat(candidate); } catch { continue; }
    if (stat.isFile()) {
      if (extensions.includes(path.extname(candidate).toLowerCase())) out.push(candidate);
      continue;
    }
    if (stat.isDirectory()) {
      out.push(...(await walkFiles(candidate, budget)).filter((file) => extensions.includes(path.extname(file).toLowerCase())));
    }
  }
  return [...new Set(out)];
}

async function collectSkills(
  input: string[],
  budget: InspectionBudget,
  confinementRoot: string,
): Promise<PiManagedPackageSkill[]> {
  const skillFiles: string[] = [];
  for (const candidate of input) {
    let stat;
    try { stat = await fs.stat(candidate); } catch { continue; }
    if (stat.isFile() && path.extname(candidate).toLowerCase() === '.md') skillFiles.push(candidate);
    if (stat.isDirectory()) {
      const files = await walkFiles(candidate, budget);
      skillFiles.push(...files.filter((file) => path.basename(file).toLowerCase() === 'skill.md'));
      // Pi's package convention also treats Markdown files directly under
      // skills/ as individual skills; nested arbitrary Markdown is not a skill.
      try {
        const directEntries = await fs.readdir(candidate, { withFileTypes: true });
        assertInspectionBudget(budget, 0, directEntries.length);
        skillFiles.push(...directEntries
          .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && path.extname(entry.name).toLowerCase() === '.md')
          .map((entry) => path.join(candidate, entry.name)));
      } catch (error) {
        if (error instanceof PiPackageInspectionLimitError) throw error;
        // Missing directories are ignored by Pi's loader.
      }
    }
  }
  const skills: PiManagedPackageSkill[] = [];
  for (const file of [...new Set(skillFiles)]) {
    let name = path.basename(file, path.extname(file));
    let description: string | undefined;
    try {
      const parsed = matter(await readInspectionMetadata(file, budget, confinementRoot));
      if (typeof parsed.data.name === 'string' && parsed.data.name.trim()) name = parsed.data.name.trim();
      if (typeof parsed.data.description === 'string' && parsed.data.description.trim()) {
        description = parsed.data.description.trim();
      }
    } catch (error) {
      if (error instanceof PiPackageInspectionLimitError) throw error;
      // Filename fallback remains usable.
    }
    skills.push({
      path: file,
      name: truncateDisplayField(name, MAX_DISPLAY_NAME_BYTES),
      ...(description
        ? { description: truncateDisplayField(description, MAX_DISPLAY_DESCRIPTION_BYTES) }
        : {}),
    });
  }
  return skills;
}

async function collectExtensions(input: string[], budget: InspectionBudget): Promise<string[]> {
  const entries: string[] = [];
  for (const candidate of input) {
    let stat;
    try { stat = await fs.stat(candidate); } catch { continue; }
    if (stat.isFile()) {
      if (/\.(ts|js)$/i.test(candidate)) entries.push(candidate);
      continue;
    }
    const indexTs = path.join(candidate, 'index.ts');
    const indexJs = path.join(candidate, 'index.js');
    try { if ((await fs.stat(indexTs)).isFile()) { entries.push(indexTs); continue; } } catch {}
    try { if ((await fs.stat(indexJs)).isFile()) { entries.push(indexJs); continue; } } catch {}
    let children;
    try { children = await fs.readdir(candidate, { withFileTypes: true }); } catch { continue; }
    assertInspectionBudget(budget, 0, children.length);
    for (const child of children) {
      if (child.name.startsWith('.') || child.name === 'node_modules') continue;
      const childPath = path.join(candidate, child.name);
      if (child.isFile() && /\.(ts|js)$/i.test(child.name)) entries.push(childPath);
      if (child.isDirectory()) {
        for (const filename of ['index.ts', 'index.js']) {
          const nested = path.join(childPath, filename);
          try { if ((await fs.stat(nested)).isFile()) { entries.push(nested); break; } } catch {}
        }
      }
    }
  }
  return [...new Set(entries)];
}

function resourceView(kind: Exclude<PiPackageResourceKind, 'extension'>, file: string): PiPackageResourceView {
  return {
    kind,
    name: truncateDisplayField(
      kind === 'skill' ? path.basename(path.dirname(file)) : path.basename(file),
      MAX_DISPLAY_NAME_BYTES,
    ),
    compatibility: kind === 'theme' ? 'unsupported' : 'supported',
  };
}

function unknownExtensionResourceView(file: string): PiPackageResourceView {
  return {
    kind: 'extension',
    name: truncateDisplayField(path.basename(file), MAX_DISPLAY_NAME_BYTES),
    compatibility: 'unknown',
    compatibilityIssues: ['analysis-incomplete'],
  };
}

async function extensionResourceView(
  root: string,
  file: string,
  startupTiming?: PiPackageStartupTiming,
): Promise<PiPackageResourceView> {
  const startedAt = Date.now();
  try {
    const analysis = await analyzePiExtensionCompatibility(file, root);
    return {
      kind: 'extension',
      name: truncateDisplayField(path.basename(file), MAX_DISPLAY_NAME_BYTES),
      compatibility: analysis.compatibility,
      ...(analysis.compatibilityIssues.length > 0
        ? { compatibilityIssues: analysis.compatibilityIssues }
        : {}),
      ...(analysis.detectedApis.length > 0 ? { detectedApis: analysis.detectedApis } : {}),
    };
  } catch {
    startupTiming?.degradedStages.add('package-compatibility');
    return unknownExtensionResourceView(file);
  } finally {
    recordPiPackageStartupDuration(startupTiming, 'package-compatibility', startedAt);
  }
}

async function promptCommand(
  file: string,
  budget: InspectionBudget,
  confinementRoot: string,
): Promise<{ name: string; description: string }> {
  const name = truncateDisplayField(
    path.basename(file, path.extname(file)),
    MAX_DISPLAY_NAME_BYTES,
  );
  try {
    const parsed = matter(await readInspectionMetadata(file, budget, confinementRoot));
    const description = typeof parsed.data.description === 'string'
      ? parsed.data.description.trim()
      : '';
    return {
      name,
      description: truncateDisplayField(
        description || `Pi prompt template: ${name}`,
        MAX_DISPLAY_DESCRIPTION_BYTES,
      ),
    };
  } catch (error) {
    if (error instanceof PiPackageInspectionLimitError) throw error;
    return {
      name,
      description: truncateDisplayField(
        `Pi prompt template: ${name}`,
        MAX_DISPLAY_DESCRIPTION_BYTES,
      ),
    };
  }
}

function fingerprintPackageTreeCached(
  root: string,
  cache: Map<string, Promise<string>>,
  aggregateBudget: SnapshotBudgetCounters,
  startupTiming?: PiPackageStartupTiming,
): Promise<string> {
  const current = cache.get(root);
  if (current) return current;
  const pending = measurePiPackageStartupStage(
    startupTiming,
    'package-fingerprint',
    () => fingerprintPiPackageTree(root, DEFAULT_SNAPSHOT_LIMITS, aggregateBudget),
  );
  cache.set(root, pending);
  return pending;
}

function hasApprovedExtensionFingerprint(
  state: PiPackageState,
  source: string,
  fingerprint: string,
): boolean {
  return state.approvedExtensionSources.includes(source)
    && state.approvedExtensionFingerprints[source] === fingerprint;
}

async function inspectPackage(
  pkg: ListedPackage,
  state: PiPackageState,
  fingerprintCache: Map<string, Promise<string>>,
  aggregateFingerprintBudget: SnapshotBudgetCounters,
  startupTiming?: PiPackageStartupTiming,
  skipFingerprint = false,
): Promise<InspectedPackage> {
  const empty: PiManagedPackageResources = {
    extensions: [], skills: [], promptTemplates: [], packageRoots: [],
  };
  const { displaySource, unsafe } = projectPackageSource(pkg.source);
  const explicitlyDisabled = isPackageSourceDisabled(new Set(state.disabledSources), pkg.source);
  if (unsafe) {
    return {
      rawSource: pkg.source,
      view: {
        source: displaySource,
        mutationTarget: packageMutationTarget(pkg.source),
        name: displaySource,
        enabled: Boolean(pkg.installedPath) && !explicitlyDisabled,
        resources: [],
        warning: 'unsafe-source',
      },
      launch: empty,
      promptCommands: [],
      ...(pkg.installedPath ? { installedRoot: pkg.installedPath } : {}),
    };
  }
  if (!pkg.installedPath) {
    return {
      rawSource: pkg.source,
      view: {
        source: displaySource,
        name: displaySource,
        enabled: false,
        canToggle: false,
        resources: [],
        warning: 'inspection-failed',
      },
      launch: empty,
      promptCommands: [],
    };
  }
  let installedRoot: string | undefined;
  let installationIdentity: string | undefined;
  let snapshotRoot: string | undefined;
  try {
    const budget = createInspectionBudget();
    const { canonicalPath: root, stat: rootStat } = await resolveStablePackagePath(
      pkg.installedPath,
      'Pi package root changed during inspection',
    );
    installedRoot = root;
    installationIdentity = await packageInstallationIdentity(root, rootStat);
    snapshotRoot = await snapshotRootForInstalledPackage(pkg.source, root);
    if (pkg.filtered) {
      return {
        rawSource: pkg.source,
        view: {
          source: displaySource,
          name: displaySource,
          enabled: false,
          canToggle: false,
          resources: [],
          warning: 'unsupported-filter',
        },
        launch: empty,
        promptCommands: [],
        installedRoot: root,
        installationIdentity,
        snapshotRoot,
      };
    }
    if (rootStat.isFile()) {
      const isExtension = /\.(?:ts|js)$/i.test(root);
      const resources = isExtension
        ? [await extensionResourceView(path.dirname(root), root, startupTiming)]
        : [];
      const contentFingerprint = isExtension && !skipFingerprint
        ? await fingerprintPackageTreeCached(
            snapshotRoot,
            fingerprintCache,
            aggregateFingerprintBudget,
            startupTiming,
          )
        : undefined;
      // Advisory projection reads skip the byte-level proof: they keep listing
      // an approved source's resources, while Settings and snapshots still
      // require the exact fingerprint.
      const extensionApproved = (contentFingerprint !== undefined
        && hasApprovedExtensionFingerprint(state, pkg.source, contentFingerprint))
        || (skipFingerprint && state.approvedExtensionSources.includes(pkg.source));
      const requiresExtensionApproval = isExtension && !extensionApproved;
      const staleApproval = isExtension
        && state.approvedExtensionSources.includes(pkg.source)
        && requiresExtensionApproval;
      const enabled = isExtension && !explicitlyDisabled && !requiresExtensionApproval;
      return {
        rawSource: pkg.source,
        view: {
          source: displaySource,
          name: truncateDisplayField(path.basename(root), MAX_DISPLAY_NAME_BYTES),
          enabled,
          ...(!isExtension ? { canToggle: false as const } : {}),
          ...(requiresExtensionApproval ? { requiresExtensionApproval: true } : {}),
          resources,
          ...(resources.length === 0 ? { warning: 'no-resources' as const } : {}),
        },
        launch: enabled && isExtension
          ? { extensions: [root], skills: [], promptTemplates: [], packageRoots: [snapshotRoot] }
          : empty,
        promptCommands: [],
        installedRoot: root,
        installationIdentity,
        snapshotRoot,
        ...(contentFingerprint ? { contentFingerprint } : {}),
        ...(staleApproval ? { staleApproval: true } : {}),
      };
    }
    const manifestPath = path.join(root, 'package.json');
    let manifest: PackageManifest = {};
    try {
      manifest = JSON.parse(
        (await readUtf8FileBounded(manifestPath, MAX_PACKAGE_JSON_BYTES, root)).text,
      ) as PackageManifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const compatibilityStartedAt = Date.now();
    let runtimeRequirements;
    try {
      runtimeRequirements = hasPiRuntimeRequirements(manifest.peerDependencies)
        ? evaluatePiRuntimeRequirements(
            manifest.peerDependencies,
            await getCurrentPiVersion(),
          ).map((requirement) => ({
            ...requirement,
            range: truncateDisplayField(requirement.range, MAX_DISPLAY_NAME_BYTES),
            ...(requirement.currentVersion
              ? { currentVersion: truncateDisplayField(requirement.currentVersion, MAX_DISPLAY_VERSION_BYTES) }
              : {}),
          }))
        : [];
    } catch (error) {
      startupTiming?.degradedStages.add('package-compatibility');
      throw error;
    } finally {
      recordPiPackageStartupDuration(startupTiming, 'package-compatibility', compatibilityStartedAt);
    }
    const declared = manifest.pi;
    const extensionEntries = normalizeManifestEntries(declared?.extensions, ['extensions']);
    const skillEntries = normalizeManifestEntries(declared?.skills, ['skills']);
    const promptEntries = normalizeManifestEntries(declared?.prompts, ['prompts']);
    const themeEntries = normalizeManifestEntries(declared?.themes, ['themes']);
    const extensionInputs = await expandManifestEntries(root, extensionEntries, budget);
    const skillInputs = await expandSkillManifestEntries(root, skillEntries, budget);
    const promptInputs = await expandManifestEntries(root, promptEntries, budget);
    const themeInputs = await expandManifestEntries(root, themeEntries, budget);
    const [extensions, skills, prompts, themes] = await Promise.all([
      collectExtensions(await confinedExistingPaths(root, extensionInputs), budget),
      collectSkills(await confinedExistingPaths(root, skillInputs), budget, root),
      collectFilesByExtension(await confinedExistingPaths(root, promptInputs), ['.md'], budget),
      collectFilesByExtension(await confinedExistingPaths(root, themeInputs), ['.json'], budget),
    ]);
    assertInspectionBudget(budget);
    if (extensions.length > MAX_EXTENSION_FILES) {
      throw new PiPackageInspectionLimitError('entries');
    }
    // Compatibility parsing is advisory and must never decide whether code is
    // installable. Keep it sequential and bounded; once its package-wide time
    // allowance is spent, project remaining entries as unknown rather than
    // failing inspection or withholding launch resources.
    const extensionResources: PiPackageResourceView[] = [];
    const compatibilityDeadline = Date.now() + MAX_INSPECTION_MS;
    for (const file of extensions) {
      extensionResources.push(Date.now() < compatibilityDeadline
        ? await extensionResourceView(root, file, startupTiming)
        : unknownExtensionResourceView(file));
    }
    if (extensionResources.some((resource) => resource.compatibility === 'unknown')) {
      startupTiming?.degradedStages.add('package-compatibility');
    }
    const resources: PiPackageResourceView[] = [
      ...extensionResources,
      ...skills.map((skill) => ({ kind: 'skill' as const, name: skill.name, compatibility: 'supported' as const })),
      ...prompts.map((file) => resourceView('prompt', file)),
      ...themes.map((file) => resourceView('theme', file)),
    ];
    const hasLaunchResources = extensions.length > 0 || skills.length > 0 || prompts.length > 0;
    // Every enabled directory package is copied as one launch root, including
    // Skills/Prompts-only packages. Apply the exact snapshot tree limits here
    // so one oversized package is quarantined during inspection instead of
    // aborting the combined task snapshot and hiding otherwise valid packages.
    const contentFingerprint = hasLaunchResources && !skipFingerprint
      ? await fingerprintPackageTreeCached(
          snapshotRoot,
          fingerprintCache,
          aggregateFingerprintBudget,
          startupTiming,
        )
      : undefined;
    const extensionApproved = (contentFingerprint !== undefined
      && hasApprovedExtensionFingerprint(state, pkg.source, contentFingerprint))
      || (skipFingerprint && state.approvedExtensionSources.includes(pkg.source));
    const requiresExtensionApproval = extensions.length > 0 && !extensionApproved;
    const staleApproval = extensions.length > 0
      && state.approvedExtensionSources.includes(pkg.source)
      && requiresExtensionApproval;
    const enabled = hasLaunchResources
      && !explicitlyDisabled
      && !requiresExtensionApproval;
    const promptCommands = enabled
      ? await Promise.all(prompts.map((file) => promptCommand(file, budget, root)))
      : [];
    const warning = resources.length === 0
      ? 'no-resources' as const
      : undefined;
    return {
      rawSource: pkg.source,
      view: {
        source: displaySource,
        name: manifest.name?.trim()
          ? truncateDisplayField(manifest.name, MAX_DISPLAY_NAME_BYTES)
          : packageDisplayNameFallback(pkg.source, root),
        ...(manifest.version?.trim()
          ? { version: truncateDisplayField(manifest.version, MAX_DISPLAY_VERSION_BYTES) }
          : {}),
        enabled,
        ...(!hasLaunchResources ? { canToggle: false as const } : {}),
        ...(requiresExtensionApproval ? { requiresExtensionApproval: true } : {}),
        resources,
        ...(runtimeRequirements.length > 0 ? { runtimeRequirements } : {}),
        ...(warning ? { warning } : {}),
      },
      launch: enabled && hasLaunchResources
        ? { extensions, skills, promptTemplates: prompts, packageRoots: [snapshotRoot] }
        : empty,
      promptCommands,
      ...(Array.isArray(declared?.extensions)
        && declared.extensions.length > 0
        && extensions.length === 0
        ? { missingDeclaredExtensions: true as const }
        : {}),
      ...(typeof manifest.scripts?.build === 'string' && manifest.scripts.build.trim()
        ? { buildScript: manifest.scripts.build.trim() }
        : {}),
      installedRoot: root,
      installationIdentity,
      snapshotRoot,
      ...(contentFingerprint ? { contentFingerprint } : {}),
      ...(staleApproval ? { staleApproval: true } : {}),
    };
  } catch (error) {
    log.warn('failed to inspect Pi package', {
      source: displaySource,
      failureCategory: piPackageMutationFailureCategory(error),
      diagnostic: piPackageCommandDiagnostic(error),
    });
    const deterministicLimit = isDurableInspectionFailure(error);
    const snapshotUnavailable = deterministicLimit
      && installedRoot
      && installationIdentity
      && snapshotRoot
      ? {
          source: pkg.source,
          installedRoot,
          installationIdentity,
          snapshotRoot,
          warning: 'inspection-limit' as const,
          retryAfterEpochMs: Date.now() + SNAPSHOT_UNAVAILABLE_RETRY_MS,
          snapshotBudget: SNAPSHOT_BUDGET_IDENTITY,
        }
      : undefined;
    return {
      rawSource: pkg.source,
      view: {
        source: displaySource,
        name: displaySource,
        enabled: false,
        canToggle: false,
        resources: [],
        warning: error instanceof PiPackageInspectionLimitError
          || error instanceof PiPackageSnapshotLimitError
          ? 'inspection-limit'
          : 'inspection-failed',
      },
      launch: empty,
      promptCommands: [],
      ...(installedRoot || pkg.installedPath
        ? { installedRoot: installedRoot ?? pkg.installedPath }
        : {}),
      ...(installationIdentity ? { installationIdentity } : {}),
      ...(snapshotRoot ? { snapshotRoot } : {}),
      ...(snapshotUnavailable ? { snapshotUnavailable } : {}),
    };
  }
}

async function persistedSnapshotLimitProjection(
  pkg: ListedPackage,
  state: PiPackageState,
): Promise<InspectedPackage | undefined> {
  if (!pkg.installedPath || pkg.filtered) return undefined;
  if (state.snapshotUnavailablePackages.length === 0) return undefined;
  const { displaySource, unsafe } = projectPackageSource(pkg.source);
  if (unsafe) return undefined;
  try {
    const { canonicalPath: installedRoot, stat } = await resolveStablePackagePath(
      pkg.installedPath,
      'Pi package root changed while resolving its snapshot failure',
    );
    const snapshotRoot = await snapshotRootForInstalledPackage(pkg.source, installedRoot);
    const installationIdentity = await packageInstallationIdentity(installedRoot, stat);
    const persisted = state.snapshotUnavailablePackages.find(
      (entry) =>
        entry.source === pkg.source &&
        path.resolve(entry.installedRoot) === path.resolve(installedRoot) &&
        path.resolve(entry.snapshotRoot) === path.resolve(snapshotRoot) &&
        entry.installationIdentity === installationIdentity,
    );
    if (!persisted || isSnapshotUnavailableRetryDue(persisted)) return undefined;
    return {
      rawSource: pkg.source,
      view: {
        source: displaySource,
        name: displaySource,
        enabled: false,
        canToggle: false,
        resources: [],
        warning: 'inspection-limit',
      },
      launch: { extensions: [], skills: [], promptTemplates: [], packageRoots: [] },
      promptCommands: [],
      installedRoot,
      installationIdentity,
      snapshotRoot,
      snapshotUnavailable: persisted,
    };
  } catch {
    // Path identity could not be proven cheaply. Fall through to the regular
    // fail-closed inspection so transient filesystem failures remain retryable.
    return undefined;
  }
}

async function inspectAllPackagesUncached(
  options: {
    startupTiming?: PiPackageStartupTiming;
    identityAtStart?: string;
    bypassListCoalesce?: boolean;
    skipFingerprint?: boolean;
  } = {},
): Promise<InspectedPackage[]> {
  const [listed, stateResult] = await Promise.all([
    measurePiPackageStartupStage(
      options.startupTiming,
      'package-list',
      () => runPiPackageListCommand({
        ...(options.bypassListCoalesce ? { bypassCoalesce: true } : {}),
        ...(options.identityAtStart ? { tokenIdentity: options.identityAtStart } : {}),
      }),
    ),
    readState(),
  ]);
  const state = stateResult.ok ? stateResult.state : emptyState();
  if (stateResult.ok) {
    applySharedSnapshotUnavailablePackages(state.snapshotUnavailablePackages);
  }
  if (options.startupTiming) options.startupTiming.packageCount = listed.length;
  const startedAt = Date.now();
  const inspectionStartedAt = Date.now();
  const inspected: InspectedPackage[] = [];
  const fingerprintCache = new Map<string, Promise<string>>();
  const aggregateFingerprintBudget = createSnapshotBudgetCounters(DEFAULT_SNAPSHOT_LIMITS);
  for (const [index, pkg] of listed.entries()) {
    if (index >= MAX_INSPECTED_PACKAGES || Date.now() - startedAt > MAX_ALL_INSPECTION_MS) {
      const { displaySource, unsafe } = projectPackageSource(pkg.source);
      inspected.push({
        rawSource: pkg.source,
        view: {
          source: displaySource,
          ...(unsafe ? { mutationTarget: packageMutationTarget(pkg.source) } : {}),
          name: displaySource,
          enabled: false,
          ...(!unsafe ? { canToggle: false as const } : {}),
          resources: [],
          warning: unsafe ? 'unsafe-source' : 'inspection-limit',
        },
        launch: { extensions: [], skills: [], promptTemplates: [], packageRoots: [] },
        promptCommands: [],
        ...(pkg.installedPath ? { installedRoot: pkg.installedPath } : {}),
      });
      continue;
    }
    const inspectedPackage =
      stateResult.ok
        ? ((await persistedSnapshotLimitProjection(pkg, state)) ??
          (await inspectPackage(
            pkg,
            state,
            fingerprintCache,
            aggregateFingerprintBudget,
            options.startupTiming,
            options.skipFingerprint === true,
          )))
        : await inspectPackage(
            pkg,
            state,
            fingerprintCache,
            aggregateFingerprintBudget,
            options.startupTiming,
            options.skipFingerprint === true,
          );
    if (stateResult.ok) {
      inspected.push(inspectedPackage);
    } else {
      inspected.push({
        rawSource: inspectedPackage.rawSource,
        view: {
          ...inspectedPackage.view,
          enabled: false,
          canToggle: false,
          warning: 'inspection-failed',
        },
        launch: { extensions: [], skills: [], promptTemplates: [], packageRoots: [] },
        promptCommands: [],
        ...(inspectedPackage.installedRoot
          ? { installedRoot: inspectedPackage.installedRoot }
          : {}),
        ...(inspectedPackage.contentFingerprint
          ? { contentFingerprint: inspectedPackage.contentFingerprint }
          : {}),
        ...(inspectedPackage.installationIdentity
          ? { installationIdentity: inspectedPackage.installationIdentity }
          : {}),
        ...(inspectedPackage.snapshotRoot
          ? { snapshotRoot: inspectedPackage.snapshotRoot }
          : {}),
      });
    }
    // Package inspection includes synchronous parser work in Electron's main
    // process. Yield between packages so a long roster cannot monopolize it.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  recordPiPackageStartupDuration(options.startupTiming, 'package-inspection', inspectionStartedAt);
  return inspected;
}

/** Re-label the advisory cache after Cindy writes its own change token. */
function rekeyAdvisoryInspectionCache(identity: string): void {
  if (!advisoryInspectionCache) return;
  advisoryInspectionCache = { ...advisoryInspectionCache, identity };
}

function invalidateInspectionCache(): void {
  inspectionGeneration += 1;
  inspectionCache = undefined;
  inspectionPromise = undefined;
  advisoryInspectionCache = undefined;
  advisoryInspectionPromise = undefined;
  inFlightPackageList = undefined;
}

/**
 * Token files are tiny and local. Reading their bytes in addition to the stat
 * signature closes the same-millisecond same-size rewrite gap; an unreadable
 * token must never look like an unchanged generation.
 */
async function inspectionTokenIdentity(tokenPath: string): Promise<string> {
  try {
    const stats = await fs.stat(tokenPath);
    if (!stats.isFile() || stats.size > 512) {
      return `invalid:${stats.mtimeMs}:${stats.size}`;
    }
    const contents = (await fs.readFile(tokenPath, 'utf8')).trim();
    return `${stats.mtimeMs}:${stats.size}:${contents}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    return `unreadable:${randomUUID()}`;
  }
}

/**
 * Cross-process identity for the advisory projection: the durable token bytes
 * only. `inspectionIdentity()` also carries this process's generation counter,
 * which resets on restart and must not make a persisted projection look stale.
 */
async function durableInspectionIdentity(): Promise<string> {
  const [runtimeToken, legacyToken, viewToken] = await Promise.all([
    inspectionTokenIdentity(runtimeChangeTokenPath()),
    inspectionTokenIdentity(changeTokenPath()),
    inspectionTokenIdentity(viewChangeTokenPath()),
  ]);
  return JSON.stringify([getUserDataDir(), runtimeToken, legacyToken, viewToken]);
}

async function inspectionIdentity(): Promise<string> {
  const [runtimeToken, legacyToken, viewToken] = await Promise.all([
    inspectionTokenIdentity(runtimeChangeTokenPath()),
    inspectionTokenIdentity(changeTokenPath()),
    inspectionTokenIdentity(viewChangeTokenPath()),
  ]);
  return JSON.stringify([
    inspectionGeneration,
    getUserDataDir(),
    lastObservedRuntimeChangeToken ?? null,
    lastObservedLegacyChangeToken ?? null,
    lastObservedViewChangeToken ?? null,
    runtimeToken,
    legacyToken,
    viewToken,
  ]);
}

async function inspectAllPackages(
  startupTiming?: PiPackageStartupTiming,
  options: { bypassListCoalesce?: boolean; skipFingerprint?: boolean } = {},
): Promise<InspectedPackage[]> {
  const skipFingerprint = options.skipFingerprint === true;
  const currentPromise = skipFingerprint ? advisoryInspectionPromise : inspectionPromise;
  // Keep the handoff to in-flight work synchronous: a startup joining it must
  // account for the whole wait, not only for the time after token I/O resolves.
  if (currentPromise) {
    return measurePiPackageStartupStage(startupTiming, 'package-inspection', () => currentPromise);
  }
  const identityAtStart = await inspectionIdentity();
  const cached = skipFingerprint ? advisoryInspectionCache : inspectionCache;
  if (cached && cached.identity === identityAtStart && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const joined = skipFingerprint ? advisoryInspectionPromise : inspectionPromise;
  if (joined) {
    return measurePiPackageStartupStage(startupTiming, 'package-inspection', () => joined);
  }
  const pending = inspectAllPackagesUncached({
    startupTiming,
    identityAtStart,
    bypassListCoalesce: options.bypassListCoalesce,
    skipFingerprint,
  }).then(async (value) => {
    // A mutation or token edge during the walk must not let the stale result
    // become cacheable under the identity it started with.
    if (await inspectionIdentity() === identityAtStart) {
      const entry: InspectionCacheEntry = {
        identity: identityAtStart,
        expiresAt: Date.now() + INSPECTION_CACHE_MS,
        value,
      };
      if (skipFingerprint) advisoryInspectionCache = entry;
      else inspectionCache = entry;
    }
    return value;
  }).finally(() => {
    if (skipFingerprint) {
      if (advisoryInspectionPromise === pending) advisoryInspectionPromise = undefined;
    } else if (inspectionPromise === pending) inspectionPromise = undefined;
  });
  if (skipFingerprint) advisoryInspectionPromise = pending;
  else inspectionPromise = pending;
  return pending;
}

async function inspectAllPackagesFreshUnderMutationLock(
  options: {
    startupTiming?: PiPackageStartupTiming;
    /** Mutations must not reuse a list probe that began before the change. */
    bypassListCoalesce?: boolean;
  } = {},
): Promise<InspectedPackage[]> {
  // A local inspection that began before another process changed the shared
  // package store must finish before its generation is retired. Starting the
  // replacement under the cross-process mutation lock then re-reads both the
  // package tree and Cindy's approval state as one fresh projection.
  const staleInspection = inspectionPromise;
  if (staleInspection) await staleInspection.catch(() => undefined);
  invalidateInspectionCache();
  return inspectAllPackages(options.startupTiming, {
    bypassListCoalesce: options.bypassListCoalesce ?? true,
  });
}

async function projectNativePackageViews(
  inspected: InspectedPackage[],
): Promise<PiPackageView[]> {
  const state = await readStateWithoutBlockingPi();
  const disabled = new Set(state.disabledSources);
  return inspected.map((pkg) => {
    const warning = snapshotUnavailableWarningForPackage(pkg) ?? pkg.view.warning;
    const mutationTarget = pkg.view.mutationTarget
      ?? (pkg.view.source !== pkg.rawSource ? packageMutationTarget(pkg.rawSource) : undefined);
    const {
      requiresExtensionApproval: _ignoredApproval,
      manageable: _ignoredManageable,
      canToggle,
      ...view
    } = pkg.view;
    // Pi's list output is the install truth. Cindy inspection, compatibility,
    // fingerprint, or snapshot failures stay advisory and cannot disable it.
    const installed = Boolean(pkg.installedRoot);
    return {
      ...view,
      ...(mutationTarget ? { mutationTarget } : {}),
      enabled: installed && !isPackageSourceDisabled(disabled, pkg.rawSource),
      ...(!installed && canToggle === false ? { canToggle: false as const } : {}),
      ...(warning ? { warning } : {}),
    };
  });
}

async function listPiPackagesNow(): Promise<PiPackageListResult> {
  if (!getReadyBinaryPath('pi')) return { available: false, packages: [] };
  if (isReadProbeHeld()) {
    const identityAtStart = await inspectionIdentity();
    if (
      inspectionCache
      && inspectionCache.identity === identityAtStart
      && inspectionCache.expiresAt > Date.now()
    ) {
      return {
        available: true,
        packages: await projectNativePackageViews(inspectionCache.value),
      };
    }
    return { available: false, packages: [] };
  }
  try {
    // Settings is the one surface that must show the store as it is right now.
    // Bypass both inspection caches instead of reusing the palette's projection or
    // a snapshot taken seconds ago; the 30s budget still bounds one listing.
    const inspected = await inspectAllPackagesFreshUnderMutationLock({
      // A read may join a list probe that is already in flight: it is still the
      // current store, and coalescing keeps a Settings open from spawning a second
      // Pi process next to a palette refresh or a native path read.
      bypassListCoalesce: false,
    });
    return {
      available: true,
      packages: await projectNativePackageViews(inspected),
    };
  } catch (error) {
    if (error instanceof PiPackageProfileHeldError || isReadProbeHeld()) {
      return { available: false, packages: [] };
    }
    throw error;
  }
}

async function listPiPackages(): Promise<PiPackageListResult> {
  await mutationTail;
  return listPiPackagesNow();
}

async function persistSnapshotUnavailableProjection(
  unavailableRoots: Iterable<readonly [string, SnapshotUnavailableRootProjection]>,
  inspected: readonly InspectedPackage[] = [],
): Promise<boolean> {
  const state = await requireState();
  const projectionsByRoot = new Map<string, SnapshotUnavailableRootProjection>();
  for (const [root, projection] of unavailableRoots) {
    projectionsByRoot.set(path.resolve(root), projection);
  }
  const projectionByIdentity = new Map<string, SnapshotUnavailablePackageProjection>();
  const durableByIdentity = new Map<string, PersistedSnapshotUnavailablePackage>();
  for (const pkg of inspected) {
    const retained = pkg.snapshotUnavailable;
    if (retained) {
      // A package-level inspection failure is already bound to its exact
      // installation. Do not lower it to the shared npm resolver root, which
      // would quarantine healthy sibling packages that happen to copy together.
      const key = snapshotUnavailablePackageKey(retained);
      projectionByIdentity.set(key, retained);
      durableByIdentity.set(key, { ...retained, snapshotBudget: SNAPSHOT_BUDGET_IDENTITY });
    }
    if (!pkg.installedRoot || !pkg.installationIdentity) continue;
    for (const snapshotRoot of pkg.launch.packageRoots) {
      const rootProjection = projectionsByRoot.get(path.resolve(snapshotRoot));
      if (!rootProjection) continue;
      try {
        const { canonicalPath, stat } = await resolveStablePackagePath(
          pkg.installedRoot,
          'Pi package root changed while persisting its snapshot failure',
        );
        if (path.resolve(canonicalPath) !== path.resolve(pkg.installedRoot)) continue;
        const currentInstallationIdentity = await packageInstallationIdentity(canonicalPath, stat);
        if (currentInstallationIdentity !== pkg.installationIdentity) continue;
        const projection: SnapshotUnavailablePackageProjection = {
          source: pkg.rawSource,
          installedRoot: canonicalPath,
          installationIdentity: currentInstallationIdentity,
          snapshotRoot: path.resolve(snapshotRoot),
          warning: rootProjection.warning,
        };
        const key = snapshotUnavailablePackageKey(projection);
        projectionByIdentity.set(key, projection);
        if (rootProjection.warning === 'inspection-limit' && rootProjection.durable) {
          durableByIdentity.set(key, {
            ...projection,
            warning: 'inspection-limit',
            retryAfterEpochMs: Date.now() + SNAPSHOT_UNAVAILABLE_RETRY_MS,
            snapshotBudget: SNAPSHOT_BUDGET_IDENTITY,
          });
        }
      } catch {
        // Identity cannot be proven, so the failure remains retryable.
      }
    }
  }
  const nextPackages = sortSnapshotUnavailablePackages([...durableByIdentity.values()]);
  const changed = JSON.stringify(nextPackages) !== JSON.stringify(state.snapshotUnavailablePackages);
  if (changed) {
    await writeState({
      ...state,
      snapshotUnavailablePackages: nextPackages,
    });
  }
  applySharedSnapshotUnavailablePackages([...projectionByIdentity.values()]);
  return changed;
}

function snapshotUnavailableWarningForPackage(
  pkg: InspectedPackage,
): SnapshotUnavailableWarning | undefined {
  if (pkg.snapshotUnavailable) return pkg.snapshotUnavailable.warning;
  if (!pkg.installedRoot || !pkg.installationIdentity || !pkg.snapshotRoot) return undefined;
  return snapshotUnavailablePackages.get(snapshotUnavailablePackageKey({
    source: pkg.rawSource,
    installedRoot: pkg.installedRoot,
    installationIdentity: pkg.installationIdentity,
    snapshotRoot: pkg.snapshotRoot,
  }))?.warning;
}

async function readNativePackageSettingsText(home: string): Promise<string> {
  const settingsPath = path.join(home, 'settings.json');
  // This is Pi's native launch configuration, not advisory package metadata.
  // Follow the same user-managed symlink Pi follows instead of applying Cindy's
  // package confinement or inspection byte budget to this projection.
  const handle = await fs.open(settingsPath, 'r');
  try {
    const stat = await handle.stat();
    const followedStat = await fs.stat(settingsPath);
    if (!stat.isFile() || !sameStableFileIdentity(stat, followedStat)) {
      throw new Error('Pi package settings changed before reading');
    }
    const buffer = await handle.readFile();
    const [after, followedAfter] = await Promise.all([
      handle.stat(),
      fs.stat(settingsPath),
    ]);
    if (
      !sameStableFileIdentity(stat, after)
      || !sameStableFileIdentity(after, followedAfter)
      || buffer.length !== after.size
    ) {
      throw new Error('Pi package settings changed while reading');
    }
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

async function readNativePackageObjectSpecs(): Promise<Map<string, Record<string, unknown>> | null> {
  try {
    const home = await fs.realpath(packageHome());
    const parsed = JSON.parse(await readNativePackageSettingsText(home)) as { packages?: unknown };
    if (!Array.isArray(parsed.packages)) return new Map();
    return new Map(parsed.packages.flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
      const spec = entry as Record<string, unknown>;
      return typeof spec.source === 'string' ? [[spec.source, spec] as const] : [];
    }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function resolveManagedPiNativePackagePaths(): Promise<PiNativePackageEntry[]> {
  if (!getReadyBinaryPath('pi')) return [];
  const [listed, state] = await Promise.all([
    runPiPackageListCommand(),
    readStateWithoutBlockingPi(),
  ]);
  const disabled = new Set(state.disabledSources);
  let objectSpecs: Map<string, Record<string, unknown>> | null = null;
  try {
    objectSpecs = await readNativePackageObjectSpecs();
  } catch {
    log.warn('Pi package filter settings unavailable', {
      failureCategory: 'state-unavailable',
    });
  }
  // Feed Pi installed roots while preserving any native object-form filters.
  // Pi then owns resource discovery without reinstalling the package.
  const entries = listed.flatMap((pkg): PiNativePackageEntry[] => {
    if (!pkg.installedPath || isPackageSourceDisabled(disabled, pkg.source)) return [];
    const spec = objectSpecs?.get(pkg.source);
    if (spec) return [{ ...spec, source: pkg.installedPath }];
    // Never silently drop or widen a natively filtered package. If its exact
    // filter cannot be recovered, fail startup with the existing actionable
    // package-state error instead of pretending the installed package vanished.
    if (pkg.filtered) throw new PiPackageStateUnavailableError();
    return [pkg.installedPath];
  });
  return entries.filter((entry, index) => (
    entries.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(entry)) === index
  ));
}

/** Last completed advisory projection; `undefined` until the state file is read. */
let persistedInspectionProjection: PersistedInspectionProjection | null | undefined;
let projectionLoadPromise: Promise<PersistedInspectionProjection | null> | undefined;
let projectionRefreshPromise: Promise<PiManagedPackageResources> | undefined;
let projectionSettled: Promise<void> = Promise.resolve();

async function loadInspectionProjection(): Promise<PersistedInspectionProjection | null> {
  if (persistedInspectionProjection !== undefined) return persistedInspectionProjection;
  projectionLoadPromise ??= (async () => {
    const result = await readState();
    // A projection is advisory: an unreadable ledger or a malformed cache falls
    // back to no projection instead of failing the palette or a session start.
    persistedInspectionProjection = result.ok
      ? result.state.inspectionProjection ?? null
      : null;
    return persistedInspectionProjection;
  })().finally(() => { projectionLoadPromise = undefined; });
  return projectionLoadPromise;
}

function projectManagedPackageResources(
  inspected: readonly InspectedPackage[],
): PiManagedPackageResources {
  return {
    extensions: [...new Set(inspected.flatMap((pkg) => pkg.launch.extensions))],
    skills: inspected.flatMap((pkg) => pkg.launch.skills),
    promptTemplates: [...new Set(inspected.flatMap((pkg) => pkg.launch.promptTemplates))],
    packageRoots: [...new Set(inspected.flatMap((pkg) => pkg.launch.packageRoots))],
  };
}

function decorateStartupResourceTiming(
  timing: PiPackageStartupTiming | undefined,
  inspected: readonly InspectedPackage[],
  resources: PiManagedPackageResources,
): void {
  if (!timing) return;
  timing.packageCount = inspected.length;
  timing.resourceCount = resources.extensions.length
    + resources.skills.length
    + resources.promptTemplates.length;
  timing.skippedPackageCount = inspected.filter((pkg) => (
    pkg.view.warning === 'inspection-failed'
    || pkg.view.warning === 'inspection-limit'
    || Boolean(pkg.snapshotUnavailable)
  )).length;
  if (timing.skippedPackageCount > 0
    && timing.durationsMs['package-inspection'] !== undefined) {
    timing.degradedStages.add('package-inspection');
  }
}

/**
 * Persist the projection, returning whether its content changed. `savedAt` and
 * the identity are bookkeeping: a moved identity rewrites the state file so the
 * next read does not block again, but only changed content publishes an event.
 */
async function persistInspectionProjection(
  projection: PersistedInspectionProjection,
): Promise<boolean> {
  const state = await requireState();
  const previous = state.inspectionProjection;
  const contentChanged = !previous
    || JSON.stringify(previous.resources) !== JSON.stringify(projection.resources)
    || JSON.stringify(previous.promptCommands) !== JSON.stringify(projection.promptCommands);
  if (!contentChanged && previous?.identity === projection.identity) return false;
  await writeState({ ...state, inspectionProjection: projection });
  return contentChanged;
}

/**
 * Refresh the advisory projection off the read path. Single-flight so concurrent
 * palette reads share one walk; it never runs approvals, because the palette only
 * needs the resources a package exposes, not the byte-level approval decision.
 */
async function refreshInspectionProjection(
  options: { startupTiming?: PiPackageStartupTiming; startedAt?: number } = {},
): Promise<PiManagedPackageResources> {
  if (projectionRefreshPromise) {
    const joined = projectionRefreshPromise;
    if (!options.startupTiming) return joined;
    const timing = options.startupTiming;
    const startedAt = options.startedAt ?? Date.now();
    return joined.finally(() => {
      recordPiPackageStartupDuration(timing, 'package-inspection', startedAt);
    });
  }
  projectionRefreshPromise = (async () => {
    const identityAtStart = await durableInspectionIdentity();
    const previous = await loadInspectionProjection();
    const inspected = await inspectAllPackages(options.startupTiming, { skipFingerprint: true });
    const resources = projectManagedPackageResources(inspected);
    decorateStartupResourceTiming(options.startupTiming, inspected, resources);
    const projection: PersistedInspectionProjection = {
      savedAt: Date.now(),
      identity: identityAtStart,
      packageCount: inspected.length,
      resources,
      promptCommands: inspected.flatMap((pkg) => (
        snapshotUnavailableWarningForPackage(pkg) ? [] : pkg.promptCommands
      )),
    };
    persistedInspectionProjection = projection;
    // Check the edge synchronously after the walk: if the store moved while we
    // read it, this walk must never become the projection, even if a token later
    // returns to its old value.
    if (await durableInspectionIdentity() !== identityAtStart) {
      if (persistedInspectionProjection === projection) persistedInspectionProjection = undefined;
      // This call is the one a starting session will use. Returning the walk
      // that crossed a peer install/disable would hand it the pre-change
      // resources even though the identity edge was seen, so re-inspect once
      // (still fingerprint-free) under the moved identity. A second edge only
      // means the newest walk is the best available answer; never loop.
      const retried = await inspectAllPackages(options.startupTiming, { skipFingerprint: true });
      const retriedResources = projectManagedPackageResources(retried);
      decorateStartupResourceTiming(options.startupTiming, retried, retriedResources);
      return retriedResources;
    }
    const emptyProjection = projection.promptCommands.length === 0
      && projection.resources.extensions.length === 0
      && projection.resources.skills.length === 0
      && projection.resources.promptTemplates.length === 0;
    // Skip only the first empty projection (nothing to serve yet). A projection
    // that became empty must still be written and published, or the palette and
    // a restarted process keep showing commands whose files are gone.
    const previousHadContent = previous !== null && (
      previous.promptCommands.length > 0
      || previous.resources.extensions.length > 0
      || previous.resources.skills.length > 0
      || previous.resources.promptTemplates.length > 0
    );
    if (!emptyProjection || previousHadContent) {
      void enqueueMutation(async () => {
        // A peer install or disable while we walked must not stamp the older
        // result with the newer identity: drop it from memory too, so a token
        // that later returns to its old value cannot make the stale walk look
        // current again.
        if (await durableInspectionIdentity() !== identityAtStart) {
          if (persistedInspectionProjection === projection) persistedInspectionProjection = undefined;
          return;
        }
        if (await persistInspectionProjection(projection)) {
          await publishPiPackagesChanged({ invalidateCache: false });
          // Inside the package mutation lock our own event is the only token
          // write, so the post-publish identity is safe to record. It keeps the
          // next read from re-walking or blocking for the token we just wrote.
          const moved: PersistedInspectionProjection = {
            ...projection,
            identity: await durableInspectionIdentity(),
          };
          persistedInspectionProjection = moved;
          // The in-memory lane is keyed by inspectionIdentity(), which also
          // carries the process generation and observed tokens.
          rekeyAdvisoryInspectionCache(await inspectionIdentity());
          await persistInspectionProjection(moved);
        }
      }, undefined, 0).catch(() => {
        log.debug('Pi package projection persistence skipped');
      });
    }
    if (options.startupTiming && (snapshotUnavailablePackages.size > 0
      || inspected.some((pkg) => pkg.snapshotUnavailable))) {
      // Persist advisory cache data off the startup path. Keep the existing
      // state-write boundary, but skip this optional write when another
      // instance owns it instead of waiting for an install/update to finish.
      void enqueueMutation(async () => {
        if (await persistSnapshotUnavailableProjection([], inspected)) {
          await publishPiPackagesChanged({ invalidateCache: false });
        }
      }, undefined, 0).catch(() => {
        log.debug('Pi package inspection cache persistence skipped');
      });
    }
    return resources;
  })().finally(() => { projectionRefreshPromise = undefined; });
  projectionSettled = projectionRefreshPromise.then(() => undefined, () => undefined);
  return projectionRefreshPromise;
}

/** Test seam: wait until no background projection work or state write is left. */
async function settleInspectionProjection(): Promise<void> {
  await projectionSettled;
  await mutationTail;
  await projectionSettled;
}

async function resolveManagedPiPackageResources(
  options?: {
    snapshotRoot?: string;
    snapshotLimits?: PiPackageSnapshotLimits;
    startupTraceId?: string;
  },
): Promise<PiManagedPackageResources> {
  const startupTiming = createPiPackageStartupTiming(options?.startupTraceId);
  const snapshotRoot = options?.snapshotRoot;
  if (!getReadyBinaryPath('pi')) {
    return { extensions: [], skills: [], promptTemplates: [], packageRoots: [] };
  }
  try {
    if (!snapshotRoot) {
      const advisoryStartedAt = Date.now();
      // Advisory reads never queue behind the inspection walk: the palette and a
      // starting session take the last completed projection while the store
      // identity it was computed under still holds, and the refresh publishes a
      // newer one when it changes. A moved identity (install, disable, approval,
      // peer token) waits for one fingerprint-free refresh so a session never
      // starts from resources the store already replaced.
      const projection = await loadInspectionProjection();
      if (projection && projection.identity === await durableInspectionIdentity()) {
        if (startupTiming) {
          startupTiming.packageCount = projection.packageCount;
          startupTiming.resourceCount = projection.resources.extensions.length
            + projection.resources.skills.length
            + projection.resources.promptTemplates.length;
        }
        void refreshInspectionProjection({ startupTiming }).catch(() => undefined);
        return projection.resources;
      }
      // A profile without any projection (first run after an upgrade) pays one
      // fingerprint-free inspection so the first session still sees every
      // disabled managed Skill.
      if (!startupTiming) await mutationTail;
      return await refreshInspectionProjection({ startupTiming, startedAt: advisoryStartedAt });
    }
    const resolveResources = async (forceFresh = false): Promise<PiManagedPackageResources> => {
      const inspected = forceFresh
        ? await inspectAllPackagesFreshUnderMutationLock({ startupTiming })
        : await inspectAllPackages(startupTiming);
      if (snapshotRoot) {
        const staleApprovals = inspected
          .filter((pkg) => pkg.staleApproval)
          .map((pkg) => pkg.rawSource);
        if (staleApprovals.length > 0) {
          await revokeExtensionApproval(staleApprovals);
          await publishPiPackagesChanged();
        }
      }
      const resources = projectManagedPackageResources(inspected);
      decorateStartupResourceTiming(startupTiming, inspected, resources);

      const approvalsByRoot = new Map<string, Array<{ source: string; fingerprint: string }>>();
      for (const pkg of inspected) {
        if (!pkg.contentFingerprint || pkg.launch.extensions.length === 0) continue;
        for (const root of pkg.launch.packageRoots) {
          const approvals = approvalsByRoot.get(root) ?? [];
          approvals.push({ source: pkg.rawSource, fingerprint: pkg.contentFingerprint });
          approvalsByRoot.set(root, approvals);
        }
      }
      const snapshotStartedAt = Date.now();
      try {
        const snapshotLimits = options?.snapshotLimits ?? DEFAULT_SNAPSHOT_LIMITS;
        let staged = await stageManagedPackageSnapshot(
          resources,
          snapshotRoot,
          snapshotLimits,
        );
        const stageMetadata = snapshotStageMetadata.get(staged);
        const changedSources = new Set<string>();
        const copiedSourceRoots = stageMetadata?.sourcePackageRoots ?? resources.packageRoots;
        const verificationBudget = createSnapshotBudgetCounters(snapshotLimits);
        const unavailableVerificationRoots = new Map<string, SnapshotUnavailableWarning>();
        const transientUnavailableVerificationRoots = new Set<string>();
        const durableUnavailableVerificationRoots = new Set<string>();
        const failedVerificationIndexes = new Set<number>();
        let aggregateVerificationLimitReached = false;
        let aggregateVerificationLimitReason: PiPackageSnapshotLimitReason | undefined;
        // Fingerprint verification has the same partial-success contract as
        // staging: a budget breach quarantines only the unverified roots, so
        // already copied and authenticated resources remain usable.
        for (const [index, sourceRoot] of copiedSourceRoots.entries()) {
          const approvals = approvalsByRoot.get(sourceRoot);
          if (!approvals?.length) continue;
          if (aggregateVerificationLimitReached) {
            unavailableVerificationRoots.set(sourceRoot, 'inspection-limit');
            if (aggregateVerificationLimitReason === 'duration') {
              transientUnavailableVerificationRoots.add(sourceRoot);
            }
            failedVerificationIndexes.add(index);
            continue;
          }
          const stagedRoot = staged.packageRoots[index];
          if (!stagedRoot) throw new Error('Pi extension snapshot root mapping is incomplete');
          let copiedFingerprint: string;
          try {
            copiedFingerprint = await fingerprintPiPackageTree(
              stagedRoot,
              snapshotLimits,
              verificationBudget,
            );
          } catch (error) {
            if (!(error instanceof PiPackageSnapshotLimitError)) throw error;
            unavailableVerificationRoots.set(sourceRoot, 'inspection-limit');
            if (error.reason === 'duration') {
              transientUnavailableVerificationRoots.add(sourceRoot);
            }
            if (error.scope === 'package' && error.reason !== 'duration') {
              durableUnavailableVerificationRoots.add(sourceRoot);
            }
            failedVerificationIndexes.add(index);
            if (error.scope === 'aggregate') {
              aggregateVerificationLimitReached = true;
              aggregateVerificationLimitReason = error.reason;
            }
            continue;
          }
          for (const approval of approvals) {
            if (approval.fingerprint !== copiedFingerprint) changedSources.add(approval.source);
          }
        }
        if (changedSources.size > 0) {
          if (startupTiming) {
            startupTiming.degradedStages.add('package-snapshot');
            startupTiming.skippedPackageCount = Math.max(
              startupTiming.skippedPackageCount,
              changedSources.size,
            );
          }
          await fs.rm(snapshotRoot, { recursive: true, force: true });
          await revokeExtensionApproval(changedSources);
          await publishPiPackagesChanged();
          return { extensions: [], skills: [], promptTemplates: [], packageRoots: [] };
        }

        if (failedVerificationIndexes.size > 0) {
          for (const index of failedVerificationIndexes) {
            const stagedRoot = staged.packageRoots[index];
            if (stagedRoot) {
              await fs.rm(stagedRoot, { recursive: true, force: true });
            }
          }
          const failedTargets = [...failedVerificationIndexes]
            .map((index) => staged.packageRoots[index])
            .filter((target): target is string => Boolean(target));
          const isFailedResource = (resourcePath: string): boolean => failedTargets.some((target) => (
            isWithinConfinement(target, resourcePath)
          ));
          const filtered: PiManagedPackageResources = {
            extensions: staged.extensions.filter((entry) => !isFailedResource(entry)),
            skills: staged.skills.filter((skill) => !isFailedResource(skill.path)),
            promptTemplates: staged.promptTemplates.filter((entry) => !isFailedResource(entry)),
            packageRoots: staged.packageRoots.filter((_, index) => !failedVerificationIndexes.has(index)),
          };
          const failedSources = copiedSourceRoots.filter((_, index) => (
            failedVerificationIndexes.has(index)
          ));
          const nextSkippedRoots = [
            ...(stageMetadata?.skippedPackageRoots ?? []),
            ...failedSources,
          ];
          const nextTransientSkippedRoots = [
            ...(stageMetadata?.transientSkippedPackageRoots ?? []),
            ...transientUnavailableVerificationRoots,
          ];
          const nextDurableSkippedRoots = [
            ...(stageMetadata?.durableSkippedPackageRoots ?? []),
            ...durableUnavailableVerificationRoots,
          ];
          snapshotStageMetadata.set(filtered, {
            sourcePackageRoots: copiedSourceRoots.filter((_, index) => (
              !failedVerificationIndexes.has(index)
            )),
            skippedPackageRoots: [...new Set(nextSkippedRoots)],
            transientSkippedPackageRoots: [...new Set(nextTransientSkippedRoots)],
            durableSkippedPackageRoots: [...new Set(nextDurableSkippedRoots)],
          });
          staged = filtered;
        }

        const unavailableRoots = new Map<string, SnapshotUnavailableRootProjection>();
        const transientSkippedRoots = new Set(stageMetadata?.transientSkippedPackageRoots ?? []);
        const durableSkippedRoots = new Set(stageMetadata?.durableSkippedPackageRoots ?? []);
        for (const root of stageMetadata?.skippedPackageRoots ?? []) {
          if (transientSkippedRoots.has(root)) continue;
          unavailableRoots.set(root, {
            warning: 'inspection-limit',
            durable: durableSkippedRoots.has(root),
          });
        }
        for (const [root, warning] of unavailableVerificationRoots) {
          if (transientUnavailableVerificationRoots.has(root)) continue;
          unavailableRoots.set(root, {
            warning,
            durable: durableUnavailableVerificationRoots.has(root),
          });
        }
        if (startupTiming) {
          const skippedThisStart = new Set([
            ...(stageMetadata?.skippedPackageRoots ?? []),
            ...unavailableVerificationRoots.keys(),
          ]);
          startupTiming.skippedPackageCount = Math.max(
            startupTiming.skippedPackageCount,
            skippedThisStart.size,
          );
          if (skippedThisStart.size > 0) startupTiming.degradedStages.add('package-snapshot');
        }
        const snapshotProjectionChanged = await persistSnapshotUnavailableProjection(
          unavailableRoots,
          inspected,
        );
        if (snapshotProjectionChanged) {
          await publishPiPackagesChanged({ invalidateCache: false });
        }
        return staged;
      } catch (error) {
        startupTiming?.degradedStages.add('package-snapshot');
        await fs.rm(snapshotRoot, { recursive: true, force: true }).catch(() => undefined);
        const warning = error instanceof PiPackageSnapshotLimitError
          ? 'inspection-limit'
          : 'inspection-failed';
        const persistableRoots: Array<readonly [string, SnapshotUnavailableRootProjection]> =
          error instanceof PiPackageSnapshotLimitError && error.reason === 'duration'
            ? []
            : resources.packageRoots.map((root) => [root, {
                warning,
                durable: error instanceof PiPackageSnapshotLimitError
                  && error.scope === 'package',
              }] as const);
        if (await persistSnapshotUnavailableProjection(persistableRoots, inspected)) {
          await publishPiPackagesChanged({ invalidateCache: false });
        }
        throw error;
      } finally {
        recordPiPackageStartupDuration(startupTiming, 'package-snapshot', snapshotStartedAt);
      }
    };
    return await enqueueMutation(() => resolveResources(true));
  } catch (error) {
    log.warn('Pi package resources unavailable; starting without user packages', {
      failureCategory: piPackageMutationFailureCategory(error),
      diagnostic: piPackageCommandDiagnostic(error),
    });
    return { extensions: [], skills: [], promptTemplates: [], packageRoots: [] };
  } finally {
    emitPiPackageStartupTiming(startupTiming);
  }
}

async function listManagedPiPromptCommands(): Promise<Array<{ name: string; description: string }>> {
  await mutationTail;
  try {
    const projection = await loadInspectionProjection();
    if (projection && projection.identity === await durableInspectionIdentity()) {
      void refreshInspectionProjection().catch(() => undefined);
      return projection.promptCommands;
    }
    await refreshInspectionProjection();
    return (await loadInspectionProjection())?.promptCommands ?? [];
  } catch {
    return [];
  }
}

function requireSource(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Pi package source is required');
  const source = value.trim();
  if (!source || source.startsWith('-') || source.length > MAX_SOURCE_LENGTH || /[\r\n\0]/.test(source)) {
    throw new Error('Invalid Pi package source');
  }
  // Preserve explicit source syntax exactly as Pi accepts it. Cindy may redact
  // credentials or query data in UI/log projections, but must not reject a
  // source that the native `pi install` command can consume.
  return normalizeRequestedPackageSource(source);
}

function normalizeRequestedPackageSource(source: string): string {
  // Pi requires the npm: prefix and otherwise interprets a bare package name
  // as a path relative to PI_CODING_AGENT_DIR. Accept the common package-page
  // shorthand while preserving every explicit URL, git source, and local path.
  const unscoped = /^[a-z0-9][a-z0-9._-]*(?:@[^/@\s]+)?$/i;
  const scoped = /^@[^/@\s]+\/[a-z0-9][a-z0-9._-]*(?:@[^/@\s]+)?$/i;
  return unscoped.test(source) || scoped.test(source) ? `npm:${source}` : source;
}

function packageMutationTarget(source: string): string {
  return `${PACKAGE_MUTATION_TARGET_PREFIX}${createHash('sha256').update(source).digest('hex')}`;
}

function isPackageSourceDisabled(disabled: ReadonlySet<string>, source: string): boolean {
  return disabled.has(source) || disabled.has(packageMutationTarget(source));
}

async function resolvePackageMutationTarget(
  source: string,
  mutationTarget: string | undefined,
  requireInstalled = false,
): Promise<string> {
  if (!mutationTarget) {
    if (!requireInstalled) return source;
    try {
      const aliases = new Set(sourceAliases(source));
      const match = (await runPiPackageListCommand({ bypassCoalesce: true }))
        .find((pkg) => aliases.has(pkg.source));
      if (match) return match.source;
    } catch (error) {
      if (isIpcError(error)) throw error;
      if (error instanceof PiPackageProfileHeldError) assertMutationAdmitted();
      // A toggle cannot safely create state for a target whose native roster is
      // unavailable. Keep the public failure stable and free of source details.
    }
    throw new PiPackageStateUnavailableError();
  }
  const digest = mutationTarget.slice(PACKAGE_MUTATION_TARGET_PREFIX.length);
  if (!mutationTarget.startsWith(PACKAGE_MUTATION_TARGET_PREFIX)
    || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('Invalid Pi package mutation target');
  }
  // An opaque disable is a durable deny keyed by the Main-minted identity. It
  // neither needs the secret-bearing source nor grants authority to enable it.
  if (!requireInstalled) return mutationTarget;
  let listed: ListedPackage[];
  try {
    listed = await runPiPackageListCommand({ bypassCoalesce: true });
  } catch (error) {
    if (isIpcError(error)) throw error;
    if (error instanceof PiPackageProfileHeldError) assertMutationAdmitted();
    throw new PiPackageStateUnavailableError();
  }
  const match = listed.find((pkg) => (
    packageMutationTarget(pkg.source) === mutationTarget
  ));
  if (!match) throw new Error('Pi package mutation target is no longer installed');
  return match.source;
}

/** Model-visible list output must not expose local package locations. */
function projectPiListSource(source: string): string {
  let localPath = source;
  if (/^file:/i.test(source)) {
    try {
      // Decode before taking the basename: encoded separators are paths too.
      localPath = decodeURIComponent(new URL(source).pathname);
    } catch {
      return '[local-package]';
    }
  } else if (!isLocalPackageSource(source) && !path.win32.isAbsolute(source)) {
    return projectPackageSource(source).displaySource;
  }
  // win32.basename recognizes both separators, independently of the Host OS.
  return truncateDisplayField(path.win32.basename(localPath) || '[local-package]', MAX_SOURCE_LENGTH);
}

function projectPackageSource(source: string): PackageSourceProjection {
  const gitPrefix = source.match(/^git:/i)?.[0] ?? '';
  const urlSource = gitPrefix ? source.slice(gitPrefix.length) : source;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(urlSource)) {
    return {
      displaySource: truncateDisplayField(source, MAX_SOURCE_LENGTH),
      unsafe: false,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(urlSource);
  } catch {
    const scheme = urlSource.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1] ?? 'url';
    return {
      displaySource: truncateDisplayField(`${gitPrefix}${scheme}://[invalid-source]`, MAX_SOURCE_LENGTH),
      unsafe: true,
    };
  }
  const unsafe = Boolean(parsed.username || parsed.password || parsed.search || parsed.hash);
  if (!unsafe) {
    return {
      displaySource: truncateDisplayField(source, MAX_SOURCE_LENGTH),
      unsafe: false,
    };
  }
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return {
    displaySource: truncateDisplayField(`${gitPrefix}${parsed.toString()}`, MAX_SOURCE_LENGTH),
    unsafe: true,
  };
}

function redactPackageCommandMessage(message: string): string {
  const withoutUserinfo = message.replace(PACKAGE_URL_USERINFO_PATTERN, '$1');
  return withoutUserinfo.replace(
    PACKAGE_URL_PATTERN,
    (source) => projectPackageSource(source).displaySource,
  );
}

function packageDisplayNameFallback(source: string, installedRoot: string): string {
  const localSource = isLocalPackageSource(source)
    || path.win32.isAbsolute(source)
    || /^file:/i.test(source);
  return truncateDisplayField(
    localSource ? path.basename(installedRoot) : projectPackageSource(source).displaySource,
    MAX_DISPLAY_NAME_BYTES,
  );
}

function findAffectedPiPackage(packages: PiPackageView[], requestedSource: string): PiPackageView | undefined {
  const candidates = new Set([requestedSource]);
  if (!isLocalPackageSource(requestedSource) && !requestedSource.includes(':') && !requestedSource.includes('://')) {
    candidates.add(`npm:${requestedSource}`);
  }
  return packages.find((pkg) => candidates.has(pkg.source));
}

function isLocalPackageSource(source: string): boolean {
  return path.isAbsolute(source)
    || source === '.'
    || source.startsWith(`.${path.sep}`)
    || source.startsWith(`..${path.sep}`)
    || source.startsWith('./')
    || source.startsWith('../');
}

async function canonicalLocalPackageSource(source: string): Promise<string | undefined> {
  const fileSource = /^file:(.*)$/i.exec(source)?.[1];
  const localSource = fileSource ?? source;
  if (!isLocalPackageSource(localSource)) return undefined;
  try {
    return await fs.realpath(path.resolve(packageHome(), localSource));
  } catch {
    return undefined;
  }
}

async function findAffectedInspectedPackage(
  packages: InspectedPackage[],
  requestedSource: string,
): Promise<InspectedPackage | undefined> {
  const candidates = new Set(sourceAliases(requestedSource));
  const bySource = packages.find((pkg) => candidates.has(pkg.rawSource));
  if (bySource) return bySource;
  const requestedRoot = await canonicalLocalPackageSource(requestedSource);
  if (!requestedRoot) return undefined;
  return packages.find((pkg) => pkg.installedRoot === requestedRoot);
}

function enqueueMutation<T>(
  operation: () => Promise<T>,
  onErrorUnderLock?: (error: unknown) => Promise<void>,
  waitMs = PACKAGE_MUTATION_LOCK_WAIT_MS,
): Promise<T> {
  // Reject new mutations synchronously once the store closes or profileHold is active.
  assertMutationAdmitted();
  // mutationTail prevents overlapping work inside one Main process. The
  // strict file lock extends the same critical section across packaged, dev,
  // and --passive instances sharing userData. It also recovers abandoned locks
  // after an owner exits and releases normally when an operation times out.
  const guardedOperation = async (): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      await onErrorUnderLock?.(error);
      throw error;
    }
  };
  pendingMutationCount += 1;
  const result = mutationTail
    .then(() => withPiPackageMutationLock(guardedOperation, waitMs))
    .finally(() => {
      pendingMutationCount = Math.max(0, pendingMutationCount - 1);
    });
  mutationTail = result.then(() => undefined, () => undefined);
  return result;
}

class PiPackageSnapshotLimitError extends Error {
  constructor(
    readonly scope: 'package' | 'aggregate' = 'package',
    readonly reason: PiPackageSnapshotLimitReason = 'entries',
  ) {
    super('Pi extension snapshot exceeds the safe resource limit');
    this.name = 'PiPackageSnapshotLimitError';
  }
}

function isDurableInspectionFailure(error: unknown): boolean {
  return error instanceof PiPackageInspectionLimitError
    ? error.reason !== 'duration'
    : error instanceof PiPackageSnapshotLimitError
      ? error.scope === 'package' && error.reason !== 'duration'
      : false;
}

/** Narrow seam for the inspection-limit persistence decision table. */
const __testing = {
  isDurableSnapshotLimit(
    scope: 'package' | 'aggregate',
    reason: PiPackageSnapshotLimitReason,
  ): boolean {
    return isDurableInspectionFailure(new PiPackageSnapshotLimitError(scope, reason));
  },
  /** Wait for background projection work so tests can clean their temp roots. */
  settleInspectionProjection(): Promise<void> {
    return settleInspectionProjection();
  },
  /** Narrow seam for the fingerprint budget and ordering contract. */
  fingerprintPiPackageTree(
    root: string,
    limits: PiPackageSnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
  ): Promise<string> {
    return fingerprintPiPackageTree(root, limits);
  },
};

interface SnapshotBudgetCounters {
  startedAt: number;
  entries: number;
  bytes: number;
  limits: PiPackageSnapshotLimits;
}

interface SnapshotCopyBudget extends SnapshotBudgetCounters {
  activeDirectories: Set<string>;
  aggregate?: SnapshotBudgetCounters;
  /** Lazily allocated scratch buffer reused across sequential file copies. */
  copyScratch?: Buffer;
}

function createSnapshotBudgetCounters(
  limits: PiPackageSnapshotLimits,
): SnapshotBudgetCounters {
  return {
    startedAt: Date.now(),
    entries: 0,
    bytes: 0,
    limits,
  };
}

function createSnapshotCopyBudget(
  limits: PiPackageSnapshotLimits,
  aggregate?: SnapshotBudgetCounters,
): SnapshotCopyBudget {
  return {
    ...createSnapshotBudgetCounters(limits),
    activeDirectories: new Set(),
    ...(aggregate ? { aggregate } : {}),
  };
}

function snapshotBudgetExceededReason(
  budget: SnapshotBudgetCounters,
  additionalBytes = 0,
): PiPackageSnapshotLimitReason | undefined {
  if (budget.entries > budget.limits.maxEntries) return 'entries';
  if (budget.bytes + additionalBytes > budget.limits.maxBytes) return 'bytes';
  if (Date.now() - budget.startedAt >= budget.limits.maxDurationMs) return 'duration';
  return undefined;
}

function assertSnapshotBudget(budget: SnapshotCopyBudget, additionalBytes = 0): void {
  const packageReason = snapshotBudgetExceededReason(budget, additionalBytes);
  if (packageReason) {
    throw new PiPackageSnapshotLimitError('package', packageReason);
  }
  const aggregateReason = budget.aggregate
    ? snapshotBudgetExceededReason(budget.aggregate, additionalBytes)
    : undefined;
  if (aggregateReason) {
    throw new PiPackageSnapshotLimitError('aggregate', aggregateReason);
  }
}

function recordSnapshotEntry(budget: SnapshotCopyBudget): void {
  budget.entries += 1;
  if (budget.aggregate) budget.aggregate.entries += 1;
}

function recordSnapshotBytes(budget: SnapshotCopyBudget, bytes: number): void {
  budget.bytes += bytes;
  if (budget.aggregate) budget.aggregate.bytes += bytes;
}

function updatePackageFingerprintField(
  hash: ReturnType<typeof createHash>,
  value: string,
): void {
  const encoded = Buffer.from(value, 'utf8');
  hash.update(`${encoded.length}:`);
  hash.update(encoded);
}

function sameStableStat(
  before: Stats,
  after: Stats,
): boolean {
  return sameStableFileIdentity(before, after);
}

interface FingerprintFileJob {
  readonly seq: number;
  readonly canonical: string;
  readonly relativePath: string;
  readonly stat: Stats;
  readonly parent?: StableTreeParent;
}

type FingerprintContribution =
  | { readonly kind: 'field'; readonly field: string }
  | {
    readonly kind: 'file';
    readonly field: string;
    readonly chunks: Buffer[];
    readonly bytes: number;
  };

/**
 * Hashes the complete tree that Cindy would materialize for a Pi session.
 * Relative names, file modes, and bytes are included in a stable order so an
 * added/removed/replaced module (including an npm-hoisted sibling) changes the
 * approval identity even when the extension entrypoint itself is untouched.
 *
 * Path proofs, opens and reads run in a bounded rolling pool of
 * PI_PACKAGE_FINGERPRINT_CONCURRENCY files (and
 * PI_PACKAGE_FINGERPRINT_IN_FLIGHT_BYTES buffered); hash updates and budget
 * accounting stay in sorted DFS order, so completion order can never change
 * the digest. Parent directories are proven when their entries are enumerated
 * and again when the directory closes, after its whole subtree has committed;
 * each opened file is additionally bound to the enumerated stat by
 * openCanonicalRegularFile, which rejects a parent swapped before the read.
 */
interface StableTreeParent {
  path: string;
  stat: Stats;
}

async function fingerprintPiPackageTree(
  rawRoot: string,
  limits: PiPackageSnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
  aggregateBudget?: SnapshotBudgetCounters,
): Promise<string> {
  const { canonicalPath: root, stat: rootStat } = await resolveStablePackagePath(
    rawRoot,
    'Pi extension package changed before fingerprinting',
  );
  const budget = createSnapshotCopyBudget(limits, aggregateBudget);
  const hash = createHash('sha256');
  updatePackageFingerprintField(hash, 'cindy-pi-package-fingerprint-v1');
  const escapedMessage = 'Pi extension fingerprint contains an escaped link';
  const changedMessage = 'Pi extension package changed before fingerprinting';

  // Ordered commit pipeline. Traversal assigns every entry its DFS sequence as
  // it is discovered; file reads run in a rolling pool (at most
  // PI_PACKAGE_FINGERPRINT_CONCURRENCY open handles and
  // PI_PACKAGE_FINGERPRINT_IN_FLIGHT_BYTES buffered); hash updates and budget
  // accounting commit strictly by sequence, so read completion order can never
  // change the digest.
  let nextSeq = 0;
  let commitSeq = 0;
  const ready = new Map<number, FingerprintContribution>();
  const closings = new Map<number, () => Promise<void>>();
  const pendingFiles: FingerprintFileJob[] = [];
  let activeReads = 0;
  let bufferedBytes = 0;
  let failure: unknown;
  let drivePromise: Promise<void> | undefined;
  let progress = false;
  let wake: (() => void) | undefined;
  // Started read batches stay referenced so a failed walk can settle them
  // before it unwinds instead of leaving handles open behind the caller.
  const readTasks = new Set<Promise<void>>();

  const notify = (): void => {
    progress = true;
    const waiter = wake;
    wake = undefined;
    waiter?.();
  };
  const waitForProgress = async (): Promise<void> => {
    if (progress) {
      progress = false;
      return;
    }
    await new Promise<void>((resolve) => { wake = resolve; });
    progress = false;
  };

  // Only I/O is parallel; each chunk allocates exactly its bytes (Node's slab
  // pool for small files) instead of a fixed scratch buffer plus a copy. Hash
  // commits still follow the DFS sequence assigned at discovery.
  const readFile = async (
    canonical: string,
    relativePath: string,
    before: Stats,
  ): Promise<{ field: string; chunks: Buffer[] }> => {
    const field = `file:${relativePath}:${before.mode & 0o777}:${before.size}`;
    const handle = await openCanonicalRegularFile(
      root,
      canonical,
      before,
      escapedMessage,
      changedMessage,
    );
    try {
      const chunks: Buffer[] = [];
      let position = 0;
      while (position < before.size) {
        // Bytes were reserved for `before.size`; never read past it. A writer
        // appending to the file mid-read must not inflate the buffered chunks
        // beyond the reserved byte budget.
        const remaining = before.size - position;
        const chunkSize = Math.min(SNAPSHOT_COPY_CHUNK_BYTES, remaining);
        const chunk = Buffer.allocUnsafe(chunkSize);
        const { bytesRead } = await handle.read(chunk, 0, chunkSize, position);
        if (bytesRead === 0) break;
        // The byte budget is already reserved; only the duration and entry
        // budgets still need a check while streaming this file.
        assertSnapshotBudget(budget);
        chunks.push(bytesRead === chunkSize ? chunk : Buffer.from(chunk.subarray(0, bytesRead)));
        position += bytesRead;
      }
      const after = await handle.stat();
      if (!sameStableStat(before, after) || position !== after.size) {
        throw new Error('Pi extension package changed while fingerprinting');
      }
      return { field, chunks };
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  // Every entry, including an ordinary file, is counted and budget-checked
  // exactly once here. File bytes are reserved before the read so the rolling
  // pool cannot exceed maxBytes while its buffers are still in memory.
  const accountEntry = (canonical: string, stat: Stats): void => {
    if (!isWithinConfinement(root, canonical)) throw new Error(escapedMessage);
    assertSnapshotBudget(budget);
    recordSnapshotEntry(budget);
    if (stat.isFile()) {
      assertSnapshotBudget(budget, stat.size);
      recordSnapshotBytes(budget, stat.size);
    }
  };

  const commitReady = (): void => {
    while (ready.has(commitSeq)) {
      const contribution = ready.get(commitSeq)!;
      ready.delete(commitSeq);
      commitSeq += 1;
      assertSnapshotBudget(budget);
      updatePackageFingerprintField(hash, contribution.field);
      if (contribution.kind === 'field') continue;
      for (const chunk of contribution.chunks) hash.update(chunk);
      bufferedBytes -= contribution.bytes;
    }
  };

  const startReadBatch = (batch: readonly FingerprintFileJob[]): void => {
    for (const job of batch) {
      // Track each read individually: Promise.all would settle the batch at
      // the first rejection and leave its siblings running, which is exactly
      // the failure path that must still close every handle before unwinding.
      const task = (async () => {
        try {
          const { field, chunks } = await readFile(job.canonical, job.relativePath, job.stat);
          ready.set(job.seq, {
            kind: 'file',
            field,
            chunks,
            bytes: job.stat.size,
          });
        } catch (error) {
          failure ??= error;
          notify();
        } finally {
          activeReads -= 1;
          notify();
        }
      })();
      readTasks.add(task);
      void task.finally(() => { readTasks.delete(task); });
    }
  };

  const pump = (): void => {
    while (
      failure === undefined
      && activeReads < PI_PACKAGE_FINGERPRINT_CONCURRENCY
      && pendingFiles.length > 0
    ) {
      const batch: FingerprintFileJob[] = [];
      let batchBytes = 0;
      while (
        activeReads + batch.length < PI_PACKAGE_FINGERPRINT_CONCURRENCY
        && pendingFiles.length > 0
      ) {
        const job = pendingFiles[0];
        // Reserve bytes before opening. A single file larger than the cap is
        // still read when nothing else is buffered, so one package cannot stall
        // behind its own size.
        if (
          bufferedBytes + batchBytes > 0
          && bufferedBytes + batchBytes + job.stat.size > PI_PACKAGE_FINGERPRINT_IN_FLIGHT_BYTES
        ) break;
        pendingFiles.shift();
        batch.push(job);
        batchBytes += job.stat.size;
      }
      if (batch.length === 0) break;
      activeReads += batch.length;
      bufferedBytes += batchBytes;
      startReadBatch(batch);
    }
  };

  const scheduleDrive = (): void => { void drive(); };

  const drive = async (): Promise<void> => {
    for (;;) {
      while (drivePromise) await drivePromise;
      let pass!: Promise<void>;
      pass = (async () => {
        for (;;) {
          if (failure !== undefined) return;
          commitReady();
          const closing = closings.get(commitSeq);
          if (!closing) {
            pump();
            return;
          }
          closings.delete(commitSeq);
          commitSeq += 1;
          await closing();
        }
      })().catch((error) => {
        failure ??= error;
      }).finally(() => {
        if (drivePromise === pass) drivePromise = undefined;
      });
      drivePromise = pass;
      await pass;
      if (failure !== undefined) return;
      // A read can land between the last commit and this point; run another
      // pass so the caller never has to guess whether the head is ready.
      if (!ready.has(commitSeq) && !closings.has(commitSeq)) return;
    }
  };

  // After a failed walk, reads started by an earlier metadata batch can still
  // be open. pump() already stops dispatching once failure is set; wait for
  // the started reads (and any running drive pass) to close their handles so
  // the caller never inspects or deletes the snapshot underneath them.
  const settleOutstanding = async (): Promise<void> => {
    for (;;) {
      const pending: Promise<unknown>[] = [...readTasks];
      if (drivePromise) pending.push(drivePromise);
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  };

  const visit = async (
    canonical: string,
    relativePath: string,
    before: Stats,
    parent?: StableTreeParent,
  ): Promise<void> => {
    if (parent) await assertStableTreeParent(root, parent.path, parent.stat, changedMessage);
    assertSnapshotBudget(budget);
    if (!isWithinConfinement(root, canonical)) throw new Error(escapedMessage);
    const name = relativePath || '.';

    if (before.isDirectory()) {
      await assertStableTreeParent(root, canonical, before, changedMessage);
      if (budget.activeDirectories.has(canonical)) {
        throw new Error('Pi extension fingerprint contains a cyclic link');
      }
      budget.activeDirectories.add(canonical);
      const childParent: StableTreeParent = { path: canonical, stat: before };
      try {
        ready.set(nextSeq, { kind: 'field', field: `directory:${name}:${before.mode & 0o777}` });
        nextSeq += 1;
        const entries = (await fs.readdir(canonical)).sort();
        for (
          let offset = 0;
          offset < entries.length;
          offset += PI_PACKAGE_FINGERPRINT_METADATA_BATCH
        ) {
          await assertStableTreeParent(root, childParent.path, childParent.stat, changedMessage);
          const prepared = await Promise.all(
            entries.slice(offset, offset + PI_PACKAGE_FINGERPRINT_METADATA_BATCH).map(async (entry) => {
              const child = await resolveStableTreeEntry(
                root,
                canonical,
                entry,
                changedMessage,
                escapedMessage,
              );
              return {
                child,
                childPath: relativePath ? path.join(relativePath, entry) : entry,
              };
            }),
          );
          await assertStableTreeParent(root, childParent.path, childParent.stat, changedMessage);
          for (const { child, childPath } of prepared) {
            accountEntry(child.canonicalPath, child.stat);
            if (child.stat.isFile()) {
              const seq = nextSeq;
              nextSeq += 1;
              pendingFiles.push({
                seq,
                canonical: child.canonicalPath,
                relativePath: childPath,
                stat: child.stat,
                parent: childParent,
              });
            } else {
              await visit(child.canonicalPath, childPath, child.stat, childParent);
            }
          }
          // Start reads once per metadata batch instead of once per file so a
          // directory does not fragment into one-file read batches.
          pump();
          await drive();
        }
        // The closing check runs only once this directory's whole subtree has
        // been committed, so a file added while its siblings were read is still
        // rejected instead of silently changing what the digest covers.
        closings.set(nextSeq, async () => {
          const [after, finalEntries] = await Promise.all([
            fs.lstat(canonical),
            fs.readdir(canonical).then((items) => items.sort()),
          ]);
          if (!sameStableStat(before, after) || entries.join('\0') !== finalEntries.join('\0')) {
            throw new Error('Pi extension package changed while fingerprinting');
          }
        });
        nextSeq += 1;
        scheduleDrive();
      } finally {
        budget.activeDirectories.delete(canonical);
      }
      return;
    }
    if (!before.isFile()) throw new Error('Pi extension fingerprint contains a special file');

    const seq = nextSeq;
    nextSeq += 1;
    pendingFiles.push({ seq, canonical, relativePath: name, stat: before, parent });
    pump();
  };

  accountEntry(root, rootStat);
  try {
    await visit(root, '', rootStat);
    for (;;) {
      await drive();
      if (failure !== undefined) throw failure;
      if (
        pendingFiles.length === 0
        && activeReads === 0
        && closings.size === 0
        && commitSeq === nextSeq
      ) break;
      pump();
      await waitForProgress();
    }
  } catch (error) {
    // Enumeration and budget checks can fail after a batch already started
    // reading files. Settle those reads before unwinding; do not start more
    // (pump checks failure), so a failed package leaves no open handles behind.
    failure ??= error;
    await settleOutstanding();
    throw error;
  }
  return hash.digest('hex');
}

async function copySnapshotEntryBounded(
  confinementRoot: string,
  sourcePath: string,
  targetPath: string,
  budget: SnapshotCopyBudget,
): Promise<void> {
  assertSnapshotBudget(budget);
  const { canonicalPath: canonicalSource, stat: sourceStat } = await resolveStablePackagePath(
    sourcePath,
    'Pi extension package changed before copying snapshot',
  );
  if (!isWithinConfinement(confinementRoot, canonicalSource)) {
    throw new Error('Pi extension snapshot contains an escaped link');
  }
  const sourceMode = sourceStat.mode & 0o777;
  recordSnapshotEntry(budget);
  assertSnapshotBudget(budget, sourceStat.isFile() ? sourceStat.size : 0);

  if (sourceStat.isDirectory()) {
    if (budget.activeDirectories.has(canonicalSource)) {
      throw new Error('Pi extension snapshot contains a cyclic link');
    }
    budget.activeDirectories.add(canonicalSource);
    const directory = await fs.opendir(canonicalSource);
    const copiedEntries: string[] = [];
    try {
      // Keep the in-progress directory host-writable even when the source is
      // read-only; restore the source mode only after all children are copied.
      await fs.mkdir(targetPath, { mode: 0o700 });
      for await (const entry of directory) {
        copiedEntries.push(entry.name);
        await copySnapshotEntryBounded(
          confinementRoot,
          path.join(canonicalSource, entry.name),
          path.join(targetPath, entry.name),
          budget,
        );
      }
      const [{ stat: after }, finalEntries] = await Promise.all([
        resolveStablePackagePath(
          canonicalSource,
          'Pi extension package changed while copying snapshot',
        ),
        fs.readdir(canonicalSource).then((entries) => entries.sort()),
      ]);
      if (
        !sameStableStat(sourceStat, after)
        || copiedEntries.sort().join('\0') !== finalEntries.join('\0')
      ) {
        throw new Error('Pi extension package changed while copying snapshot');
      }
      // mkdir applies the process umask. Restore the source mode only after
      // children are materialized so a read-only source directory cannot make
      // its in-progress snapshot unwritable.
      await fs.chmod(targetPath, sourceMode);
    } finally {
      await directory.close().catch(() => undefined);
      budget.activeDirectories.delete(canonicalSource);
    }
    return;
  }
  if (!sourceStat.isFile()) throw new Error('Pi extension snapshot contains a special file');

  const { handle: sourceHandle, stat: opened } = await openConstrainedRegularFile(
    confinementRoot,
    canonicalSource,
    'Pi extension snapshot contains an escaped link',
    'Pi extension package changed before copying snapshot',
  );
  let targetHandle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    if (!sameStableStat(sourceStat, opened)) {
      throw new Error('Pi extension package changed before copying snapshot');
    }
    targetHandle = await fs.open(targetPath, 'wx', sourceMode);
    let position = 0;
    if (opened.size > 0) {
      budget.copyScratch ??= Buffer.allocUnsafe(SNAPSHOT_COPY_CHUNK_BYTES);
      const chunk = budget.copyScratch;
      for (;;) {
        assertSnapshotBudget(budget);
        const { bytesRead } = await sourceHandle.read(chunk, 0, chunk.length, position);
        if (bytesRead === 0) break;
        assertSnapshotBudget(budget, bytesRead);
        await targetHandle.write(chunk, 0, bytesRead, position);
        recordSnapshotBytes(budget, bytesRead);
        position += bytesRead;
      }
    }
    const after = await sourceHandle.stat();
    if (!sameStableStat(opened, after) || position !== after.size) {
      throw new Error('Pi extension package changed while copying snapshot');
    }
    // open(mode) is also masked by umask; the already-open handle can restore
    // the exact approved mode without a path replacement race.
    await targetHandle.chmod(sourceMode);
  } finally {
    await sourceHandle.close().catch(() => undefined);
    await targetHandle?.close().catch(() => undefined);
  }
}

interface SnapshotPathOwner {
  source: string;
  target?: string;
  directory: boolean;
  skipped: boolean;
}

function mostSpecificSnapshotOwner(
  sourcePath: string,
  mappings: Array<{ source: string; target: string; directory: boolean }>,
  skippedPackageRoots: string[],
): SnapshotPathOwner | undefined {
  const resolved = path.resolve(sourcePath);
  let owner: SnapshotPathOwner | undefined;
  const consider = (candidate: SnapshotPathOwner): void => {
    if (
      !owner
      || candidate.source.length > owner.source.length
      || (candidate.source.length === owner.source.length && candidate.skipped && !owner.skipped)
    ) {
      owner = candidate;
    }
  };
  for (const mapping of mappings) {
    if (!mapping.directory && resolved !== mapping.source) continue;
    if (mapping.directory && !isWithinConfinement(mapping.source, resolved)) continue;
    consider({ ...mapping, skipped: false });
  }
  for (const skippedRoot of skippedPackageRoots) {
    const source = path.resolve(skippedRoot);
    if (resolved !== source && !isWithinConfinement(source, resolved)) continue;
    consider({ source, directory: resolved !== source, skipped: true });
  }
  return owner;
}

function mapSnapshotPathOrSkip(
  sourcePath: string,
  mappings: Array<{ source: string; target: string; directory: boolean }>,
  skippedPackageRoots: string[],
): string | undefined {
  const resolved = path.resolve(sourcePath);
  const owner = mostSpecificSnapshotOwner(resolved, mappings, skippedPackageRoots);
  if (!owner) throw new Error('Pi extension resource is outside its inspected package root');
  if (owner.skipped) return undefined;
  if (!owner.target) throw new Error('Pi extension snapshot root mapping is incomplete');
  return owner.directory
    ? path.join(owner.target, path.relative(owner.source, resolved))
    : owner.target;
}

/** Provenance needed to map staged and skipped roots back to package state. */
interface SnapshotStageMetadata {
  sourcePackageRoots: string[];
  skippedPackageRoots: string[];
  /** Load-dependent duration failures that must remain retryable. */
  transientSkippedPackageRoots: string[];
  /** Package-scoped deterministic limits that may be cached across sessions. */
  durableSkippedPackageRoots: string[];
}

const snapshotStageMetadata = new WeakMap<PiManagedPackageResources, SnapshotStageMetadata>();

async function stageManagedPackageSnapshot(
  resources: PiManagedPackageResources,
  snapshotRoot: string,
  limits: PiPackageSnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
): Promise<PiManagedPackageResources> {
  if (!path.isAbsolute(snapshotRoot)) throw new Error('Pi extension snapshot root must be absolute');
  const temporaryRoot = `${snapshotRoot}.tmp-${process.pid}-${Date.now()}`;
  const mappings: Array<{ source: string; target: string; directory: boolean }> = [];
  const skippedPackageRoots: string[] = [];
  const transientSkippedPackageRoots: string[] = [];
  const durableSkippedPackageRoots: string[] = [];
  const aggregateBudget = createSnapshotBudgetCounters(limits);
  let aggregateLimitReached = false;
  let aggregateLimitReason: PiPackageSnapshotLimitReason | undefined;
  try {
    await fs.mkdir(temporaryRoot, { recursive: true, mode: 0o700 });
    for (const [index, rawRoot] of resources.packageRoots.entries()) {
      if (aggregateLimitReached) {
        const skippedRoot = await fs.realpath(rawRoot).catch(() => path.resolve(rawRoot));
        skippedPackageRoots.push(skippedRoot);
        if (aggregateLimitReason === 'duration') transientSkippedPackageRoots.push(skippedRoot);
        continue;
      }
      let source: string | undefined;
      try {
        const resolvedRoot = await resolveStablePackagePath(
          rawRoot,
          'Pi extension package root changed before snapshotting',
        );
        source = resolvedRoot.canonicalPath;
        const sourceStat = resolvedRoot.stat;
        const directory = sourceStat.isDirectory();
        if (!directory && !sourceStat.isFile()) {
          throw new Error('Pi extension package root is not a file or directory');
        }
        const relativeTarget = directory
          ? String(index)
          : path.join(String(index), path.basename(source));
        const temporaryTarget = path.join(temporaryRoot, relativeTarget);
        await fs.mkdir(path.dirname(temporaryTarget), { recursive: true, mode: 0o700 });
        await copySnapshotEntryBounded(
          source,
          source,
          temporaryTarget,
          createSnapshotCopyBudget(limits, aggregateBudget),
        );
        mappings.push({ source, target: path.join(snapshotRoot, relativeTarget), directory });
      } catch (error) {
        if (!(error instanceof PiPackageSnapshotLimitError)) throw error;
        const skippedRoot = source ?? path.resolve(rawRoot);
        skippedPackageRoots.push(skippedRoot);
        if (error.reason === 'duration') transientSkippedPackageRoots.push(skippedRoot);
        if (error.scope === 'package' && error.reason !== 'duration') {
          durableSkippedPackageRoots.push(skippedRoot);
        }
        await fs.rm(path.join(temporaryRoot, String(index)), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
        // A package-scoped failure quarantines only this root. Existing
        // mappings remain valid; only the shared aggregate limit stops later
        // packages from being attempted.
        if (error.scope === 'aggregate') {
          aggregateLimitReached = true;
          aggregateLimitReason = error.reason;
        }
      }
    }
    // Windows temp paths can use an 8.3/user-profile spelling while realpath
    // returns the canonical long form. Compare resources and roots in the same
    // canonical namespace so the most-specific approved root remains stable on
    // every platform (and symlinked resources cannot inherit an ancestor root).
    const mappedExtensions = await Promise.all(resources.extensions.map(async (entry) =>
      mapSnapshotPathOrSkip(await fs.realpath(entry), mappings, skippedPackageRoots)));
    const mappedSkills = await Promise.all(resources.skills.map(async (skill) => {
      const mappedPath = mapSnapshotPathOrSkip(
        await fs.realpath(skill.path),
        mappings,
        skippedPackageRoots,
      );
      return mappedPath ? { ...skill, path: mappedPath } : undefined;
    }));
    const mappedPromptTemplates = await Promise.all(resources.promptTemplates.map(async (entry) =>
      mapSnapshotPathOrSkip(await fs.realpath(entry), mappings, skippedPackageRoots)));
    const mappedResources: PiManagedPackageResources = {
      extensions: mappedExtensions.filter((entry): entry is string => Boolean(entry)),
      skills: mappedSkills.filter((skill): skill is PiManagedPackageSkill => Boolean(skill)),
      promptTemplates: mappedPromptTemplates.filter((entry): entry is string => Boolean(entry)),
      packageRoots: mappings.map((mapping) => mapping.target),
    };
    await fs.rename(temporaryRoot, snapshotRoot);
    snapshotStageMetadata.set(mappedResources, {
      sourcePackageRoots: mappings.map((mapping) => mapping.source),
      skippedPackageRoots,
      transientSkippedPackageRoots,
      durableSkippedPackageRoots,
    });
    return mappedResources;
  } catch (error) {
    await fs.rm(temporaryRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function piPackageMutationMayHaveChangedState(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && packageMutationMayHaveChangedErrors.has(error);
}

async function expandAliasesWithDisabledSources(sources: Iterable<string>): Promise<string[]> {
  const expanded = new Set(sources);
  const targetAliases = new Set((await Promise.all(
    [...expanded].map((source) => sourceAliasesWithCanonical(source)),
  )).flat());
  const opaqueTargets = new Set([...targetAliases].map(packageMutationTarget));
  const state = await requireState();
  for (const disabledSource of state.disabledSources) {
    const aliases = await sourceAliasesWithCanonical(disabledSource);
    if (opaqueTargets.has(disabledSource)
      || aliases.some((alias) => targetAliases.has(alias))) expanded.add(disabledSource);
  }
  return [...expanded];
}

async function clearDisabledPackageSources(sources: Iterable<string>): Promise<void> {
  const requestedTargets = [...new Set(sources)];
  if (requestedTargets.length === 0) return;
  const targets = new Set((await Promise.all(
    requestedTargets.map((source) => sourceAliasesWithCanonical(source)),
  )).flat());
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const state = await requireState();
      const disabledSources: string[] = [];
      for (const source of state.disabledSources) {
        const aliases = await sourceAliasesWithCanonical(source);
        if (!aliases.some((alias) => targets.has(alias))) disabledSources.push(source);
      }
      if (disabledSources.length === state.disabledSources.length) return;
      await writeState({ ...state, disabledSources });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function revokeExtensionApproval(sources: Iterable<string>): Promise<void> {
  const targets = new Set(sources);
  if (targets.size === 0) return;
  const state = await requireState();
  const approvedExtensionSources = state.approvedExtensionSources
    .filter((source) => !targets.has(source));
  const approvedExtensionFingerprints = Object.fromEntries(
    Object.entries(state.approvedExtensionFingerprints)
      .filter(([source]) => !targets.has(source)),
  );
  if (
    approvedExtensionSources.length === state.approvedExtensionSources.length
    && Object.keys(approvedExtensionFingerprints).length
      === Object.keys(state.approvedExtensionFingerprints).length
  ) return;
  await writeState({
    ...state,
    approvedExtensionSources,
    approvedExtensionFingerprints,
  });
}

/**
 * Preserve optional snapshot metadata when Cindy can compute it. This helper
 * never decides native package enablement and never scans sibling dependency
 * closures before allowing a Pi command to run.
 */
async function persistEnabledExtensionApprovals(options: {
  enable?: InspectedPackage;
}): Promise<void> {
  const state = await requireState();
  const disabled = new Set(state.disabledSources);
  const approved = new Set(state.approvedExtensionSources);
  const fingerprints = { ...state.approvedExtensionFingerprints };

  if (options.enable) {
    const pkg = options.enable;
    if (pkg.view.resources.some((resource) => resource.kind === 'extension')) {
      if (pkg.contentFingerprint) {
        approved.add(pkg.rawSource);
        fingerprints[pkg.rawSource] = pkg.contentFingerprint;
        disabled.delete(pkg.rawSource);
      }
    } else {
      approved.delete(pkg.rawSource);
      delete fingerprints[pkg.rawSource];
      disabled.delete(pkg.rawSource);
    }
  }

  await writeState({
    version: STATE_VERSION,
    disabledSources: [...disabled].sort(),
    approvedExtensionSources: [...approved].sort(),
    approvedExtensionFingerprints: Object.fromEntries(
      Object.entries(fingerprints).sort(([left], [right]) => left.localeCompare(right)),
    ),
    snapshotUnavailablePackages: state.snapshotUnavailablePackages,
  });
}

function sourceAliases(source: string): string[] {
  return source.includes(':') || source.includes('://') || isLocalPackageSource(source)
    ? [source]
    : [source, `npm:${source}`];
}

async function sourceAliasesWithCanonical(source: string): Promise<string[]> {
  const aliases = new Set(sourceAliases(source));
  const canonical = await canonicalLocalPackageSource(source);
  if (canonical) aliases.add(canonical);
  return [...aliases];
}

function mutationCommandSource(
  requestedSource: string,
  installed: InspectedPackage | undefined,
): string {
  return installed?.installedRoot && isLocalPackageSource(installed.rawSource)
    ? installed.installedRoot
    : requestedSource;
}

async function buildMissingDeclaredPiExtensions(pkg: InspectedPackage): Promise<boolean> {
  if (!pkg.missingDeclaredExtensions || !pkg.buildScript || !pkg.installedRoot) return false;
  if (isReadProbeHeld()) return false;
  const npmExecutable = process.platform === 'win32'
    ? (process.env.ComSpec || 'cmd.exe')
    : 'npm';
  const npmPrefix = process.platform === 'win32'
    ? ['/d', '/s', '/c', 'npm']
    : [];
  // Git sources commonly omit generated build output. This is optional
  // convenience under the user's explicit install authorization; failure is
  // advisory because Pi's own successful install remains the result truth.
  assertMutationAdmitted();
  await runPackageProcess(
    npmExecutable,
    [...npmPrefix, 'install', '--include=dev', '--no-audit', '--no-fund'],
    pkg.installedRoot,
    COMMAND_TIMEOUT_MS,
    { command: 'dependency-install' },
  );
  assertMutationAdmitted();
  await runPackageProcess(
    npmExecutable,
    [...npmPrefix, 'run', 'build'],
    pkg.installedRoot,
    COMMAND_TIMEOUT_MS,
    { command: 'build' },
  );
  return true;
}



async function mutatePiPackage(
  request: PiPackageMutationRequest,
  grant?: PiPackageMutationGrant,
  hooks?: PiPackageMutationHooks,
): Promise<PiPackageMutationResult> {
  if (piPackageMutationNeedsGrant(request)) {
    // The one-shot grant binds the exact user/tool action to this mutation. It
    // is not a second package-compatibility or content-approval gate.
    consumePiPackageMutationGrant(request, grant);
  }
  const requestedSource = requireSource(request.source);
  if (request.action === 'install' && isRelativeLocalPiPackageSource(requestedSource)) {
    throw new Error('Relative local Pi package sources require a task working directory');
  }
  let mutationMayHaveChangedState = false;
  let nativeCommandSucceeded = false;
  let runtimeInvalidationPublished = false;
  const publishRuntimeInvalidation = async (
    invalidateCache = false,
    phase: PiPackageRuntimeInvalidationPhase = 'commit',
  ): Promise<void> => {
    if (runtimeInvalidationPublished && phase === 'commit') return;
    runtimeInvalidationPublished = true;
    try {
      // Fence startup and bind runtimes before token I/O yields. A post-build
      // edge advances the fence again for runtimes admitted during assistance.
      await hooks?.onRuntimeInvalidationPublished?.(phase);
    } catch {
      // Convergence is best-effort after the durable package mutation edge;
      // never rewrite native success because a local runtime did not close.
      log.warn('Pi package runtime convergence callback failed', {
        failureCategory: 'runtime-invalidation-failed',
      });
    }
    await publishPiPackagesChanged({ invalidateCache, runtimeInvalidation: true });
    // Reset advisory limits only after the runtime fence is published: cache
    // I/O must not postpone retirement of runtimes that still use old bytes.
    try {
      await persistSnapshotUnavailableProjection([]);
    } catch {
      log.warn('Pi package mutation committed; inspection cache reset deferred', {
        failureCategory: 'projection-unavailable',
      });
    }
  };
  try {
    return await enqueueMutation(async () => {
    // Renderer rows with credential/query/fragment-bearing sources carry only a
    // one-way opaque target. Resolve it from Pi's current native list inside the
    // mutation lock so the secret source never crosses into Renderer state.
    const source = await resolvePackageMutationTarget(
      requestedSource,
      request.mutationTarget,
      // Enabling and native commands must resolve an opaque row against Pi's
      // current roster. Disabling can durably deny the Main-minted opaque target.
      request.action === 'set-enabled'
        ? request.enabled === true
        : Boolean(request.mutationTarget),
    );
    assertMutationAdmitted();
    const logSource = projectPackageSource(source).displaySource;
    try {
      await reconcilePendingEnabledSources();
    } catch (error) {
      if (isIpcError(error)) throw error;
      // The active journal remains the effective enable source until a later
      // mutation can fold it into the durable disable ledger.
      log.warn('Pi pending enable reconciliation deferred');
    }
    assertMutationAdmitted();
    // Cindy projection state is optional metadata. Native Pi package commands
    // run before any Cindy inspection; an analyzer timeout or unknown future
    // package shape therefore cannot delay or veto the upstream command.
    const inspectedBeforeMutation: InspectedPackage[] = [];
    let affectedSource: string | undefined;
    let installEnableProjectionUnavailable = false;
    const diagnostics: PiPackageCommandDiagnostic[] = [];
    const runNativeMutationCommand = async (args: string[]): Promise<void> => {
      assertMutationAdmitted();
      try {
        await runPiPackageCommand(args, COMMAND_TIMEOUT_MS, { requireWritable: true });
        nativeCommandSucceeded = true;
        mutationMayHaveChangedState = true;
      } catch (error) {
        mutationMayHaveChangedState = !isIpcError(error)
          && piPackageCommandDiagnostic(error)?.phase !== 'prepare'
          && piPackageMutationFailureCategory(error) === 'native-command-failed';
        throw error;
      }
    };
    if (request.action === 'install') {
      const previous = await findAffectedInspectedPackage(inspectedBeforeMutation, source);
      // The package command may run dependency and build scripts. Keep the old
      // optional snapshot identity until that command succeeds. Native Pi
      // enablement never depends on this Cindy metadata.
      await runNativeMutationCommand(['install', source, '--no-approve']);
      const installAliases = [...new Set((await Promise.all([
        sourceAliasesWithCanonical(requestedSource),
        sourceAliasesWithCanonical(source),
      ])).flat())];
      let effectiveInstallAliases = installAliases;
      let installEnableStateCommitted = false;
      // Explicit reinstall means enabled only after its precise aliases leave
      // the durable disable ledger. Reconcile that effective state before the
      // runtime fence so a startup admitted by the new generation cannot read
      // the old disable projection and survive without the reinstalled package.
      try {
        effectiveInstallAliases = await expandAliasesWithDisabledSources(installAliases);
        await clearDisabledPackageSources(effectiveInstallAliases);
        installEnableStateCommitted = true;
        const pending = await readPendingEnabledSources();
        for (const alias of effectiveInstallAliases) pending.delete(alias);
        await writePendingEnabledSources(pending);
      } catch (error) {
        // Only a failed authoritative state commit needs the existing pending
        // journal fallback. Once the disable ledger is clear, journal cleanup
        // is auxiliary and cannot turn the committed enable into a false
        // projection-unavailable result.
        if (!installEnableStateCommitted) {
          try {
            await persistPendingEnabledSources(effectiveInstallAliases);
          } catch {
            // Native install remains committed, but a process-local override
            // cannot prove enabled state to another Main or after restart.
            installEnableProjectionUnavailable = true;
          }
        }
        log.warn('Pi package installed; enable-ledger reconciliation deferred', {
          action: 'install',
          failureCategory: 'state-unavailable',
        });
      }
      await publishRuntimeInvalidation();
      invalidateInspectionCache();
      let inspectedAfterInstall: InspectedPackage[] = [];
      try {
        inspectedAfterInstall = await inspectAllPackages();
      } catch {
        log.warn('Pi package installed; Cindy post-install analysis unavailable', {
          action: 'install',
          failureCategory: 'projection-unavailable',
        });
      }
      let affected = await findAffectedInspectedPackage(inspectedAfterInstall, source);
      if (affected?.missingDeclaredExtensions) {
        const buildTarget = affected;
        // Best-effort convenience for Git packages that omit generated output.
        // Pi already accepted the install, so a Cindy-added build attempt may
        // improve it but can never reverse that native success.
        let built = false;
        try {
          built = await buildMissingDeclaredPiExtensions(buildTarget);
        } catch (error) {
          diagnostics.push({
            ...(piPackageCommandDiagnostic(error) ?? { outcome: 'failed', reason: 'unknown', recovery: 'check-build-dependencies' }),
            phase: 'cindy-analysis',
          });
          log.warn('optional Pi package build assistance failed', {
            failureCategory: piPackageMutationFailureCategory(error),
            mayHaveChangedState: true,
          });
        } finally {
          await publishRuntimeInvalidation(true, 'post-build');
        }
        if (built) {
          invalidateInspectionCache();
          inspectedAfterInstall = await inspectAllPackages();
          affected = await findAffectedInspectedPackage(inspectedAfterInstall, source);
        }
      }
      affectedSource = affected?.rawSource ?? previous?.rawSource ?? source;
      const approvalAliases = affected
        ? [...new Set([...installAliases, ...await sourceAliasesWithCanonical(affected.rawSource)])]
        : installAliases;
      try {
        await revokeExtensionApproval(approvalAliases);
        await persistEnabledExtensionApprovals({
          ...(affected ? { enable: affected } : {}),
        });
      } catch (error) {
        log.warn('Pi package installed but optional Cindy snapshot metadata refresh failed', {
          source: logSource,
          failureCategory: piPackageMutationFailureCategory(error),
        });
      }
    } else if (request.action === 'remove') {
      const previous = await findAffectedInspectedPackage(inspectedBeforeMutation, source);
      await runNativeMutationCommand([
        'remove',
        mutationCommandSource(source, previous),
        '--no-approve',
      ]);
      await publishRuntimeInvalidation();
      try {
        const state = await requireState();
        const removedSources = new Set([
          ...sourceAliases(source),
          packageMutationTarget(source),
          ...(previous ? [...sourceAliases(previous.rawSource), packageMutationTarget(previous.rawSource)] : []),
        ]);
        await writeState({
          version: STATE_VERSION,
          disabledSources: state.disabledSources.filter((item) => !removedSources.has(item)),
          approvedExtensionSources: state.approvedExtensionSources.filter((item) => !removedSources.has(item)),
          approvedExtensionFingerprints: Object.fromEntries(
            Object.entries(state.approvedExtensionFingerprints)
              .filter(([item]) => !removedSources.has(item)),
          ),
          snapshotUnavailablePackages: state.snapshotUnavailablePackages,
        });
      } catch (error) {
        log.warn('Pi package removed but Cindy projection cleanup failed', {
          source: logSource,
          failureCategory: piPackageMutationFailureCategory(error),
        });
      }
    } else if (request.action === 'update') {
      const previous = await findAffectedInspectedPackage(inspectedBeforeMutation, source);
      const updateAliases = [
        ...sourceAliases(source),
        ...(previous ? sourceAliases(previous.rawSource) : []),
      ];
      const stateBeforeUpdate = await readState();
      const wasExplicitlyDisabled = stateBeforeUpdate.ok
        ? updateAliases.some((item) => isPackageSourceDisabled(
            new Set(stateBeforeUpdate.state.disabledSources),
            item,
          ))
        : null;
      // Keep the last optional snapshot identity until Pi's update command
      // succeeds. Cindy may retire a stale snapshot after byte changes, but
      // must not reinterpret that as disabling the native Pi package.
      await runNativeMutationCommand([
        'update',
        mutationCommandSource(source, previous),
        '--no-approve',
      ]);
      await publishRuntimeInvalidation();
      try {
        await revokeExtensionApproval(updateAliases);
      } catch (error) {
        log.warn('Pi package updated but Cindy approval projection could not be refreshed', {
          source: logSource,
          failureCategory: piPackageMutationFailureCategory(error),
        });
      }
      invalidateInspectionCache();
      let inspectedAfterUpdate: InspectedPackage[] = [];
      try {
        inspectedAfterUpdate = await inspectAllPackages();
      } catch {
        log.warn('Pi package updated; Cindy post-update analysis unavailable', {
          action: 'update',
          failureCategory: 'projection-unavailable',
        });
      }
      let affected = await findAffectedInspectedPackage(inspectedAfterUpdate, source);
      if (affected?.missingDeclaredExtensions) {
        const buildTarget = affected;
        let built = false;
        try {
          built = await buildMissingDeclaredPiExtensions(buildTarget);
        } catch (error) {
          diagnostics.push({
            ...(piPackageCommandDiagnostic(error) ?? { outcome: 'failed', reason: 'unknown', recovery: 'check-build-dependencies' }),
            phase: 'cindy-analysis',
          });
          log.warn('optional Pi package update build assistance failed', {
            failureCategory: piPackageMutationFailureCategory(error),
            mayHaveChangedState: true,
          });
        } finally {
          await publishRuntimeInvalidation(true, 'post-build');
        }
        if (built) {
          invalidateInspectionCache();
          inspectedAfterUpdate = await inspectAllPackages();
          affected = await findAffectedInspectedPackage(inspectedAfterUpdate, source);
        }
      }
      affectedSource = affected?.rawSource ?? previous?.rawSource ?? source;
      // A confirmed update is enough to keep running the new bytes, unless the
      // user had already turned this package off.
      try {
        await persistEnabledExtensionApprovals({
          ...(wasExplicitlyDisabled === false && affected ? { enable: affected } : {}),
        });
      } catch (error) {
        log.warn('Pi package updated but Cindy projection refresh failed', {
          source: logSource,
          failureCategory: piPackageMutationFailureCategory(error),
        });
      }
    } else if (request.action === 'set-enabled') {
      if (typeof request.enabled !== 'boolean') throw new Error('enabled must be a boolean');
      const target = await findAffectedInspectedPackage(inspectedBeforeMutation, source);
      affectedSource = target?.rawSource ?? source;
      // A toggle is Cindy-owned state, unlike Pi's native install/update/remove.
      // Never replace a corrupt or temporarily unreadable disable ledger from an
      // empty fallback, which could silently re-enable sibling packages.
      const state = await requireState();
      const disabled = new Set(state.disabledSources);
      const approved = new Set(state.approvedExtensionSources);
      const approvedFingerprints = { ...state.approvedExtensionFingerprints };
      const toggleAliases = [...new Set((await Promise.all([
        sourceAliasesWithCanonical(requestedSource),
        sourceAliasesWithCanonical(source),
        sourceAliasesWithCanonical(affectedSource),
      ])).flat())];
      if (request.enabled) {
        // The precise Settings click is authorization. Pi, not Cindy's
        // inspector or fingerprint format, decides whether the package loads.
        // Preserve a fingerprint when available only for Cindy's optional
        // snapshot metadata; absence or mismatch is never an enable blocker.
        for (const alias of toggleAliases) disabled.delete(alias);
        if (request.mutationTarget) disabled.delete(request.mutationTarget);
        disabled.delete(packageMutationTarget(affectedSource));
        if (target?.contentFingerprint
          && target.view.resources.some((resource) => resource.kind === 'extension')) {
          approved.add(affectedSource);
          approvedFingerprints[affectedSource] = target.contentFingerprint;
        }
      } else {
        // Removing an effective pending-enable overlay is its own durable edge:
        // even if the following state write fails, an existing disable becomes
        // active and callers must converge runtimes. A no-op journal write is
        // not an enablement change.
        const pending = await readPendingEnabledSources();
        let pendingChanged = false;
        for (const alias of toggleAliases) {
          if (pending.delete(alias)) pendingChanged = true;
        }
        if (request.mutationTarget) {
          for (const pendingSource of pending) {
            if (packageMutationTarget(pendingSource) === request.mutationTarget) {
              pending.delete(pendingSource);
              pendingChanged = true;
            }
          }
        }
        if (pendingChanged) {
          assertMutationAdmitted();
          try {
            await writePendingEnabledSources(pending);
            mutationMayHaveChangedState = true;
          } catch (error) {
            if (isIpcError(error)) throw error;
            throw new PiPackageStateUnavailableError();
          }
        }
        disabled.add(affectedSource);
      }
      assertMutationAdmitted();
      await writeState({
        version: STATE_VERSION,
        disabledSources: [...disabled].sort(),
        approvedExtensionSources: [...approved].sort(),
        approvedExtensionFingerprints: Object.fromEntries(
          Object.entries(approvedFingerprints).sort(([left], [right]) => left.localeCompare(right)),
        ),
        snapshotUnavailablePackages: [],
      });
      // Only a completed atomic replacement is a durable state enablement edge.
      mutationMayHaveChangedState = true;
      await publishRuntimeInvalidation();
    }
    invalidateInspectionCache();
    let result: PiPackageListResult;
    let projectionUnavailable = false;
    try {
      result = await listPiPackagesNow();
    } catch {
      log.warn('Pi package mutation succeeded; Cindy list projection unavailable', {
        action: request.action,
        failureCategory: 'projection-unavailable',
      });
      result = { available: false, packages: [] };
      projectionUnavailable = true;
    }
    if (installEnableProjectionUnavailable) {
      // Do not publish the stale disable ledger or a process-local override as
      // an authoritative enabled result when neither existing store converged.
      result = { available: false, packages: [] };
      projectionUnavailable = true;
    }
    const affectedLookupSource = affectedSource ?? source;
    const affectedPackage = findAffectedPiPackage(result.packages, affectedLookupSource)
      ?? result.packages.find((pkg) => (
        pkg.mutationTarget === request.mutationTarget
        || pkg.mutationTarget === packageMutationTarget(affectedLookupSource)
      ));
    if (request.action === 'install'
      && !installEnableProjectionUnavailable
      && affectedPackage?.enabled !== true) {
      // Native Pi already accepted the package. Keep a useful receipt even if
      // Cindy could not project its new/unknown manifest shape.
      const fallbackProjection = projectPackageSource(source);
      const fallbackSource = fallbackProjection.displaySource;
      const fallback: PiPackageView = {
        source: fallbackSource,
        ...(fallbackSource !== source ? { mutationTarget: packageMutationTarget(source) } : {}),
        name: fallbackSource,
        enabled: true,
        resources: [],
        warning: 'inspection-failed',
      };
      const mutationResult = {
        ...result,
        changed: true,
        ...(nativeCommandSucceeded ? { nativeCommandSucceeded: true as const } : {}),
        ...(diagnostics.length ? { diagnostics } : {}),
        packages: [...result.packages, fallback],
        affectedPackage: fallback,
        ...(projectionUnavailable ? { projectionUnavailable: true as const } : {}),
      };
      await publishRuntimeInvalidation();
      return mutationResult;
    }
    if (request.action === 'set-enabled' && request.enabled === true) {
      // Persist optional snapshot metadata only after the user-visible enable
      // result is already determined from Pi's installed package state. Any
      // inspection/fingerprint failure is swallowed and cannot veto enablement.
      try {
        const inspected = await inspectAllPackages();
        const target = await findAffectedInspectedPackage(inspected, affectedSource ?? source);
        if (target) await persistEnabledExtensionApprovals({ enable: target });
      } catch (error) {
        log.warn('Pi package enabled; optional Cindy snapshot metadata unavailable', {
          source: logSource,
          failureCategory: piPackageMutationFailureCategory(error),
        });
      }
    }
    const mutationResult = {
      ...result,
      changed: true,
      ...(nativeCommandSucceeded ? { nativeCommandSucceeded: true as const } : {}),
      ...(diagnostics.length ? { diagnostics } : {}),
      ...(affectedPackage ? { affectedPackage } : {}),
      ...(projectionUnavailable ? { projectionUnavailable: true as const } : {}),
    };
    await publishRuntimeInvalidation();
    return mutationResult;
  }, async () => {
    // Any action may already have changed Pi's package tree or Cindy's state
    // before a later CLI/inspection step reports failure. Persist the shared
    // change token before releasing the cross-process lock, then refresh every
    // open Settings view and command palette.
      if (mutationMayHaveChangedState && !runtimeInvalidationPublished) {
        await publishRuntimeInvalidation(true);
      }
    });
  } catch (error) {
    if (nativeCommandSucceeded) {
      log.warn('Pi native package command succeeded; Cindy analysis unavailable', {
        action: request.action, failureCategory: 'projection-unavailable',
      });
      return {
        available: false, packages: [], changed: true, projectionUnavailable: true, nativeCommandSucceeded: true,
        diagnostics: [{
          ...(piPackageCommandDiagnostic(error) ?? { outcome: 'failed', reason: 'unknown', recovery: 'refresh-package-state' }),
          phase: 'cindy-analysis',
        }],
      };
    }
    if (mutationMayHaveChangedState && typeof error === 'object' && error !== null) {
      packageMutationMayHaveChangedErrors.add(error);
    }
    throw error;
  }
}

return {
  onPiPackagesChanged,
  runPiPackageCommand,
  piNativeManagementFailure,
  executePiNativeManagementCommand,
  parsePiPackageListOutput,
  listPiPackages,
  resolveManagedPiNativePackagePaths,
  resolveManagedPiPackageResources,
  listManagedPiPromptCommands,
  findAffectedPiPackage,
  __testing,
  stageManagedPackageSnapshot,
  piPackageMutationMayHaveChangedState,
  mutatePiPackage,
  hasActiveMutation,
  whenMutationsIdle,
  close,
};
}

export type PiPackageStore = ReturnType<typeof createPiPackageStore>;

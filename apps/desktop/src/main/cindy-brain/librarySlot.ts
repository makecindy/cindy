import { LibraryWindowRootUnavailable, type AuthorizedLibraryWindow, type LibraryWindowTarget } from './libraryWindowRoute.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { crc32 } from 'node:zlib';

import { isStrictBase64Chars } from '@cindy/maker-shared';

import {
  GHOST_LIBRARY_CAPABILITIES_V1,
  GHOST_LIBRARY_OPS,
  GHOST_PICK_MIN_INTERVAL_MS,
  ghostInstallApprovalToken,
  type GhostLibraryErrorReason,
  type GhostPipeLibraryResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import {
  LibraryVault,
  validateLibraryRelPath,
  DEFAULT_LIBRARY_LIMITS,
  type LibraryFailure,
  type LibraryOverviewSnapshot,
  type LibraryVaultDeps,
} from './libraryVault.js';
import {
  LibraryBindingStore,
  matchesPersistedLibraryDirectory,
  readLiveDirectoryAuthorization,
  type LibraryLocationResolution,
} from './libraryBinding.js';
import type { LiveDirectoryAuthorization } from '../restartStableIdentityCore.js';
import { LibrarySqlService, type LibrarySqlServiceDeps } from './librarySqlService.js';
import type { LibraryDbResult } from './libraryDbCore.js';
import {
  isGhostLibraryStagingOp,
  LibraryStagingStore,
  type LibraryStagingAck,
  type LibraryStagingDeps,
  type LibraryStagingFailure,
} from './libraryStaging.js';

const LIBRARY_BLOB_REL_RE = /^assets\/([0-9a-f]{2})\/([0-9a-f]{64})\/blob\.([A-Za-z0-9]+)$/i;
const LIBRARY_SIDECAR_BASENAME = new Set(['meta.json', 'preview.webp']);
export const LIBRARY_CLIPBOARD_WRITE_MAX_BYTES = 20_000_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR = Buffer.from('IHDR', 'ascii');
const PNG_IEND = Buffer.from('IEND', 'ascii');
const PNG_IHDR_DATA_BYTES = 13;
const PNG_IHDR_CHUNK_BYTES = 4 + 4 + PNG_IHDR_DATA_BYTES + 4;
const PNG_MIN_BYTES = 8 + PNG_IHDR_CHUNK_BYTES;
const CLIPBOARD_NO_HOST_WINDOW = '没有可挂靠的宿主窗口';

function decodeStrictBase64(content: string): Buffer | null {
  const compact = content.replace(/[\r\n]/g, '');
  if (compact.length === 0) return Buffer.alloc(0);
  if (compact.length % 4 !== 0) return null;
  if (!isStrictBase64Chars(compact)) return null;
  const decoded = Buffer.from(compact, 'base64');
  if (decoded.toString('base64') !== compact) return null;
  return decoded;
}

function isPngBuffer(bytes: Buffer): boolean {
  if (bytes.byteLength < PNG_MIN_BYTES) return false;
  if (!bytes.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)) return false;
  let offset = PNG_SIGNATURE.byteLength;
  let sawIhdr = false;
  let sawIend = false;
  let chunkIndex = 0;
  while (offset + 12 <= bytes.byteLength) {
    if (sawIend) return false;
    const length = bytes.readUInt32BE(offset);
    const typeStart = offset + 4;
    const dataStart = typeStart + 4;
    const next = dataStart + length + 4;
    if (!Number.isSafeInteger(length) || length < 0 || next > bytes.byteLength) return false;
    const type = bytes.subarray(typeStart, dataStart);
    const data = bytes.subarray(dataStart, dataStart + length);
    const crc = bytes.readUInt32BE(dataStart + length);
    if ((crc32(Buffer.concat([type, data])) >>> 0) !== crc) return false;
    if (chunkIndex === 0) {
      if (!type.equals(PNG_IHDR) || length !== PNG_IHDR_DATA_BYTES) return false;
      const width = data.readUInt32BE(0);
      const height = data.readUInt32BE(4);
      if (width === 0 || height === 0) return false;
      sawIhdr = true;
    } else if (type.equals(PNG_IHDR)) {
      return false;
    }
    if (type.equals(PNG_IEND)) {
      if (length !== 0) return false;
      if (next !== bytes.byteLength) return false;
      sawIend = true;
    }
    offset = next;
    chunkIndex += 1;
  }
  return sawIhdr && sawIend && offset === bytes.byteLength;
}

export function libraryBlobRelPath(hash: string, ext: string): string {
  const cleanExt = ext.replace(/^\./, '');
  return `assets/${hash.slice(0, 2)}/${hash}/blob.${cleanExt}`;
}

export function isLibrarySidecarRelPath(relPath: string): boolean {
  const base = relPath.split('/').pop() ?? '';
  return LIBRARY_SIDECAR_BASENAME.has(base);
}

export function isLibraryBlobRelPath(relPath: string): boolean {
  const m = LIBRARY_BLOB_REL_RE.exec(relPath);
  if (!m) return false;
  return m[1] === m[2].slice(0, 2);
}

export function libraryAvailableRef(input: {
  authorized: boolean;
  hash: string;
  ext: string;
  confirmed: boolean;
}): string | null {
  if (!input.confirmed) return null;
  const ext = input.ext.replace(/^\./, '');
  if (input.authorized) return `library:${libraryBlobRelPath(input.hash, ext)}`;
  if (ext.toLowerCase() === 'svg') return null;
  return `cindy-media://blobs/${input.hash}.${ext}`;
}

export { parseLibraryAssetRef, resolveLibraryAssetPath } from '@cindy/maker-core';
const LIBRARY_EPOCH_IDENTITY_NS = 'cindy-library-epoch-v1';

export function mintLibraryEpochIdentity(input: {
  ghostId: string;
  ownerScopeKey: string | null;
  generation: number;
  rootDir: string;
  grantedAt: number;
}): string {
  return createHash('sha256').update([
    LIBRARY_EPOCH_IDENTITY_NS,
    input.ghostId,
    input.ownerScopeKey ?? '',
    String(input.generation),
    input.rootDir,
    String(input.grantedAt),
  ].join('\0')).digest('hex');
}

interface GhostLibrarySession {
  ghostId: string;
  requestTarget: GhostLibraryRequestTarget;
  vault: LibraryVault;
  sql: LibrarySqlService;
  ownerScopeKey: string | null;
  locationKind: 'default' | 'custom';
  drift: 'binding-moved' | 'disk-missing' | null;
  generation: number;
  identity: string;
  readonlyEpoch: LibraryReadonlyEpoch;
  verifiedCustomParent?: LiveDirectoryAuthorization | null;
}

type LibraryReadonlyEpoch = Readonly<{ id: string; state: 'active' | 'invalidated' | 'closing' }>;
type LibraryAvailabilityObservation = { ok: true; state?: string } | { ok: false; errorCode: string; rootUnavailable?: true } | null;

interface GhostLibraryRequestTarget {
  relocationGeneration: number;
  ownerScopeKey: string | null;
  ghostTarget: GhostLibraryPluginTarget | null;
}

interface GhostLibraryPluginTarget {
  readonly key: string;
  readonly installation: string;
  readonly approval: string;
}

class GhostLibraryRequestCancelled extends Error {}

export interface GhostLibrarySlotDeps {
  getGhost(id: string): InstalledGhost | null;
  routedWindows?: boolean;
  invalidateLibraryReadonly?(sessionId: string): void;
  assertAdmitted?(ghostId: string): void;
  prepareRequest?(ghostId: string): Promise<void> | undefined;
  bindingStore: LibraryBindingStore;
  getDefaultRoot(ghostId: string): string;
  captureOwnerScope(): string | null;
  createVault(deps: LibraryVaultDeps): LibraryVault;
  createSqlService(deps: LibrarySqlServiceDeps): LibrarySqlService;
  getDiskFreeBytes?(root: string): Promise<number | null>;
  workerScriptPath(): string;
  betterSqliteModulePath(): string;
  betterSqliteNativeBinding?(): string | undefined;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
  showItemInFolder?(absPath: string): void;
  showSaveDialog?(opts: { defaultPath: string; ghostName: string }): Promise<{ canceled: boolean; filePath?: string }>;
  writeClipboardPng?(pngBytes: Buffer): Promise<void> | void;
  now?(): number;
  syncAgentReadonlyExtraDir?(
    ghostId: string,
    root: string | null,
  ): Promise<boolean | 'granted' | 'not-granted' | 'superseded' | void>;
  getStagingRoot?(ghostId: string): string;
  createStagingStore?(deps: LibraryStagingDeps): LibraryStagingStore;
  captureMutationOwner?(): unknown;
  beginMutation?(expected?: unknown): () => void;
}

const fail = (
  errorCode: string,
  message: string,
  reason?: GhostLibraryErrorReason,
  retryable?: boolean,
): GhostPipeLibraryResult => ({
  ok: false,
  errorCode,
  message,
  ...(reason !== undefined ? { reason } : {}),
  ...(retryable !== undefined ? { retryable } : {}),
});

const vaultFail = (r: LibraryFailure): GhostPipeLibraryResult => {
  const reason = r.reason ?? (r.errorCode === 'LIBRARY_UNAVAILABLE' ? 'LIBRARY_UNAVAILABLE' : undefined);
  return fail(r.errorCode, r.message, reason, r.retryable);
};

export function registerLibraryQuit(
  register: (name: string, dispose: () => Promise<void>, phase: 'async') => void,
  getSlot: () => GhostLibrarySlot | null,
): void {
  register('plugin-library', async () => { await getSlot()?.disposeForShutdown(); }, 'async');
}

export class GhostLibrarySlot {
  private readonly sessions = new Map<string, GhostLibrarySession>();
  private readonly sessionTeardowns = new Map<string, Promise<void>>();
  private closing = false;
  private readonly relocating = new Set<string>();
  private readonly relocationGenerations = new Map<string, number>();
  private readonly lastRevealAttemptAt = new Map<string, number>();
  private readonly lastSaveAsAttemptAt = new Map<string, number>();
  private readonly lastClipboardWriteAttemptAt = new Map<string, number>();
  private saveAsDialogInFlight = false;
  private extraDirGrant: { ghostId: string; root: string } | null = null;
  private extraDirOpenerGhostId: string | null = null;
  private readonly writeEpochByStream = new Map<string, {
    ghostId: string;
    libraryGeneration: number;
    libraryIdentity: string;
  }>();
  private readonly stagingStores = new Map<string, LibraryStagingStore>();
  private readonly pendingStrictDisposals = new Map<string, Set<(signal?: AbortSignal) => Promise<void>>>();
  private readonly stagingReleaseInflight = new Map<string, { count: number; drain: Promise<void> | null; resolveDrain: (() => void) | null }>();
  private readonly ghostExclusive = new Map<string, Promise<unknown>>();
  private inFlightRequests = 0;

  constructor(private readonly deps: GhostLibrarySlotDeps) {}

  maintenanceActiveCount(): number | null {
    if (this.pendingStrictDisposals.size > 0) return null;
    let count = this.inFlightRequests + this.writeEpochByStream.size + this.sessionTeardowns.size + this.relocating.size;
    for (const state of this.stagingReleaseInflight.values()) count += state.count;
    return count;
  }

  setRelocating(ghostId: string, on: boolean): void {
    if (on) {
      this.advanceRelocationGeneration(ghostId);
      this.relocating.add(ghostId);
    } else this.relocating.delete(ghostId);
  }

  private advanceRelocationGeneration(ghostId: string): void {
    this.relocationGenerations.set(ghostId, (this.relocationGenerations.get(ghostId) ?? 0) + 1);
  }

  private ghostRequestTarget(ghost: InstalledGhost | null): GhostLibraryPluginTarget | null {
    if (!ghost) return null;
    const installation = ghost.dir;
    const approval = ghostInstallApprovalToken(ghost.approval);
    return { installation, approval, key: JSON.stringify([
      ghost.manifest.id, installation, ghost.namespace ?? null, ghost.enabled !== false, approval,
    ]) };
  }

  private captureRequestTarget(
    ghostId: string,
    ownerScopeKey = this.deps.captureOwnerScope(),
    ghostTarget = this.ghostRequestTarget(this.deps.getGhost(ghostId)),
  ): GhostLibraryRequestTarget {
    const relocationGeneration = this.relocationGenerations.get(ghostId) ?? 0;
    this.relocationGenerations.set(ghostId, relocationGeneration);
    return { relocationGeneration, ownerScopeKey, ghostTarget };
  }

  private isRequestCurrent(ghostId: string, target: GhostLibraryRequestTarget, checkedGhostTarget?: GhostLibraryPluginTarget | null): boolean {
    if (this.closing) return false;
    return !this.relocating.has(ghostId)
      && target.relocationGeneration === this.relocationGenerations.get(ghostId)
      && target.ownerScopeKey === this.deps.captureOwnerScope()
      && target.ghostTarget !== null
      && target.ghostTarget.key === (checkedGhostTarget === undefined ? this.eligibleGhostTarget(ghostId) : checkedGhostTarget)?.key;
  }

  private eligibleGhostTarget(ghostId: string): GhostLibraryPluginTarget | null {
    const ghost = this.deps.getGhost(ghostId);
    return this.checkEligibility(ghost) ? this.ghostRequestTarget(ghost) : null;
  }

  private assertRequestCurrent(
    ghostId: string,
    target: GhostLibraryRequestTarget,
    session?: GhostLibrarySession,
    checkedGhostTarget?: GhostLibraryPluginTarget | null,
  ): void {
    if (this.pendingStrictDisposals.has(ghostId) || !this.isRequestCurrent(ghostId, target, checkedGhostTarget) ||
      (session && this.sessions.get(ghostId) !== session)) {
      throw new GhostLibraryRequestCancelled('Library 请求目标已变化,操作已取消');
    }
  }

  private beginStagingRelease(ghostId: string): () => void {
    let state = this.stagingReleaseInflight.get(ghostId);
    if (!state) {
      state = { count: 0, drain: null, resolveDrain: null };
      this.stagingReleaseInflight.set(ghostId, state);
    }
    if (state.count === 0) {
      state.drain = new Promise<void>((resolve) => {
        state.resolveDrain = resolve;
      });
    }
    state.count += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const live = this.stagingReleaseInflight.get(ghostId);
      if (!live) return;
      live.count -= 1;
      if (live.count === 0) {
        live.resolveDrain?.();
        live.resolveDrain = null;
        live.drain = null;
        this.stagingReleaseInflight.delete(ghostId);
      }
    };
  }

  private async waitForStagingReleases(ghostId: string): Promise<void> {
    for (;;) {
      const state = this.stagingReleaseInflight.get(ghostId);
      if (!state || state.count === 0 || !state.drain) return;
      await state.drain;
    }
  }

  private runGhostExclusive<T>(ghostId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.ghostExclusive.get(ghostId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.ghostExclusive.set(ghostId, next.then(() => undefined, () => undefined));
    return next;
  }

  private async confirmReleaseLibrary(
    ghostId: string,
    session: GhostLibrarySession,
    ack: Extract<LibraryStagingAck, { ok: true }>,
  ): Promise<LibraryStagingFailure | null> {
    const live = this.sessions.get(ghostId);
    if (
      this.deps.captureOwnerScope() !== session.ownerScopeKey
      || !live
      || live !== session
      || live.identity !== ack.libraryIdentity
      || live.generation !== ack.libraryGeneration
    ) {
      return { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library epoch 已变化,原件已保留' };
    }
    const hashed = await this.observeVaultOperation(session, () => session.vault.hashFile(ack.path));
    if (!hashed.ok || hashed.sha256 !== ack.sha256 || hashed.bytes !== ack.bytes) {
      return { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library 正本已变化,原件已保留' };
    }
    return null;
  }

  async invalidateGhost(ghostId: string): Promise<void> {
    this.setRelocating(ghostId, true);
    try {
      await this.disposeGhost(ghostId);
    } finally {
      this.setRelocating(ghostId, false);
    }
  }

  async handleLibraryRequest(ghostId: string, payload: unknown, window?: AuthorizedLibraryWindow): Promise<GhostPipeLibraryResult> {
    this.inFlightRequests += 1;
    try {
      return await this.dispatch(ghostId, payload, window);
    } catch (err) {
      if (err instanceof GhostLibraryRequestCancelled) {
        return fail('LIBRARY_UNAVAILABLE', err.message, 'CANCELLED');
      }
      this.deps.log?.warn('ghost library-request unexpected failure', {
        ghostId,
        error: err instanceof Error ? err.message : String(err),
      });
      return fail('INTERNAL', 'Library 操作失败(主机内部错误)');
    } finally {
      this.inFlightRequests -= 1;
    }
  }

  private async dispatch(ghostId: string, payload: unknown, window?: AuthorizedLibraryWindow): Promise<GhostPipeLibraryResult> {
    let ghostTarget = this.eligibleGhostTarget(ghostId);
    if (ghostTarget === null) {
      return fail('NOT_DECLARED', '插件未装入、已停用或未声明 "library" 能力', 'PERMISSION_DENIED');
    }
    const req = (payload ?? {}) as Record<string, unknown>;
    const op = req.op as string;
    if (!GHOST_LIBRARY_OPS.includes(op as never)) {
      return fail('PATH_INVALID', `op 必须是 ${GHOST_LIBRARY_OPS.join(' / ')}`, 'INVALID_REQUEST');
    }
    if (op === 'capabilities') {
      return {
        ok: true,
        op: 'capabilities',
        capabilities: {
          version: GHOST_LIBRARY_CAPABILITIES_V1.version,
          operations: [...GHOST_LIBRARY_CAPABILITIES_V1.operations],
          staging: { ...GHOST_LIBRARY_CAPABILITIES_V1.staging },
        },
      };
    }
    const preparing = this.deps.prepareRequest?.(ghostId);
    if (preparing) {
      await preparing;
      this.deps.assertAdmitted?.(ghostId);
      ghostTarget = this.eligibleGhostTarget(ghostId);
      if (ghostTarget === null) {
        return fail('NOT_DECLARED', '插件未装入、已停用或未声明 "library" 能力', 'PERMISSION_DENIED');
      }
    }
    if (isGhostLibraryStagingOp(op)) {
      if (op === 'staging.release') {
        if (this.relocating.has(ghostId)) {
          return fail('ACK_MISMATCH', 'Library 正在迁移到新位置,原件已保留');
        }
        return this.runGhostExclusive(ghostId, () => this.dispatchStaging(ghostId, op, req));
      }
      return this.dispatchStaging(ghostId, op, req);
    }
    const writeOps: ReadonlySet<string> = new Set([
      'write', 'writeBegin', 'writeChunk', 'writeCommit', 'writeAbort',
      'mkdir', 'delete', 'rename',
      'db.open', 'db.exec', 'db.batch', 'db.migrate', 'db.backup',
    ]);
    if (this.relocating.has(ghostId)) {
      if (writeOps.has(op)) {
        return fail('LIBRARY_READONLY', 'Library 正在迁移到新位置,写入已暂停;请稍后重试');
      }
    }

    const target = this.captureRequestTarget(ghostId, this.deps.captureOwnerScope(), ghostTarget);
    const runSessionOp = async (checkedGhostTarget?: GhostLibraryPluginTarget): Promise<GhostPipeLibraryResult> => {
      const session = await this.getOrCreateSession(ghostId, target.ownerScopeKey, target, checkedGhostTarget);
      this.assertRequestCurrent(ghostId, target, session);
      this.assertRequestCurrent(ghostId, session.requestTarget, session, target.ghostTarget);
      const result = await this.runOp(ghostId, session, op, req, target, window);
      this.assertRequestCurrent(ghostId, target, session);
      return result;
    };
    if (writeOps.has(op)) return this.runGhostExclusive(ghostId, () => runSessionOp());
    return runSessionOp(ghostTarget);
  }

  private async getOrCreateSession(
    ghostId: string,
    scopeKey: string | null,
    target = this.captureRequestTarget(ghostId, scopeKey),
    checkedGhostTarget?: GhostLibraryPluginTarget,
  ): Promise<GhostLibrarySession> {
    this.assertRequestCurrent(ghostId, target, undefined, checkedGhostTarget);
    let session = this.sessions.get(ghostId);
    const capturedScope = session;
    if (session && !this.isRequestCurrent(ghostId, session.requestTarget, target.ghostTarget)) {
      await this.teardownSession(ghostId, capturedScope);
      this.assertRequestCurrent(ghostId, target);
      session = this.sessions.get(ghostId);
      if (session === capturedScope) session = undefined;
    }
    const resolved = await this.deps.bindingStore.resolveLibraryRoot(ghostId);
    this.assertRequestCurrent(ghostId, target);
    const confirmed = await this.confirmLiveCustomRootDetailed(resolved, session?.verifiedCustomParent ?? undefined);
    const resolution = confirmed.resolution;
    this.assertRequestCurrent(ghostId, target);
    const pendingTeardown = this.sessionTeardowns.get(ghostId);
    if (pendingTeardown) {
      await pendingTeardown;
      this.assertRequestCurrent(ghostId, target);
    }
    session = this.sessions.get(ghostId);
    if (session && session.ownerScopeKey !== scopeKey) {
      const staleScope = session;
      await this.teardownSession(ghostId, staleScope);
      this.assertRequestCurrent(ghostId, target);
      session = this.sessions.get(ghostId);
      if (session === staleScope) session = undefined;
    }
    if (session && !this.sessionMatchesResolution(session, resolution)) {
      const staleRoot = session;
      await this.teardownSession(ghostId, staleRoot);
      this.assertRequestCurrent(ghostId, target);
      session = this.sessions.get(ghostId);
      if (session === staleRoot) session = undefined;
    }
    this.deps.assertAdmitted?.(ghostId);
    if (!session) {
      session = this.createSession(ghostId, resolution, scopeKey, target, confirmed.verifiedCustomParent);
      this.sessions.set(ghostId, session);
      if (session.drift === null) {
        const opened = await this.openSessionVault(session);
        this.assertRequestCurrent(ghostId, target, session);
        if (
          opened.ok
          && opened.state === 'unavailable'
          && (opened.reason === 'disk-missing' || opened.reason === 'binding-moved')
        ) {
          await this.latchCustomUnavailable(session, ghostId, opened.reason);
          this.assertRequestCurrent(ghostId, target, session);
        } else {
          if (opened.ok && opened.state === 'ready' && resolution.kind === 'custom' && resolution.root !== null) {
            await this.deps.bindingStore.markLibraryReady(ghostId).catch(() => {});
            this.assertRequestCurrent(ghostId, target, session);
          }
          if (session.vault.getMeta()?.orphaned) {
            await this.observeVaultOperation(session, vault => vault.clearOrphaned().catch(() => null));
            this.assertRequestCurrent(ghostId, target, session);
          }
        }
      } else if (this.extraDirGrant?.ghostId === ghostId) {
        await this.syncAgentReadonlyExtraDir(ghostId, null);
        this.assertRequestCurrent(ghostId, target, session);
      }
    }
    return session;
  }

  private checkEligibility(ghost: InstalledGhost | null): boolean {
    if (!ghost) return false;
    if (ghost.enabled === false) return false;
    if (ghost.approval && ghost.approval.state !== 'approved') return false;
    return ghost.manifest.library === true;
  }

  async resolvePanelFilePath(ghostId: string, relPath: string): Promise<string | null> {
    this.inFlightRequests += 1;
    try {
      if (!this.checkEligibility(this.deps.getGhost(ghostId))) return null;
      const preparing = this.deps.prepareRequest?.(ghostId);
      if (preparing) await preparing;
      if (!this.checkEligibility(this.deps.getGhost(ghostId))) return null;
      const session = await this.getOrCreateSession(ghostId, this.deps.captureOwnerScope());
      if (session.drift !== null) return null;
      if (this.deps.routedWindows && await this.probeSessionRoot(session)) return null;
      const resolved = await this.resolveSessionFile(session, relPath);
      this.assertRequestCurrent(ghostId, session.requestTarget, session);
      return resolved;
    } catch {
      return null;
    } finally {
      this.inFlightRequests -= 1;
    }
  }

  async importStream(ghostId: string, input: {
    path: string;
    source: AsyncIterable<Uint8Array>;
    totalBytes?: number;
    assertCurrent(): void;
    onProgress?(bytes: number, total?: number): void;
  }) {
    this.inFlightRequests += 1;
    try {
      if (!this.checkEligibility(this.deps.getGhost(ghostId))) {
        return { ok: false as const, errorCode: 'PERMISSION_DENIED', message: '插件未声明或未获准使用 Library' };
      }
      const target = this.captureRequestTarget(ghostId);
      const preparing = this.deps.prepareRequest?.(ghostId);
      if (preparing) await preparing;
      return await this.runGhostExclusive(ghostId, async () => {
        input.assertCurrent();
        const session = await this.getOrCreateSession(ghostId, target.ownerScopeKey, target);
        const assertCurrent = () => {
          input.assertCurrent();
          this.assertRequestCurrent(ghostId, target, session);
        };
        assertCurrent();
        if (this.deps.routedWindows) {
          const failure = await this.probeSessionRoot(session);
          assertCurrent();
          if (failure) return failure;
        }
        const result = await this.observeVaultOperation(session, () => session.vault.importStream({ ...input, assertCurrent }));
        assertCurrent();
        if (!result.ok) return result;
        return { ...result, ref: `library:${result.path}`,
          libraryGeneration: session.generation, libraryIdentity: session.identity };
      });
    } finally {
      this.inFlightRequests -= 1;
    }
  }

  private async confirmLiveCustomRoot(
    resolution: LibraryLocationResolution,
    expectedLive?: LiveDirectoryAuthorization,
  ): Promise<LibraryLocationResolution> {
    return (await this.confirmLiveCustomRootDetailed(resolution, expectedLive)).resolution;
  }

  private async confirmLiveCustomRootDetailed(
    resolution: LibraryLocationResolution,
    expectedLive?: LiveDirectoryAuthorization,
  ): Promise<{ resolution: LibraryLocationResolution; verifiedCustomParent: LiveDirectoryAuthorization | null }> {
    if (resolution.kind !== 'custom' || resolution.root === null) {
      return { resolution, verifiedCustomParent: null };
    }
    const parent = path.dirname(resolution.root);
    try {
      const st = await fs.promises.lstat(parent, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return {
          resolution: { kind: 'custom', root: null, drift: 'disk-missing', record: resolution.record },
          verifiedCustomParent: null,
        };
      }
      let real: string;
      try {
        real = await fs.promises.realpath(parent);
      } catch {
        return {
          resolution: { kind: 'custom', root: null, drift: 'disk-missing', record: resolution.record },
          verifiedCustomParent: null,
        };
      }
      if (real !== resolution.record.realPathAtGrant) {
        return {
          resolution: { kind: 'custom', root: null, drift: 'binding-moved', record: resolution.record },
          verifiedCustomParent: null,
        };
      }
      const live = await readLiveDirectoryAuthorization(real, st);
      if (!live) {
        return {
          resolution: { kind: 'custom', root: null, drift: 'binding-moved', record: resolution.record },
          verifiedCustomParent: null,
        };
      }
      if (
        expectedLive
        && (live.dev !== expectedLive.dev
          || live.ino !== expectedLive.ino
          || live.birthtimeNs !== expectedLive.birthtimeNs)
      ) {
        return {
          resolution: { kind: 'custom', root: null, drift: 'binding-moved', record: resolution.record },
          verifiedCustomParent: null,
        };
      }
      const identity = resolution.record.identity;
      if (identity && identity.ino !== 0 && !matchesPersistedLibraryDirectory(live, identity)) {
        return {
          resolution: { kind: 'custom', root: null, drift: 'binding-moved', record: resolution.record },
          verifiedCustomParent: null,
        };
      }
      return { resolution, verifiedCustomParent: live };
    } catch {
      return {
        resolution: { kind: 'custom', root: null, drift: 'disk-missing', record: resolution.record },
        verifiedCustomParent: null,
      };
    }
  }

  private async latchCustomUnavailable(
    session: GhostLibrarySession,
    ghostId: string,
    reason: 'disk-missing' | 'binding-moved',
  ): Promise<void> {
    session.drift = reason;
    if (this.extraDirOpenerGhostId === ghostId) this.extraDirOpenerGhostId = null;
    await this.syncAgentReadonlyExtraDir(ghostId, null);
  }

  private sessionMatchesResolution(
    session: GhostLibrarySession,
    resolution: LibraryLocationResolution,
  ): boolean {
    const drift = 'drift' in resolution && resolution.root === null ? resolution.drift : null;
    if (session.drift !== drift || session.locationKind !== resolution.kind) return false;
    const record = 'record' in resolution ? resolution.record : undefined;
    if (session.generation !== (record?.generation ?? 0)) return false;
    if (drift !== null) return true;
    const root = resolution.kind === 'custom' && resolution.root !== null
      ? resolution.root
      : this.deps.getDefaultRoot(session.ghostId);
    return session.vault.getRootDir() === root;
  }

  private createSession(
    ghostId: string,
    resolution: LibraryLocationResolution,
    scopeKey: string | null,
    requestTarget: GhostLibraryRequestTarget,
    verifiedCustomParent: LiveDirectoryAuthorization | null = null,
  ): GhostLibrarySession {
    const drift = 'drift' in resolution && resolution.root === null ? resolution.drift : null;
    const root = resolution.kind === 'custom' && resolution.root !== null
      ? resolution.root
      : this.deps.getDefaultRoot(ghostId);
    let createdSession: GhostLibrarySession | undefined;
    const vault = this.deps.createVault({
      rootDir: () => root,
      onStreamClosed: (streamId) => { this.writeEpochByStream.delete(streamId); },
      assertCurrent: () => {
        if (createdSession) {
          this.assertRequestCurrent(ghostId, createdSession.requestTarget, createdSession);
        } else {
          this.assertRequestCurrent(ghostId, requestTarget);
        }
      },
      ghostId,
      getDiskFreeBytes: this.deps.getDiskFreeBytes,
      locationKind: resolution.kind,
      customParentGrant: resolution.kind === 'custom' && resolution.root !== null
        ? { realPathAtGrant: resolution.record.realPathAtGrant, identity: resolution.record.identity }
        : undefined,
      allowCustomInit: resolution.kind === 'custom' && resolution.root !== null
        ? resolution.record.libraryReady === false
        : undefined,
      log: this.deps.log,
    });
    const sql = this.deps.createSqlService({
      workerScriptPath: this.deps.workerScriptPath,
      betterSqliteModulePath: this.deps.betterSqliteModulePath,
      betterSqliteNativeBinding: this.deps.betterSqliteNativeBinding,
      log: this.deps.log,
    });
    const record = 'record' in resolution ? resolution.record : undefined;
    const generation = record?.generation ?? 0;
    const identity = mintLibraryEpochIdentity({
      ghostId,
      ownerScopeKey: scopeKey,
      generation,
      rootDir: root,
      grantedAt: record?.grantedAt ?? 0,
    });
    createdSession = {
      ghostId,
      requestTarget,
      vault,
      sql,
      ownerScopeKey: scopeKey,
      locationKind: resolution.kind,
      drift,
      generation,
      identity,
      readonlyEpoch: { id: randomUUID(), state: 'active' },
      verifiedCustomParent,
    };
    return createdSession;
  }

  private isExtraDirGrantedFor(ghostId: string, root: string | null): boolean {
    if (root === null || this.extraDirGrant === null) return false;
    return this.extraDirGrant.ghostId === ghostId && this.extraDirGrant.root === root;
  }

  private handshakeFields(
    session: GhostLibrarySession,
    state: 'ready' | 'readonly' | 'unavailable',
  ): { authorizedReadonly: boolean; libraryGeneration: number; libraryIdentity: string } {
    return {
      authorizedReadonly:
        this.isExtraDirGrantedFor(session.ghostId, session.vault.getRootDir())
        && session.drift === null
        && (state === 'ready' || state === 'readonly'),
      ...this.epochFields(session),
    };
  }

  private libraryWindowTarget(session: GhostLibrarySession): LibraryWindowTarget | null {
    const target = session.requestTarget.ghostTarget;
    return target ? { pluginId: session.ghostId, owner: session.ownerScopeKey,
      installation: target.installation, approval: target.approval, ...this.epochFields(session) } : null;
  }

  private invalidateRoutedReadonly(session: GhostLibrarySession, closing = false): void {
    const { id, state } = session.readonlyEpoch;
    session.readonlyEpoch = { id, state: closing || state === 'closing' ? 'closing' : 'invalidated' };
    this.deps.invalidateLibraryReadonly?.(id);
  }

  private observeLibraryAvailability<Result extends LibraryAvailabilityObservation>(
    session: GhostLibrarySession, observedId: string, result: Result,
  ): Result {
    if (result && this.sessions.get(session.ghostId) === session && session.readonlyEpoch.id === observedId &&
        (result.ok ? result.state === 'unavailable' : result.errorCode === 'LIBRARY_UNAVAILABLE')) {
      if (!result.ok && result.rootUnavailable) session.vault.invalidateRootAvailability();
      this.invalidateRoutedReadonly(session);
    }
    return result;
  }

  private async observeVaultOperation<Result extends LibraryAvailabilityObservation>(
    session: GhostLibrarySession, run: (vault: LibraryVault) => Promise<Result>,
  ): Promise<Result> {
    const { id } = session.readonlyEpoch;
    return this.observeLibraryAvailability(session, id, await run(session.vault));
  }

  private openSessionVault(session: GhostLibrarySession) {
    return this.observeVaultOperation(session, () => session.vault.open());
  }

  private probeSessionRoot(session: GhostLibrarySession, requireOpenedIdentity = false) {
    return this.observeVaultOperation(session, vault => vault.probeRoot(requireOpenedIdentity));
  }

  private resolveSessionFile(session: GhostLibrarySession, relative: string) {
    const { id } = session.readonlyEpoch;
    return session.vault.resolveExistingFile(relative, failure => this.observeLibraryAvailability(session, id, failure));
  }

  private vaultFailure(session: GhostLibrarySession, observedId: string, failure: LibraryFailure) {
    return vaultFail(this.observeLibraryAvailability(session, observedId, failure));
  }

  private async grantRoutedReadonly(session: GhostLibrarySession, captured: LibraryReadonlyEpoch,
    window: AuthorizedLibraryWindow | undefined, state: string, mayReopen: boolean, assertCurrent: () => void) {
    if (state === 'unavailable' || session.readonlyEpoch !== captured || captured.state === 'closing' ||
        (captured.state === 'invalidated' && !mayReopen)) return false;
    const failure = await this.probeSessionRoot(session, true);
    if (failure) return failure;
    assertCurrent();
    if (session.readonlyEpoch !== captured) return false;
    const epoch = captured.state === 'active' ? captured : { id: randomUUID(), state: 'active' as const };
    session.readonlyEpoch = epoch;
    if (!window || !this.deps.invalidateLibraryReadonly) return false;
    const granted = await window.readonly(session.vault.getRootDir(), epoch.id);
    assertCurrent();
    if (!granted || session.readonlyEpoch !== epoch) return false;
    const afterGrant = await this.probeSessionRoot(session, true);
    assertCurrent();
    return afterGrant ?? (session.readonlyEpoch === epoch);
  }

  private handshakeState(session: GhostLibrarySession, state: 'ready' | 'readonly' | 'unavailable') {
    return this.deps.routedWindows && session.readonlyEpoch.state !== 'active' ? 'unavailable' : state;
  }

  private epochFields(
    session: GhostLibrarySession,
  ): { libraryGeneration: number; libraryIdentity: string } {
    return {
      libraryGeneration: session.generation,
      libraryIdentity: session.identity,
    };
  }

  private rememberExtraDirGrant(ghostId: string, root: string): void {
    this.extraDirGrant = { ghostId, root };
  }

  private clearExtraDirGrant(ghostId?: string): void {
    if (ghostId === undefined || this.extraDirGrant?.ghostId === ghostId) {
      this.extraDirGrant = null;
    }
  }

  private async syncAgentReadonlyExtraDir(
    ghostId: string, root: string | null, expectedGrant?: { ghostId: string; root: string },
  ): Promise<void> {
    if (!this.deps.syncAgentReadonlyExtraDir) {
      if (root === null) this.clearExtraDirGrant(ghostId);
      else this.rememberExtraDirGrant(ghostId, root);
      return;
    }
    try {
      const granted = await this.deps.syncAgentReadonlyExtraDir(ghostId, root);
      if (root === null) {
        if (expectedGrant && this.extraDirGrant !== expectedGrant) return;
        if (granted === 'superseded') {
          if (expectedGrant) throw new Error('Library extra-dir revocation was superseded');
          return;
        }
        this.clearExtraDirGrant(ghostId);
        return;
      }
      if (granted === true || granted === 'granted') {
        this.rememberExtraDirGrant(ghostId, root);
        return;
      }
      if (granted === 'superseded') {
        this.deps.log?.warn('library extraDirs sync superseded', { ghostId });
        return;
      }
      if (granted === false || granted === 'not-granted') {
        this.clearExtraDirGrant(ghostId);
        return;
      }
      this.rememberExtraDirGrant(ghostId, root);
    } catch (error) {
      if (expectedGrant) throw error;
      this.clearExtraDirGrant(ghostId);
      this.deps.log?.warn('library extraDirs sync failed', {
        ghostId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private stagingStoreKey(ownerScopeKey: string, ghostId: string): string {
    return `${ownerScopeKey}\0${ghostId}`;
  }

  private getOrCreateStagingStore(ghostId: string, ownerScopeKey: string): LibraryStagingStore {
    this.deps.assertAdmitted?.(ghostId);
    if (this.pendingStrictDisposals.has(ghostId)) throw new GhostLibraryRequestCancelled('Library 严格关闭尚未完成');
    const key = this.stagingStoreKey(ownerScopeKey, ghostId);
    const existing = this.stagingStores.get(key);
    if (existing) return existing;
    const rootDir = this.deps.getStagingRoot
      ? this.deps.getStagingRoot(ghostId)
      : path.join(this.deps.getDefaultRoot(ghostId), '..', '..', 'library-staging', ghostId);
    const create = this.deps.createStagingStore ?? ((deps: LibraryStagingDeps) => new LibraryStagingStore(deps));
    const store = create({
      rootDir,
      ownerScopeKey,
      ghostId,
      captureOwnerScope: () => this.deps.captureOwnerScope(),
      createVault: (vaultDeps) => this.deps.createVault(vaultDeps),
      getDiskFreeBytes: this.deps.getDiskFreeBytes,
      log: this.deps.log,
    });
    this.stagingStores.set(key, store);
    return store;
  }

  private stagingFail(r: LibraryStagingFailure): GhostPipeLibraryResult {
    const reason = r.reason ?? (r.errorCode === 'LIBRARY_UNAVAILABLE' ? 'LIBRARY_UNAVAILABLE' : undefined);
    return fail(r.errorCode, r.message, reason, r.retryable);
  }

  private async verifyLibraryAck(
    ghostId: string,
    req: Record<string, unknown>,
  ): Promise<LibraryStagingAck | LibraryStagingFailure> {
    const pathRel = typeof req.path === 'string' ? req.path : '';
    const sha256 = typeof req.sha256 === 'string' ? req.sha256 : '';
    const bytes = typeof req.bytes === 'number' ? req.bytes : NaN;
    const libraryIdentity = typeof req.libraryIdentity === 'string' ? req.libraryIdentity : '';
    const libraryGeneration = typeof req.libraryGeneration === 'number' ? req.libraryGeneration : NaN;
    if (!isLibraryBlobRelPath(pathRel) || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(bytes) || bytes < 0) {
      return { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library ACK 字段非法,原件已保留' };
    }
    const ext = pathRel.split('.').pop() ?? '';
    if (libraryBlobRelPath(sha256, ext) !== pathRel) {
      return { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library ACK 不是 content-addressed 正本路径,原件已保留' };
    }
    if (!/^[0-9a-f]{64}$/.test(libraryIdentity) || !Number.isInteger(libraryGeneration) || libraryGeneration < 0) {
      return { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library epoch 非法,原件已保留' };
    }
    const scopeKey = this.deps.captureOwnerScope();
    if (scopeKey === null) {
      return { ok: false, errorCode: 'OWNER_CHANGED', message: '当前没有有效账号,staging 已拒绝' };
    }
    const session = await this.getOrCreateSession(ghostId, scopeKey);
    if (session.drift !== null) {
      return { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: `Library 不可用(${session.drift})` };
    }
    if (session.identity !== libraryIdentity || session.generation !== libraryGeneration) {
      return { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library epoch 与当前库不一致,原件已保留' };
    }
    if (this.deps.routedWindows) {
      const failure = await this.probeSessionRoot(session);
      if (failure) return { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: failure.message };
    }
    const opened = await this.openSessionVault(session);
    if (this.deps.captureOwnerScope() !== scopeKey) {
      return { ok: false, errorCode: 'OWNER_CHANGED', message: '账号已切换,staging 操作已取消' };
    }
    if (!opened.ok) return { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: opened.message };
    if (opened.state === 'unavailable') {
      return { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: `Library 不可用(${opened.reason ?? 'io'})` };
    }
    const hashed = await this.observeVaultOperation(session, () => session.vault.hashFile(pathRel));
    if (this.deps.captureOwnerScope() !== scopeKey) {
      return { ok: false, errorCode: 'OWNER_CHANGED', message: '账号已切换,staging 操作已取消' };
    }
    if (!hashed.ok) {
      return hashed.errorCode === 'LIBRARY_UNAVAILABLE'
        ? { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: hashed.message }
        : { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library ACK 目标不存在或无法核验,原件已保留' };
    }
    if (hashed.sha256 !== sha256 || hashed.bytes !== bytes) {
      return { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library ACK 与 staging 原件不一致,原件已保留' };
    }
    const live = this.sessions.get(ghostId);
    if (
      this.relocating.has(ghostId)
      || this.deps.captureOwnerScope() !== scopeKey
      || !live
      || live !== session
      || live.identity !== libraryIdentity
      || live.generation !== libraryGeneration
    ) {
      return { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library epoch 已变化,原件已保留' };
    }
    return { ok: true, path: pathRel, sha256, bytes, libraryIdentity, libraryGeneration };
  }

  private async dispatchStaging(
    ghostId: string,
    op: string,
    req: Record<string, unknown>,
  ): Promise<GhostPipeLibraryResult> {
    const ownerScopeKey = this.deps.captureOwnerScope();
    if (ownerScopeKey === null) {
      return fail('OWNER_CHANGED', '当前没有有效账号,staging 已拒绝');
    }
    let expectedOwner: unknown;
    try {
      expectedOwner = this.deps.captureMutationOwner?.();
    } catch (err) {
      return fail('OWNER_CHANGED', err instanceof Error ? err.message : '账号切换中,staging 已拒绝');
    }
    let releaseLease: (() => void) | undefined;
    if (this.deps.beginMutation) {
      try {
        releaseLease = this.deps.beginMutation(expectedOwner);
      } catch (err) {
        return fail('OWNER_CHANGED', err instanceof Error ? err.message : '账号已切换,staging 已拒绝');
      }
    }
    try {
    const store = this.getOrCreateStagingStore(ghostId, ownerScopeKey);
    switch (op) {
      case 'staging.begin': {
        const r = await store.begin({
          ghostId,
          taskId: req.taskId,
          sourceRevision: req.sourceRevision,
          totalBytes: req.totalBytes,
          sha256: req.sha256,
          mime: req.mime,
          recovery: req.recovery,
        });
        if (!r.ok) return this.stagingFail(r);
        return { ok: true, op: 'staging.begin', stagingId: r.stagingId };
      }
      case 'staging.chunk': {
        const r = await store.chunk({
          ghostId,
          stagingId: req.stagingId,
          seq: req.seq,
          content: req.content,
          encoding: req.encoding,
        });
        if (!r.ok) return this.stagingFail(r);
        return { ok: true, op: 'staging.chunk', accepted: r.accepted };
      }
      case 'staging.commit': {
        const r = await store.commit({ ghostId, stagingId: req.stagingId });
        if (!r.ok) return this.stagingFail(r);
        return {
          ok: true, op: 'staging.commit',
          stagingId: r.stagingId, taskId: r.taskId, sourceRevision: r.sourceRevision,
          sha256: r.sha256, bytes: r.bytes, mime: r.mime, durable: true,
        };
      }
      case 'staging.list': {
        const r = await store.list({ ghostId, cursor: req.cursor, limit: req.limit });
        if (!r.ok) return this.stagingFail(r);
        return { ok: true, op: 'staging.list', items: r.items, hasMore: r.hasMore, nextCursor: r.nextCursor };
      }
      case 'staging.read': {
        const r = await store.read({
          ghostId,
          stagingId: req.stagingId,
          offset: req.offset,
          length: req.length,
        });
        if (!r.ok) return this.stagingFail(r);
        return {
          ok: true, op: 'staging.read',
          stagingId: r.stagingId, content: r.content, encoding: r.encoding,
          bytes: r.bytes, sha256: r.sha256,
        };
      }
      case 'staging.abort': {
        const r = await store.abort({ ghostId, stagingId: req.stagingId });
        if (!r.ok) return this.stagingFail(r);
        return { ok: true, op: 'staging.abort', aborted: r.aborted };
      }
      case 'staging.release': {
        if (this.relocating.has(ghostId)) {
          return fail('ACK_MISMATCH', 'Library 正在迁移到新位置,原件已保留');
        }
        const releaseDone = this.beginStagingRelease(ghostId);
        try {
          const ack = await this.verifyLibraryAck(ghostId, req);
          if (this.relocating.has(ghostId)) {
            return fail('ACK_MISMATCH', 'Library 正在迁移到新位置,原件已保留');
          }
          const session = ack.ok === true ? this.sessions.get(ghostId) : undefined;
          const r = await store.release({
            ghostId,
            stagingId: req.stagingId,
            ack,
            confirmLibrary: ack.ok !== true
              ? undefined
              : () => (session
                ? this.confirmReleaseLibrary(ghostId, session, ack)
                : { ok: false, errorCode: 'ACK_MISMATCH', message: 'Library epoch 已变化,原件已保留' }),
          });
          if (!r.ok) return this.stagingFail(r);
          return { ok: true, op: 'staging.release', stagingId: r.stagingId, released: r.released };
        } finally {
          releaseDone();
        }
      }
      default:
        return fail('PATH_INVALID', `op 必须是 ${GHOST_LIBRARY_OPS.join(' / ')}`, 'INVALID_REQUEST');
    }
    } finally {
      releaseLease?.();
    }
  }

  private async teardownSession(ghostId: string, expected?: GhostLibrarySession): Promise<void> {
    const pending = this.sessionTeardowns.get(ghostId);
    if (pending) return pending;
    const session = this.sessions.get(ghostId);
    if (!session) return;
    if (expected && session !== expected) return;
    if (this.deps.assertAdmitted) {
      const work = this.closeSessionStrict(ghostId, session);
      this.sessionTeardowns.set(ghostId, work);
      try { await work; } finally { this.sessionTeardowns.delete(ghostId); }
      return;
    }
    this.sessions.delete(ghostId);
    for (const [streamId, epoch] of this.writeEpochByStream) {
      if (epoch.ghostId === ghostId) this.writeEpochByStream.delete(streamId);
    }
    const teardown = (async () => {
      this.invalidateRoutedReadonly(session, true);
      const sqlClosed = await session.sql.dispose().then(() => true, () => false);
      await session.vault.invalidate(sqlClosed).catch(() => {});
      if (this.extraDirGrant?.ghostId === ghostId) {
        await this.syncAgentReadonlyExtraDir(ghostId, null);
      }
      if (this.extraDirOpenerGhostId === ghostId) this.extraDirOpenerGhostId = null;
    })();
    this.sessionTeardowns.set(ghostId, teardown);
    try {
      await teardown;
    } finally {
      this.sessionTeardowns.delete(ghostId);
    }
  }

  private async disposeStrictly(id: string, dispose: (signal?: AbortSignal) => Promise<void>, signal?: AbortSignal) {
    try {
      await dispose(signal);
    } catch (error) {
      const retries = this.pendingStrictDisposals.get(id) ?? new Set();
      retries.add(dispose);
      this.pendingStrictDisposals.set(id,retries);
      throw error;
    }
  }

  private async retryStrictDisposals(id: string, signal?: AbortSignal) {
    const pending = this.pendingStrictDisposals.get(id);
    if (!pending?.size) return;
    for (const retry of pending) {
      await retry(signal);
      pending.delete(retry);
    }
    this.pendingStrictDisposals.delete(id);
  }

  private async closeSessionStrict(id: string, session: GhostLibrarySession, signal?: AbortSignal, assertCurrent?: () => void) {
    const assertSession = () => {
      assertCurrent?.();
      if (this.sessions.get(id) !== session) throw new Error('Library session changed during close');
    };
    assertSession();
    this.invalidateRoutedReadonly(session, true);
    try {
      await this.disposeStrictly(id,async closeSignal => {
        await session.sql.disposeStrict(closeSignal);
        await session.vault.invalidateStrict();
      },signal);
      assertSession();
      if (this.extraDirGrant?.ghostId === id) {
        await this.syncAgentReadonlyExtraDir(id, null, this.extraDirGrant);
        assertSession();
      }
    } finally {
      if (this.sessions.get(id) === session) {
        if (this.extraDirOpenerGhostId === id) this.extraDirOpenerGhostId = null;
        for (const [stream, epoch] of this.writeEpochByStream) {
          if (epoch.ghostId === id) this.writeEpochByStream.delete(stream);
        }
        this.sessions.delete(id);
      }
    }
  }

  async closeForMaintenance(id: string, signal?: AbortSignal, assertHeld?: () => void) {
    const generation = this.relocationGenerations.get(id) ?? 0;
    const assertCurrent = () => {
      assertHeld?.();
      if ((this.relocationGenerations.get(id) ?? 0) !== generation) throw new Error('Library generation changed during close');
    };
    const stores = [...this.stagingStores].filter(([key]) => key.split('\0')[1] === id);
    await this.sessionTeardowns.get(id);
    assertCurrent();
    await this.retryStrictDisposals(id,signal);
    assertCurrent();
    const session = this.sessions.get(id);
    if (session) await this.closeSessionStrict(id, session, signal, assertCurrent);
    if (this.extraDirGrant?.ghostId === id) {
      await this.syncAgentReadonlyExtraDir(id, null, this.extraDirGrant);
      assertCurrent();
    }
    for (const [key, store] of stores) {
      assertCurrent();
      try {
        await this.disposeStrictly(id,() => store.disposeStrict(),signal);
        assertCurrent();
      } finally {
        if (this.stagingStores.get(key) === store) this.stagingStores.delete(key);
      }
    }
    assertCurrent();
    this.advanceRelocationGeneration(id);
  }

  async disposeGhost(ghostId: string): Promise<void> {
    this.advanceRelocationGeneration(ghostId);
    await this.waitForStagingReleases(ghostId);
    await this.teardownSession(ghostId);
    await this.disposeStagingStores(ghostId);
  }

  async disposeAll(): Promise<void> {
    const ids = new Set([...this.sessions.keys(), ...this.sessionTeardowns.keys(), ...this.stagingReleaseInflight.keys(), ...this.relocationGenerations.keys()]);
    for (const key of this.stagingStores.keys()) {
      const ghostId = key.split('\0')[1];
      if (ghostId) ids.add(ghostId);
    }
    for (const id of ids) this.setRelocating(id, true);
    try {
      for (const id of ids) await this.disposeGhost(id);
      await this.disposeStagingStores();
    } finally {
      for (const id of ids) this.setRelocating(id, false);
    }
  }

  async disposeForShutdown(): Promise<void> {
    this.closing = true;
    await this.disposeAll();
  }

  getLiveUsageSnapshot(ghostId: string, root: string): { usedBytes: number; fileCount: number } | null {
    const session = this.sessions.get(ghostId);
    if (!session || session.drift !== null || session.vault.getRootDir() !== root
      || !this.isRequestCurrent(ghostId, session.requestTarget)) return null;
    return session.vault.getLiveUsageSnapshot();
  }

  async readOverviewSnapshot(ghostId: string, root: string): Promise<LibraryOverviewSnapshot | null> {
    const session = this.sessions.get(ghostId);
    if (
      !session
      || session.drift !== null
      || session.vault.getRootDir() !== root
      || !this.isRequestCurrent(ghostId, session.requestTarget)
    ) {
      return null;
    }
    if (await this.probeSessionRoot(session)) return null;
    const { id } = session.readonlyEpoch;
    const snapshot = await session.vault.readOverviewSnapshot();
    if (this.sessions.get(ghostId) !== session || !this.isRequestCurrent(ghostId, session.requestTarget)) {
      return null;
    }
    if (snapshot) this.observeLibraryAvailability(session, id, { ok: true, state: snapshot.state });
    return snapshot && { ...snapshot, state: this.handshakeState(session, snapshot.state) };
  }

  private async disposeStagingStores(ghostId?: string): Promise<void> {
    const entries = [...this.stagingStores.entries()].filter(([key]) => {
      if (!ghostId) return true;
      return key.split('\0')[1] === ghostId;
    });
    for (const [key, store] of entries) {
      this.stagingStores.delete(key);
      await store.dispose().catch(() => {});
    }
  }

  private rejectIfSessionStale(
    ghostId: string,
    session: GhostLibrarySession,
    cancelledMessage: string,
  ): GhostPipeLibraryResult | null {
    if (!this.checkEligibility(this.deps.getGhost(ghostId))) {
      return fail('NOT_DECLARED', '插件未装入、已停用或未声明 "library" 能力', 'PERMISSION_DENIED');
    }
    if (!this.isRequestCurrent(ghostId, session.requestTarget)) {
      return fail('LIBRARY_UNAVAILABLE', cancelledMessage, 'CANCELLED');
    }
    const live = this.sessions.get(ghostId);
    if (!live || live !== session) {
      return fail('LIBRARY_UNAVAILABLE', cancelledMessage, 'CANCELLED');
    }
    return null;
  }

  private async resolveDbPath(
    session: GhostLibrarySession,
    dbPath: unknown,
    assertCurrent?: () => void,
    readonly = false,
  ): Promise<{ abs: string } | GhostPipeLibraryResult> {
    const reason = validateLibraryRelPath(dbPath);
    if (reason) return fail('PATH_INVALID', `dbPath 非法:${reason}`, 'INVALID_REQUEST');
    const { id } = session.readonlyEpoch;
    const abs = await session.vault.resolveDbTarget(dbPath as string, failure => this.observeLibraryAvailability(session, id, failure));
    if (abs === null) return fail('PATH_INVALID', 'dbPath 越界或目标不可用作数据库', 'INVALID_REQUEST');
    if (!readonly) {
      const gate = await session.vault.prepareExternalMutation(abs, assertCurrent, dbPath as string);
      if (gate) return this.vaultFailure(session, id, gate);
    }
    return { abs };
  }

  private async dbDiskGate(session: GhostLibrarySession): Promise<GhostPipeLibraryResult | null> {
    if (!this.deps.getDiskFreeBytes) return null;
    let free: number | null = null;
    try {
      free = await this.deps.getDiskFreeBytes(session.vault.getRootDir());
    } catch {
      return null;
    }
    if (free !== null && free < DEFAULT_LIBRARY_LIMITS.diskReserveBytes) {
      return fail('DISK_FULL', '磁盘剩余空间低于保留水位,数据库写入已暂停;请清理磁盘或迁移 Library');
    }
    return null;
  }

  private dbResultToPipe(op: string, r: LibraryDbResult<Record<string, unknown>>): GhostPipeLibraryResult {
    if (!r.ok) return { ok: false, errorCode: r.code, message: r.message };
    const rest: Record<string, unknown> = { ...r };
    delete rest.ok;
    if (op === 'db.check') {
      return { ok: true, op: 'db.check', healthy: rest.ok_check === true, detail: String(rest.detail ?? '') };
    }
    return { ok: true, op, ...rest } as GhostPipeLibraryResult;
  }

  private async runOp(
    ghostId: string,
    session: GhostLibrarySession,
    op: string,
    req: Record<string, unknown>,
    requestTarget: GhostLibraryRequestTarget = session.requestTarget,
    window?: AuthorizedLibraryWindow,
  ): Promise<GhostPipeLibraryResult> {
    if (window) {
      this.assertRequestCurrent(ghostId, session.requestTarget, session);
      const target = this.libraryWindowTarget(session);
      if (!target) throw new GhostLibraryRequestCancelled('Library 插件已变化');
      window.assertTarget(target);
    }
    if (session.drift !== null && op !== 'open' && op !== 'status') {
      return fail(
        'LIBRARY_UNAVAILABLE',
        `Library 不可用(${session.drift});请在 Cindy 设置中重新确认存储位置`,
        'LIBRARY_UNAVAILABLE',
      );
    }
    if (session.drift !== null) {
      const drifted = {
        ok: true as const, op: op as 'open' | 'status', state: 'unavailable' as const,
        reason: session.drift, usedBytes: 0, fileCount: 0, location: 'custom' as const,
      };
      return { ...drifted, ...this.handshakeFields(session, 'unavailable') } as GhostPipeLibraryResult;
    }
    const vault = session.vault;
    const readonlyEpoch = session.readonlyEpoch;
    const assertCurrent = () => {
      this.assertRequestCurrent(ghostId, requestTarget, session);
      this.assertRequestCurrent(ghostId, session.requestTarget, session);
    };
    if (this.deps.routedWindows && op !== 'status' && op !== 'clipboardWrite') {
      const failure = await this.probeSessionRoot(session);
      assertCurrent();
      if (failure) return vaultFail(failure);
    }
    switch (op) {
      case 'open': {
        const r = await this.openSessionVault(session);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!r.ok) return vaultFail(r);
        if (r.state === 'unavailable' && (r.reason === 'disk-missing' || r.reason === 'binding-moved')) {
          await this.latchCustomUnavailable(session, ghostId, r.reason);
          const drifted = {
            ok: true as const, op: 'open' as const, state: 'unavailable' as const,
            reason: r.reason, usedBytes: 0, fileCount: 0, location: session.locationKind,
          };
          return { ...drifted, ...this.handshakeFields(session, 'unavailable') } as GhostPipeLibraryResult;
        }
        if (session.locationKind === 'custom') {
          const live = await this.confirmLiveCustomRoot(
            await this.deps.bindingStore.resolveLibraryRoot(ghostId),
            session.verifiedCustomParent ?? undefined,
          );
          this.assertRequestCurrent(ghostId, session.requestTarget, session);
          if (live.kind !== 'custom' || live.root === null) {
            const reason = live.kind === 'custom' && live.root === null && live.drift === 'binding-moved'
              ? 'binding-moved'
              : 'disk-missing';
            if (r.state !== 'unavailable') this.observeLibraryAvailability(session, readonlyEpoch.id, { ok: true, state: 'unavailable' });
            await this.latchCustomUnavailable(session, ghostId, reason);
            const drifted = {
              ok: true as const, op: 'open' as const, state: 'unavailable' as const,
              reason, usedBytes: 0, fileCount: 0, location: session.locationKind,
            };
            return { ...drifted, ...this.handshakeFields(session, 'unavailable') } as GhostPipeLibraryResult;
          }
        }
        this.extraDirOpenerGhostId = ghostId;
        let authorizedReadonly: boolean | undefined;
        if (this.deps.routedWindows) {
          const grant = await this.grantRoutedReadonly(session, readonlyEpoch, window, r.state, true, assertCurrent);
          if (typeof grant !== 'boolean') return vaultFail(grant);
          authorizedReadonly = grant;
        } else await this.syncAgentReadonlyExtraDir(ghostId, vault.getRootDir());
        const state = this.handshakeState(session, r.state);
        const body = {
          ok: true as const, op: 'open' as const, state, reason: r.reason ?? (state === 'unavailable' ? 'io' : undefined),
          usedBytes: r.usedBytes, fileCount: r.fileCount, location: session.locationKind,
        };
        return { ...body, ...this.handshakeFields(session, state),
          ...(authorizedReadonly === undefined ? {} : { authorizedReadonly }) } as GhostPipeLibraryResult;
      }
      case 'status': {
        const r = await this.observeVaultOperation(session, () => vault.status());
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!r.ok) return vaultFail(r);
        let authorizedReadonly: boolean | undefined = this.deps.routedWindows ? false : undefined;
        if (this.extraDirOpenerGhostId === ghostId) {
          if (this.deps.routedWindows) {
            const grant = await this.grantRoutedReadonly(session, readonlyEpoch, window, r.state, false, assertCurrent);
            if (typeof grant !== 'boolean') return vaultFail(grant);
            authorizedReadonly = grant;
          } else await this.syncAgentReadonlyExtraDir(ghostId, vault.getRootDir());
        }
        const state = this.handshakeState(session, r.state);
        const body = {
          ok: true as const, op: 'status' as const, state, reason: r.reason ?? (state === 'unavailable' ? 'io' : undefined),
          usedBytes: r.usedBytes, fileCount: r.fileCount,
          diskFreeBytes: r.diskFreeBytes, softLimitBytes: r.softLimitBytes,
          softLimitExceeded: r.softLimitExceeded, location: r.location,
        };
        return { ...body, ...this.handshakeFields(session, state),
          ...(authorizedReadonly === undefined ? {} : { authorizedReadonly }) } as GhostPipeLibraryResult;
      }
      case 'read': {
        const r = await vault.read({ path: req.path, encoding: req.encoding, offset: req.offset, length: req.length });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'read', path: r.path, content: r.content, encoding: r.encoding, bytes: r.bytes, sha256: r.sha256 };
      }
      case 'write': {
        const epoch = this.epochFields(session);
        const r = await vault.write({
          path: req.path,
          content: req.content,
          encoding: req.encoding,
          ifNotExists: req.ifNotExists,
          assertCurrent,
        });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'write', path: r.path, bytes: r.bytes, sha256: r.sha256, ...epoch };
      }
      case 'writeBegin': {
        const epoch = this.epochFields(session);
        const r = await vault.writeBegin({ path: req.path, totalBytes: req.totalBytes, sha256: req.sha256 });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        this.writeEpochByStream.set(r.streamId, { ghostId, ...epoch });
        return { ok: true, op: 'writeBegin', streamId: r.streamId };
      }
      case 'writeChunk': {
        const r = await vault.writeChunk({ streamId: req.streamId, seq: req.seq, content: req.content, encoding: req.encoding });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'writeChunk', accepted: r.accepted };
      }
      case 'writeCommit': {
        const streamId = typeof req.streamId === 'string' ? req.streamId : '';
        const captured = this.writeEpochByStream.get(streamId);
        if (!captured || captured.ghostId !== ghostId) {
          return fail('STREAM_INVALID', 'streamId 无效或已结束');
        }
        const epoch = {
          libraryGeneration: captured.libraryGeneration,
          libraryIdentity: captured.libraryIdentity,
        };
        const r = await vault.writeCommit({ streamId: req.streamId, assertCurrent });
        if (r.ok || r.retryable !== true) this.writeEpochByStream.delete(streamId);
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'writeCommit', path: r.path, bytes: r.bytes, sha256: r.sha256, ...epoch };
      }
      case 'writeAbort': {
        if (typeof req.streamId === 'string') this.writeEpochByStream.delete(req.streamId);
        const r = await vault.writeAbort({ streamId: req.streamId });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'writeAbort', aborted: r.aborted };
      }
      case 'list': {
        const r = await vault.list({ path: req.path, recursive: req.recursive, cursor: req.cursor, limit: req.limit });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'list', entries: r.entries, hasMore: r.hasMore, nextCursor: r.nextCursor };
      }
      case 'stat': {
        const r = await vault.stat({ path: req.path });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'stat', path: r.path, kind: r.kind, bytes: r.bytes, mtime: r.mtime };
      }
      case 'mkdir': {
        const r = await vault.mkdir({ path: req.path, assertCurrent });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'mkdir', path: r.path, existed: r.existed };
      }
      case 'delete': {
        const r = await vault.delete({ path: req.path, recursive: req.recursiveDelete, assertCurrent });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'delete', path: r.path, existed: r.existed };
      }
      case 'rename': {
        const r = await vault.rename({ from: req.from, to: req.to, overwrite: req.overwrite, assertCurrent });
        if (!r.ok) return this.vaultFailure(session, readonlyEpoch.id, r);
        return { ok: true, op: 'rename', from: r.from, to: r.to };
      }
      case 'reveal': {
        if (typeof req.path !== 'string' || !req.path) {
          return fail('PATH_INVALID', 'reveal 需要库内相对路径', 'INVALID_REQUEST');
        }
        const abs = await this.resolveSessionFile(session, req.path);
        if (!abs) return fail('NOT_FOUND', `库内没有这个文件:${req.path}`);
        if (this.deps.routedWindows ? !window : !this.deps.showItemInFolder) {
          return fail('UNSUPPORTED', '当前宿主不能在文件夹中显示', 'IMPLEMENTATION_UNSUPPORTED');
        }

        const now = this.deps.now?.() ?? Date.now();
        const last = this.lastRevealAttemptAt.get(ghostId);
        this.lastRevealAttemptAt.set(ghostId, now);
        if (last !== undefined && now - last < GHOST_PICK_MIN_INTERVAL_MS) {
          return fail('RATE_LIMITED', '在文件夹中显示请求太频繁,稍后再试');
        }
        const stale = this.rejectIfSessionStale(
          ghostId,
          session,
          '账号已切换,在文件夹中显示已取消',
        );
        if (stale) return stale;
        try {
          if (window) await window.reveal(abs, req.path, vault.getRootDir());
          else this.deps.showItemInFolder!(abs);
        } catch (error) {
          if (error instanceof LibraryWindowRootUnavailable) {
            return this.vaultFailure(session, readonlyEpoch.id, { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: error.message, rootUnavailable: true });
          }
          throw error;
        }
        return { ok: true, op: 'reveal', path: req.path };
      }
      case 'saveAs': {
        if (typeof req.path !== 'string' || !req.path) {
          return fail('PATH_INVALID', 'saveAs 需要库内相对路径', 'INVALID_REQUEST');
        }
        const relPath = req.path;
        const abs = await this.resolveSessionFile(session, relPath);
        if (!abs) return fail('NOT_FOUND', `库内没有这个文件:${relPath}`);
        if (this.deps.routedWindows ? !window : !this.deps.showSaveDialog) {
          return fail('UNSUPPORTED', '当前宿主不能弹出另存为', 'IMPLEMENTATION_UNSUPPORTED');
        }
        const ghost = this.deps.getGhost(ghostId);
        if (!ghost) {
          return fail('NOT_DECLARED', '插件未装入、已停用或未声明 "library" 能力', 'PERMISSION_DENIED');
        }

        const now = this.deps.now?.() ?? Date.now();
        const last = this.lastSaveAsAttemptAt.get(ghostId);
        this.lastSaveAsAttemptAt.set(ghostId, now);
        if (last !== undefined && now - last < GHOST_PICK_MIN_INTERVAL_MS) {
          return fail('RATE_LIMITED', '另存为请求太频繁,稍后再试');
        }
        if (this.saveAsDialogInFlight) {
          return fail('BUSY', '已有一个选择窗口在等用户操作');
        }

        const rawName = typeof req.name === 'string' ? req.name.trim() : '';
        const base = path.basename(rawName || path.basename(abs) || 'export.bin');
        this.saveAsDialogInFlight = true;
        let picked: { canceled: boolean; filePath?: string };
        try {
          if (window) return await window.saveAs(abs, relPath, base, ghost.manifest.name, vault.getRootDir());
          picked = await this.deps.showSaveDialog!({
            defaultPath: base,
            ghostName: ghost.manifest.name,
          });
        } catch (error) {
          if (error instanceof LibraryWindowRootUnavailable) {
            return this.vaultFailure(session, readonlyEpoch.id, { ok: false, errorCode: 'LIBRARY_UNAVAILABLE', message: error.message, rootUnavailable: true });
          }
          const message = error instanceof Error ? error.message : String(error);
          this.deps.log?.warn('ghost library saveAs dialog failed', {
            ghostId,
            err: message,
          });
          if (message === CLIPBOARD_NO_HOST_WINDOW) {
            return fail('INTERNAL', '另存为窗口无法打开', 'NO_VISIBLE_WINDOW');
          }
          return fail('INTERNAL', '另存为窗口无法打开');
        } finally {
          this.saveAsDialogInFlight = false;
        }
        if (picked.canceled || !picked.filePath) {
          return { ok: true, op: 'saveAs', cancelled: true };
        }

        const afterDialog = this.rejectIfSessionStale(
          ghostId,
          session,
          '账号已切换,另存为已取消',
        );
        if (afterDialog) return afterDialog;
        const live = this.sessions.get(ghostId);
        if (!live) return fail('LIBRARY_UNAVAILABLE', '账号已切换,另存为已取消', 'CANCELLED');
        const freshAbs = await this.resolveSessionFile(live, relPath);
        if (!freshAbs) return fail('NOT_FOUND', `库内没有这个文件:${relPath}`);
        const dest = picked.filePath;
        const tmpDest = path.join(
          path.dirname(dest),
          `.cindy-saveas-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
        );
        try {
          await fs.promises.copyFile(freshAbs, tmpDest);
          const afterCopy = this.rejectIfSessionStale(
            ghostId,
            session,
            '账号已切换,另存为已取消',
          );
          if (afterCopy) return afterCopy;
          await fs.promises.rename(tmpDest, dest);
        } catch (error) {
          this.deps.log?.warn('ghost library saveAs copy failed', {
            ghostId,
            err: error instanceof Error ? error.message : String(error),
          });
          return fail('INTERNAL', '另存为写入失败');
        } finally {
          await fs.promises.unlink(tmpDest).catch(() => {});
        }
        const st = await fs.promises.stat(dest);
        return { ok: true, op: 'saveAs', cancelled: false, path: relPath, bytes: st.size };
      }
      case 'clipboardWrite': {
        if (req.encoding !== 'base64') {
          return fail('PATH_INVALID', 'clipboardWrite 只接受 encoding:"base64" 的 PNG 字节', 'INVALID_REQUEST');
        }
        if (typeof req.content !== 'string') {
          return fail('PATH_INVALID', 'clipboardWrite 需要 content(base64 PNG)', 'INVALID_REQUEST');
        }
        if (req.content.length > (LIBRARY_CLIPBOARD_WRITE_MAX_BYTES * 4) / 3 + 8) {
          return fail('TOO_LARGE', `clipboardWrite 内容超限(上限 ${LIBRARY_CLIPBOARD_WRITE_MAX_BYTES} 字节)`);
        }
        const pngBytes = decodeStrictBase64(req.content);
        if (pngBytes === null) {
          return fail('PATH_INVALID', 'clipboardWrite content 不是合法 base64', 'INVALID_REQUEST');
        }
        if (pngBytes.byteLength === 0) {
          return fail('PATH_INVALID', 'clipboardWrite 不能写入空字节', 'INVALID_REQUEST');
        }
        if (pngBytes.byteLength > LIBRARY_CLIPBOARD_WRITE_MAX_BYTES) {
          return fail('TOO_LARGE', `clipboardWrite 内容超限(上限 ${LIBRARY_CLIPBOARD_WRITE_MAX_BYTES} 字节)`);
        }
        if (!isPngBuffer(pngBytes)) {
          return fail('PATH_INVALID', 'clipboardWrite 只接受 PNG 字节', 'INVALID_REQUEST');
        }
        if (this.deps.routedWindows ? !window : !this.deps.writeClipboardPng) {
          return fail('UNSUPPORTED', '当前宿主不能写入系统剪贴板', 'IMPLEMENTATION_UNSUPPORTED');
        }

        const now = this.deps.now?.() ?? Date.now();
        const last = this.lastClipboardWriteAttemptAt.get(ghostId);
        this.lastClipboardWriteAttemptAt.set(ghostId, now);
        if (last !== undefined && now - last < GHOST_PICK_MIN_INTERVAL_MS) {
          return fail('RATE_LIMITED', '写入剪贴板请求太频繁,稍后再试');
        }
        const stale = this.rejectIfSessionStale(
          ghostId,
          session,
          '账号已切换,写入剪贴板已取消',
        );
        if (stale) return stale;
        try {
          if (window) await window.clipboardWrite(pngBytes);
          else await this.deps.writeClipboardPng!(pngBytes);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.deps.log?.warn('ghost library clipboardWrite failed', { ghostId, err: message });
          if (message === CLIPBOARD_NO_HOST_WINDOW) {
            return fail(
              'UNSUPPORTED',
              '当前没有可挂靠的宿主窗口,无法写入系统剪贴板',
              'NO_VISIBLE_WINDOW',
            );
          }
          return fail('INTERNAL', '写入系统剪贴板失败');
        }
        const afterWrite = this.rejectIfSessionStale(
          ghostId,
          session,
          '账号已切换,写入剪贴板已取消',
        );
        if (afterWrite) return afterWrite;
        return { ok: true, op: 'clipboardWrite', bytes: pngBytes.byteLength };
      }
      case 'db.open': {
        const resolved = await this.resolveDbPath(session, req.dbPath, assertCurrent);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!('abs' in resolved)) return resolved;
        await fs.promises.mkdir(path.dirname(resolved.abs), { recursive: true }).catch(() => {});
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        const r = await session.sql.open(resolved.abs);
        return this.dbResultToPipe(op, r);
      }
      case 'db.exec': {
        const diskGate = await this.dbDiskGate(session);
        if (diskGate) {
          this.assertRequestCurrent(ghostId, session.requestTarget, session);
          const resolved = await this.resolveDbPath(session, req.dbPath, assertCurrent, true);
          this.assertRequestCurrent(ghostId, session.requestTarget, session);
          if (!('abs' in resolved)) return resolved;
          const r = await session.sql.exec(resolved.abs, req.sql as string, req.params, { readonlyOnly: true });
          if (!r.ok && r.code === 'DB_WRITE_BLOCKED') return diskGate;
          return this.dbResultToPipe(op, r);
        }
        const resolved = await this.resolveDbPath(session, req.dbPath, assertCurrent);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!('abs' in resolved)) return resolved;
        const r = await session.sql.exec(resolved.abs, req.sql as string, req.params);
        return this.dbResultToPipe(op, r);
      }
      case 'db.batch': {
        const diskGate = await this.dbDiskGate(session);
        if (diskGate) return diskGate;
        const resolved = await this.resolveDbPath(session, req.dbPath, assertCurrent);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!('abs' in resolved)) return resolved;
        const r = await session.sql.batch(resolved.abs, (req.statements as Array<{ sql: string; params?: unknown }>) ?? []);
        return this.dbResultToPipe(op, r);
      }
      case 'db.migrate': {
        const diskGate = await this.dbDiskGate(session);
        if (diskGate) return diskGate;
        const resolved = await this.resolveDbPath(session, req.dbPath, assertCurrent);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!('abs' in resolved)) return resolved;
        const backupDest = path.join(
          session.vault.getRootDir(), '.cindy-library', 'backups',
          `pre-migrate-${Date.now()}-${Math.floor(Math.random() * 1e6)}.db`,
        );
        await fs.promises.mkdir(path.dirname(backupDest), { recursive: true }).catch(() => {});
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        const bak = await session.sql.backup(resolved.abs, backupDest);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!bak.ok) return this.dbResultToPipe('db.backup', bak);
        const r = await session.sql.migrate(
          resolved.abs,
          Number(req.targetVersion ?? 0),
          (req.steps as Array<{ toVersion: number; sql: string[] }>) ?? [],
        );
        return this.dbResultToPipe(op, r);
      }
      case 'db.backup': {
        const resolved = await this.resolveDbPath(session, req.dbPath, assertCurrent);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!('abs' in resolved)) return resolved;
        const label = typeof req.label === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(req.label) ? req.label : 'manual';
        const dest = path.join(session.vault.getRootDir(), '.cindy-library', 'backups', `${label}-${Date.now()}.db`);
        await fs.promises.mkdir(path.dirname(dest), { recursive: true }).catch(() => {});
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        const r = await session.sql.backup(resolved.abs, dest);
        return this.dbResultToPipe(op, r);
      }
      case 'db.check': {
        const resolved = await this.resolveDbPath(session, req.dbPath, assertCurrent);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!('abs' in resolved)) return resolved;
        const r = await session.sql.check(resolved.abs);
        return this.dbResultToPipe(op, r);
      }
      case 'db.userVersion': {
        const resolved = await this.resolveDbPath(session, req.dbPath, assertCurrent);
        this.assertRequestCurrent(ghostId, session.requestTarget, session);
        if (!('abs' in resolved)) return resolved;
        const r = await session.sql.userVersion(resolved.abs);
        return this.dbResultToPipe(op, r);
      }
      default:
        return fail('PATH_INVALID', `未知 op:${op}`, 'INVALID_REQUEST');
    }
  }
}

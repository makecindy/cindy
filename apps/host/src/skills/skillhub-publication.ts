import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import matter from 'gray-matter';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, onAppSessionInvalidated } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { isActivePublishedReview, normalizePublishedStatus, type PublishedStatusSource } from '../../../desktop/src/shared/skillhubPublishedStatus.js';
import { physicalIdentity } from '../../../desktop/src/main/skillhub/skillScanGrants.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { RequestNotSentError, ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { getSnapshotPath, readPublishFile, stagePublishSnapshot } from '../../../desktop/src/main/skillhub/snapshot.js';
import { SkillhubMarketService, type SkillhubMarketFetcher, type SetPublishedVisibilityParams, type UpdatePublishedFields } from '../../../desktop/src/main/skillhub/marketService.js';
import { publishedManifest } from '../../../desktop/src/main/skillhub/publishedComparison.js';
import { computeFolderHash, hashFolderManifest } from '../../../desktop/src/main/skillhub/folderHash.js';
import { registryService } from '../../../desktop/src/main/skillhub/registry/index.js';
import type { StoredInstall } from '../../../desktop/src/main/skillhub/registry/types.js';
import {
  SkillPublishServiceCore, type PublishParams, type PublishProgressEvent,
  type PublishReceipt, type SkillPublishPorts,
} from '../../../desktop/src/main/skillhub/publishService.js';
import type { createOutboundTransport } from '../../../desktop/src/main/maker-host/outbound-fetch.js';
import type { createSkillhubIpcService } from './skillhub-ipc-service.js';

const slug = /^[a-z0-9][a-z0-9-]{0,127}$/;
const hash = /^[a-f0-9]{64}$/;
const stageName = /^publish-[A-Za-z0-9]+$/;
const log = createLogger('host-skillhub-publication');
const noSignal = new AbortController().signal;
export const PUBLICATION_RECOVERY_FOREGROUND_WAIT_MS = 100;
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT';
type Context = HostIpcHandlerContext;

export interface SkillhubPublicationPorts extends Pick<SkillPublishPorts, 'owner' | 'canPublish' | 'policy' | 'upload'> {
  /** Synchronous notice when the profile enters a hold; returns the unsubscribe. */
  onProfileHold?(listener: () => void): () => void;
  memberId?: () => string | null;
  ownerType?: () => string | null;
  onProgress(owner: Context['owner'], event: PublishProgressEvent): void;
  pollIntervalMs?: number;
  /**
   * Receives a drain that settles once the recovery running at call time has finished (a scan only
   * waits PUBLICATION_RECOVERY_FOREGROUND_WAIT_MS for it). Tests use it to observe the finished state.
   */
  registerRecoveryDrain?(drain: () => Promise<void>): void;
}

interface PendingPublication extends PublishReceipt {
  source: string;
  identity: string;
  project: string | null;
  previousMd: string;
  editedVersion: boolean;
  previousInstall?: unknown;
  terminal?: 'rejected' | 'deleted';
  dispatched?: boolean;
  memberId?: string;
  ownerType?: string;
}

interface PendingVisibility {
  kind: 'visibility';
  name: string;
  authorId: string;
  visibility: SetPublishedVisibilityParams['visibility'];
  previousScope?: SetPublishedVisibilityParams['previousCatalogScope'];
  terminal?: 'rejected' | 'deleted';
  dispatched?: boolean;
  memberId?: string;
  ownerType?: string;
}

type Pending = PendingPublication | PendingVisibility;

class PublicationSourceUnavailable extends Error {}
class InvalidPublicationReceipt extends Error {}

type PublicationProof = { mode: 'apply' | 'repair-only'; authorId: string };
type VisibilityProof = { authorId: string; scope: PendingVisibility['previousScope'] };

function isLaterRelease(current: string | null | undefined, previous: string): boolean {
  const release = /^\d+\.\d+\.\d+$/;
  if (!current || current.length > 128 || !release.test(current) || !release.test(previous)) return false;
  const currentParts = current.split('.').map(part => BigInt(part));
  const previousParts = previous.split('.').map(part => BigInt(part));
  const firstDifference = currentParts.findIndex((part, index) => part !== previousParts[index]);
  return firstDifference !== -1 && currentParts[firstDifference]! > previousParts[firstDifference]!;
}

function publicationProofMode(info: PublishedStatusSource, version: string): PublicationProof['mode'] | null {
  const latestVersion = info.latestVersion?.trim();
  const pendingVersion = info.pendingVersion?.version?.trim();
  const moderationStatus = info.moderationStatus?.trim();
  const pendingStatus = info.pendingVersion?.status?.trim();
  const latest = normalizePublishedStatus(moderationStatus || 'published');
  const sameVersion = Boolean(pendingVersion) && pendingVersion === latestVersion;
  const pending = pendingStatus ? normalizePublishedStatus(pendingStatus) : sameVersion && moderationStatus ? latest : 'pending';
  const exact = pendingVersion === version ? pending : latestVersion === version ? latest : null;
  const released = latest === 'published' && (!sameVersion || pending === 'published') ? latestVersion : null;
  if (exact === 'rejected' || isLaterRelease(released, version)) return 'repair-only';
  if (exact === 'published' || isActivePublishedReview(exact)) return 'apply';
  return null;
}

function directory(dir: string, create: boolean, check: () => void): boolean {
  try {
    const st = fs.lstatSync(dir, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Invalid SkillHub publication directory');
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
    if (!create) return false;
    check();
    fs.mkdirSync(dir, { mode: 0o700 });
    return true;
  }
}

function writePublicationFile(file: string, content: string, check: () => void, mode = 0o600): void {
  check();
  const temporary = stageExclusiveFileSync(file, content, mode);
  try {
    check();
    renameSyncWithRetry(temporary, file, true);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function writeReceipt(dir: string, receipt: Pending, check: () => void): void {
  writePublicationFile(path.join(dir, 'publication.json'), JSON.stringify(receipt), check);
}

function bindStage(dir: string, check: () => void): () => void {
  const identity = physicalIdentity(dir);
  return () => {
    check();
    if (!directory(dir, false, check) || physicalIdentity(dir) !== identity) throw new Error('Publication journal moved');
  };
}

function readReceipt(dir: string): Pending | null {
  try {
    const value = JSON.parse(readPublishFile(fs.realpathSync.native(dir), path.join(dir, 'publication.json'), 64 * 1024).toString());
    if (typeof value?.name !== 'string' || !slug.test(value.name)
      || typeof value.authorId !== 'string') throw new InvalidPublicationReceipt();
    if (value.kind === 'visibility') {
      if (!['private', 'shared', 'public'].includes(value.visibility)
        || (value.previousScope !== undefined && !['market', 'team'].includes(value.previousScope))) {
        throw new InvalidPublicationReceipt();
      }
      if ((value.terminal !== undefined && value.terminal !== 'rejected' && value.terminal !== 'deleted')
        || (value.dispatched !== undefined && typeof value.dispatched !== 'boolean')) throw new InvalidPublicationReceipt();
      return value as PendingVisibility;
    }
    if (typeof value.folderHash !== 'string' || !hash.test(value.folderHash)
      || typeof value.identity !== 'string'
      || typeof value.previousMd !== 'string' || !hash.test(value.previousMd)
      || typeof value.editedVersion !== 'boolean' || typeof value.version !== 'string' || value.version.length > 128
      || (value.catalogScope != null && value.catalogScope !== 'team' && value.catalogScope !== 'market')
      || typeof value.source !== 'string' || !path.isAbsolute(value.source)
      || (value.project !== null && typeof value.project !== 'string')
      || (value.terminal !== undefined && value.terminal !== 'rejected' && value.terminal !== 'deleted')
      || (value.dispatched !== undefined && typeof value.dispatched !== 'boolean')) throw new InvalidPublicationReceipt();
    return value as PendingPublication;
  } catch (error) {
    if (missing(error)) return null;
    if (error instanceof SyntaxError) throw new InvalidPublicationReceipt();
    throw error;
  }
}

function isSkillNotFound(error: unknown): boolean {
  return error instanceof ServerApiError && error.statusCode === 404 && error.code === 'SKILL_NOT_FOUND';
}

type GuardedFetch = ReturnType<typeof createOutboundTransport>['guardedOutboundFetch'];

/**
 * Host package upload: one guarded hop to the presigned object URL, without credentials.
 * The publication's admission is checked again in the same synchronous section as the
 * fetch call, after every DNS, proxy and SSRF await, so a hold or account switch that
 * lands in between sends nothing to the object store.
 */
export function createSkillhubPackageUpload(guardedFetch: GuardedFetch, assertWritable: () => void): SkillPublishPorts['upload'] {
  return async (url, init, check) => {
    let refusal: unknown;
    const admit = () => {
      try { (check ?? assertWritable)(); }
      catch (error) { refusal = error; throw error; }
    };
    try {
      const { response, release } = await guardedFetch(url,
        { ...init, redirect: 'error', credentials: 'omit',
          signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(init.signal ? [init.signal] : [])]) },
        admit, undefined, admit);
      try { await response.body?.cancel(); return new Response(null, { status: response.status }); }
      finally { await release(); }
    } catch {
      if (isIpcError(refusal)) throw refusal;
      throw new Error('SkillHub package upload failed');
    }
  };
}

export function createSkillhubPublication(
  service: ReturnType<typeof createSkillhubIpcService>,
  ports: SkillhubPublicationPorts,
  fetch: (ctx: Context) => SkillhubMarketFetcher,
) {
  let active: { scope: string; service: SkillPublishServiceCore } | undefined;
  const operations = new Map<string, {
    dir?: string; controller?: AbortController; removing?: boolean; managementName?: string;
  }>();
  let recovery: { scope: string; promise: Promise<void>; managementWrites: Set<string> } | undefined;
  // The pre-commit receipt survives holds and restarts. Deferred recovery
  // proves the current publication through GETs only.
  const rejected = new Set<string>();
  const attemptedRecovery = new Map<string, number>();
  ports.registerRecoveryDrain?.(() => recovery?.promise ?? Promise.resolve());

  function retireReceipt(dir: string, check: () => void): void {
    check();
    fs.rmSync(dir, { recursive: true, force: true });
    rejected.delete(dir);
    attemptedRecovery.delete(dir);
  }

  function rejectReceipt(dir: string, check: () => void): void {
    rejected.add(dir);
    check();
    const receipt = readReceipt(dir);
    if (receipt) writeReceipt(dir, { ...receipt, terminal: 'rejected' }, check);
  }

  onAppSessionInvalidated(() => {
    active?.service.cancel();
    active?.service.stopScanPoll();
    active = undefined;
  });

  const detached = (ctx: Context): Context => ({ ...ctx, signal: noSignal });
  const ownerFetch = (ctx: Context): SkillhubMarketFetcher => (route, options) => {
    service.assertCurrent(ctx);
    return fetch(ctx)(route, { timeoutMs: 20_000, ...options, beforeHop: base => {
      service.assertCurrent(ctx);
      options?.beforeHop?.(base);
    }, beforeDispatch: () => {
      service.assertCurrent(ctx);
      options?.beforeDispatch?.();
    } });
  };

  // An account switch already cancels the active publication (onAppSessionInvalidated);
  // a hold must also abort a package PUT that is still in flight.
  const upload: SkillPublishPorts['upload'] = async (url, init, check) => {
    const hold = new AbortController();
    const unsubscribe = ports.onProfileHold?.(() => hold.abort());
    try {
      return await ports.upload(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, hold.signal]) : hold.signal }, check);
    } finally { unsubscribe?.(); }
  };

  function publisher(ctx: Context) {
    const scope = activeOwnerScopeKey();
    if (active?.scope === scope) return active.service;
    const ownerCtx = detached(ctx);
    const core = new SkillPublishServiceCore({ ...ports, upload, fetch: ownerFetch(ownerCtx) }, {
      scanPollIntervalMs: ports.pollIntervalMs,
      onProgress: event => {
        try { service.assertCurrent(ownerCtx); } catch { return; }
        if (activeOwnerScopeKey() === scope) ports.onProgress(ctx.owner, event);
      },
    });
    active = { scope, service: core };
    return core;
  }

  function root(ctx: Context, create: boolean, check: () => void) {
    const profile = fs.realpathSync.native(getUserDataDir());
    const owner = ownerScopedPath(profile, ctx.owner.dataOwnerId!);
    if (!directory(path.dirname(owner), create, check) || !directory(owner, create, check)) return null;
    const dir = path.join(owner, 'skillhub-publications');
    return directory(dir, create, check) ? dir : null;
  }

  function checkSlug(name: string): void {
    if (!slug.test(name)) throwIpcError('INVALID_PARAMS', 'Invalid SkillHub name');
  }

  function checkVisibility(visibility: 'public' | 'private' | 'shared') {
    const value = visibility === 'public' ? 'PUBLIC' : visibility === 'private' ? 'PRIVATE' : 'DEPARTMENT_SCOPED';
    if (!ports.policy().allowedVisibilities.includes(value)) {
      throw new ServerApiError('INVALID_VISIBILITY', 400, 'Visibility is unavailable for this account');
    }
  }

  async function finalize(ctx: Context, dir: string, receipt: PendingPublication, checkScope: () => void, proof?: PublicationProof) {
    const source = path.join(dir, 'snapshot');
    const repairOnly = proof?.mode === 'repair-only';
    const checkSource = () => {
      checkScope();
      if (!service.isPublicationSourceCurrent(ctx, receipt.source, receipt.identity, receipt.project)) {
        throw new PublicationSourceUnavailable();
      }
    };

    const prepareLocal = async () => {
      checkScope();
      const actual = getSnapshotPath(receipt.name, ctx.owner.dataOwnerId);
      const existingSnapshot = () => directory(path.dirname(actual), false, checkScope) && directory(actual, false, checkScope)
        ? physicalIdentity(actual) : null;
      const snapshotIdentity = repairOnly ? existingSnapshot() : null;
      if (snapshotIdentity !== null) {
        const currentHash = await computeFolderHash(actual, { strict: true });
        checkScope();
        if (existingSnapshot() !== snapshotIdentity) throw new Error('Publication baseline changed');
        const previousHash = (receipt.previousInstall as StoredInstall | null | undefined)?.folderHash;
        if (currentHash === receipt.folderHash || currentHash !== previousHash) return () => {};
      }
      if (!directory(source, false, checkScope)) throw new Error('Missing publication snapshot');
      const temporary = path.join(dir, 'next-snapshot');
      const backup = path.join(dir, 'previous-snapshot');
      fs.rmSync(temporary, { recursive: true, force: true });
      stagePublishSnapshot(source, temporary, checkScope);
      if (await computeFolderHash(temporary, { strict: true }) !== receipt.folderHash) throw new Error('Publication snapshot changed');
      return () => {
        if (repairOnly && existingSnapshot() !== snapshotIdentity) throw new Error('Publication baseline changed');
        directory(path.dirname(actual), true, checkScope);
        if (directory(actual, false, checkScope)) {
          fs.rmSync(backup, { recursive: true, force: true });
          renameSyncWithRetry(actual, backup);
        }
        try { renameSyncWithRetry(temporary, actual); }
        catch (error) {
          if (directory(backup, false, checkScope)) renameSyncWithRetry(backup, actual);
          throw error;
        }
        if (!repairOnly && receipt.editedVersion) updateLiveVersion(actual);
      };
    };

    function updateLiveVersion(snapshot: string) {
      try {
        checkSource();
        const realRoot = fs.realpathSync.native(receipt.source);
        const md = path.join(realRoot, 'SKILL.md');
        if (digest(readPublishFile(realRoot, md)) !== receipt.previousMd) return;
        const content = readPublishFile(fs.realpathSync.native(snapshot), path.join(snapshot, 'SKILL.md')).toString('utf8');
        const verify = () => {
          checkSource();
          if (digest(readPublishFile(realRoot, md)) !== receipt.previousMd) throw new Error('Skill content changed');
        };
        const mode = Number(fs.lstatSync(md, { bigint: true }).mode & 0o777n);
        writePublicationFile(md, content, verify, mode);
      } catch (error) {
        if (!(error instanceof PublicationSourceUnavailable) && !missing(error)) throw error;
      }
    }

    const now = Math.floor(Date.now() / 1000);
    await registryService.commitPublishedInstall(receipt.name, receipt.source, {
      authorId: proof?.authorId ?? receipt.authorId, version: receipt.version, folderHash: receipt.folderHash,
      origin: 'published', updatedAt: now, installedAt: now,
      ...(receipt.catalogScope !== undefined && { catalogScope: receipt.catalogScope ?? undefined }),
    }, receipt.previousInstall, { checkScope, checkSource, repairOnly, receiptAuthorId: receipt.authorId }, prepareLocal);
    retireReceipt(dir, checkScope);
  }

  function managementReader(ctx: Context) {
    const market = new SkillhubMarketService({ fetch: ownerFetch(ctx) });
    return {
      async info(name: string) {
        const response = await market.info(name).catch(error => {
          if (isSkillNotFound(error)) return { deleted: true as const };
          throw error;
        });
        if ('deleted' in response) return 'deleted' as const;
        const info = 'info' in response ? response.info : undefined;
        return info && (info.isMine || info.canManage) && info.authorId ? { info, authorId: info.authorId } : null;
      },
      files: (name: string, version: string) => market.getPublishedFiles({ name, version, includeHashes: true }),
    };
  }

  async function provePublished(ctx: Context, receipt: PendingPublication): Promise<PublicationProof | null> {
    const management = managementReader(ctx);
    const managed = await management.info(receipt.name);
    if (!managed || managed === 'deleted') return null;
    const mode = publicationProofMode(managed.info, receipt.version);
    if (!mode) return null;
    const response = await management.files(receipt.name, receipt.version);
    return response.version === receipt.version
      && hashFolderManifest(publishedManifest(response.files, { forPublication: true })) === receipt.folderHash
      ? { mode, authorId: managed.authorId } : null;
  }

  async function finalizeVisibility(dir: string, receipt: PendingVisibility, proof: VisibilityProof, check: () => void) {
    if (proof.scope !== receipt.previousScope) {
      await registryService.updateCatalogScopeForSkill(receipt.name, proof.scope, receipt.previousScope,
        { strict: true, authorIds: [receipt.authorId, proof.authorId], check });
    }
    retireReceipt(dir, check);
  }

  async function proveVisibility(ctx: Context, receipt: PendingVisibility): Promise<VisibilityProof | 'deleted' | null> {
    const managed = await managementReader(ctx).info(receipt.name);
    if (managed === 'deleted') return ports.owner().authorId === receipt.authorId ? managed : null;
    if (!managed) return null;
    const review = managed.info.visibilityReview;
    const effective = review?.status === 'pending' ? review.requestedVisibility : managed.info.publishedVisibility;
    const rejected = review?.status === 'rejected' && review.requestedVisibility === receipt.visibility;
    if (!effective || (effective !== receipt.visibility && !rejected)) return null;
    return { authorId: managed.authorId, scope: effective === 'shared' ? 'team' : undefined };
  }

  function bindReceipt(dir: string, receipt: Pending, checkStage: () => void) {
    const identity = JSON.stringify(receipt);
    return () => {
      checkStage();
      if (JSON.stringify(readReceipt(dir)) !== identity) throw new Error('Publication journal changed');
    };
  }

  function settleDeletedVisibility(dir: string, receipt: PendingVisibility, checkStage: () => void) {
    const terminal = { ...receipt, terminal: 'deleted' as const };
    writeReceipt(dir, terminal, bindReceipt(dir, receipt, checkStage));
    retireReceipt(dir, bindReceipt(dir, terminal, checkStage));
  }

  function listReceipts(work: string, ignoreMalformed = false) {
    return fs.readdirSync(work, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && stageName.test(entry.name))
      .map(entry => {
        try { return readReceipt(path.join(work, entry.name)); }
        catch (error) {
          if (ignoreMalformed && error instanceof InvalidPublicationReceipt) {
            log.warn('Skipped a malformed SkillHub publication receipt', { code: 'INVALID_PUBLICATION_RECEIPT' });
            return null;
          }
          throwIpcError('REMOTE_RESULT_UNKNOWN', 'A previous publication receipt could not be read');
        }
      });
  }

  function hasPendingPublication(ctx: Context, name: string, check: () => void) {
    const work = root(ctx, false, check);
    return !!work && listReceipts(work, true).some(receipt => receipt?.name === name && !('kind' in receipt)
      && receipt.dispatched !== false && !receipt.terminal);
  }

  async function recover(ctx: Context, waitMs = PUBLICATION_RECOVERY_FOREGROUND_WAIT_MS) {
    try { service.beginWrite(ctx); } catch { return; }
    if (operations.get(ctx.owner.dataOwnerId!)?.removing) return;
    const scope = activeOwnerScopeKey();
    if (recovery?.scope === scope) {
      await Promise.race([recovery.promise, new Promise(resolve => setTimeout(resolve, waitMs))]);
      return;
    }
    const ownerCtx = detached(ctx);
    // A scan may already have a management GET in flight when a window saves the
    // same skill. Its earlier observation cannot drive the registry afterward.
    const managementWrites = new Set<string>();
    const managementName = operations.get(ctx.owner.dataOwnerId!)?.managementName;
    if (managementName) managementWrites.add(managementName);
    const run = async () => {
      // Read callers under hold must not create even the journal directory.
      const check = service.beginWrite(ownerCtx);
      const work = root(ownerCtx, false, check);
      if (!work) return;
      const lastAttempt = (dir: string) => attemptedRecovery.get(dir) ?? Number.MIN_SAFE_INTEGER;
      const candidates = fs.readdirSync(work, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && stageName.test(entry.name))
        .map(entry => path.join(work, entry.name))
        .sort((left, right) => lastAttempt(left) - lastAttempt(right));
      let remoteChecks = 0;
      for (const dir of candidates) {
        if (operations.get(ownerCtx.owner.dataOwnerId!)?.dir === dir) continue;
        try {
          check();
          const checkStage = bindStage(dir, check);
          checkStage();
          const receipt = readReceipt(dir);
          if (receipt && 'kind' in receipt && managementWrites.has(receipt.name)) continue;
          if (!receipt || receipt.dispatched === false || rejected.has(dir) || receipt.terminal) {
            retireReceipt(dir, checkStage);
            continue;
          }
          const now = Date.now();
          if (remoteChecks >= 2 || now - lastAttempt(dir) < 60_000) continue;
          remoteChecks++;
          attemptedRecovery.set(dir, now);
          if ('kind' in receipt) {
            // The parent format remains recoverable. New commands create no entry.
            const checkRecovery = () => {
              checkStage();
              if (managementWrites.has(receipt.name)) throw new Error('A management command superseded recovery');
            };
            const proof = await proveVisibility(ownerCtx, receipt);
            if (proof === 'deleted') settleDeletedVisibility(dir, receipt, checkRecovery);
            else if (proof) await finalizeVisibility(dir, receipt, proof, bindReceipt(dir, receipt, checkRecovery));
          } else {
            const proof = await provePublished(ownerCtx, receipt);
            if (proof) await finalize(ownerCtx, dir, receipt, checkStage, proof);
          }
        } catch { /* Keep the receipt and its exact snapshot for the next writable access. */ }
      }
    };
    const promise = run().catch(() => undefined);
    recovery = { scope, promise, managementWrites };
    void promise.finally(() => {
      if (recovery?.promise === promise) recovery = undefined;
    }).catch(() => undefined);
    if (waitMs > 0) {
      await Promise.race([promise, new Promise(resolve => setTimeout(resolve, waitMs))]);
    } else {
      await promise;
    }
  }

  async function publish(input: Context, params: PublishParams) {
    const controller = new AbortController();
    const ctx = { ...input, signal: AbortSignal.any([input.signal, controller.signal]) };
    const checkScope = service.beginWrite(ctx);
    const ownerId = ctx.owner.dataOwnerId!;
    if (operations.has(ownerId)) {
      return { success: false, errorCode: 'PUBLISH_BUSY' };
    }
    const operation: { dir?: string; controller: AbortController } = { controller };
    operations.set(ownerId, operation);
    let durable = false;
    let checkStage: (() => void) | undefined;
    try {
      const grant = await service.authorizePublish(ctx, params.absolutePath);
      if (!slug.test(params.name) || grant.name !== params.name) {
        throwIpcError('PERMISSION_DENIED', 'Publish name must match the current Skill');
      }
      await recover(ctx);
      grant.check();
      const work = root(ctx, true, grant.check)!;
      const existing = listReceipts(work);
      if (existing.length >= 32 || existing.some(receipt => receipt?.name === params.name)) {
        throwIpcError('REMOTE_RESULT_UNKNOWN', 'A previous publication still needs reconciliation');
      }
      const dir = operation.dir = fs.mkdtempSync(path.join(work, 'publish-'));
      checkStage = bindStage(dir, checkScope);
      const check = bindStage(dir, grant.check);
      const snapshot = path.join(dir, 'snapshot');
      stagePublishSnapshot(grant.absolutePath, snapshot, check);
      const canonical = fs.realpathSync.native(snapshot);
      const md = path.join(canonical, 'SKILL.md');
      const original = readPublishFile(canonical, md).toString('utf-8');
      const previousInstall = await registryService.getInstall(params.name, grant.absolutePath, { strict: true, check });
      const ownerCtx = detached(ctx);
      let current: PendingPublication;
      const writable = () => { try { check(); return true; } catch { return false; } };
      const markDispatched = () => {
        check();
        const receipt = readReceipt(dir);
        if (!receipt || 'kind' in receipt || receipt.terminal) throw new Error('Publication receipt missing before dispatch');
        if (receipt.dispatched !== true) {
          writeReceipt(dir, { ...receipt, dispatched: true }, check);
        }
      };
      const result = await publisher(ctx).publish({ ...params, absolutePath: snapshot }, undefined, {
        isCurrent: writable,
        signal: ctx.signal,
        fetch: (route, options) => {
          check();
          return ownerFetch(ownerCtx)(route, {
            ...options,
            beforeHop: check,
            beforeDispatch: route === '/api/skills-hub/skills/publish/commit' && options?.method === 'POST' ? markDispatched : check,
          });
        },
        checkWrite: check,
        pollFetch: ownerFetch(ownerCtx),
        async writeVersion(_, version) {
          const parsed = matter(original);
          if (parsed.data.version === version) return;
          writePublicationFile(md, matter.stringify(parsed.content, { ...parsed.data, version }), check);
        },
        async restoreVersion() { /* Only the staged copy was edited. */ },
        beforeCommit(receipt) {
          const { absolutePath: source, identity, project } = grant;
          current = { ...receipt, source, identity, project, previousMd: digest(original), editedVersion: Boolean(params.version), previousInstall, dispatched: false,
            ...(ports.memberId?.() ? { memberId: ports.memberId!()! } : {}),
            ...(ports.ownerType?.() ? { ownerType: ports.ownerType!()! } : {}) };
          writeReceipt(dir, current, check);
          rejected.delete(dir);
          durable = true;
        },
        onCommitRejected() {
          durable = false;
          rejectReceipt(dir, checkStage!);
        },
        async afterCommit() {
          rejected.delete(dir);
          await finalize(ownerCtx, dir, current, checkStage!);
        },
        onCommitUnknown() {
          throwIpcError('REMOTE_RESULT_UNKNOWN', 'The publish result is unknown; refresh the market before retrying');
        },
      });
      if (!result.success && !controller.signal.aborted) grant.check();
      return result;
    } finally {
      operations.delete(ownerId);
      if (!durable && operation.dir && checkStage) {
        try { retireReceipt(operation.dir, checkStage); }
        catch { /* A later writable access removes the uncommitted stage. */ }
      }
    }
  }

  function market(ctx: Context, {
    check = service.beginWrite(ctx),
    updateRegistryCatalogScope,
    markDispatched,
  }: {
    check?: () => void;
    updateRegistryCatalogScope?: ConstructorParameters<typeof SkillhubMarketService>[0]['updateRegistryCatalogScope'];
    markDispatched?: () => void;
  } = {}) {
    const ownerCtx = detached(ctx);
    return new SkillhubMarketService({
      fetch: (route, options) => {
        check();
        return ownerFetch(ownerCtx)(route, { ...options, beforeHop: check, beforeDispatch: () => {
          check();
          markDispatched?.();
        } });
      },
      assertWriteAllowed: () => {
        check();
        if (!ports.canPublish() || !ports.policy().canWrite) throwIpcError('PERMISSION_DENIED', 'SkillHub requires sign-in');
      },
      assertVisibilityAllowed: checkVisibility,
      ...(updateRegistryCatalogScope && { updateRegistryCatalogScope }),
    });
  }

  /**
   * Keep the completion path for journals already on disk. Capture the exact
   * entries before dispatch and retire them only after the user's explicit action.
   */
  function legacyVisibilitySettlement(ctx: Context, name: string, authorId: string, check: () => void) {
    const candidates: Array<(target?: { scope: PendingVisibility['previousScope'] }) => Promise<void>> = [];
    try {
      const work = root(ctx, false, check);
      if (work) for (const entry of fs.readdirSync(work, { withFileTypes: true })) {
        if (!entry.isDirectory() || !stageName.test(entry.name)) continue;
        const dir = path.join(work, entry.name);
        try {
          const checkStage = bindStage(dir, check);
          const receipt = readReceipt(dir);
          if (receipt?.name !== name || receipt.authorId !== authorId || !('kind' in receipt)) continue;
          const checkReceipt = bindReceipt(dir, receipt, checkStage);
          candidates.push(async target => {
            if (target && receipt.dispatched !== false && !receipt.terminal) {
              await finalizeVisibility(dir, receipt, { authorId, scope: target.scope }, checkReceipt);
            } else if (!target) {
              attemptedRecovery.delete(dir);
              settleDeletedVisibility(dir, receipt, checkStage);
            } else {
              retireReceipt(dir, checkReceipt);
            }
          });
        } catch { /* Leave unreadable journals for publication recovery. */ }
      }
    } catch { /* An unavailable journal cannot block remote management. */ }
    return async (target?: { scope: PendingVisibility['previousScope'] }) => {
      for (const settle of candidates) await settle(target);
    };
  }

  async function manage<T>(
    ctx: Context,
    name: string,
    run: (market: SkillhubMarketService) => Promise<T>,
    visibility?: SetPublishedVisibilityParams['visibility'],
    previousScope?: SetPublishedVisibilityParams['previousCatalogScope'],
  ) {
    checkSlug(name);
    const check = service.beginWrite(ctx);
    const ownerId = ctx.owner.dataOwnerId!;
    const deleting = visibility === undefined;
    if (operations.has(ownerId) || (deleting && recovery?.scope === activeOwnerScopeKey())) {
      throwIpcError('PRECONDITION_FAILED', 'Another publication is in progress');
    }
    const authorId = ports.owner().authorId;
    if (!authorId || !ports.canPublish() || !ports.policy().canWrite) throwIpcError('PERMISSION_DENIED', 'SkillHub requires sign-in');
    if (visibility !== undefined) checkVisibility(visibility);
    if (recovery?.scope === activeOwnerScopeKey()) recovery.managementWrites.add(name);
    const operation = { managementName: name, removing: false };
    operations.set(ownerId, operation);
    try {
      if (hasPendingPublication(ctx, name, check)) {
        await recover(ctx);
        check();
        if (hasPendingPublication(ctx, name, check)) {
          throwIpcError('REMOTE_RESULT_UNKNOWN', 'A previous publication still needs reconciliation');
        }
      }
      operation.removing = deleting;
      const settle = legacyVisibilitySettlement(ctx, name, authorId, check);
      const settleDeletion = async () => {
        try { await settle(); }
        catch (error) {
          service.assertCurrent(ctx);
          if (isIpcError(error) && error.code === 'PRECONDITION_FAILED') return;
          throwIpcError('REMOTE_RESULT_UNKNOWN', 'SkillHub confirmed deletion but local publication recovery is pending');
        }
      };
      let dispatched = false;
      const current = market(ctx, {
        check,
        // Track the physical request boundary in memory. The Hub supplies no
        // ordering proof for a management write whose acknowledgement is lost.
        markDispatched: () => { dispatched = true; },
        updateRegistryCatalogScope: async (_, scope) => {
          try {
            check();
            await registryService.updateCatalogScopeForSkill(name, scope, previousScope,
              { strict: true, authorIds: [authorId], check });
            await settle({ scope });
          } catch (error) {
            service.assertCurrent(ctx);
            if (isIpcError(error) && error.code === 'PRECONDITION_FAILED') return;
            throwIpcError('REMOTE_RESULT_UNKNOWN', 'The visibility changed on SkillHub but the local catalog could not be updated');
          }
        },
      });
      try {
        const result = await run(current);
        if (deleting) await settleDeletion();
        return result;
      } catch (error) {
        if (!dispatched && error instanceof RequestNotSentError) throw error.cause;
        if (dispatched && error instanceof ServerApiError) {
          if (deleting && isSkillNotFound(error)) {
            await settleDeletion();
            return { success: true as const, result: { deleted: true } };
          }
          if (error.statusCode === 0 || error.statusCode === 408 || error.statusCode >= 500
            || (error.statusCode >= 200 && error.statusCode < 300)) {
            throwIpcError('REMOTE_RESULT_UNKNOWN', 'The SkillHub result is unknown; refresh the market before retrying');
          }
        }
        throw error;
      }
    } finally {
      operations.delete(ownerId);
    }
  }

  return {
    publish, recover,
    update(ctx: Context, name: string, fields: UpdatePublishedFields) {
      checkSlug(name);
      return market(ctx).updatePublished(name, fields);
    },
    remove(ctx: Context, name: string) {
      return manage(ctx, name, current => current.deletePublished(name));
    },
    unpublish(ctx: Context, name: string) { checkSlug(name); return market(ctx).unpublishPublished(name); },
    visibility(ctx: Context, params: SetPublishedVisibilityParams) {
      return manage(ctx, params.name, current => current.setPublishedVisibility(params, { strictCatalogScope: true }),
        params.visibility, params.previousCatalogScope);
    },
    cancel(ctx: Context) {
      const check = service.beginWrite(ctx);
      operations.get(ctx.owner.dataOwnerId!)?.controller?.abort();
      publisher(ctx).cancel();
    },
    stop(ctx: Context) { service.beginWrite(ctx); publisher(ctx).stopScanPoll(); },
    start(ctx: Context, name: string, version: string) {
      checkSlug(name);
      service.beginWrite(ctx);
      if (!ports.canPublish()) throwIpcError('PERMISSION_DENIED', 'SkillHub requires sign-in');
      publisher(ctx).startScanPoll(name, version, activeOwnerScopeKey(), ownerFetch(detached(ctx)));
    },
  };
}

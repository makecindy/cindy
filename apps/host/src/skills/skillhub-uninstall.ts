import path from 'node:path';
import fs from 'node:fs';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { listIgnoredAutoSyncSkills, ignoreAutoSyncSkill, clearIgnoredAutoSyncSkill, isKnownAutoSyncCandidateSkill } from '../../../desktop/src/main/skillhub/autoSyncPreferences.js';
import { uninstall, retryUninstallCleanup, type PinnedUninstallIdentities } from '../../../desktop/src/main/skillhub/installService.js';
import { assertNativeSkillTrashTarget, nativeTrashLockBusy, nativeTrashStage, readNativeTrashLock, NATIVE_TRASH_TTL_MS } from '../../../desktop/src/main/skillhub/nativeTrash.js';
import { fileIdentity, fileIdentityDev, inspectFileIdentity, listUninstallCleanups, readUninstallCleanup, samePersistedFileIdentity, writeUninstallCleanup, type UninstallCleanup } from '../../../desktop/src/main/skillhub/uninstallJournal.js';
import { isSkillMutationToken } from '../../../desktop/src/main/skillhub/sharedMutationLease.js';
import type { LocalSkillTarget } from '../../../desktop/src/main/skillhub/localSkillTarget.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';

interface ExecutionLease {
  done: Promise<void>;
  expiresAt: number;
  release(): void;
}

const HANDOFF_RECOVERY_GRACE_MS = 1_000;

interface UninstallScope {
  owner: HostIpcOwnerStamp;
  check(): void;
}

export function createSkillhubUninstall(ports: {
  readCloudUserId(): string | null;
  isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
  isOwnerBoundaryPending(): boolean;
  assertWritable(): void;
  profileHoldGeneration(): number;
  onError(error: unknown): void;
  refreshProject?(owner: HostIpcOwnerStamp, project: string): Promise<void>;
  now?(): number;
  schedule?(callback: () => void, delay: number): () => void;
}) {
  const core = {
    getCurrentDataOwnerId: () => getActiveDataOwnerPushStamp().dataOwnerId,
    getCurrentUserId: ports.readCloudUserId,
    userDataDir: getUserDataDir,
    listIgnoredAutoSyncSkills, ignoreAutoSyncSkill, clearIgnoredAutoSyncSkill, isKnownAutoSyncCandidateSkill,
  };
  const ready = new Map<string, () => void>();
  const expirations = new Map<string, () => void>();
  const finishing = new Map<string, Promise<{ complete: boolean; removed: boolean; busy?: boolean }>>();
  const executing = new Map<string, ExecutionLease>();
  const now = ports.now ?? Date.now;
  const schedule = ports.schedule ?? ((work, delay) => {
    const timer = setTimeout(work, delay).unref();
    return () => clearTimeout(timer);
  });
  const boundaries = { owner: 0, profile: 0 };
  const isDraining = (kind?: keyof typeof boundaries) => kind ? boundaries[kind] > 0 : boundaries.owner + boundaries.profile > 0;

  function admit() {
    if (isDraining()) throwIpcError('PRECONDITION_FAILED', 'Skill uninstall handoff in progress');
  }

  async function handoff<T>(kind: keyof typeof boundaries, transition: () => T, stopSnapshotWrites?: () => Promise<void>): Promise<T> {
    boundaries[kind]++;
    ready.clear();
    const leases = [...executing.values()];
    const deadline = Promise.withResolvers<void>();
    const cancel = leases.length && schedule(() => {
      for (const lease of leases) lease.release();
      deadline.resolve();
    }, Math.min(NATIVE_TRASH_TTL_MS, Math.max(0, ...leases.map(lease => lease.expiresAt - now()))) + HANDOFF_RECOVERY_GRACE_MS);
    try {
      await Promise.all([
        leases.length && Promise.race([Promise.all(leases.map(lease => lease.done)), deadline.promise]),
        stopSnapshotWrites?.(),
      ]);
      return transition();
    } finally {
      if (cancel) cancel();
      boundaries[kind]--;
    }
  }

  function scope(owner: HostIpcOwnerStamp, signal?: AbortSignal, drainingLease?: () => boolean): UninstallScope {
    const generation = ports.profileHoldGeneration();
    const check = () => {
      const admitted = drainingLease?.();
      if (!owner.dataOwnerId || !ports.isOwnerCurrent(owner)
        || (ports.isOwnerBoundaryPending() && !(isDraining('owner') && admitted))) {
        throwIpcError('OWNER_CHANGED', 'Skill uninstall account changed');
      }
      signal?.throwIfAborted();
      if (!admitted) ports.assertWritable();
      if (generation !== ports.profileHoldGeneration()) {
        throwIpcError('PRECONDITION_FAILED', 'Profile availability changed; retry');
      }
    };
    check();
    return { owner, check };
  }

  function native(ctx: HostIpcHandlerContext) {
    if (!ctx.nativeHostInstance || !ctx.callerDocument) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Skill uninstall requires an attached native window');
    }
    return { hostInstance: ctx.nativeHostInstance, document: ctx.callerDocument };
  }

  function inspectLegacyState(
    cleanup: UninstallCleanup,
    allowRebootDevDrift = true,
    prePinned?: PinnedUninstallIdentities,
  ): { readonly state: 'cleanup' | 'abandon-link' | 'confirm' | null; readonly pinned?: PinnedUninstallIdentities } {
    if (cleanup.phase === 'completed' || cleanup.cancelledBeforeTrash) {
      return { state: 'cleanup', pinned: prePinned };
    }
    const driftOptions = allowRebootDevDrift ? { allowRebootDevDrift: true } : undefined;
    let op: ReturnType<typeof inspectFileIdentity>;
    try { op = inspectFileIdentity(cleanup.operationPath, cleanup.operationIdentity, false, driftOptions); }
    catch { op = { state: 'unknown', live: null }; }
    if (prePinned?.operation && op.live !== prePinned.operation) {
      return { state: null, pinned: prePinned };
    }
    if (op.state === 'missing') return { state: 'cleanup', pinned: prePinned };
    if (cleanup.linkOnly && cleanup.phase === 'prepared') {
      try {
        const link = cleanup.links.find(link => link.path === cleanup.operationPath);
        if (op.state === 'same' && op.live && link && fs.readlinkSync(link.path) === link.value) {
          const src = inspectFileIdentity(link.path, cleanup.sourceIdentity, true, driftOptions);
          if (prePinned?.source && src.live !== prePinned.source) {
            return { state: null, pinned: prePinned };
          }
          if (src.state === 'same' && src.live) {
            return { state: 'cleanup', pinned: { operation: op.live, source: src.live } };
          }
        }
      } catch { }
      if (prePinned?.operation || prePinned?.source) return { state: null, pinned: prePinned };
      return { state: 'abandon-link' };
    }
    if (op.state === 'same' && op.live && cleanup.phase === 'prepared' && !cleanup.linkOnly
      && cleanup.operationPath === cleanup.resolved) {
      return { state: 'confirm', pinned: { operation: op.live, source: op.live } };
    }
    return { state: null, pinned: prePinned };
  }

  function legacyState(cleanup: UninstallCleanup, allowRebootDevDrift = true) {
    return inspectLegacyState(cleanup, allowRebootDevDrift).state;
  }

  async function finish(
    token: string,
    current: UninstallScope,
    allowRebootDevDrift = false,
    prePinned?: PinnedUninstallIdentities,
  ) {
    current.check();
    const pending = finishing.get(token);
    if (pending) return pending;
    const result = finishOnce(token, current, allowRebootDevDrift, prePinned);
    finishing.set(token, result);
    try { return await result; }
    catch (error) {
      try {
        if (!nativeTrashLockBusy(token)) executing.get(token)?.release();
      } catch { }
      throw error;
    } finally { finishing.delete(token); }
  }

  async function finishOnce(
    token: string,
    current: UninstallScope,
    allowRebootDevDrift = false,
    prePinned?: PinnedUninstallIdentities,
  ) {
    current.check();
    const cleanup = readUninstallCleanup(token, false);
    if (!cleanup) {
      executing.get(token)?.release();
      return { complete: true, removed: false };
    }
    if (cleanup.ownerId !== current.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Skill uninstall account changed');
    const trash = cleanup.nativeTrash;
    const legacyInspection = !trash ? inspectLegacyState(cleanup, allowRebootDevDrift, prePinned) : null;
    const legacy = legacyInspection?.state ?? null;
    if (!trash && !legacy) return { complete: false, removed: false };
    if (trash?.stageIdentity && nativeTrashLockBusy(token)) return { complete: false, removed: false, busy: true };
    ready.delete(token);
    const matchIdentity = (live: string | null, expected: string) =>
      allowRebootDevDrift ? samePersistedFileIdentity(live, expected) : live === expected;
    const driftOptions = allowRebootDevDrift ? { allowRebootDevDrift: true } : undefined;
    let pinned: PinnedUninstallIdentities | undefined = legacyInspection?.pinned ?? prePinned;
    let isTrashParentStable: (() => boolean) | null = null;
    if (trash) {
      const parent = path.dirname(cleanup.operationPath);
      const liveParent = fileIdentity(parent);
      if (fs.realpathSync.native(parent) !== parent || !matchIdentity(liveParent, trash.parentIdentity)) {
        return { complete: false, removed: false };
      }
      const liveParentDev = fileIdentityDev(liveParent);
      const recordedParentDev = fileIdentityDev(trash.parentIdentity);
      const sameVolumeAsParent = (live: string | null, expected: string) => {
        if (!allowRebootDevDrift || !live) return true;
        const expectedDev = fileIdentityDev(expected);
        if (recordedParentDev !== null && expectedDev === recordedParentDev) {
          return fileIdentityDev(live) === liveParentDev;
        }
        return true;
      };
      const isLiveParentStable = () => {
        try {
          return fs.realpathSync.native(parent) === parent && fileIdentity(parent) === liveParent;
        } catch {
          return false;
        }
      };
      isTrashParentStable = isLiveParentStable;
      if (trash.stageIdentity) {
        const stage = nativeTrashStage(cleanup.operationPath, token);
        const identity = fileIdentity(stage);
        if (
          identity &&
          (!matchIdentity(identity, trash.stageIdentity) ||
            !sameVolumeAsParent(identity, trash.stageIdentity) ||
            fs.realpathSync.native(stage) !== stage)
        ) {
          return { complete: false, removed: false };
        }
        if (identity) {
          const staged = path.join(stage, path.basename(cleanup.operationPath));
          const { state: status, live: liveStaged } = inspectFileIdentity(staged, cleanup.operationIdentity, false, driftOptions);
          if (status === 'same') {
            if (!liveStaged || !sameVolumeAsParent(liveStaged, cleanup.operationIdentity)) {
              return { complete: false, removed: false };
            }
            const original = cleanup.operationPath;
            const liveOriginal = fileIdentity(original);
            const atOriginal = liveOriginal === null
              ? 'missing'
              : liveOriginal === liveStaged
                ? 'same'
                : 'different';
            const stat = fs.lstatSync(staged, { bigint: true });
            current.check();
            if (!isLiveParentStable() || fileIdentity(stage) !== identity || fileIdentity(staged) !== liveStaged) {
              return { complete: false, removed: false };
            }
            try {
              if (stat.isFile()) {
                if (atOriginal === 'missing') fs.linkSync(staged, original);
                else if (atOriginal !== 'same') return { complete: false, removed: false };
                fs.unlinkSync(staged);
              } else if (stat.isDirectory() && atOriginal === 'missing') fs.renameSync(staged, original);
              else return { complete: false, removed: false };
            } catch (error) {
              if (['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) return { complete: false, removed: false };
              throw error;
            }
            pinned = { operation: liveStaged, source: liveStaged };
          } else if (status !== 'missing') return { complete: false, removed: false };
          current.check();
          if (!isLiveParentStable() || fileIdentity(stage) !== identity) {
            return { complete: false, removed: false };
          }
          fs.rmdirSync(stage);
        }
      }
      if (!pinned?.operation) {
        const opCheck = inspectFileIdentity(cleanup.operationPath, cleanup.operationIdentity, false, driftOptions);
        if (opCheck.state === 'same' && opCheck.live) {
          if (!sameVolumeAsParent(opCheck.live, cleanup.operationIdentity)) {
            return { complete: false, removed: false };
          }
          pinned = { operation: opCheck.live, source: opCheck.live };
        }
      }
    }
    const removed = fileIdentity(cleanup.operationPath) === null;
    const complete = await retryUninstallCleanup(
      core,
      token,
      () => {
        current.check();
        return isTrashParentStable ? isTrashParentStable() : true;
      },
      Boolean(trash),
      true,
      legacy === 'abandon-link',
      allowRebootDevDrift,
      pinned,
    );
    current.check();
    if (complete) {
      executing.get(token)?.release();
      expirations.get(token)?.();
      expirations.delete(token);
    }
    if (complete && removed && trash?.project) {
      void ports.refreshProject?.(current.owner, trash.project).catch(ports.onError);
    }
    return { complete, removed };
  }

  function queueRecovery(token: string, owner: HostIpcOwnerStamp, delay: number, attempt = 0, allowRebootDevDrift = false) {
    expirations.get(token)?.();
    const recoverExpired = async () => {
      expirations.delete(token);
      const lease = executing.get(token);
      if (lease && lease.expiresAt > now()) {
        queueRecovery(token, owner, lease.expiresAt - now(), attempt, allowRebootDevDrift);
        return;
      }
      ready.delete(token);
      try {
        const { busy } = await finish(token, scope(owner, undefined, () =>
          Boolean(lease && executing.get(token) === lease && isDraining())), allowRebootDevDrift);
        if (busy && attempt < 6) queueRecovery(token, owner, Math.min(2_000, 50 * 2 ** attempt), attempt + 1, allowRebootDevDrift);
      } catch (error) { ports.onError(error); }
      finally { lease?.release(); }
    };
    const cancel = schedule(() => { void recoverExpired(); }, delay);
    expirations.set(token, cancel);
  }

  async function recover(owner: HostIpcOwnerStamp, instance: string) {
    const current = scope(owner);
    for (const receipt of listUninstallCleanups({ repair: false })) {
      const trash = receipt.nativeTrash;
      const allowRebootDevDrift = !trash || trash.hostInstance !== instance;
      const legacy = !trash ? inspectLegacyState(receipt, allowRebootDevDrift) : null;
      if (receipt.ownerId !== owner.dataOwnerId || (!trash && legacy?.state !== 'cleanup') || (trash &&
        trash.hostInstance === instance && trash.ownerGeneration === owner.ownerGeneration
        && trash.holdGeneration === ports.profileHoldGeneration() && trash.expiresAt > now()
      )) continue;
      current.check();
      try {
        if ((await finish(receipt.token, current, allowRebootDevDrift, legacy?.pinned)).busy) {
          queueRecovery(receipt.token, owner, 50, 0, allowRebootDevDrift);
        }
      } catch (error) { ports.onError(error); }
    }
  }

  async function prepare(ctx: HostIpcHandlerContext, current: UninstallScope, target: LocalSkillTarget, checkGrant: () => void, project?: string) {
    const binding = native(ctx);
    current.check();
    const check = () => {
      admit();
      current.check();
      checkGrant();
    };
    const holdGeneration = ports.profileHoldGeneration();
    const expiresAt = now() + NATIVE_TRASH_TTL_MS;
    const parentIdentity = fileIdentity(path.dirname(target.operationPath));
    if (!parentIdentity) throwIpcError('PRECONDITION_FAILED', 'Skill installation root changed');
    const result = await uninstall(core, target.sourcePath, target, () => { check(); return true; }, undefined, {
      ...binding, ownerGeneration: ctx.owner.ownerGeneration, holdGeneration, expiresAt, parentIdentity, claimed: false, project,
    });
    if (!result.success || !result.cleanupToken) {
      check();
      throwIpcError('PRECONDITION_FAILED', 'Skill uninstall could not be prepared; refresh and retry');
    }
    const token = result.cleanupToken;
    ready.set(token, checkGrant);
    queueRecovery(token, ctx.owner, Math.max(0, expiresAt - now()));
    check();
    return { success: true, token };
  }

  function readForWindow(ctx: HostIpcHandlerContext, token: string) {
    const binding = native(ctx);
    if (!isSkillMutationToken(token)) throwIpcError('INVALID_PARAMS', 'Invalid Skill uninstall receipt');
    const cleanup = readUninstallCleanup(token, false);
    const trash = cleanup?.nativeTrash;
    if (!cleanup || !trash || trash.document !== binding.document || trash.hostInstance !== binding.hostInstance) {
      throwIpcError('PRECONDITION_FAILED', 'Skill uninstall receipt is unavailable');
    }
    if (cleanup.ownerId !== ctx.owner.dataOwnerId || trash.ownerGeneration !== ctx.owner.ownerGeneration) {
      throwIpcError('OWNER_CHANGED', 'Skill uninstall account changed');
    }
    return { cleanup, trash };
  }

  function authorize(ctx: HostIpcHandlerContext, token: string, identity: string, nonce: string, begin: boolean) {
    admit();
    const current = scope(ctx.owner, ctx.signal);
    const { cleanup, trash } = readForWindow(ctx, token);
    const check = ready.get(token);
    if (!check || cleanup.phase !== 'pending-trash' || trash.claimed !== begin || trash.stageIdentity || trash.expiresAt <= now()
      || trash.holdGeneration !== ports.profileHoldGeneration() || cleanup.operationIdentity !== identity
      || fileIdentity(path.dirname(cleanup.operationPath)) !== trash.parentIdentity) {
      throwIpcError('PRECONDITION_FAILED', 'Skill uninstall receipt expired or was already used');
    }
    const lock = readNativeTrashLock(token);
    if (lock?.document !== trash.document || lock.nonce !== nonce || (begin && trash.lockNonce !== nonce)) {
      throwIpcError('PRECONDITION_FAILED', 'Native Skill uninstall lock changed');
    }
    check();
    assertNativeSkillTrashTarget(cleanup.operationPath, identity);
    current.check();
    return { cleanup, trash };
  }

  function claim(ctx: HostIpcHandlerContext, token: string, identity: string, nonce: string) {
    const { cleanup, trash } = authorize(ctx, token, identity, nonce, false);
    writeUninstallCleanup({ ...cleanup, nativeTrash: { ...trash, claimed: true, lockNonce: nonce } });
    return { success: true, path: cleanup.operationPath, identity, parentIdentity: trash.parentIdentity, expiresAt: trash.expiresAt };
  }

  function begin(ctx: HostIpcHandlerContext, token: string, identity: string, nonce: string) {
    const { cleanup, trash } = authorize(ctx, token, identity, nonce, true);
    const stage = nativeTrashStage(cleanup.operationPath, token);
    fs.mkdirSync(stage, { mode: 0o700 });
    const stageIdentity = fileIdentity(stage);
    if (!stageIdentity) throwIpcError('PRECONDITION_FAILED', 'Skill trash staging directory changed');
    const expiresAt = now() + NATIVE_TRASH_TTL_MS;
    try { writeUninstallCleanup({ ...cleanup, nativeTrash: { ...trash, stageIdentity, expiresAt } }); }
    catch (error) {
      if (fileIdentity(stage) === stageIdentity) fs.rmdirSync(stage);
      throw error;
    }
    queueRecovery(token, ctx.owner, NATIVE_TRASH_TTL_MS);
    const done = Promise.withResolvers<void>();
    const lease: ExecutionLease = { done: done.promise, expiresAt, release() {
      if (executing.get(token) !== lease) return;
      executing.delete(token);
      done.resolve();
    } };
    executing.set(token, lease);
    return { success: true, stageIdentity, expiresAt };
  }

  async function settle(ctx: HostIpcHandlerContext, token: string) {
    const { trash } = readForWindow(ctx, token);
    const lease = executing.get(token);
    const maySettle = () => Boolean(lease && executing.get(token) === lease && lease.expiresAt > now());
    if (!trash.stageIdentity || !lease || lease.expiresAt !== trash.expiresAt || !maySettle()) {
      throwIpcError('PRECONDITION_FAILED', 'Skill trash execution lease expired');
    }
    const current = scope(ctx.owner, ctx.signal, () => isDraining() && maySettle());
    if (!isDraining() && trash.holdGeneration !== ports.profileHoldGeneration()) {
      throwIpcError('PRECONDITION_FAILED', 'Profile availability changed; retry');
    }
    try {
      const { complete, removed, busy } = await finish(token, { ...current, check() {
        if (!maySettle()) throwIpcError('PRECONDITION_FAILED', 'Skill trash execution lease expired');
        current.check();
      } }, false);
      if (busy) throwIpcError('PRECONDITION_FAILED', 'Native Skill trash is still in use');
      return { success: removed, ...(complete ? {} : { cleanupToken: token }) };
    } finally {
      if (!nativeTrashLockBusy(token)) lease.release();
    }
  }

  async function retry(ctx: HostIpcHandlerContext, token: string, authorizeSource: (source: string) => Promise<void>) {
    admit();
    const current = scope(ctx.owner, ctx.signal);
    const binding = native(ctx);
    if (!isSkillMutationToken(token)) throwIpcError('INVALID_PARAMS', 'Invalid Skill uninstall receipt');
    const cleanup = readUninstallCleanup(token, false);
    if (!cleanup) return { complete: false };
    if (cleanup.ownerId !== ctx.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Skill uninstall account changed');
    if (ready.has(token) && cleanup.nativeTrash && cleanup.nativeTrash.expiresAt > now()
      && cleanup.nativeTrash.hostInstance === binding.hostInstance
      && cleanup.nativeTrash.ownerGeneration === ctx.owner.ownerGeneration
      && cleanup.nativeTrash.holdGeneration === ports.profileHoldGeneration()) return { complete: false };
    const allowRebootDevDrift = !cleanup.nativeTrash || cleanup.nativeTrash.hostInstance !== binding.hostInstance;
    const legacy = !cleanup.nativeTrash ? inspectLegacyState(cleanup, allowRebootDevDrift) : null;
    if (legacy?.state === 'confirm') await authorizeSource(cleanup.operationPath);
    current.check();
    if (finishing.has(token) || !readUninstallCleanup(token, false)) return { complete: false };
    const { complete } = await finish(token, current, allowRebootDevDrift, legacy?.pinned);
    return { complete, ...(legacy?.state === 'confirm' && complete ? { source: cleanup.operationPath } : {}) };
  }

  return { native, scope, prepare, claim, begin, settle, retry, recover, handoff, legacyState,
    isDraining };
}

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { HostIpcHandlerContext, HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { DownloadOptions, DownloadResult } from '../../../desktop/src/main/downloader/types.js';
import { readBoundedFileNoFollowWithStat } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { loadPackageFromPath } from '../../../desktop/src/main/skillhub/importLocalSkill.js';
import { inspectSkillInstallRoot, installIdentity } from '../../../desktop/src/main/skillhub/installStage.js';
import { install, type InstallParams, type InstallProgressEvent } from '../../../desktop/src/main/skillhub/installService.js';
import { runInstallTransaction, recoverSkillInstalls, type InstallTransactionGuard } from '../../../desktop/src/main/skillhub/installTransaction.js';
import { acquireSharedSkillMutationLease } from '../../../desktop/src/main/skillhub/sharedMutationLease.js';
import { tryAcquireSkillInstallLock, skillInstallLockKey } from '../../../desktop/src/main/skillhub/installLock.js';
import { isValidImportSkillName } from '../../../desktop/src/main/skillhub/importLocalSkill.pure.js';
import type { SkillhubMarketFetcher } from '../../../desktop/src/main/skillhub/marketService.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { clearIgnoredAutoSyncSkill } from '../../../desktop/src/main/skillhub/autoSyncPreferences.js';

type Binding = { document: string; instance: string; owner: HostIpcOwnerStamp };
type DestinationInput = { installPath?: string; destinationGrantToken?: string };
type ImportInput = DestinationInput & { grantToken: string; force?: boolean };
type DestinationGrant = Binding & { installPath: string; root: string; identity: string; until: number; generation: number };
type SelectedDestination = Pick<DestinationGrant, 'root' | 'identity'> & { check(): void };
interface ImportGrant extends Binding {
  path: string;
  identity: string;
  until: number;
  busy: boolean;
}

const sameBinding = (a: Binding, b: Binding) => a.document === b.document && a.instance === b.instance
  && a.owner.dataOwnerId === b.owner.dataOwnerId && a.owner.ownerGeneration === b.owner.ownerGeneration;

function native(ctx: HostIpcHandlerContext): Binding {
  if (!ctx.nativeHostInstance || !ctx.callerDocument) throwIpcError('UNSUPPORTED_CAPABILITY', 'A trusted native window is required');
  return { document: ctx.callerDocument, instance: ctx.nativeHostInstance, owner: ctx.owner };
}

export function createSkillhubInstall(ports: {
  checkOwner(owner: HostIpcOwnerStamp): void;
  assertWritable(): void;
  profileHoldGeneration(): number;
  readCloudUserId(): string | null;
  canUseCloud(): boolean;
  download?(options: DownloadOptions, check: () => void): Promise<DownloadResult>;
  progress?(binding: Binding, progress: InstallProgressEvent): void;
  onInstalled?(owner: HostIpcOwnerStamp, target: string): Promise<void>;
  checkSource(ctx: HostIpcHandlerContext, source: string): void;
  checkDestinationRoot(ctx: HostIpcHandlerContext, directory: string, root: string): void;
  destination(ctx: HostIpcHandlerContext, name: string, path: string | undefined, guard: Pick<InstallTransactionGuard, 'ownerId' | 'check' | 'settle'>,
    selected?: SelectedDestination):
    Promise<{ target: string; guard: InstallTransactionGuard }>;
  onError(error: unknown): void;
}) {
  const grants = new Map<string, ImportGrant>();
  const destinations = new Map<string, DestinationGrant>();
  const active = new Map<string, Binding & { controller: AbortController; done: Promise<void>; committed: boolean }>();
  const notifyInstalled = (owner: HostIpcOwnerStamp, target: string) => {
    void ports.onInstalled?.(owner, target).catch(ports.onError);
  };
  function scope(owner: HostIpcOwnerStamp, signal?: AbortSignal) {
    const ownerId = owner.dataOwnerId;
    if (!ownerId) throwIpcError('OWNER_CHANGED', 'Skill install account changed');
    const generation = ports.profileHoldGeneration();
    const settle = () => {
      ports.checkOwner(owner);
      ports.assertWritable();
      if (generation !== ports.profileHoldGeneration()) throwIpcError('PRECONDITION_FAILED', 'Profile availability changed; retry');
    };
    const check = () => { settle(); signal?.throwIfAborted(); };
    check();
    return { ownerId, check, settle };
  }
  async function recover(owner: HostIpcOwnerStamp) {
    const current = scope(owner);
    return recoverSkillInstalls(current.ownerId, current.settle, ports.onError, target => notifyInstalled(owner, target));
  }
  async function drain() {
    const installs = [...active.values()];
    for (const { controller } of installs) controller.abort();
    await Promise.all(installs.map(install => install.done));
  }

  function pickDestination(ctx: HostIpcHandlerContext, { directory, root, identity, name }: { directory: string; root: string; identity: string; name: string }) {
    const caller = native(ctx);
    const generation = ports.profileHoldGeneration();
    const current = scope(ctx.owner, ctx.signal);
    if (!isValidImportSkillName(name)) throwIpcError('INVALID_PARAMS', 'Invalid Skill name');
    const selected = inspectSkillInstallRoot(directory);
    if (root !== selected.root || identity !== selected.identity) {
      throwIpcError('PRECONDITION_FAILED', 'Selected Skill directory changed; select again');
    }
    ports.checkDestinationRoot(ctx, directory, selected.root);
    const installPath = path.join(directory, '.agents', 'skills', name);
    current.check();
    const now = Date.now();
    for (const [token, grant] of destinations) if (grant.until <= now) destinations.delete(token);
    if (destinations.size >= 64) destinations.delete(destinations.keys().next().value!);
    const destinationGrantToken = randomUUID();
    destinations.set(destinationGrantToken, { ...caller, ...selected, installPath, until: now + 600_000, generation });
    return { success: true, installPath, destinationGrantToken };
  }

  function selectedDestination(input: DestinationInput, caller: Binding, name: string): SelectedDestination | undefined {
    const token = input.destinationGrantToken;
    if (token === undefined) return undefined;
    const grant = destinations.get(token);
    if (!grant || !sameBinding(grant, caller) || input.installPath !== grant.installPath || path.basename(grant.installPath) !== name) {
      throwIpcError('PERMISSION_DENIED', 'Selected Skill directory is not authorized for this install');
    }
    const check = () => {
      if (destinations.get(token) !== grant || grant.until <= Date.now() || grant.generation !== ports.profileHoldGeneration()) {
        throwIpcError('PRECONDITION_FAILED', 'Selected Skill directory authorization expired; select again');
      }
    };
    check();
    return { root: grant.root, identity: grant.identity, check };
  }

  async function market(ctx: HostIpcHandlerContext, input: InstallParams & DestinationInput, fetch: SkillhubMarketFetcher) {
    const caller = native(ctx);
    const current = scope(ctx.owner, ctx.signal);
    const { name } = input;
    if (!isValidImportSkillName(name)) throwIpcError('INVALID_PARAMS', 'Invalid Skill name');
    const key = skillInstallLockKey(name);
    if (active.has(key)) throwIpcError('PRECONDITION_FAILED', 'Skill installation is already in progress');
    const controller = new AbortController();
    const signal = AbortSignal.any([ctx.signal, controller.signal]);
    const done = Promise.withResolvers<void>();
    const operation = { ...caller, controller, done: done.promise, committed: false };
    active.set(key, operation);
    try {
      const admitted = await ports.destination(ctx, name, input.installPath, current, selectedDestination(input, caller, name));
      if (signal.aborted) return { success: false, errorCode: 'CANCELLED', message: '已取消' };
      const download = ports.download;
      if (!download) throwIpcError('UNSUPPORTED_CAPABILITY', 'Skill package downloads are unavailable');
      const result = await install({
        userDataDir: getUserDataDir,
        getCurrentUserId: ports.readCloudUserId,
        getCurrentDataOwnerId: () => { ports.checkOwner(ctx.owner); return current.ownerId; },
        canUseSkillHubCloud: ports.canUseCloud,
        clearIgnoredAutoSyncSkill,
        fetch: (route, options) => { current.check(); return fetch(route, options); },
        download: (options, beforeRequest) => download(options, beforeRequest ?? admitted.guard.check),
      }, { ...input, autoSync: false }, event => {
        try { current.check(); } catch { return; }
        ports.progress?.(caller, event);
      }, undefined, { ...admitted, signal, committed: () => { operation.committed = true; } });
      if (result.success) {
        if (input.destinationGrantToken !== undefined) destinations.delete(input.destinationGrantToken);
        notifyInstalled(ctx.owner, admitted.target);
      }
      current.check();
      return result;
    } finally {
      active.delete(key);
      done.resolve();
    }
  }

  function cancel(ctx: HostIpcHandlerContext, name: string) {
    const caller = native(ctx);
    scope(ctx.owner, ctx.signal);
    const original = active.get(skillInstallLockKey(name));
    if (!original || !sameBinding(original, caller) || original.controller.signal.aborted || original.committed) return { success: false };
    original.controller.abort();
    return { success: true };
  }

  async function readPackage(ctx: HostIpcHandlerContext, source: string, expected?: string) {
    ports.checkSource(ctx, source);
    const identity = installIdentity(source, false);
    if (!identity || (expected && identity !== expected)) throwIpcError('PRECONDITION_FAILED', 'Selected Skill package changed; select again');
    const limit = path.extname(source).toLowerCase() === '.md' ? 2 * 1024 * 1024 : 200 * 1024 * 1024;
    const read = await readBoundedFileNoFollowWithStat(source, limit, { nonBlocking: true, rejectHardLinks: true, containWithin: path.dirname(source) });
    if (!read || !read.stat.ino || installIdentity(source, false) !== identity) {
      throwIpcError('PRECONDITION_FAILED', 'Selected Skill package could not be verified');
    }
    const stat = read.stat;
    if ([stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') !== identity) {
      throwIpcError('PRECONDITION_FAILED', 'Selected Skill package changed; select again');
    }
    return { identity, opened: await loadPackageFromPath(source, read.bytes) };
  }

  async function pick(ctx: HostIpcHandlerContext, filePath: string) {
    const caller = native(ctx);
    const { identity, opened } = await readPackage(ctx, filePath);
    ports.checkSource(ctx, filePath);
    if (!opened.ok) return { success: false, errorCode: opened.errorCode, message: opened.message };
    const now = Date.now();
    for (const [token, grant] of grants) if (grant.until <= now && !grant.busy) grants.delete(token);
    if (grants.size >= 64) {
      const first = [...grants].find(([, grant]) => !grant.busy);
      if (!first) throwIpcError('PRECONDITION_FAILED', 'Skill picker is busy');
      grants.delete(first[0]);
    }
    const grantToken = randomUUID();
    grants.set(grantToken, { ...caller, identity, path: filePath, until: now + 600_000, busy: false });
    return { success: true, canceled: false, grantToken, ...opened.pkg.metadata };
  }

  async function importLocal(ctx: HostIpcHandlerContext, input: ImportInput) {
    const caller = native(ctx);
    const current = scope(ctx.owner, ctx.signal);
    const grant = grants.get(input.grantToken);
    if (!grant || grant.busy || !sameBinding(grant, caller) || grant.until <= Date.now()) {
      throwIpcError('PERMISSION_DENIED', 'The selected Skill package is no longer authorized');
    }
    grant.busy = true;
    try {
      const { opened } = await readPackage(ctx, grant.path, grant.identity);
      if (!opened.ok) return { success: false, errorCode: opened.errorCode, message: opened.message };
      const { metadata, materialize } = opened.pkg;
      const { name, version } = metadata;
      const authorId = ports.readCloudUserId() ?? '';
      const { guard, target } = await ports.destination(ctx, name, input.installPath, current, selectedDestination(input, caller, name));
      if (guard.original && !input.force) {
        return { success: false, errorCode: 'CONFLICT_USER_OWNED', message: 'Skill destination already exists' };
      }
      const release = tryAcquireSkillInstallLock(name, 'local-import');
      if (!release) throwIpcError('PRECONDITION_FAILED', 'Skill installation is already in progress');
      try {
        const check = () => {
          guard.check();
          ports.checkSource(ctx, grant.path);
          if (grant.until <= Date.now() || installIdentity(grant.path, false) !== grant.identity) {
            throwIpcError('PRECONDITION_FAILED', 'Selected Skill package changed; select again');
          }
        };
        const lease = await acquireSharedSkillMutationLease([name], undefined, {
          beforeAttempt: check, beforeSettlement: guard.settle,
        });
        if (!lease) throwIpcError('PRECONDITION_FAILED', 'Skill installation is already in progress');
        try {
          const now = Math.floor(Date.now() / 1000);
          await runInstallTransaction({ ...guard, check }, lease, target, materialize, folderHash => ({
            version, authorId, folderHash, installedAt: now, updatedAt: now, origin: 'imported',
          }), { name });
          grants.delete(input.grantToken);
          if (input.destinationGrantToken !== undefined) destinations.delete(input.destinationGrantToken);
          notifyInstalled(ctx.owner, target);
          return { success: true, ...metadata, absolutePath: target };
        } finally { await lease(); }
      } finally { release(); }
    } finally { grant.busy = false; }
  }

  return { market, cancel, pick, pickDestination, importLocal, recover, drain, clearGrants() {
    grants.clear();
    destinations.clear();
    for (const install of active.values()) install.controller.abort();
  } };
}

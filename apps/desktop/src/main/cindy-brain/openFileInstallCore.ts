import { selectLocalFile, type SelectedLocalFile } from '../cindy-files/localFileActionsCore.js';
import { randomUUID } from 'node:crypto';
import type { PendingCindyFileInstall } from '../../shared/cindyFile';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';

export type CindyPackageOpenResolution =
  | { kind: 'package'; targetPath: string }
  | { kind: 'not-package' }
  | { kind: 'blocked' };

interface CindyInstallRequest<Target> {
  id: string;
  target: Target | null;
  owner: DataOwnerPushStamp | null;
  document?: object;
  readOwner: () => DataOwnerPushStamp | null;
}

interface CindyInstallPorts<Target> {
  document(target: Target): object | null | undefined;
  readTargetId(target: Target): number | null;
  notifyTarget(target: Target): void;
  reportNotificationFailure(): void;
}

export function createPendingCindyInstallQueue<Target>(ports: CindyInstallPorts<Target>) {
  type InstallRequest = CindyInstallRequest<Target>;
  const validatingCindyInstalls = new Set<InstallRequest>();
  let pendingCindyInstall: (InstallRequest & { filePath: string; selection: SelectedLocalFile }) | null = null;

  function refreshInstallContext(request: InstallRequest): DataOwnerPushStamp | null | 'stale' {
    if (request.target !== null && ports.readTargetId(request.target) === null) return 'stale';
    let awaitingDocument = false;
    if (request.target !== null) {
      const current = ports.document(request.target);
      if (current === null || (request.document && request.document !== current)) return 'stale';
      if (current) request.document = current;
      else awaitingDocument = true;
    }
    const owner = request.readOwner();
    if (!owner) return null;
    if (request.owner && (request.owner.dataOwnerId !== owner.dataOwnerId
      || request.owner.ownerGeneration !== owner.ownerGeneration)) return 'stale';
    if (!owner.dataOwnerId) return null;
    request.owner ??= owner;
    return awaitingDocument ? null : owner;
  }

  function readyPendingCindyInstall(senderId?: number) {
    const pending = pendingCindyInstall;
    if (!pending) return null;
    const owner = refreshInstallContext(pending);
    if (owner === 'stale' || !pending.selection.current()) {
      pendingCindyInstall = null;
      return null;
    }
    const target = pending.target;
    if (!owner || target === null) return null;
    if (senderId !== undefined && ports.readTargetId(target) !== senderId) return null;
    return { id: pending.id, filePath: pending.filePath, target, owner, selection: pending.selection };
  }

  function notifyPendingCindyInstall(): void {
    try {
      for (const request of validatingCindyInstalls) {
        if (refreshInstallContext(request) === 'stale') validatingCindyInstalls.delete(request);
      }
      const pending = readyPendingCindyInstall();
      if (pending) ports.notifyTarget(pending.target);
    } catch {
      ports.reportNotificationFailure();
    }
  }

  function peekPendingCindyInstall(senderId: number): PendingCindyFileInstall | null {
    const pending = readyPendingCindyInstall(senderId);
    if (!pending) return null;
    return { id: pending.id, filePath: pending.filePath, owner: pending.owner };
  }

  function claimPendingCindyInstall(senderId: number, id: string): string | null {
    return claimSelection(senderId, id)?.filePath ?? null;
  }

  function claimSelection(senderId: number, id: string) {
    const pending = readyPendingCindyInstall(senderId);
    if (pending?.id !== id) return null;
    pendingCindyInstall = null;
    return pending;
  }

  function publishPendingCindyInstall(request: InstallRequest, filePath: string): boolean {
    if (refreshInstallContext(request) === 'stale') return false;
    const selection = selectLocalFile(filePath);
    if (!selection) return false;
    for (const validating of validatingCindyInstalls) {
      validatingCindyInstalls.delete(validating);
      if (validating === request) break;
    }
    pendingCindyInstall = { ...request, filePath, selection };
    notifyPendingCindyInstall();
    return true;
  }

  function queuePendingCindyInstall(
    filePath: string,
    target: Target,
    owner: DataOwnerPushStamp | null,
    readOwner: () => DataOwnerPushStamp | null,
  ): boolean {
    return publishPendingCindyInstall({ id: randomUUID(), target, owner, readOwner }, filePath);
  }

  function attachStartupCindyInstallWindow(target: Target): void {
    if (pendingCindyInstall) pendingCindyInstall.target ??= target;
    for (const request of validatingCindyInstalls) request.target ??= target;
    notifyPendingCindyInstall();
  }

  async function queueOsCindyInstall(
    target: Target | null,
    owner: DataOwnerPushStamp | null,
    readOwner: () => DataOwnerPushStamp | null,
    resolvePackage: () => Promise<CindyPackageOpenResolution>,
  ): Promise<boolean> {
    const request: InstallRequest = { id: randomUUID(), target, owner, readOwner };
    if (refreshInstallContext(request) === 'stale') return false;
    validatingCindyInstalls.add(request);
    try {
      const resolved = await resolvePackage();
      return resolved.kind === 'package' && validatingCindyInstalls.has(request)
        && publishPendingCindyInstall(request, resolved.targetPath);
    } finally {
      validatingCindyInstalls.delete(request);
    }
  }

  return {
    claimSelection, attachStartupCindyInstallWindow, claimPendingCindyInstall, notifyPendingCindyInstall,
    peekPendingCindyInstall, queueOsCindyInstall, queuePendingCindyInstall,
  };
}

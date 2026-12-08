import { randomUUID } from 'node:crypto';

import { ghostFileOpenerMatches } from '@cindy/plugin-protocol';

import {
  getApprovedGhostHostUi,
  ghostInstallApprovalToken,
  type InstalledGhost,
  type PluginFileOpenerPreviewCandidate,
  type PluginFileOpenerPreviewResolution,
} from '../../shared/ghost.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';

export const GHOST_FILE_OPEN_TIMEOUT_MS = 15_000;

export interface GhostFileOpenerDeps {
  listGhosts(): InstalledGhost[];
  instanceId(ghost: InstalledGhost): string;
  isEnabledByUser(instanceId: string): boolean;
  isRunning(instanceId: string): boolean;
  isCurrent(ghost: InstalledGhost): boolean;
  wake(ghost: InstalledGhost): Promise<void>;
  send(instanceId: string, payload: unknown): boolean;
  now?(): number;
  newRequestId?(): string;
  timeoutMs?: number;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}

export type GhostFileOpenOutcome =
  | { handled: true; instanceId: string; name: string }
  | { handled: false; reason: 'no-plugin' | 'declined' | 'timeout' | 'unavailable' };

interface PendingOpen {
  instanceId: string;
  resolve(ok: boolean | null): void;
}

export class GhostFileOpenerSlot {
  private readonly pending = new Map<string, PendingOpen>();

  constructor(private readonly deps: GhostFileOpenerDeps) {}

  candidate(filePath: string): InstalledGhost | null {
    return (
      this.deps.listGhosts().find(
        (ghost) =>
          ghost.enabled &&
          ghost.manifest.node !== undefined &&
          ghost.approval.state === 'approved' &&
          ghostFileOpenerMatches({ extensions: ghost.approvedFileOpenerExtensions ?? [] }, filePath) &&
          this.deps.isEnabledByUser(this.deps.instanceId(ghost)),
      ) ?? null
    );
  }

  async open(filePath: string, requestIsCurrent: () => boolean): Promise<GhostFileOpenOutcome> {
    if (!requestIsCurrent()) return { handled: false, reason: 'unavailable' };
    const ghost = this.candidate(filePath);
    if (!ghost) return { handled: false, reason: 'no-plugin' };
    const instanceId = this.deps.instanceId(ghost);
    const requestId = this.deps.newRequestId?.() ?? randomUUID();
    const now = this.deps.now?.() ?? Date.now();
    const timeoutMs = this.deps.timeoutMs ?? GHOST_FILE_OPEN_TIMEOUT_MS;

    let settle: (ok: boolean | null) => void = () => undefined;
    const answer = new Promise<boolean | null>((resolve) => {
      const timer = setTimeout(() => settle(null), timeoutMs);
      settle = (ok) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve(ok);
      };
    });
    this.pending.set(requestId, { instanceId, resolve: (ok) => settle(ok) });

    try {
      if (!this.deps.isRunning(instanceId)) {
        const woke = await Promise.race([
          this.deps.wake(ghost).then(() => true),
          answer.then(() => false),
        ]);
        if (!woke) return { handled: false, reason: 'timeout' };
      }
      if (!requestIsCurrent() || !this.deps.isCurrent(ghost)) {
        settle(null);
        return { handled: false, reason: 'unavailable' };
      }
      const delivered = this.deps.send(instanceId, {
        type: 'event',
        name: 'open-file',
        requestId,
        ts: now,
        deadline: now + timeoutMs,
        data: { path: filePath },
      });
      if (!delivered) {
        settle(null);
        return { handled: false, reason: 'unavailable' };
      }
    } catch (error) {
      settle(null);
      this.deps.log.warn('plugin file opener unavailable', {
        instanceId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { handled: false, reason: 'unavailable' };
    }

    const ok = await answer;
    if (ok === null) {
      this.deps.log.warn('plugin file opener timed out', { instanceId });
      return { handled: false, reason: 'timeout' };
    }
    if (!ok) return { handled: false, reason: 'declined' };
    return { handled: true, instanceId, name: ghost.manifest.name };
  }

  handleResult(senderInstanceId: string, payload: unknown): void {
    if (!payload || typeof payload !== 'object') return;
    const { requestId, ok } = payload as { requestId?: unknown; ok?: unknown };
    if (typeof requestId !== 'string') return;
    const entry = this.pending.get(requestId);
    if (!entry || entry.instanceId !== senderInstanceId) return;
    entry.resolve(ok === true);
  }
}

export interface PluginSidebarFilePreviewDeps {
  listGhosts(): InstalledGhost[];
  instanceId(ghost: InstalledGhost): string;
  isEnabledByUser(instanceId: string): boolean;
  prefRevision?(): number;
  prefEpoch?(): string;
  ownerStamp(): DataOwnerPushStamp;
  isRequestCurrent(): boolean;
  resolveTarget(filePathOrUrl: string): string | null;
  isPathAllowed(filePath: string): boolean;
  resolveLocalOriginal(input: string, targetPath: string): Promise<string | null>;
}

export async function resolvePluginSidebarFilePreview(
  filePathOrUrl: string,
  hasSessionId: boolean,
  deps: PluginSidebarFilePreviewDeps,
): Promise<PluginFileOpenerPreviewResolution | null> {
  if (typeof filePathOrUrl !== 'string' || filePathOrUrl.length === 0) return null;
  if (!deps.isRequestCurrent()) return null;
  const target = deps.resolveTarget(filePathOrUrl);
  if (target === null || !deps.isPathAllowed(target)) return null;
  const resolvedPath = await deps.resolveLocalOriginal(filePathOrUrl, target);
  if (!resolvedPath || !deps.isRequestCurrent()) return null;

  const candidates: PluginFileOpenerPreviewCandidate[] = [];
  for (const ghost of deps.listGhosts()) {
    if (!ghost.enabled || ghost.approval.state !== 'approved') continue;
    if (ghost.manifest.node === undefined) continue;
    const viewId = ghost.approvedFileOpenerView;
    if (typeof viewId !== 'string' || viewId.length === 0 || ghost.manifest.fileOpener?.view !== viewId) continue;
    const approvedExts = ghost.approvedFileOpenerExtensions ?? [];
    if (!ghostFileOpenerMatches({ extensions: approvedExts }, resolvedPath)) continue;
    const view = getApprovedGhostHostUi(ghost)?.views?.find((v) => v.id === viewId);
    if (!view) continue;
    const scope = view.scope === 'task' ? 'task' : 'global';
    if (scope === 'task' && !hasSessionId) continue;
    const instanceId = deps.instanceId(ghost);
    if (!deps.isEnabledByUser(instanceId)) continue;
    candidates.push({
      instanceId,
      viewId,
      scope,
      approvalToken: ghostInstallApprovalToken(ghost.approval),
    });
  }
  if (candidates.length === 0 || !deps.isRequestCurrent()) return null;
  const prefRevision = deps.prefRevision?.();
  const prefEpoch = deps.prefEpoch?.();
  return {
    filePath: resolvedPath,
    ownerStamp: deps.ownerStamp(),
    ...(prefRevision !== undefined ? { prefRevision } : {}),
    ...(prefEpoch !== undefined ? { prefEpoch } : {}),
    candidates,
  };
}

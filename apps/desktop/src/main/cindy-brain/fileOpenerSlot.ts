import { randomUUID } from 'node:crypto';

import { ghostFileOpenerMatches } from '@cindy/plugin-protocol';

import type { PluginFileOpener } from '../../shared/openPathResult.js';
import type { InstalledGhost } from '../../shared/ghost.js';

export const GHOST_FILE_OPEN_TIMEOUT_MS = 15_000;

export interface GhostFileOpenerDeps {
  listGhosts(): InstalledGhost[];
  instanceId(ghost: InstalledGhost): string;
  isEnabledByUser(instanceId: string, mode: 'manual' | 'automatic'): boolean;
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

  private matches(ghost: InstalledGhost, filePath: string, mode: 'manual' | 'automatic'): boolean {
    return ghost.enabled &&
      ghost.manifest.node !== undefined &&
      ghost.approval.state === 'approved' &&
      ghostFileOpenerMatches({ extensions: ghost.approvedFileOpenerExtensions ?? [] }, filePath) &&
      this.deps.isEnabledByUser(this.deps.instanceId(ghost), mode);
  }

  list(filePath: string): PluginFileOpener[] {
    return this.deps.listGhosts()
      .filter((ghost) => this.matches(ghost, filePath, 'manual'))
      .map((ghost) => ({ instanceId: this.deps.instanceId(ghost), name: ghost.manifest.name }));
  }

  async open(
    filePath: string,
    requestIsCurrent: () => boolean,
    selectedInstanceId?: string,
  ): Promise<GhostFileOpenOutcome> {
    if (!requestIsCurrent()) return { handled: false, reason: 'unavailable' };
    const mode = selectedInstanceId === undefined ? 'automatic' : 'manual';
    const ghost = this.deps.listGhosts().find((item) =>
      (selectedInstanceId === undefined || this.deps.instanceId(item) === selectedInstanceId) &&
      this.matches(item, filePath, mode),
    );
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
      if (!requestIsCurrent() || !this.deps.isCurrent(ghost) || !this.deps.isEnabledByUser(instanceId, mode)) {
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

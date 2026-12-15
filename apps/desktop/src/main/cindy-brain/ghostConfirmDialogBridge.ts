import { PluginLifecycleInvalidated } from './pluginRetirement.js';
import { randomUUID } from 'node:crypto';

import { GHOST_CONFIRM_TIMEOUT_MS } from '../../shared/ghost.js';

export type GhostConfirmOutcome = 'confirmed' | 'declined' | 'timed-out' | 'interrupted';

export interface GhostConfirmPush {
  requestId: string;
  ghostId: string;
  ghostName: string;
  iconDataUrl?: string;
  title?: string;
  body: string;
  download?: import('../../shared/ghost.js').GhostDownloadConfirmDetails;
  confirmText: string | null;
  cancelText: string | null;
  danger: boolean;
}

export interface GhostConfirmDelivery {
  windowId?: number;
  dismiss?(requestId: string): void;
  onClosed?(callback: () => void): () => void;
}

export interface GhostConfirmDialogBridgeDeps {
  sendToWindow(payload: GhostConfirmPush, targetId?: number): boolean | GhostConfirmDelivery;
  timeoutMs?: number;
  now?(): number;
  log?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

interface PendingConfirmEntry {
  reject: (error: Error) => void;
  ghostId: string;
  windowId?: number;
  dismiss?: (requestId: string) => void;
  stopWatching?: () => void;
  resolve: (outcome: GhostConfirmOutcome) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

export class GhostConfirmDialogBridge {
  private readonly pending = new Map<string, PendingConfirmEntry>();

  constructor(private readonly deps: GhostConfirmDialogBridgeDeps) {}

  async request(params: Omit<GhostConfirmPush, 'requestId'>, targetId?: number, signal?: AbortSignal): Promise<boolean> {
    return (await this.requestOutcome(params, targetId, signal)) === 'confirmed';
  }

  requestOutcome(params: Omit<GhostConfirmPush, 'requestId'>, targetId?: number, signal?: AbortSignal): Promise<GhostConfirmOutcome> {
    if (signal?.aborted) return Promise.resolve('interrupted');
    const requestId = randomUUID();
    return new Promise<GhostConfirmOutcome>((resolve, reject) => {
      const delivered = this.deps.sendToWindow({ requestId, ...params }, targetId);
      if (!delivered) {
        reject(new Error('没有可挂靠的宿主窗口'));
        return;
      }
      const delivery: GhostConfirmDelivery = typeof delivered === 'object' ? delivered : {};
      const timeoutMs = this.deps.timeoutMs ?? GHOST_CONFIRM_TIMEOUT_MS;
      const timeoutId = setTimeout(() => {
        this.deps.log?.warn('ghost confirm timed out', {
          ghostId: params.ghostId,
          requestId,
        });
        this.settle(requestId, 'timed-out', true);
      }, timeoutMs);
      const stopWatching = delivery.onClosed?.(() => this.settle(requestId, 'interrupted', false));
      const abort = () => this.settle(requestId, 'interrupted', true);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(requestId, {
        ghostId: params.ghostId,
        windowId: delivery.windowId,
        dismiss: delivery.dismiss,
        stopWatching: () => { stopWatching?.(); signal?.removeEventListener('abort', abort); },
        resolve, reject,
        timeoutId,
      });
      if (signal?.aborted) abort();
    });
  }

  resolve(requestId: string, confirmed: unknown, senderId?: number): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    if (entry.windowId !== undefined && senderId !== undefined && entry.windowId !== senderId) {
      return false;
    }
    if (typeof confirmed !== 'boolean') {
      this.deps.log?.warn('ghost confirm: invalid decision shape, treated as declined', {
        requestId,
      });
    }
    this.settle(requestId, confirmed === true ? 'confirmed' : 'declined', false);
    return true;
  }

  cancelAll(ghostId?: string): void {
    for (const [requestId, entry] of Array.from(this.pending.entries())) {
      if (ghostId !== undefined && entry.ghostId !== ghostId) continue;
      this.settle(requestId, 'interrupted', true);
    }
  }

  invalidate(ghostId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.ghostId !== ghostId) continue;
      this.pending.delete(requestId);
      clearTimeout(entry.timeoutId);
      entry.stopWatching?.();
      try { entry.dismiss?.(requestId); } catch { }
      entry.reject(new PluginLifecycleInvalidated());
    }
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private settle(requestId: string, outcome: GhostConfirmOutcome, dismiss: boolean): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timeoutId);
    entry.stopWatching?.();
    if (dismiss) {
      try {
        entry.dismiss?.(requestId);
      } catch {
      }
    }
    entry.resolve(outcome);
  }
}

let bridgeSingleton: GhostConfirmDialogBridge | null = null;

export function initGhostConfirmDialogBridge(
  deps: GhostConfirmDialogBridgeDeps,
): GhostConfirmDialogBridge {
  bridgeSingleton = new GhostConfirmDialogBridge(deps);
  return bridgeSingleton;
}

export function getGhostConfirmDialogBridge(): GhostConfirmDialogBridge | null {
  return bridgeSingleton;
}

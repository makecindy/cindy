import { randomUUID } from 'node:crypto';

import { GHOST_CONFIRM_TIMEOUT_MS } from '../../shared/ghost.js';

export interface GhostConfirmPush {
  requestId: string;
  ghostId: string;
  ghostName: string;
  iconDataUrl?: string;
  body: string;
  confirmText: string | null;
  cancelText: string | null;
  danger: boolean;
  contentSelectable?: boolean;
}

export interface GhostConfirmDialogBridgeDeps {
  sendToWindow(payload: GhostConfirmPush): boolean;
  timeoutMs?: number;
  now?(): number;
  log?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

interface PendingConfirmEntry {
  ghostId: string;
  resolve: (confirmed: boolean) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

export class GhostConfirmDialogBridge {
  private readonly pending = new Map<string, PendingConfirmEntry>();

  constructor(private readonly deps: GhostConfirmDialogBridgeDeps) {}

  request(params: Omit<GhostConfirmPush, 'requestId'>): Promise<boolean> {
    const requestId = randomUUID();
    return new Promise<boolean>((resolve, reject) => {
      const delivered = this.deps.sendToWindow({ requestId, ...params });
      if (!delivered) {
        reject(new Error('没有可挂靠的宿主窗口'));
        return;
      }
      const timeoutMs = this.deps.timeoutMs ?? GHOST_CONFIRM_TIMEOUT_MS;
      const timeoutId = setTimeout(() => {
        this.deps.log?.warn('ghost confirm timed out (treated as declined)', {
          ghostId: params.ghostId,
          requestId,
        });
        this.settle(requestId, false);
      }, timeoutMs);
      this.pending.set(requestId, { ghostId: params.ghostId, resolve, timeoutId });
    });
  }

  resolve(requestId: string, confirmed: unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    if (typeof confirmed !== 'boolean') {
      this.deps.log?.warn('ghost confirm: invalid decision shape, treated as declined', {
        requestId,
      });
    }
    this.settle(requestId, confirmed === true);
    return true;
  }

  cancelAll(ghostId?: string): void {
    for (const [requestId, entry] of Array.from(this.pending.entries())) {
      if (ghostId !== undefined && entry.ghostId !== ghostId) continue;
      this.settle(requestId, false);
    }
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private settle(requestId: string, confirmed: boolean): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timeoutId);
    entry.resolve(confirmed);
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

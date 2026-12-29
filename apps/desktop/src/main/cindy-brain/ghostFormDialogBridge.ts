import { PluginLifecycleInvalidated } from './pluginRetirement.js';
import { randomUUID } from 'node:crypto';

import { GHOST_FORM_TIMEOUT_MS, type GhostFormAnswer, type GhostFormSpec } from '../../shared/ghostForm.js';

export interface GhostFormPush {
  requestId: string;
  ghostId: string;
  ghostName: string;
  iconDataUrl?: string;
  spec: GhostFormSpec;
}

export interface GhostFormDelivery {
  windowId: number;
  dismiss(requestId: string): void;
  onClosed(callback: () => void): () => void;
}

export interface GhostFormDialogBridgeDeps {
  deliver(payload: GhostFormPush): GhostFormDelivery | null;
  timeoutMs?: number;
  log?: { warn: (msg: string, meta?: Record<string, unknown>) => void };
}

interface PendingFormEntry {
  reject: (error: Error) => void;
  ghostId: string;
  delivery: GhostFormDelivery;
  resolve: (answer: GhostFormAnswer) => void;
  timeoutId: ReturnType<typeof setTimeout>;
  stopWatching: () => void;
}

const CANCEL: GhostFormAnswer = { outcome: 'cancel' };

function readAnswer(raw: unknown): GhostFormAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const outcome = (raw as { outcome?: unknown }).outcome;
  if (outcome === 'submit') return { outcome: 'submit', values: (raw as { values?: unknown }).values };
  if (outcome === 'cancel') return CANCEL;
  if (outcome === 'action') return { outcome: 'action' };
  return null;
}

export class GhostFormDialogBridge {
  private readonly pending = new Map<string, PendingFormEntry>();

  constructor(private readonly deps: GhostFormDialogBridgeDeps) {}

  request(params: Omit<GhostFormPush, 'requestId'>, signal?: AbortSignal): Promise<GhostFormAnswer> {
    if (signal?.aborted) return Promise.resolve(CANCEL);
    const requestId = randomUUID();
    return new Promise<GhostFormAnswer>((resolve, reject) => {
      const delivery = this.deps.deliver({ requestId, ...params });
      if (!delivery) {
        reject(new Error('没有可挂靠的宿主窗口'));
        return;
      }
      const timeoutId = setTimeout(() => {
        this.deps.log?.warn('ghost form timed out (treated as cancelled)', { ghostId: params.ghostId, requestId });
        this.settle(requestId, CANCEL, true);
      }, this.deps.timeoutMs ?? GHOST_FORM_TIMEOUT_MS);
      const stopClosed = delivery.onClosed(() => this.settle(requestId, CANCEL, false));
      const abort = () => this.settle(requestId, CANCEL, true);
      signal?.addEventListener('abort', abort, { once: true });
      const stopWatching = () => {
        stopClosed();
        signal?.removeEventListener('abort', abort);
      };
      this.pending.set(requestId, { ghostId: params.ghostId, delivery, resolve, reject, timeoutId, stopWatching });
      if (signal?.aborted) abort();
    });
  }

  resolve(senderId: number, requestId: string, raw: unknown): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.delivery.windowId !== senderId) return false;
    const answer = readAnswer(raw);
    if (!answer) this.deps.log?.warn('ghost form: invalid answer shape, treated as cancelled', { requestId });
    this.settle(requestId, answer ?? CANCEL, false);
    return true;
  }

  cancelAll(ghostId?: string): void {
    for (const [requestId, entry] of Array.from(this.pending.entries())) {
      if (ghostId !== undefined && entry.ghostId !== ghostId) continue;
      this.settle(requestId, CANCEL, true);
    }
  }

  invalidate(ghostId: string): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.ghostId !== ghostId) continue;
      this.pending.delete(requestId);
      clearTimeout(entry.timeoutId);
      entry.stopWatching?.();
      try { entry.delivery.dismiss(requestId); } catch { }
      entry.reject(new PluginLifecycleInvalidated());
    }
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private settle(requestId: string, answer: GhostFormAnswer, dismiss: boolean): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timeoutId);
    entry.stopWatching();
    if (dismiss) {
      try { entry.delivery.dismiss(requestId); } catch { }
    }
    entry.resolve(answer);
  }
}

let bridgeSingleton: GhostFormDialogBridge | null = null;

export function initGhostFormDialogBridge(deps: GhostFormDialogBridgeDeps): GhostFormDialogBridge {
  bridgeSingleton = new GhostFormDialogBridge(deps);
  return bridgeSingleton;
}

export function getGhostFormDialogBridge(): GhostFormDialogBridge | null {
  return bridgeSingleton;
}

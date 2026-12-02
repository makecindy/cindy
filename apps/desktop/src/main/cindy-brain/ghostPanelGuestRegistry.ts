/**
 * GhostPanelGuestRegistry —— 插件面板 `<webview>` 单活许可注册表(main 侧单例)。
 *
 * 同一插件实例共享同一 Electron session 分区(`ghostWebviewPartition.ts`):拆窗、
 * 搬窗、合并回主窗或前台恢复短暂重建时,若新旧 `<webview>` 并存会造成插件后台状态
 * 与加载令牌交错。本模块以插件实例键(`instanceKey`)为单位同一时刻只发放 1 张在活
 * 许可:
 *   - 新页面申请时若无在活持有者,立即发放;
 *   - 若旧页面仍持有许可,新申请排队等待其释放(上限 3s),超时后强制回收旧许可并记
 *     warn(仅含实例键与原因,不含用户内容);
 *   - 等待期间取消(renderer 卸载回传 requestId / AbortSignal / 宿主 webContents 销毁
 *     或崩溃)立即摘队且不泄漏许可。
 *
 * 核心类无 electron 运行时依赖,单测直接驱动状态机与 fake timers。
 */

import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';

import { isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const GHOST_PANEL_SLOT_ACQUIRE_CHANNEL = 'ghosts:acquire-panel-slot';
export const GHOST_PANEL_SLOT_RELEASE_CHANNEL = 'ghosts:release-panel-slot';
export const DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS = 3_000;

const MAX_TOKEN_LENGTH = 128;

export interface GhostPanelSlotAcquireResult {
  acquired: boolean;
  token: string | null;
}

export interface GhostPanelSlotAcquireOptions {
  /** 调用方生成的局部请求 id(与 ownerId 配对),用于等待期间卸载取消申请。 */
  requestId?: string;
  /** 宿主窗口 WebContents id,用于 sender 归属校验与窗口崩溃/销毁时自动回收。 */
  ownerId?: number;
  signal?: AbortSignal;
}

export interface GhostPanelGuestRegistryLogger {
  warn(message: string, ...args: unknown[]): void;
}

interface ActiveHolder {
  token: string;
  requestId: string | null;
  ownerId: number | null;
  acquiredAt: number;
}

interface QueuedWaiter {
  token: string;
  requestId: string | null;
  ownerId: number | null;
  enqueuedAt: number;
  resolve: (result: GhostPanelSlotAcquireResult) => void;
  abortCleanup: (() => void) | null;
}

interface InstanceSlotEntry {
  holder: ActiveHolder | null;
  waiters: QueuedWaiter[];
  evictTimer: NodeJS.Timeout | null;
}

export class GhostPanelGuestRegistry {
  private readonly entries = new Map<string, InstanceSlotEntry>();
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly log: GhostPanelGuestRegistryLogger;
  private tokenSeq = 0;

  constructor(options?: {
    timeoutMs?: number;
    now?: () => number;
    log?: GhostPanelGuestRegistryLogger;
  }) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_GHOST_PANEL_SLOT_WAIT_TIMEOUT_MS;
    this.now = options?.now ?? (() => Date.now());
    this.log = options?.log ?? { warn: () => {} };
  }

  acquire(
    instanceKey: string,
    options?: GhostPanelSlotAcquireOptions,
  ): Promise<GhostPanelSlotAcquireResult> {
    if (options?.signal?.aborted) {
      return Promise.resolve({ acquired: false, token: null });
    }
    const token = `gp-${++this.tokenSeq}`;
    const requestId = options?.requestId ?? null;
    const ownerId = options?.ownerId ?? null;
    const entry = this.getOrCreateEntry(instanceKey);

    if (!entry.holder) {
      entry.holder = {
        token,
        requestId,
        ownerId,
        acquiredAt: this.now(),
      };
      return Promise.resolve({ acquired: true, token });
    }

    return new Promise<GhostPanelSlotAcquireResult>((resolve) => {
      const waiter: QueuedWaiter = {
        token,
        requestId,
        ownerId,
        enqueuedAt: this.now(),
        resolve,
        abortCleanup: null,
      };
      const signal = options?.signal;
      if (signal) {
        const onAbort = () => {
          this.cancelQueuedWaiter(instanceKey, entry, waiter);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }
      entry.waiters.push(waiter);
      this.syncEvictionTimer(instanceKey, entry);
    });
  }

  /**
   * 释放当前持有者或取消排队中的等待者。
   * 支持按服务端签发 token 释放,也支持按 (requestId, ownerId) 取消等待中或刚晋升的申请。
   */
  release(instanceKey: string, tokenOrRequestId: string, ownerId?: number | null): boolean {
    const entry = this.entries.get(instanceKey);
    if (!entry) return false;

    if (entry.holder && this.matchesIdentity(entry.holder, tokenOrRequestId, ownerId)) {
      entry.holder = null;
      this.promoteNext(instanceKey, entry);
      return true;
    }

    const waiterIndex = entry.waiters.findIndex((waiter) =>
      this.matchesIdentity(waiter, tokenOrRequestId, ownerId),
    );
    if (waiterIndex >= 0) {
      const [waiter] = entry.waiters.splice(waiterIndex, 1);
      if (waiter) {
        waiter.abortCleanup?.();
        waiter.abortCleanup = null;
        waiter.resolve({ acquired: false, token: null });
      }
      this.syncEvictionTimer(instanceKey, entry);
      this.pruneIfEmpty(instanceKey, entry);
      return true;
    }

    return false;
  }

  /** 宿主 WebContents 销毁 / 崩溃 / 整页重载时立即回收其全部在活许可与排队请求。 */
  releaseOwner(ownerId: number): void {
    for (const [instanceKey, entry] of [...this.entries.entries()]) {
      if (entry.waiters.length > 0) {
        const remaining: QueuedWaiter[] = [];
        for (const waiter of entry.waiters) {
          if (waiter.ownerId === ownerId) {
            waiter.abortCleanup?.();
            waiter.abortCleanup = null;
            waiter.resolve({ acquired: false, token: null });
          } else {
            remaining.push(waiter);
          }
        }
        entry.waiters = remaining;
      }

      if (entry.holder?.ownerId === ownerId) {
        entry.holder = null;
        this.promoteNext(instanceKey, entry);
      } else {
        this.syncEvictionTimer(instanceKey, entry);
        this.pruneIfEmpty(instanceKey, entry);
      }
    }
  }

  activeToken(instanceKey: string): string | null {
    return this.entries.get(instanceKey)?.holder?.token ?? null;
  }

  waiterCount(instanceKey: string): number {
    return this.entries.get(instanceKey)?.waiters.length ?? 0;
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      this.clearEvictionTimer(entry);
      const waiters = entry.waiters.splice(0);
      for (const waiter of waiters) {
        waiter.abortCleanup?.();
        waiter.abortCleanup = null;
        waiter.resolve({ acquired: false, token: null });
      }
      entry.holder = null;
    }
    this.entries.clear();
  }

  private getOrCreateEntry(instanceKey: string): InstanceSlotEntry {
    let entry = this.entries.get(instanceKey);
    if (!entry) {
      entry = { holder: null, waiters: [], evictTimer: null };
      this.entries.set(instanceKey, entry);
    }
    return entry;
  }

  private matchesIdentity(
    record: { token: string; requestId: string | null; ownerId: number | null },
    tokenOrRequestId: string,
    ownerId?: number | null,
  ): boolean {
    if (
      ownerId !== undefined &&
      ownerId !== null &&
      record.ownerId !== null &&
      record.ownerId !== ownerId
    ) {
      return false;
    }
    return (
      record.token === tokenOrRequestId ||
      (record.requestId !== null && record.requestId === tokenOrRequestId)
    );
  }

  private cancelQueuedWaiter(
    instanceKey: string,
    entry: InstanceSlotEntry,
    waiter: QueuedWaiter,
  ): void {
    const index = entry.waiters.indexOf(waiter);
    if (index < 0) return;
    entry.waiters.splice(index, 1);
    waiter.abortCleanup?.();
    waiter.abortCleanup = null;
    waiter.resolve({ acquired: false, token: null });
    this.syncEvictionTimer(instanceKey, entry);
    this.pruneIfEmpty(instanceKey, entry);
  }

  private promoteNext(instanceKey: string, entry: InstanceSlotEntry): void {
    this.clearEvictionTimer(entry);
    const next = entry.waiters.shift();
    if (!next) {
      this.pruneIfEmpty(instanceKey, entry);
      return;
    }
    next.abortCleanup?.();
    next.abortCleanup = null;
    entry.holder = {
      token: next.token,
      requestId: next.requestId,
      ownerId: next.ownerId,
      acquiredAt: this.now(),
    };
    next.resolve({ acquired: true, token: next.token });
    this.syncEvictionTimer(instanceKey, entry);
  }

  private syncEvictionTimer(instanceKey: string, entry: InstanceSlotEntry): void {
    this.clearEvictionTimer(entry);
    if (!entry.holder || entry.waiters.length === 0) return;
    const head = entry.waiters[0];
    if (!head) return;
    const waitOrigin = Math.max(entry.holder.acquiredAt, head.enqueuedAt);
    const delay = Math.max(0, this.timeoutMs - (this.now() - waitOrigin));
    entry.evictTimer = setTimeout(() => {
      entry.evictTimer = null;
      if (!entry.holder || entry.waiters.length === 0) return;
      const currentHead = entry.waiters[0];
      this.log.warn('ghost panel guest slot timed out waiting for previous holder, forcibly reclaiming', {
        instanceKey,
        reason: 'acquire-timeout',
        timeoutMs: this.timeoutMs,
        waitedMs: currentHead ? Math.max(0, this.now() - currentHead.enqueuedAt) : this.timeoutMs,
      });
      entry.holder = null;
      this.promoteNext(instanceKey, entry);
    }, delay);
    entry.evictTimer.unref?.();
  }

  private clearEvictionTimer(entry: InstanceSlotEntry): void {
    if (!entry.evictTimer) return;
    clearTimeout(entry.evictTimer);
    entry.evictTimer = null;
  }

  private pruneIfEmpty(instanceKey: string, entry: InstanceSlotEntry): void {
    if (!entry.holder && entry.waiters.length === 0) {
      this.clearEvictionTimer(entry);
      if (this.entries.get(instanceKey) === entry) {
        this.entries.delete(instanceKey);
      }
    }
  }
}

function validateInstanceKey(raw: unknown): string {
  if (!isPluginInstanceKey(raw)) {
    throwIpcError('INVALID_PARAMS', 'instanceKey must be a valid plugin instance key');
  }
  return raw;
}

function validateTokenString(raw: unknown, name: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TOKEN_LENGTH) {
    throwIpcError('INVALID_PARAMS', `${name} must be a non-empty string`);
  }
  return raw;
}

export function registerGhostPanelGuestRegistryIpc(opts: {
  ipcMain: Pick<IpcMain, 'handle'>;
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  registry: GhostPanelGuestRegistry;
}): void {
  const { ipcMain, assertTrustedSender, registry } = opts;
  const watchedOwners = new Set<number>();

  const watchOwner = (sender: WebContents): void => {
    const ownerId = sender.id;
    if (watchedOwners.has(ownerId)) return;
    watchedOwners.add(ownerId);
    const onGone = () => {
      registry.releaseOwner(ownerId);
    };
    const onNavigation = (
      _event: unknown,
      _url: string,
      isInPlace: boolean,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame && !isInPlace) {
        registry.releaseOwner(ownerId);
      }
    };
    const onDestroyed = () => {
      watchedOwners.delete(ownerId);
      sender.removeListener?.('render-process-gone', onGone);
      sender.removeListener?.('did-start-navigation', onNavigation);
      registry.releaseOwner(ownerId);
    };
    sender.on?.('render-process-gone', onGone);
    sender.on?.('did-start-navigation', onNavigation);
    sender.once?.('destroyed', onDestroyed);
  };

  ipcMain.handle(
    GHOST_PANEL_SLOT_ACQUIRE_CHANNEL,
    (event: IpcMainInvokeEvent, rawInstanceKey: unknown, rawRequestId?: unknown) => {
      assertTrustedSender(event);
      const instanceKey = validateInstanceKey(rawInstanceKey);
      const requestId =
        rawRequestId === undefined ? undefined : validateTokenString(rawRequestId, 'requestId');
      if (event.sender.isDestroyed?.()) {
        return { acquired: false, token: null };
      }
      watchOwner(event.sender);
      return registry.acquire(instanceKey, {
        ...(requestId !== undefined ? { requestId } : {}),
        ownerId: event.sender.id,
      });
    },
  );

  ipcMain.handle(
    GHOST_PANEL_SLOT_RELEASE_CHANNEL,
    (event: IpcMainInvokeEvent, rawInstanceKey: unknown, rawToken: unknown) => {
      assertTrustedSender(event);
      const instanceKey = validateInstanceKey(rawInstanceKey);
      const token = validateTokenString(rawToken, 'token');
      const released = registry.release(instanceKey, token, event.sender.id);
      return { released };
    },
  );
}

import type { SearchEvent } from '@cindy/file-browser-core';
import type { FsRpcEvent, FsRpcMethods } from '@cindy/remote-file-service/protocol';

import { describeErrorChain } from '../utils/errorChain.js';
import {
  resolveWslFileTarget,
  shouldFallbackFromWslError,
  type WslFallbackLogger,
} from './wslFileOpsCore.js';
import type { ParsedWslPath } from './wslPathCore.js';

export interface WslSearchSenderLike {
  isDestroyed(): boolean;
  once?(event: 'destroyed', listener: () => void): unknown;
  removeListener?(event: 'destroyed', listener: () => void): unknown;
}

export interface WslSearchManagerLike {
  request<M extends 'searchStart' | 'searchCancel'>(
    distro: string,
    method: M,
    params: FsRpcMethods[M]['params'],
  ): Promise<FsRpcMethods[M]['result']>;
  onHostEvent(distro: string, cb: (evt: FsRpcEvent) => void): () => void;
}

export interface WslSearchStartArgs {
  readonly workdir: string;
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly maxMatches: number;
  readonly remoteHostId?: string | null;
}

export type WslStartSearchResult =
  | { readonly ok: true; readonly searchId: string; readonly replay?: SearchEvent[] }
  | { readonly ok: false; readonly message: string; readonly code?: string };

export interface WslSearchCoordinatorDeps {
  readonly getManager: () => WslSearchManagerLike;
  readonly resolveTarget?: (
    workdir: string,
    opts?: { remoteHostId?: string | null },
  ) => ParsedWslPath | null;
  readonly logger?: WslFallbackLogger & {
    debug?: (message: string, meta?: Record<string, unknown>) => void;
  };
  readonly now?: () => number;
}

interface SenderSearchState {
  generation: number;
  activeSearchId: string | null;
  cancelInFlight: (() => void) | null;
  preCancelledIds: Map<string, number>;
}

interface ActiveWslSearchEntry {
  readonly sender: WslSearchSenderLike;
  readonly distro: string;
  readonly mgr: WslSearchManagerLike;
  readonly cleanup: () => void;
}

const MAX_PRE_CANCELLED_IDS = 128;
const FALLBACK_LOG_THROTTLE_MS = 30_000;

const CANCELLED_RESULT: WslStartSearchResult = {
  ok: false,
  message: 'search cancelled',
  code: 'SEARCH_CANCELLED',
};

export class WslSearchCoordinator {
  private readonly deps: WslSearchCoordinatorDeps;
  private readonly senderStates = new WeakMap<WslSearchSenderLike, SenderSearchState>();
  private readonly activeSearches = new Map<string, ActiveWslSearchEntry>();
  private readonly inFlightCleanups = new Set<() => void>();
  private readonly fallbackLogTimestamps = new Map<string, number>();
  private disposeEpoch = 0;

  constructor(deps: WslSearchCoordinatorDeps) {
    this.deps = deps;
  }

  private getSenderState(sender: WslSearchSenderLike): SenderSearchState {
    let state = this.senderStates.get(sender);
    if (!state) {
      state = {
        generation: 0,
        activeSearchId: null,
        cancelInFlight: null,
        preCancelledIds: new Map(),
      };
      this.senderStates.set(sender, state);
    }
    return state;
  }

  private rememberPreCancelledId(senderState: SenderSearchState, searchId: string): void {
    if (!searchId) return;
    if (senderState.preCancelledIds.has(searchId)) {
      senderState.preCancelledIds.delete(searchId);
    } else if (senderState.preCancelledIds.size >= MAX_PRE_CANCELLED_IDS) {
      const oldest = senderState.preCancelledIds.keys().next().value;
      if (oldest !== undefined) senderState.preCancelledIds.delete(oldest);
    }
    senderState.preCancelledIds.set(searchId, this.disposeEpoch);
  }

  private consumePreCancelledId(
    senderState: SenderSearchState,
    searchId: string,
    expectedEpoch: number,
  ): boolean {
    if (!searchId) return false;
    const recordedEpoch = senderState.preCancelledIds.get(searchId);
    if (recordedEpoch === undefined) return false;
    senderState.preCancelledIds.delete(searchId);
    return recordedEpoch === expectedEpoch;
  }

  private async cancelOwnedSearch(sender: WslSearchSenderLike, searchId: string): Promise<boolean> {
    const active = this.activeSearches.get(searchId);
    if (!active || active.sender !== sender) return false;
    active.cleanup();
    try {
      await active.mgr.request(active.distro, 'searchCancel', { searchId });
    } catch (err) {
      this.deps.logger?.debug?.('wsl search cancel failed', {
        distro: active.distro,
        searchId,
        error: String(err),
      });
    }
    return true;
  }

  private logThrottledFallback(distro: string, err: unknown): void {
    const now = this.deps.now ? this.deps.now() : Date.now();
    const lastLogged = this.fallbackLogTimestamps.get(distro) ?? -Infinity;
    if (now - lastLogged < FALLBACK_LOG_THROTTLE_MS) return;
    this.fallbackLogTimestamps.set(distro, now);
    const errorCode = (err as { code?: unknown } | null)?.code;
    const code = typeof errorCode === 'string' ? errorCode : 'WSL_NATIVE_FALLBACK';
    this.deps.logger?.warn('wsl native file-service fallback', {
      op: 'searchStart',
      distro,
      code,
      reason: describeErrorChain(err),
    });
  }

  async start(
    sender: WslSearchSenderLike,
    args: WslSearchStartArgs,
    onEvent: (event: SearchEvent) => void,
    fallback: () => Promise<WslStartSearchResult>,
    opts?: {
      readonly onCancelFallback?: (searchId: string) => void;
    },
  ): Promise<WslStartSearchResult> {
    const senderState = this.getSenderState(sender);
    senderState.generation += 1;
    const myGeneration = senderState.generation;
    const myDisposeEpoch = this.disposeEpoch;

    const isStale = (): boolean =>
      this.disposeEpoch !== myDisposeEpoch ||
      senderState.generation !== myGeneration ||
      sender.isDestroyed();

    const prevInFlight = senderState.cancelInFlight;
    senderState.cancelInFlight = null;
    prevInFlight?.();

    const previousSearchId = senderState.activeSearchId;
    senderState.activeSearchId = null;

    if (sender.isDestroyed()) {
      if (previousSearchId) {
        await this.cancelOwnedSearch(sender, previousSearchId);
      }
      return CANCELLED_RESULT;
    }

    if (previousSearchId) {
      await this.cancelOwnedSearch(sender, previousSearchId);
      if (isStale()) return CANCELLED_RESULT;
    }

    const resolveTarget = this.deps.resolveTarget ?? resolveWslFileTarget;
    const target = resolveTarget(args.workdir, { remoteHostId: args.remoteHostId });

    const runSafeFallback = async (): Promise<WslStartSearchResult> => {
      if (isStale()) return CANCELLED_RESULT;
      const result = await fallback();
      if (isStale()) {
        if (result.ok && result.searchId) {
          opts?.onCancelFallback?.(result.searchId);
        }
        return CANCELLED_RESULT;
      }
      return result;
    };

    if (!target) {
      return runSafeFallback();
    }

    const mgr = this.deps.getManager();
    let searchId: string | null = null;
    let cleaned = false;
    const buffered: SearchEvent[] = [];
    let offHost: () => void = () => undefined;

    const cancelRemote = (id: string): void => {
      void mgr.request(target.distro, 'searchCancel', { searchId: id }).catch((err) => {
        this.deps.logger?.debug?.('wsl late search cancel failed', {
          distro: target.distro,
          searchId: id,
          error: String(err),
        });
      });
    };

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      this.inFlightCleanups.delete(cleanup);
      if (senderState.cancelInFlight === cancelInFlight) {
        senderState.cancelInFlight = null;
      }
      offHost();
      sender.removeListener?.('destroyed', onDestroyed);
      buffered.length = 0;
      if (searchId) {
        if (this.activeSearches.get(searchId)?.cleanup === cleanup) {
          this.activeSearches.delete(searchId);
        }
        if (senderState.activeSearchId === searchId) {
          senderState.activeSearchId = null;
        }
      }
    };

    const cancelInFlight = (): void => {
      cleanup();
    };

    const onDestroyed = (): void => {
      if (senderState.generation === myGeneration) {
        senderState.generation += 1;
      }
      const idToCancel = searchId;
      cleanup();
      if (idToCancel) {
        cancelRemote(idToCancel);
      }
    };

    const forward = (data: SearchEvent): void => {
      if (cleaned || isStale()) {
        cleanup();
        return;
      }
      onEvent(data);
      if (data.type !== 'match') {
        cleanup();
      }
    };

    offHost = mgr.onHostEvent(target.distro, (evt) => {
      if (evt.event !== 'search' || cleaned || isStale()) return;
      const data = evt.data as SearchEvent;
      if (searchId === null) {
        buffered.push(data);
        return;
      }
      if (data.searchId !== searchId) return;
      forward(data);
    });

    sender.once?.('destroyed', onDestroyed);
    senderState.cancelInFlight = cancelInFlight;
    this.inFlightCleanups.add(cleanup);

    try {
      const started = await mgr.request(target.distro, 'searchStart', {
        workdir: target.posixPath,
        query: args.query,
        caseSensitive: args.caseSensitive,
        maxMatches: args.maxMatches,
      });

      const wasPreCancelled = this.consumePreCancelledId(
        senderState,
        started.searchId,
        myDisposeEpoch,
      );
      if (cleaned || isStale() || wasPreCancelled) {
        cleanup();
        cancelRemote(started.searchId);
        return CANCELLED_RESULT;
      }

      searchId = started.searchId;
      this.inFlightCleanups.delete(cleanup);
      if (senderState.cancelInFlight === cancelInFlight) {
        senderState.cancelInFlight = null;
      }

      const replay = buffered.filter((d) => d.searchId === searchId);
      buffered.length = 0;

      if (replay.some((d) => d.type !== 'match')) {
        cleanup();
      } else {
        this.activeSearches.set(searchId, { sender, distro: target.distro, mgr, cleanup });
        senderState.activeSearchId = searchId;
      }
      return { ok: true, searchId, replay };
    } catch (err) {
      cleanup();
      if (isStale()) {
        return CANCELLED_RESULT;
      }
      if (!shouldFallbackFromWslError(err)) throw err;
      this.logThrottledFallback(target.distro, err);
      return runSafeFallback();
    }
  }

  async cancelSearch(sender: WslSearchSenderLike, searchId: string): Promise<boolean> {
    if (!searchId) return false;
    const active = this.activeSearches.get(searchId);
    if (active) {
      if (active.sender !== sender) return false;
      return this.cancelOwnedSearch(sender, searchId);
    }
    this.rememberPreCancelledId(this.getSenderState(sender), searchId);
    return false;
  }

  async cancelSender(sender: WslSearchSenderLike): Promise<void> {
    const state = this.senderStates.get(sender);
    if (!state) return;
    state.generation += 1;
    const cancelInFlight = state.cancelInFlight;
    state.cancelInFlight = null;
    cancelInFlight?.();
    const activeId = state.activeSearchId;
    state.activeSearchId = null;
    if (activeId) {
      await this.cancelOwnedSearch(sender, activeId);
    }
  }

  dispose(): void {
    this.disposeEpoch += 1;
    for (const cleanup of [...this.inFlightCleanups]) {
      cleanup();
    }
    this.inFlightCleanups.clear();
    for (const entry of [...this.activeSearches.values()]) {
      entry.cleanup();
    }
    this.activeSearches.clear();
    this.fallbackLogTimestamps.clear();
  }

  get activeCount(): number {
    return this.activeSearches.size;
  }

  get inFlightCount(): number {
    return this.inFlightCleanups.size;
  }
}

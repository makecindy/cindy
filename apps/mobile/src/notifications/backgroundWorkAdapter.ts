export interface NativeForegroundState {
  appState: 'active' | 'inactive' | 'background' | 'unknown';
  windowSceneState: 'foregroundActive' | 'foregroundInactive' | 'background' | 'unattached' | 'none';
  hasVisibleWindow: boolean;
  hasKeyWindow: boolean;
}

export interface NativeBackgroundWork {
  begin(): Promise<{ id: number; remainingMs: number }>;
  beginExpiring?(name?: string): Promise<{ id: number; remainingMs: number }>;
  end(id: number): Promise<void>;
  waitUntilEnded?(id: number): Promise<void>;
  getForegroundState?(): Promise<NativeForegroundState>;
  supportsContinued?(): boolean;
  beginContinued?(title: string, subtitle: string): Promise<number>;
  updateContinued?(id: number, title: string, subtitle: string, completed: number, total: number): Promise<void>;
  endContinued?(id: number, success: boolean): Promise<void>;
  addListener?(
    eventName: 'onTaskExpiring' | 'onContinuedExpired',
    listener: (event: { id: number }) => void,
  ): { remove(): void };
}

export interface ExpiringBackgroundWorkHandle {
  granted: boolean;
  budgetMs: number;
  end(): void;
}

export interface ContinuedWorkHandle {
  update(title: string, subtitle: string, completed: number, total: number): void;
  end(success: boolean): void;
}

const UNGRANTED_BUDGET_MS = 8_000;

export function createBackgroundWorkAdapter(deps: {
  platform: string;
  native: NativeBackgroundWork | null;
  registerHeadlessTask?: (taskKey: string, taskProvider: () => (data: { id: number }) => Promise<void>) => void;
}) {
  const native = deps.platform === 'ios' || deps.platform === 'android' ? deps.native : null;

  if (deps.platform === 'android' && native?.waitUntilEnded) {
    deps.registerHeadlessTask?.('CindyBackgroundWork', () => async ({ id }: { id: number }) => {
      await native.waitUntilEnded!(id).catch(() => undefined);
    });
  }

  const safetyMarginMs = deps.platform === 'ios' ? 3_000 : 0;
  const expiringListeners = new Map<number, () => void>();
  const earlyExpiringIds = new Set<number>();
  let pendingExpiringGrants = 0;
  let expiringSubscription: { remove(): void } | null = null;

  function supportsExpiringBackgroundWork(): boolean {
    return deps.platform === 'ios'
      && typeof native?.beginExpiring === 'function'
      && typeof native?.addListener === 'function';
  }

  function detachExpiringSubscriptionIfIdle(): void {
    if (expiringListeners.size === 0 && pendingExpiringGrants === 0 && expiringSubscription) {
      expiringSubscription.remove();
      expiringSubscription = null;
      earlyExpiringIds.clear();
    }
  }

  function releaseExpiringListener(id: number): void {
    expiringListeners.delete(id);
    earlyExpiringIds.delete(id);
    detachExpiringSubscriptionIfIdle();
  }

  function ensureExpiringSubscription(): void {
    if (expiringSubscription || !native?.addListener) return;
    expiringSubscription = native.addListener('onTaskExpiring', (event) => {
      const id = typeof event?.id === 'number' ? event.id : null;
      if (id === null) return;
      const onExpiring = expiringListeners.get(id);
      if (!onExpiring) {
        if (pendingExpiringGrants > 0) {
          earlyExpiringIds.add(id);
        }
        return;
      }
      releaseExpiringListener(id);
      onExpiring();
    });
  }

  async function beginBackgroundWork(maxMs: number): Promise<{ budgetMs: number; end(): void }> {
    const grant = await native?.begin().catch(() => null) ?? null;
    if (!grant || grant.id === 0) return { budgetMs: Math.min(maxMs, UNGRANTED_BUDGET_MS), end: () => {} };
    const granted = grant.remainingMs < 0 ? maxMs : Math.max(0, grant.remainingMs - safetyMarginMs);
    let ended = false;
    return {
      budgetMs: Math.min(maxMs, granted),
      end: () => {
        if (ended) return;
        ended = true;
        void native?.end(grant.id).catch(() => undefined);
      },
    };
  }

  async function beginExpiringBackgroundWork(
    maxMs: number,
    options?: { name?: string; onExpiring?: () => void },
  ): Promise<ExpiringBackgroundWorkHandle> {
    if (!supportsExpiringBackgroundWork() || !Number.isFinite(maxMs) || maxMs <= 0) {
      return { granted: false, budgetMs: 0, end: () => {} };
    }
    pendingExpiringGrants += 1;
    ensureExpiringSubscription();
    let grant: { id: number; remainingMs: number } | null = null;
    try {
      grant = await native!.beginExpiring!(options?.name).catch(() => null) ?? null;
    } finally {
      pendingExpiringGrants = Math.max(0, pendingExpiringGrants - 1);
    }
    if (!grant || grant.id === 0) {
      detachExpiringSubscriptionIfIdle();
      return { granted: false, budgetMs: 0, end: () => {} };
    }
    const grantedMs = grant.remainingMs < 0 ? maxMs : Math.max(0, grant.remainingMs - safetyMarginMs);
    const budgetMs = Math.min(maxMs, grantedMs);
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      releaseExpiringListener(grant.id);
      void native?.end(grant.id).catch(() => undefined);
    };
    if (earlyExpiringIds.delete(grant.id)) {
      try {
        options?.onExpiring?.();
      } finally {
        end();
      }
      return { granted: false, budgetMs: 0, end: () => {} };
    }
    if (budgetMs <= 0) {
      end();
      return { granted: false, budgetMs: 0, end: () => {} };
    }
    expiringListeners.set(grant.id, () => {
      if (ended) return;
      try {
        options?.onExpiring?.();
      } finally {
        end();
      }
    });
    return { granted: true, budgetMs, end };
  }

  function supportsContinuedWork(): boolean {
    try {
      return deps.platform === 'ios' && typeof native?.addListener === 'function'
        && typeof native?.beginContinued === 'function' && native.supportsContinued?.() === true;
    } catch {
      return false;
    }
  }

  async function beginContinuedWork(
    title: string, subtitle: string, onExpired: () => void,
  ): Promise<ContinuedWorkHandle | null> {
    if (!supportsContinuedWork()) return null;
    const expiredIds = new Set<number>();
    let id = 0;
    let ended = false;
    const subscription = native!.addListener!('onContinuedExpired', event => {
      if (id === 0) { expiredIds.add(event.id); return; }
      if (event.id !== id || ended) return;
      ended = true;
      subscription.remove();
      onExpired();
    });
    id = await native!.beginContinued!(title, subtitle).catch(() => 0);
    if (!id || expiredIds.has(id)) {
      subscription.remove();
      return null;
    }
    return {
      update(nextTitle, nextSubtitle, completed, total) {
        if (!ended) void native!.updateContinued?.(id, nextTitle, nextSubtitle, completed, total).catch(() => undefined);
      },
      end(success) {
        if (ended) return;
        ended = true;
        subscription.remove();
        void native!.endContinued?.(id, success).catch(() => undefined);
      },
    };
  }

  async function getNativeForegroundState(): Promise<NativeForegroundState | null> {
    if (deps.platform !== 'ios' || typeof native?.getForegroundState !== 'function') {
      return null;
    }
    const snapshot = await native.getForegroundState().catch(() => null);
    if (!snapshot || typeof snapshot !== 'object') return null;
    if (typeof snapshot.appState !== 'string' || typeof snapshot.windowSceneState !== 'string') {
      return null;
    }
    return {
      appState: snapshot.appState,
      windowSceneState: snapshot.windowSceneState,
      hasVisibleWindow: snapshot.hasVisibleWindow === true,
      hasKeyWindow: snapshot.hasKeyWindow === true,
    };
  }

  return {
    beginBackgroundWork,
    beginExpiringBackgroundWork,
    supportsExpiringBackgroundWork,
    supportsContinuedWork,
    beginContinuedWork,
    getNativeForegroundState,
  };
}

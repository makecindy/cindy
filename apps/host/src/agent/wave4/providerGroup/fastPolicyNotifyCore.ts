import type { ProviderShareFastPolicyPorts } from '../../../../../desktop/src/main/device-link/providerShareFastPolicyCore.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_GROUP_FAST_POLICY_NOTIFY_NOTES = {
  singleStore: '复用唯一的 providerFastPolicy 存储读写，不另建策略副本或第二份文件。',
  exactChange: '每次写入串行执行，在唯一存储提交前后读取真实生效值并按本次 assertScope 绑定提交记录；仅在提交后生效值确实变化时精确通知一次，无变化不通知、不污染当前视图。',
  scopeGuard: '写入前、存储原子更新内与写后通知前都核对属主、边界状态、profile hold、hold 代际、可选属主句柄与调用方 assertScope；拒写、旧属主或 hold 均不污染当前视图。',
  noReplay: '写后通知与可选分享推送各自独立捕获异常并经 onNotifyError 上报，不让通知失败把已落盘的写入变成报错，避免调用方重放已提交写入。',
  externalHook: '除推荐的 fastPolicy + fastPolicyChanged 包装口外，也提供 observe + notifyAfterCommittedWrite，供无法替换 save 的既有本机端口接入并按属主与 hold 代际去重。',
} as const;

export interface FastPolicyStorePort {
  allows(providerId: string): boolean;
  set(providerId: string, allowed: boolean, assertCurrent: () => void): Promise<void>;
}

export interface FastPolicyNotifyContext {
  readonly providerId: string;
  readonly ownerKey: string;
  readonly allowFast: boolean;
  readonly phase: 'group' | 'share';
}

export interface FastPolicyChangeNotifierSources {
  readonly store: FastPolicyStorePort;
  ownerKey(): string;
  isBoundaryPending(): boolean;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  scopeToken?(): unknown;
  notifyGroup(): Promise<unknown> | unknown;
  afterShareChanged?(providerId: string, assertScope: () => void): Promise<unknown> | unknown;
  onNotifyError?(error: unknown, context: FastPolicyNotifyContext): void;
}

interface CapturedScope {
  readonly ownerKey: string;
  readonly holdGeneration: number;
  readonly scopeToken: unknown;
}

interface CommittedChange extends CapturedScope {
  readonly providerId: string;
  readonly before: boolean;
  readonly after: boolean;
  readonly changed: boolean;
}

function refused(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createFastPolicyChangeNotifier(sources: FastPolicyChangeNotifierSources) {
  let closed = false;
  let writeTail: Promise<void> = Promise.resolve();
  const pending = new WeakMap<() => void, CommittedChange>();
  let observedScope: CapturedScope | null = null;
  const observed = new Map<string, boolean>();

  const readToken = (): unknown => (sources.scopeToken ? sources.scopeToken() : undefined);

  function captureScope(): CapturedScope {
    if (closed) refused('Subscription Fast policy notifier is closed');
    if (sources.isBoundaryPending()) refused('Subscription Fast policy write unavailable during owner switch');
    if (sources.isProfileHeld()) refused('Subscription Fast policy write unavailable while profile is held');
    return {
      ownerKey: sources.ownerKey(),
      holdGeneration: sources.holdGeneration(),
      scopeToken: readToken(),
    };
  }

  function sameScope(expected: CapturedScope): boolean {
    if (closed) return false;
    if (sources.ownerKey() !== expected.ownerKey) return false;
    if (sources.isBoundaryPending()) return false;
    if (sources.isProfileHeld()) return false;
    if (sources.holdGeneration() !== expected.holdGeneration) return false;
    if (sources.scopeToken && !Object.is(sources.scopeToken(), expected.scopeToken)) return false;
    return true;
  }

  function assertWriteScope(expected: CapturedScope, assertScope: () => void): void {
    assertScope();
    if (!sameScope(expected)) refused('Subscription Fast policy scope changed');
  }

  function syncObserved(scope: CapturedScope): void {
    if (
      !observedScope ||
      observedScope.ownerKey !== scope.ownerKey ||
      observedScope.holdGeneration !== scope.holdGeneration ||
      !Object.is(observedScope.scopeToken, scope.scopeToken)
    ) {
      observedScope = scope;
      observed.clear();
    }
  }

  function isDeliveryCurrent(expected: CapturedScope, assertScope: () => void): boolean {
    if (!sameScope(expected)) return false;
    try {
      assertScope();
      return true;
    } catch {
      return false;
    }
  }

  function reportError(error: unknown, commit: CommittedChange, phase: 'group' | 'share'): void {
    if (!sources.onNotifyError) return;
    try {
      sources.onNotifyError(error, {
        providerId: commit.providerId,
        ownerKey: commit.ownerKey,
        allowFast: commit.after,
        phase,
      });
    } catch {
    }
  }

  async function deliverNotifications(commit: CommittedChange, assertScope: () => void): Promise<void> {
    if (sources.afterShareChanged) {
      if (!isDeliveryCurrent(commit, assertScope)) return;
      try {
        await sources.afterShareChanged(commit.providerId, assertScope);
      } catch (error) {
        reportError(error, commit, 'share');
      }
    }
    if (!isDeliveryCurrent(commit, assertScope)) return;
    try {
      await sources.notifyGroup();
    } catch (error) {
      reportError(error, commit, 'group');
    }
  }

  const fastPolicy: Pick<ProviderShareFastPolicyPorts, 'allows' | 'save'> = {
    allows: providerId => sources.store.allows(providerId),
    async save(providerId, allowFast, assertScope) {
      const captured = captureScope();
      assertWriteScope(captured, assertScope);
      const run = writeTail.then(async () => {
        pending.delete(assertScope);
        const check = () => assertWriteScope(captured, assertScope);
        check();
        const before = sources.store.allows(providerId);
        await sources.store.set(providerId, allowFast, check);
        check();
        const after = sources.store.allows(providerId);
        syncObserved(captured);
        observed.set(providerId, after);
        pending.set(assertScope, {
          ...captured,
          providerId,
          before,
          after,
          changed: after !== before,
        });
      });
      writeTail = run.then(() => undefined, () => undefined);
      await run;
    },
  };

  async function fastPolicyChanged(providerId: string, assertScope: () => void): Promise<void> {
    const commit = pending.get(assertScope);
    pending.delete(assertScope);
    if (!commit || commit.providerId !== providerId || !commit.changed) return;
    await deliverNotifications(commit, assertScope);
  }

  function observe(providerId: string): boolean | null {
    if (closed || sources.isBoundaryPending() || sources.isProfileHeld()) return null;
    const scope = {
      ownerKey: sources.ownerKey(),
      holdGeneration: sources.holdGeneration(),
      scopeToken: readToken(),
    };
    syncObserved(scope);
    const value = sources.store.allows(providerId);
    observed.set(providerId, value);
    return value;
  }

  async function notifyAfterCommittedWrite(providerId: string, assertScope: () => void): Promise<void> {
    if (pending.has(assertScope)) {
      await fastPolicyChanged(providerId, assertScope);
      return;
    }
    if (closed || sources.isBoundaryPending() || sources.isProfileHeld()) return;
    const scope: CapturedScope = {
      ownerKey: sources.ownerKey(),
      holdGeneration: sources.holdGeneration(),
      scopeToken: readToken(),
    };
    if (!isDeliveryCurrent(scope, assertScope)) return;
    syncObserved(scope);
    const after = sources.store.allows(providerId);
    const known = observed.has(providerId);
    const before = observed.get(providerId);
    observed.set(providerId, after);
    if (known && before === after) return;
    await deliverNotifications({
      ...scope,
      providerId,
      before: before ?? !after,
      after,
      changed: true,
    }, assertScope);
  }

  return {
    fastPolicy,
    fastPolicyChanged,
    observe,
    notifyAfterCommittedWrite,
    close(): void {
      closed = true;
      observedScope = null;
      observed.clear();
    },
  };
}

export type FastPolicyChangeNotifier = ReturnType<typeof createFastPolicyChangeNotifier>;

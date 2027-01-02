import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export const PROVIDER_SHARE_WRITE_AUTHORITY_NOTES = {
  single: '第 7 单里所有分享子端口（属主视图、属主写、策略、来宾请求、转分享、额度、来宾只读、可用性发布）共用这一份授权：assertCurrent、captureOwner 和发请求前的核对都从这里取，不各自拼条件。',
  order: '核对顺序固定：先发起方（调用方传入的检查，报它自己的错误），再写入租约（租约自己的错误），再 hold（正在 hold 报「Provider sharing is no longer available」），最后代次（账号、属主推送戳、分享属主作用域、hold 代次、策略代次和本授权的失效序号，变了报 PRECONDITION_FAILED「Provider share scope changed」）。合装里 hold 会让分享作用域变空，所以 hold 必须先于作用域核对，错误才指向 hold。',
  precise: '下游共享 API 会把检查折进 isCurrent 后统一报 ProviderShareScopeChangedError；precise 包住派发，收到这个错误时重跑同一核对，抛回真正失效那一项的错误，都还在时保留原错误。',
  invalidate: 'invalidate 让此前捕获的授权全部失效，close 之后再也不能捕获。合装靠分享作用域（runtimeKey）随代次变化让旧授权失效，invalidate 留给调用方额外撤销。只在读时比对，不注册定时器。',
  receipt: 'receipt 给已提交的写交回执用：只看真实属主（登录、边界、推送戳、同一租约的投递有效）、实际授权（不含 hold 代次的投递作用域、策略代次）和本授权未被 invalidate／close，不看 hold。同属主只有 hold 变化（含 hold 期间作用域变空、解除后作用域键随 hold 代次变化）时回执照常送达；没有 deliveryScope 来源时退回 deliver。',
  delivery: 'deliver 只核读侧条件（登录、边界、推送戳、作用域、同一租约的投递有效），作用域不随 hold 变化时 hold 期间仍可读；check 才是写准入。合装的作用域在 hold 时变空，读也随之停止，此时报 hold 而不是作用域变化。',
} as const;

export interface ShareWriteLease {
  readonly profile: string;
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
}

export interface ShareWriteAuthoritySources {
  lease(): ShareWriteLease | null;
  leaseProfile(): string;
  ownerStamp(): HostIpcOwnerStamp;
  shareScope(): string | null;
  holdGeneration(): number;
  policyGeneration(): number;
  isAuthenticated(): boolean;
  isBoundaryPending(): boolean;
  isProfileHeld(): boolean;
  deliveryScope?(): string | null;
}

export interface ShareWriteGrant {
  readonly scope: string;
  readonly owner: string;
  deliver(): void;
  check(): void;
  receipt(): void;
  beforeDispatch(extra?: () => void): () => void;
  precise<T>(run: () => Promise<T>): Promise<T>;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

function held(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider sharing is no longer available');
}

export function createShareWriteAuthority(sources: ShareWriteAuthoritySources) {
  let epoch = 0;
  let closed = false;

  function session() {
    if (closed || !sources.isAuthenticated() || sources.isBoundaryPending()) changed();
    const lease = sources.lease();
    if (!lease || lease.profile !== sources.leaseProfile()) changed();
    return lease;
  }

  function scoped() {
    const scope = sources.shareScope();
    if (!scope) changed();
    return scope;
  }

  function readable() {
    const lease = session();
    return { lease, scope: scoped() };
  }

  function capture(caller?: () => void): ShareWriteGrant {
    caller?.();
    const lease = session();
    lease.assertCurrent();
    if (sources.isProfileHeld()) held();
    const scope = scoped();
    const stamp = { ...sources.ownerStamp() };
    const hold = sources.holdGeneration(), policy = sources.policyGeneration(), pinned = epoch;
    const delivery = sources.deliveryScope?.() ?? null;
    const owner = (sameScope: boolean) => {
      if (closed || epoch !== pinned || !sources.isAuthenticated() || sources.isBoundaryPending()
          || sources.lease() !== lease || lease.profile !== sources.leaseProfile()
          || !sameScope || !matchesHostIpcOwnerStamp(sources.ownerStamp(), stamp)
          || sources.policyGeneration() !== policy) changed();
      (lease.assertDeliveryCurrent ?? lease.assertCurrent).call(lease);
    };
    const deliver = () => {
      if (sources.shareScope() !== scope && sources.isProfileHeld()) held();
      owner(sources.shareScope() === scope);
    };
    const receipt = () => {
      if (!sources.deliveryScope) return deliver();
      owner(delivery !== null && sources.deliveryScope() === delivery);
    };
    const check = () => {
      caller?.();
      lease.assertCurrent();
      if (sources.isProfileHeld()) held();
      deliver();
      if (sources.holdGeneration() !== hold) changed();
    };
    check();
    return {
      scope,
      owner: JSON.stringify([stamp.dataOwnerId ?? null, stamp.ownerGeneration ?? null]),
      deliver,
      check,
      receipt,
      beforeDispatch: extra => () => { check(); extra?.(); },
      async precise(run) {
        try {
          return await run();
        } catch (error) {
          if (error instanceof ProviderShareScopeChangedError) check();
          throw error;
        }
      },
    };
  }

  return {
    capture,
    receiptScoped: typeof sources.deliveryScope === 'function',
    assertCurrent() { capture(); },
    current() {
      try { capture(); return true; } catch { return false; }
    },
    readable() {
      try { readable(); return true; } catch { return false; }
    },
    invalidate() { epoch++; },
    close() { closed = true; epoch++; },
  };
}

export type ShareWriteAuthority = ReturnType<typeof createShareWriteAuthority>;

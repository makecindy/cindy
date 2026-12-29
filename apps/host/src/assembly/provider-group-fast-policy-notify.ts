import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { providerFastPolicy } from '../../../desktop/src/main/maker-host/provider-fast-policy-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  createFastPolicyChangeNotifier,
  type FastPolicyChangeNotifierSources,
  type FastPolicyNotifyContext,
  type FastPolicyStorePort,
} from '../agent/wave4/providerGroup/fastPolicyNotifyCore.js';

export const HOST_PROVIDER_GROUP_FAST_POLICY_NOTIFY_NOTES = {
  dormant: 'M4 Fast 策略变更通知的独立休眠装配：只导出工厂，不被生产模块加载、不改 main.ts、不改 #24998 与 7a 生产接线、不开 H3/G1。',
  singleStore: '默认直接复用全局唯一的 providerFastPolicy（provider-fast-policy.json），与分享 set-fast-policy、分组订阅策略读取共用同一份存储。',
  wiring: '切换单接线时把 groupOwner 指向当前分组属主当期稳定的属主对象引用（含 hostInputsCore 的 command.notifyFastPolicyChanged，不要在 getter 内每次新建包装对象，否则 Object.is 轮换校验会按旧属主拦截），即可在分享写入成功提交实际变化后精确刷新一次分组 Fast 策略视图；通知失败只上报不重放写入。',
} as const;

export interface HostProviderGroupFastPolicyGroupOwner {
  readonly command: {
    notifyFastPolicyChanged(): Promise<unknown>;
  };
}

export interface HostProviderGroupFastPolicyNotifySources {
  readonly store?: FastPolicyStorePort;
  ownerKey?(): string;
  isBoundaryPending?(): boolean;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  groupOwner?(): HostProviderGroupFastPolicyGroupOwner | null | undefined;
  notifyGroup?(): Promise<unknown> | unknown;
  afterShareChanged?: FastPolicyChangeNotifierSources['afterShareChanged'];
  onNotifyError?: (error: unknown, context: FastPolicyNotifyContext) => void;
}

export function createHostProviderGroupFastPolicyNotify(sources: HostProviderGroupFastPolicyNotifySources) {
  if (!sources.groupOwner && !sources.notifyGroup) {
    throwIpcError('INVALID_PARAMS', 'Fast policy notifier requires groupOwner or notifyGroup');
  }
  const store: FastPolicyStorePort = sources.store ?? {
    allows: providerId => providerFastPolicy.allows(providerId),
    set: (providerId, allowed, assertCurrent) => providerFastPolicy.set(providerId, allowed, assertCurrent),
  };
  const groupOwner = sources.groupOwner;
  const notifyGroup = sources.notifyGroup
    ? () => sources.notifyGroup!()
    : () => groupOwner!()?.command.notifyFastPolicyChanged();

  return createFastPolicyChangeNotifier({
    store,
    ownerKey: sources.ownerKey ?? activeOwnerScopeKey,
    isBoundaryPending: sources.isBoundaryPending ?? isAppSessionBoundaryPending,
    isProfileHeld: () => sources.isProfileHeld(),
    holdGeneration: () => sources.holdGeneration(),
    ...(groupOwner ? { scopeToken: () => groupOwner() ?? null } : {}),
    notifyGroup,
    ...(sources.afterShareChanged ? { afterShareChanged: sources.afterShareChanged } : {}),
    ...(sources.onNotifyError ? { onNotifyError: sources.onNotifyError } : {}),
  });
}

export type HostProviderGroupFastPolicyNotify = ReturnType<typeof createHostProviderGroupFastPolicyNotify>;

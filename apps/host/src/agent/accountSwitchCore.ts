import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import { setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { captureSessionRuntimeControlOwnerEpoch, getSessionRuntimeControlSnapshot, remapSessionRuntimeProvider,
  sessionRuntimeControlOwnerEpochMatches } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { isRemovedApiKeyAccount } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { isLocalSubscriptionMultiAccountTurn, prepareSubscriptionAccountFailover, readSubscriptionAccountSwitch } from '../../../desktop/src/main/subscription-accounts/failoverCore.js';
import { prepareSubscriptionAccountForSend } from '../../../desktop/src/main/subscription-accounts/prepareSendCore.js';
import { dbToMakerEngineKind } from '../../../desktop/src/shared/agentKindConversion.ts';
import { activeHostSubscriptionAccounts, UNAVAILABLE } from './subscriptionAccountsCore.js';

export const HOST_ACCOUNT_SWITCH_NOTES = {
  order: '每条消息发出前，先处理账号暂停或被移除，再处理限额、登录失效，和桌面 prepareSessionAccountsAndHistory 的顺序一致。规则都在桌面共用的 prepareSendCore 和 failoverCore，这里只接 Host 的读取、重建和写库。',
  once: '换号发生在消息交给引擎之前：先带着对话另起会话，再把任务记到新账号。换号失败时消息还没发出，任务留在原账号。',
  pinned: '用户在智能路由里指定了账号的任务不换，由共用规则读 readModelGroupRoutedAccount 判断。',
  entry: '输入队列、Telegram 和其他 IM 都经过 createHostContextRecoveryRollover 的 prepareUnhealthySession，所以只接这一处。带 onCommitted 的调用是手动整理伙伴上下文，不换号。',
  remote: '任务的模型来自另一台电脑时，Host 还不能替对方换号，仍由那台电脑自己处理。',
} as const;

export interface HostAccountSwitchPorts<Retry> {
  getLiveSession(id: string): { isTurnRunning(): boolean; listBackgroundTasks?(): readonly unknown[] } | null | undefined;
  resolveCodexHistoryHome(threadId: string): Promise<string | undefined>;
  rebuild(id: string, assertCurrent: () => void, retry: Retry | undefined): Promise<void>;
  persistRoute?(id: string, providerId: string): Promise<unknown>;
  cancelUsageLimitWait(id: string): void;
  log: { info(message: string, fields: Record<string, unknown>): void };
}

export async function readTaskAccountSession(id: string) {
  const owner = captureSessionRuntimeControlOwnerEpoch();
  const row = await getSessionRowSnapshotStrict(id);
  if (!sessionRuntimeControlOwnerEpochMatches(owner)) throw new Error('Subscription account owner changed');
  const effective = getSessionRuntimeControlSnapshot(id).effectiveOverride;
  return row && effective && effective.agentKind === dbToMakerEngineKind(row.agentKind)
    && (effective.agentDeviceId ?? null) === (row.agentDeviceId ?? null)
    ? { ...row, model: effective.model, providerId: effective.providerId } : row;
}

export function createHostAccountSwitch<Retry>(ports: HostAccountSwitchPorts<Retry>) {
  const { persistRoute } = ports;
  async function moveRoute(id: string, providerId: string, assertCurrent: () => void, fromProviderId: string) {
    const owner = captureSessionRuntimeControlOwnerEpoch();
    const control = getSessionRuntimeControlSnapshot(id);
    const saved = await getSessionRowSnapshotStrict(id);
    assertCurrent();
    if (!saved || saved.status === 'deleted'
      || (saved.providerId !== fromProviderId && control.effectiveOverride?.providerId !== fromProviderId)) throw new Error('The task route changed');
    if (saved.providerId === fromProviderId) await persistRoute!(id, providerId);
    assertCurrent();
    if (remapSessionRuntimeProvider({
      sessionId: id, fromProviderId, toProviderId: providerId, expectedOwnerEpoch: owner, expectedGeneration: control.generation,
      recordRouteChange: {
        agentKind: dbToMakerEngineKind(saved.agentKind),
        model: control.effectiveOverride?.model ?? saved.model ?? null,
        agentDeviceId: control.effectiveOverride?.agentDeviceId ?? saved.agentDeviceId ?? null,
      },
    }) === null) throw new Error('The task route changed');
    setSessionProvider(id, providerId);
  }
  return {
    async prepare(sessionId: string, retry?: Retry): Promise<boolean> {
      const runtime = activeHostSubscriptionAccounts()?.switching;
      if (!runtime) return false;
      const deps = {
        readSession: readTaskAccountSession,
        isRunning(id: string) {
          const live = ports.getLiveSession(id);
          return !!live?.isTurnRunning() || (live?.listBackgroundTasks?.().length ?? 0) > 0;
        },
        rebuild: (id: string, assertCurrent: () => void) => ports.rebuild(id, assertCurrent, retry),
        ...(persistRoute ? { moveRoute } : {}),
        log: (message: string, fields: Record<string, unknown>) => ports.log.info(message, fields),
      };
      return await prepareSubscriptionAccountForSend(runtime, sessionId, {
        ...deps,
        resolveCodexHistoryHome: ports.resolveCodexHistoryHome,
        assertReplaceable(accountId) { if (isRemovedApiKeyAccount(accountId)) throw new Error(UNAVAILABLE); },
        async rebuild(id, assertCurrent) {
          await deps.rebuild(id, assertCurrent);
          ports.cancelUsageLimitWait(id);
        },
      }) || prepareSubscriptionAccountFailover(runtime, sessionId, deps);
    },
  };
}

export const hostTaskAccountSwitch = {
  multiAccountTurn: isLocalSubscriptionMultiAccountTurn,
  async read(sessionId: string): Promise<string | null> {
    const runtime = activeHostSubscriptionAccounts()?.switching;
    return runtime ? readSubscriptionAccountSwitch(runtime, sessionId, readTaskAccountSession) : null;
  },
};

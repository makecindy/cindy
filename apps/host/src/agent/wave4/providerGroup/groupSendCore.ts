import { ACP_ACTION_REQUIRED_REASON } from '@cindy/maker-shared/error-redaction';
import { getDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { REMOTE_STARTUP_RESTART_RECOVERY_REASON } from '../../../../../desktop/src/main/maker-ipc/botCandidateRecovery.js';
import type { ProviderGroupSessionRow } from '../../../../../desktop/src/main/provider-group/sessionGroupCore.js';
import type { ExecutionRoute, ExecutionTurn } from './executionCore.js';

export const HOST_PROVIDER_GROUP_SEND_NOTES = {
  role: '7a-1 发送路径：分组与混合池会话在 Host 上交给 executionCore 选成员、预约、落路由，再由 turn-executor 按选中的路由发送。',
  dormant: '没有执行者（任一前置口缺失、属主不在任或 hold）时不认领，turn-executor 走原有的 UNSUPPORTED_CAPABILITY 拒绝，行为与切换前相同。',
  phase: '首发看行上没有原生会话号；恢复重试按 autoResumeInfo.reason 为 remote-startup-restart-recovery 识别为 retry，可换成员；其余为 continue，钉住绑定成员。',
  device: '选中设备成员时整个发送包在 D8 的 runReserved 里，turn-executor、runtime 与 input-queue 的设备放行点才认这轮凭据；本机成员不进 runReserved。',
  settle: '供应方轮次已预约（onVendorTurnReserved）就算已发出，之后的失败原样抛出，不换成员重发；预约之前的抛错或未受理结果算未开始，交 executionCore 决定是否换成员。',
  signals: '本次会话启动失败时，turn-executor 把启动原始错误交回来，用它（带 sdkError、usageLimit 等信号）作为未开始的原因，失败结果仍按这个错误对象还原；没有原始错误时才用结果里的 code 与 message 拼一个。',
  restore: '未开始的结果包成 Error 交给 executionCore，最终不换成员时按 Error 对象同一性还原成原结果交回协调器；executionCore 自己的拒绝不还原。',
  reply: 'executionCore 登记的回复复核只在本层按会话保存，供后续回复投递接入；本包不改回复投递路径。',
} as const;

type Check = () => void;
type SendResult = { accepted: boolean; reason?: string; outcome?: unknown };
type Settlement<T> = { kind: 'completed'; result: T } | { kind: 'not-started'; error: unknown };

export interface ProviderGroupExecutor {
  execute<T>(turn: ExecutionTurn, dispatch: (route: Readonly<ExecutionRoute>, beforeSend: Check) => Promise<Settlement<T>>): Promise<T>;
}

export interface ProviderGroupSendPorts {
  executor(): ProviderGroupExecutor | null;
  isGroupSession(sessionId: string, providerId?: string | null, nativeId?: string | null): boolean;
  readRow(sessionId: string): Promise<ProviderGroupSessionRow>;
  runReserved<T>(sessionId: string, fn: () => T): T;
}

export interface ProviderGroupSendFacts {
  providerId?: string | null;
  sdkSessionId?: string | null;
  resumeSessionId?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

export interface ProviderGroupSendClaim {
  readonly sessionId: string;
  readonly executor: ProviderGroupExecutor;
}

export interface ProviderGroupSendAttempt<T extends SendResult> {
  sessionId: string;
  signal?: AbortSignal;
  recovery: boolean;
  check: Check;
  send(route: Readonly<ExecutionRoute>, hooks: { beforeSend: Check; reserved(): void; failedStart(error: unknown): void }): Promise<T>;
}

function outcomeError(result: SendResult): Error {
  const outcome = (result.outcome ?? {}) as { message?: unknown; code?: unknown; actionRequired?: unknown };
  const error = new Error(typeof outcome.message === 'string' && outcome.message ? outcome.message : String(result.reason ?? 'not started'));
  const detail = error as Error & { code?: unknown; reason?: string };
  if (typeof outcome.code === 'string') detail.code = outcome.code;
  detail.reason = outcome.actionRequired ? ACP_ACTION_REQUIRED_REASON : result.reason;
  return error;
}

export function isStartupRecoveryRetry(sendOpts: unknown): boolean {
  const info = (sendOpts as { persistUserMessage?: { autoResumeInfo?: { reason?: unknown } } } | undefined)?.persistUserMessage?.autoResumeInfo;
  return info?.reason === REMOTE_STARTUP_RESTART_RECOVERY_REASON;
}

export function createProviderGroupSend(ports: ProviderGroupSendPorts) {
  const replyChecks = new Map<string, Array<() => boolean>>();

  function claim(sessionId: string, facts: ProviderGroupSendFacts): ProviderGroupSendClaim | null {
    if (facts.remoteHostId || !ports.isGroupSession(sessionId, facts.providerId, facts.sdkSessionId ?? facts.resumeSessionId)) return null;
    const executor = ports.executor();
    return executor ? { sessionId, executor } : null;
  }

  async function run<T extends SendResult>(owned: ProviderGroupSendClaim, attempt: ProviderGroupSendAttempt<T>): Promise<T> {
    const { sessionId } = attempt;
    if (owned.sessionId !== sessionId) throw new Error('[UNSUPPORTED_CAPABILITY] Provider execution authority unavailable');
    attempt.check();
    const row = await ports.readRow(sessionId);
    attempt.check();
    const restored = new WeakMap<Error, T>();
    const signal = attempt.signal ?? new AbortController().signal;
    replyChecks.delete(sessionId);
    const checks: Array<() => boolean> = [];
    const turn: ExecutionTurn = {
      sessionId,
      source: getDeviceLinkInvokeContext(),
      phase: row.sdkSessionId ? (attempt.recovery ? 'retry' : 'continue') : attempt.recovery ? 'retry' : 'first',
      row,
      signal,
      assertSessionCurrent: attempt.check,
      assertCallerCurrent: attempt.check,
      registerReplyCheck: check => { checks.push(check); },
    };
    try {
      const result = await owned.executor.execute<T>(turn, (route, beforeSend) => {
        const dispatch = async (): Promise<Settlement<T>> => {
          let reserved = false;
          let sentCalled = false;
          const beforeSendState: { failed: boolean; error: unknown } = { failed: false, error: undefined };
          let startup: unknown;
          const callBeforeSend = () => {
            if (sentCalled) return;
            try {
              beforeSend();
              sentCalled = true;
            } catch (error) {
              beforeSendState.failed = true;
              beforeSendState.error = error;
              throw error;
            }
          };
          try {
            const sent = await attempt.send(route, {
              beforeSend: callBeforeSend,
              reserved: () => {
                callBeforeSend();
                reserved = true;
              },
              failedStart: error => { startup ??= error; },
            });
            if (beforeSendState.failed) throw beforeSendState.error;
            if (sent.accepted) {
              callBeforeSend();
              return { kind: 'completed', result: sent };
            }
            const error = startup instanceof Error && !restored.has(startup) ? startup : outcomeError(sent);
            restored.set(error, sent);
            return { kind: 'not-started', error };
          } catch (error) {
            if (beforeSendState.failed) throw beforeSendState.error;
            if (reserved) throw error;
            return { kind: 'not-started', error };
          }
        };
        return route.agentDeviceId ? ports.runReserved(sessionId, dispatch) : dispatch();
      });
      if (checks.length) replyChecks.set(sessionId, checks);
      return result;
    } catch (error) {
      if (error instanceof Error && restored.has(error)) return restored.get(error)!;
      throw error;
    }
  }

  function replyAllowed(sessionId: string): boolean {
    const checks = replyChecks.get(sessionId);
    return !checks || checks.every(check => check());
  }

  return { claim, run, replyAllowed };
}

export type ProviderGroupSend = ReturnType<typeof createProviderGroupSend>;

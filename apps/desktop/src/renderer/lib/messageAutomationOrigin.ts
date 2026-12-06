import type {
  MessageAutomationOrigin,
  MessageSchedulerOrigin,
  StoredMessageOrigin,
} from '@/lib/ccAgent.types';
import {
  readMessageSourceGroupRequest,
  readMessageSourceGroupThread,
  sanitizeSourceMessageClientId,
} from '@cindy/maker-shared/message-source';
import { isOrcaMessageSender, readMessageSender, type MessageSender } from '@cindy/maker-shared/message-sender';

/**
 * 把落库的 agentMeta.origin 投影成气泡来源标签。
 *
 * - scheduler：自动化发送，点击跳自动化页；共享任务访客收到的已脱敏（无 scheduleId），
 *   只显示「由自动化发送」。Hook 渠道消息复用 scheduler 形态（见 isHookSchedulerOrigin），
 *   界面显示渠道，不显示自动化；
 * - session：另一个任务经工具发送，点击跳来源任务；来源任务属于伙伴时带伙伴身份；
 * - orca：Lead / Worker 互发。卡片本身标明角色（orcaSenderLabel = Worker 的 role），
 *   来源标签只补可跳转的发送方任务——老数据没有 senderSessionId 时不出标签。
 */
export function toMessageAutomationOrigin(origin: unknown): MessageAutomationOrigin | undefined {
  if (isOrcaAutoBridgeBatch(origin)) {
    return { kind: 'session', orca: true, orcaAutoBridgeBatchCount: (origin as { autoBridgeBatchCount: number }).autoBridgeBatchCount };
  }
  if (!origin || typeof origin !== 'object') return undefined;
  const value = origin as Partial<StoredMessageOrigin> & Record<string, unknown>;
  if (value.kind === 'scheduler') {
    // 后台命令完成回注复用 scheduler 形态（scheduleId 为 `bgcmd:<runId>`）：正文自述
    // 「〔后台命令完成〕」，不是自动化，不出「由自动化…发送」标签，也没有可跳转条目。
    if (typeof value.scheduleId === 'string' && value.scheduleId.startsWith(BGCMD_SCHEDULE_ID_PREFIX)) {
      return undefined;
    }
    return value as MessageAutomationOrigin;
  }
  if (value.kind !== 'session' && value.kind !== 'orca') return undefined;
  const senderSessionId = readNonEmptyString(value.senderSessionId);
  const senderMessageClientId = senderSessionId
    ? sanitizeSourceMessageClientId(value.senderMessageClientId)
    : undefined;
  if (value.kind === 'orca') {
    const orcaSenderLabel = readNonEmptyString(value.senderLabel);
    const orcaAutoBridge = value.autoBridge === true;
    if (!senderSessionId && !orcaSenderLabel && !orcaAutoBridge) return undefined;
    return {
      kind: 'session',
      orca: true,
      ...(senderSessionId ? { senderSessionId } : {}),
      ...(senderMessageClientId ? { senderMessageClientId } : {}),
      ...(orcaSenderLabel ? { orcaSenderLabel } : {}),
      ...(orcaAutoBridge ? { orcaAutoBridge: true } : {}),
    };
  }
  const senderBotId = readNonEmptyString(value.senderBotId);
  const senderBotName = readNonEmptyString(value.senderBotName);
  // A group member's words from a task card's Thread: no sending task, the speaker is the source.
  // A request to the group's Cindy: the owner in the group is the source, there is no sending task.
  const groupRequest = readMessageSourceGroupRequest(value);
  if (groupRequest) return { kind: 'session', groupRequest };
  const groupThread = readMessageSourceGroupThread(value);
  if (groupThread) {
    return { kind: 'session', groupThread, ...(senderBotId ? { senderBotId, ...(senderBotName ? { senderBotName } : {}) } : {}) };
  }
  // 共享任务访客收到的是主机脱敏后的来源：仍标出「由其他任务发送」，但不带身份、不可跳转。
  if (!senderSessionId) return { kind: 'session' };
  const senderSessionTitle = readNonEmptyString(value.senderSessionTitle);
  return {
    kind: 'session',
    senderSessionId,
    ...(senderMessageClientId ? { senderMessageClientId } : {}),
    ...(senderSessionTitle ? { senderSessionTitle } : {}),
    ...(senderBotId ? { senderBotId, ...(senderBotName ? { senderBotName } : {}) } : {}),
  };
}

const HOOK_SCHEDULE_ID_PREFIX = 'hook:';
const BGCMD_SCHEDULE_ID_PREFIX = 'bgcmd:';
const HOOK_SCHEDULE_NAME_PREFIX = /^Hook\s*·\s*/;

/**
 * Hook 渠道（Slack / Telegram / X …）的消息复用 scheduler 来源，scheduleId 为
 * `hook:<连接 id>`、scheduleName 为 `Hook · <连接名>`。它不是自动化：不能显示
 * 「由自动化…发送」，也没有可跳转的自动化条目。
 */
export function isHookSchedulerOrigin(origin: MessageAutomationOrigin | undefined): boolean {
  return (
    origin?.kind === 'scheduler' &&
    typeof origin.scheduleId === 'string' &&
    origin.scheduleId.startsWith(HOOK_SCHEDULE_ID_PREFIX)
  );
}

/** 真正由自动化注入的消息（不含 Hook 渠道）：只有它们用 3 行收起与短导航刻度。 */
export function isRealAutomationOrigin(origin: MessageAutomationOrigin | undefined): boolean {
  return origin?.kind === 'scheduler' && !isHookSchedulerOrigin(origin);
}

/** Hook 来源的连接名（去掉 `Hook · ` 前缀）；取不到返回 undefined。 */
export function hookConnectionNameFromOrigin(origin: MessageSchedulerOrigin): string | undefined {
  const name = readNonEmptyString(origin.scheduleName);
  if (!name) return undefined;
  return readNonEmptyString(name.replace(HOOK_SCHEDULE_NAME_PREFIX, ''));
}

/**
 * Orca 消息的发送方（Lead / Worker / 合批）。只认宿主盖章的 origin 投影；正文信封只用来区分方向，
 * 手打同格式文本或没有来源的旧记录返回 null（继续按既有展示）。规则见 maker-shared messageSender。
 */
export function orcaMessageSender(
  orcaSource: 'lead' | 'worker' | undefined,
  origin: MessageAutomationOrigin | undefined,
): MessageSender | null {
  if (origin?.kind !== 'session' || !origin.orca) return null;
  const sender = readMessageSender(
    orcaSource ? { orcaSource, content: '' } : null,
    {
      origin: {
        kind: 'orca',
        ...(origin.orcaSenderLabel ? { senderLabel: origin.orcaSenderLabel } : {}),
        ...(origin.senderSessionId ? { senderSessionId: origin.senderSessionId } : {}),
        ...(origin.senderMessageClientId ? { senderMessageClientId: origin.senderMessageClientId } : {}),
        ...(origin.orcaAutoBridge || origin.orcaAutoBridgeBatchCount ? { autoBridge: true } : {}),
        ...(origin.orcaAutoBridgeBatchCount ? { autoBridgeBatchCount: origin.orcaAutoBridgeBatchCount } : {}),
      },
    },
  );
  return isOrcaMessageSender(sender) ? sender : null;
}

/** 只有宿主盖章的系统合批才具有批次数量；单条和旧记录继续显示原发送方。 */
export function isOrcaAutoBridgeBatch(origin: unknown): origin is { kind: 'orca'; autoBridge: true; autoBridgeBatchCount: number } {
  return !!origin && typeof origin === 'object'
    && (origin as { kind?: unknown }).kind === 'orca'
    && (origin as { autoBridge?: unknown }).autoBridge === true
    && Number.isSafeInteger((origin as { autoBridgeBatchCount?: unknown }).autoBridgeBatchCount)
    && (origin as { autoBridgeBatchCount: number }).autoBridgeBatchCount >= 2;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

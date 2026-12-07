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
  const groupRequest = readMessageSourceGroupRequest(value);
  if (groupRequest) return { kind: 'session', groupRequest };
  const groupThread = readMessageSourceGroupThread(value);
  if (groupThread) {
    return { kind: 'session', groupThread, ...(senderBotId ? { senderBotId, ...(senderBotName ? { senderBotName } : {}) } : {}) };
  }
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

export function isHookSchedulerOrigin(origin: MessageAutomationOrigin | undefined): boolean {
  return (
    origin?.kind === 'scheduler' &&
    typeof origin.scheduleId === 'string' &&
    origin.scheduleId.startsWith(HOOK_SCHEDULE_ID_PREFIX)
  );
}

export function isRealAutomationOrigin(origin: MessageAutomationOrigin | undefined): boolean {
  return origin?.kind === 'scheduler' && !isHookSchedulerOrigin(origin);
}

export function hookConnectionNameFromOrigin(origin: MessageSchedulerOrigin): string | undefined {
  const name = readNonEmptyString(origin.scheduleName);
  if (!name) return undefined;
  return readNonEmptyString(name.replace(HOOK_SCHEDULE_NAME_PREFIX, ''));
}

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

import type {
  MessageAutomationOrigin,
  MessageSchedulerOrigin,
  StoredMessageOrigin,
} from '@/lib/ccAgent.types';
import {
  isHookSchedulerOrigin as isSharedHookSchedulerOrigin,
  isRealAutomationOrigin as isSharedRealAutomationOrigin,
  readMessageSourceGroupRequest,
  readMessageSourceGroupThread,
  readMessageSourcePluginReply,
  sanitizeSourceMessageClientId,
} from '@cindy/maker-shared/message-source';
import { isOrcaMessageSender, readMessageSender, type MessageSender } from '@cindy/maker-shared/message-sender';

export function toMessageAutomationOrigin(origin: unknown): MessageAutomationOrigin | undefined {
  if (isOrcaAutoBridgeBatch(origin)) {
    return { kind: 'session', orca: true, orcaAutoBridgeBatchCount: (origin as { autoBridgeBatchCount: number }).autoBridgeBatchCount };
  }
  if (!origin || typeof origin !== 'object') return undefined;
  const value = origin as Partial<StoredMessageOrigin> & Record<string, unknown>;
  if (value.kind === 'scheduler') return value as MessageAutomationOrigin;
  if (value.kind !== 'session' && value.kind !== 'orca') return undefined;
  const senderSessionId = readNonEmptyString(value.senderSessionId);
  const senderMessageClientId = senderSessionId
    ? sanitizeSourceMessageClientId(value.senderMessageClientId)
    : undefined;
  if (value.kind === 'orca') {
    const orcaSenderLabel = readNonEmptyString(value.senderLabel);
    const orcaAutoBridge = value.autoBridge === true && value.followUpEvent !== true;
    if (!senderSessionId && !orcaSenderLabel && !orcaAutoBridge) return undefined;
    return {
      kind: 'session',
      orca: true,
      ...(senderSessionId ? { senderSessionId } : {}),
      ...(senderMessageClientId ? { senderMessageClientId } : {}),
      ...(orcaSenderLabel ? { orcaSenderLabel } : {}),
      ...(orcaAutoBridge ? { orcaAutoBridge: true } : {}),
      ...(value.followUpEvent === true ? { orcaFollowUpEvent: true } : {}),
    };
  }
  const pluginReply = readMessageSourcePluginReply(value);
  const senderBotId = readNonEmptyString(value.senderBotId);
  const senderBotName = readNonEmptyString(value.senderBotName);
  const groupRequest = readMessageSourceGroupRequest(value);
  if (groupRequest) {
    return { kind: 'session', groupRequest, ...(pluginReply ? { pluginReply } : {}) };
  }
  const groupThread = readMessageSourceGroupThread(value);
  if (groupThread) {
    return {
      kind: 'session',
      groupThread,
      ...(pluginReply ? { pluginReply } : {}),
      ...(senderBotId ? { senderBotId, ...(senderBotName ? { senderBotName } : {}) } : {}),
    };
  }
  if (!senderSessionId) return { kind: 'session', ...(pluginReply ? { pluginReply } : {}) };
  const senderSessionTitle = readNonEmptyString(value.senderSessionTitle);
  return {
    kind: 'session',
    senderSessionId,
    ...(senderMessageClientId ? { senderMessageClientId } : {}),
    ...(senderSessionTitle ? { senderSessionTitle } : {}),
    ...(pluginReply ? { pluginReply } : {}),
    ...(senderBotId ? { senderBotId, ...(senderBotName ? { senderBotName } : {}) } : {}),
  };
}

const HOOK_SCHEDULE_NAME_PREFIX = /^Hook\s*·\s*/;

export function isHookSchedulerOrigin(origin: MessageAutomationOrigin | undefined): boolean {
  return isSharedHookSchedulerOrigin(origin);
}

export function isRealAutomationOrigin(origin: MessageAutomationOrigin | undefined): boolean {
  return isSharedRealAutomationOrigin(origin);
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

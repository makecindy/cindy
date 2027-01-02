import type { AgentInputQueuedMessage } from '../../shared/agentInputQueue.js';
import {
  evaluateCapabilityPolicy,
  resolveHostExecutionSubject,
} from '@cindy/maker-shared/execution-policy';
import { isAsyncQuestionReplyClientId, parseAsyncQuestionReplyWireText } from '@cindy/maker-shared/interaction';
import { isHookSchedulerOrigin, type MessageSourceDevice } from '@cindy/maker-shared/message-source';
import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT,
} from '@cindy/maker-shared/synthetic-trigger';
import { extractPlainText, type UserReplayTarget } from './agentHandoff.js';
import { isDeviceInputSource, type DeviceInputOrigin } from './mobileClientPromptNote.js';
import { currentAutoReviewResourceIntent, readAutoReviewUserText } from './autoReviewUserIntent.js';

export function isAutomaticInputReplay(item: AgentInputQueuedMessage): boolean {
  return item.autoResume === true && !!item.retrySourceClientId && item.originalSyntheticTrigger !== 'continue';
}

export function visibleReplayClientId(item: AgentInputQueuedMessage): string {
  return isAutomaticInputReplay(item) ? item.replayOf?.visibleClientId ?? item.retrySourceClientId! : item.clientId;
}

function recoveryReplaySource(item: AgentInputQueuedMessage): NonNullable<AgentInputQueuedMessage['replayOf']> {
  const prior = item.replayOf;
  const visibleClientId = visibleReplayClientId(item);
  let earlierVisibleClientIds = prior?.earlierVisibleClientIds;
  if (prior && prior.visibleClientId !== visibleClientId) {
    earlierVisibleClientIds = [...(earlierVisibleClientIds ?? []), prior.visibleClientId];
  }
  return {
    clientId: prior?.pendingDispatch ? prior.clientId : item.clientId,
    visibleClientId,
    ...(earlierVisibleClientIds ? { earlierVisibleClientIds } : {}),
  };
}

export function accountReplayTarget(items: readonly AgentInputQueuedMessage[], phase: 'recovery' | 'sending'): UserReplayTarget | undefined {
  const sources = items.map(item => {
    if (phase === 'recovery') return recoveryReplaySource(item);
    if (item.replayOf) return item.replayOf;
    const clientId = isAutomaticInputReplay(item) ? item.retrySourceClientId : item.supersedesUserClientId;
    return { clientId, visibleClientId: clientId ?? item.clientId, earlierVisibleClientIds: undefined };
  });
  const retryClientId = sources[0]?.clientId;
  if (!retryClientId) return;
  const ids = sources.flatMap(source => [...(source.earlierVisibleClientIds ?? []), source.visibleClientId]);
  return { retryClientId, sourceClientIds: [...new Set(ids)] };
}

export function replayIdentity(item: AgentInputQueuedMessage, automatic: boolean) {
  return {
    retrySourceClientId: item.retrySourceClientId ?? item.supersedesUserClientId ?? item.clientId,
    supersedesUserClientId: automatic ? undefined : item.clientId,
    replayOf: { ...recoveryReplaySource(item), pendingDispatch: true as const },
  };
}

export function isIndependentSchedulerOrigin(origin: AgentInputQueuedMessage['origin']): boolean {
  return origin?.kind === 'scheduler' && !origin.runId && !isHookSchedulerOrigin(origin);
}

export function isKeyedScriptDelivery(item: Pick<AgentInputQueuedMessage, 'origin' | 'clientId'>): boolean {
  return item.clientId.startsWith('schedule-delivery:') && isIndependentSchedulerOrigin(item.origin);
}

export function canRecoverDirectSessionOrigin(origin: AgentInputQueuedMessage['origin']): boolean {
  return !origin || origin.kind === 'session' || isIndependentSchedulerOrigin(origin);
}

export const TRUSTED_DESKTOP_QUEUE_ORIGIN = Symbol('trusted-desktop-queue-origin');
export const TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT = 'trustedDesktopPiCommandAuthorization';
export interface TrustedDesktopQueueOriginReceipt {
  clientId: string;
  persistedContent: string;
  text: string;
}
interface TrustedDesktopPiCommandSnapshot extends TrustedDesktopQueueOriginReceipt {
  version: 1;
}
type QueuedMessageWithDesktopAuthorization = AgentInputQueuedMessage & {
  [TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT]?: TrustedDesktopPiCommandSnapshot;
};

function isExactPiPackageCommand(text: string): boolean {
  const original = text.trim();
  if (!original || /[\r\n\0]/.test(original)) return false;
  const match = original.match(/^\/?pi\s+(install|update|remove)\s+(.+)$/i);
  return Boolean(match?.[1] && match[2]);
}

function canTrustDesktopPiCommand(item: AgentInputQueuedMessage): boolean {
  const semanticOrigin = item.origin as { kind?: unknown } | undefined;
  const subject = resolveHostExecutionSubject({
    accountScopeActive: !item.sourcePlugin,
    outlet: 'desktop',
    sharedTaskGuest: Boolean(item.sharedTaskAuthor),
    channelGuest: Boolean(item.feishuGuestScope || item.channelGuestInput),
    peerInboxGuest: Boolean(item.peerInbox),
  });
  return evaluateCapabilityPolicy(subject, 'plugins').allowed
    && isExactPiPackageCommand(item.text)
    && extractPlainText(item.persistedContent) === item.text
    && (item.files?.length ?? 0) === 0
    && (item.mentions?.length ?? 0) === 0
    && (item.sessionRefs?.length ?? 0) === 0
    && (item.agentReferences?.length ?? 0) === 0
    && item.fromMobileClient !== true
    && item.autoResume !== true
    && item.originalSyntheticTrigger === undefined
    && (semanticOrigin === undefined || semanticOrigin.kind === 'desktop');
}

function withoutDesktopAuthorization(
  item: AgentInputQueuedMessage,
  preserveSemanticOrigin = false,
): QueuedMessageWithDesktopAuthorization {
  const explicitUserItem = { ...item } as QueuedMessageWithDesktopAuthorization;
  if (!preserveSemanticOrigin
    || (item.origin as { kind?: unknown } | undefined)?.kind === 'desktop') delete explicitUserItem.origin;
  delete explicitUserItem[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT];
  return explicitUserItem;
}

function readQueuedAutoReviewUserText(item: AgentInputQueuedMessage): string {
  const direct = readAutoReviewUserText(item.persistedContent, item.text);
  if (direct !== null) return direct;
  if (isAsyncQuestionReplyClientId(item.clientId)) {
    const parsed = parseAsyncQuestionReplyWireText(item.text);
    if (parsed) {
      const plain = readAutoReviewUserText(item.persistedContent, parsed.displayText);
      if (plain !== null) {
        return parsed.hasAuthoredAnswer || !parsed.isNativeFormat ? plain : '';
      }
      return parsed.hasAuthoredAnswer
        ? currentAutoReviewResourceIntent(item.persistedContent, parsed.displayText)
        : '';
    }
    if (
      item.files?.length &&
      item.text.split('\n').every((line) => line.length === 0 || line.startsWith('> '))
    ) {
      return '';
    }
  }
  return currentAutoReviewResourceIntent(item.persistedContent, item.text);
}

const PURE_CONTINUATION_PROMPTS: ReadonlySet<string> = new Set([
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT,
]);

export function isPureContinuationPrompt(content: unknown, wireText?: string): boolean {
  const text = readAutoReviewUserText(content, wireText);
  return text !== null && PURE_CONTINUATION_PROMPTS.has(text);
}

function isPureDesktopContinuation(item: AgentInputQueuedMessage): boolean {
  const semanticOrigin = item.origin as { kind?: unknown } | undefined;
  return !item.autoResume
    && (!semanticOrigin || semanticOrigin.kind === 'desktop')
    && !item.sharedTaskAuthor
    && !item.sourcePlugin
    && !item.botTaskCoordination
    && !item.feishuGuestScope
    && !item.channelGuestInput
    && (item.files?.length ?? 0) === 0
    && (item.mentions?.length ?? 0) === 0
    && (item.sessionRefs?.length ?? 0) === 0
    && (item.agentReferences?.length ?? 0) === 0
    && PURE_CONTINUATION_PROMPTS.has(item.text)
    && isPureContinuationPrompt(item.persistedContent, item.text);
}

export function stampTrustedDesktopQueuedOrigin(
  item: AgentInputQueuedMessage,
  deviceLinkInvoke: boolean,
  { preserveSemanticOrigin = false, rendererInput = false, allowPiCommand = true }: {
    preserveSemanticOrigin?: boolean; rendererInput?: boolean; allowPiCommand?: boolean;
  } = {},
): AgentInputQueuedMessage {
  const explicitUserItem = withoutDesktopAuthorization(item, preserveSemanticOrigin);
  delete explicitUserItem.autoReviewUserText;
  delete explicitUserItem.localRendererInput;
  const ordinary = !item.autoResume && item.originalSyntheticTrigger === undefined
    && (!item.origin || (item.origin as { kind: string }).kind === 'desktop');
  if (rendererInput && !deviceLinkInvoke && ordinary && isDeviceInputSource(item) && !item.fromMobileClient
    && !item.silent && !item.directSessionRecovery) explicitUserItem.localRendererInput = true;
  if (isPureDesktopContinuation(item)) {
    explicitUserItem.autoReviewUserText = { kind: 'delegated-continuation', interrupted: true };
  } else if (ordinary) {
    explicitUserItem.autoReviewUserText = readQueuedAutoReviewUserText(item);
  }
  if (deviceLinkInvoke || !allowPiCommand || !canTrustDesktopPiCommand(item)) return explicitUserItem;
  const receipt: TrustedDesktopPiCommandSnapshot = {
    version: 1,
    clientId: explicitUserItem.clientId,
    persistedContent: explicitUserItem.persistedContent,
    text: explicitUserItem.text,
  };
  explicitUserItem[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT] = receipt;
  return {
    ...explicitUserItem,
    origin: {
      kind: 'desktop',
      [TRUSTED_DESKTOP_QUEUE_ORIGIN]: receipt,
    },
  } as unknown as AgentInputQueuedMessage;
}

export function queuedDeviceInputOrigin(item: AgentInputQueuedMessage): DeviceInputOrigin {
  if (!isDeviceInputSource(item) || item.originalSyntheticTrigger || item.silent || item.directSessionRecovery) return 'unknown';
  if (item.sourceDevice || item.fromMobileClient) return 'remote';
  return item.localRendererInput === true ? 'local' : 'unknown';
}

export const QUEUED_EXECUTION_SOURCE = Symbol('queued-execution-source');
export interface QueuedExecutionSource {
  readonly originKind?: string;
  readonly autoResume: boolean;
  readonly sourcePlugin: boolean;
  readonly forwardedRequest: boolean;
}

export function queuedExecutionSource(item: AgentInputQueuedMessage): QueuedExecutionSource {
  return {
    originKind: item.origin?.kind,
    autoResume: item.autoResume === true,
    sourcePlugin: Boolean(item.sourcePlugin),
    forwardedRequest: item.autoReviewUserText
      ? typeof item.autoReviewUserText === 'object'
      : item.origin?.kind === 'session',
  };
}

export function stampTrustedDeviceLinkQueuedOrigin(
  item: AgentInputQueuedMessage,
  deviceLinkInvoke: boolean,
  sourceDevice?: MessageSourceDevice,
): AgentInputQueuedMessage {
  const stamped = { ...item };
  if (deviceLinkInvoke) stamped.fromDeviceLinkClient = true;
  else delete stamped.fromDeviceLinkClient;
  if (deviceLinkInvoke) delete stamped.bypassGhostHooks;
  delete stamped.sourceDevice;
  delete stamped.sourcePlugin;
  delete stamped.agentOmitsTriggerPrefix;
  delete stamped.botTaskCoordination;
  if (deviceLinkInvoke && sourceDevice) stamped.sourceDevice = { ...sourceDevice };
  return stamped;
}

export function restoreTrustedDesktopQueuedOrigin(item: AgentInputQueuedMessage): AgentInputQueuedMessage {
  const queued = item as QueuedMessageWithDesktopAuthorization;
  const receipt = queued[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT];
  if (receipt?.version !== 1
    || receipt.clientId !== item.clientId
    || receipt.persistedContent !== item.persistedContent
    || receipt.text !== item.text
    || !canTrustDesktopPiCommand(item)) return withoutDesktopAuthorization(item, true);
  return {
    ...item,
    origin: {
      kind: 'desktop',
      [TRUSTED_DESKTOP_QUEUE_ORIGIN]: receipt,
    },
  } as unknown as AgentInputQueuedMessage;
}

export function revokeTrustedDesktopQueuedOrigin(item: AgentInputQueuedMessage): void {
  const queued = item as QueuedMessageWithDesktopAuthorization;
  delete queued[TRUSTED_DESKTOP_PI_COMMAND_SNAPSHOT];
  if ((item.origin as { kind?: unknown } | undefined)?.kind === 'desktop') delete item.origin;
}


import { ACP_ACTION_REQUIRED_REASON, readAcpActionRequiredDetails, type AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import { projectOrcaDispatchReceipt, orcaDispatchToolFromCall, type OrcaDispatchEvidence } from '@cindy/maker-shared/orca-team';
import { hasVoiceCallContent, readVoiceCallRecord, type VoiceCallRecord } from '@cindy/maker-shared/voice-call-record';
import {
  answerKey,
  classifyAskUserCard,
  normalizeAskQuestionResponder,
  normalizeAskQuestions,
  normalizeAskSkippedKeys,
  type AskUserCardClassification,
} from "@cindy/maker-shared/interaction";
import { readChatReplyQuote, type ChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import { forwardedRequestDisplayText } from '@cindy/maker-shared/message-source';
import { formatDuration } from '@cindy/maker-shared/message-render';
import { parseMcpAppHistory } from '@cindy/maker-shared/mcp-apps';
import { collectPluginInvocations, type PluginInvocation } from './pluginInvocations';
import type { MobileBotStartedTask } from './companionStartedTasks';
import { extractTurnFiles, extractPayloadToolResultFiles, extractPayloadToolCardIds, extractPayloadTurnEndCardIds, type PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import { placeBotTaskCardsAfterIntroduction, readBotCollaborationMeta, type BotCollaborationMeta } from '@cindy/maker-shared/botCollaboration';
import { readBotDirectMessageMeta, type BotDirectMessageMeta } from '@cindy/maker-shared/botDirectMessage';
import type { MobileSystemCardData, RemoteMessage, RemoteMessageRole } from '@/session/types';
import type { MobileSystemCardType } from '@/session/systemCard';
import { contentToPreview } from '@/utils/contentPreview';
import { i18n } from '@/i18n';
import { describeAgentAuthError } from '@/device-link/remoteStatus';
import {
  buildMessageToolResultPairing,
  isToolResultOfAnotherTool,
  messageNormalizeKey,
  parseMessageToolUse,
  readExplicitToolResultIsError,
  shouldHideToolResult,
  sortMessagesByCreatedAt,
  type MessageNormalizeToolUse,
  type MessageToolResultPairing,
} from '@cindy/maker-shared/message-normalize';
import { collectMobileMarkdownImages } from '@/session/messageMarkdown';
import {
  normalizeAgentTaskTerminalStatus,
  type AgentTaskTerminalStatus,
} from '@cindy/maker-shared/agent-task';
import { isSyntheticTriggerText, parseInputHandoffEndRecord } from '@cindy/maker-shared/synthetic-trigger';
import {
  answeredAsyncQuestionRequestId,
  asyncQuestionReplyDisplayText,
  codexImportUserContentForDisplay,
  isAnsweredAsyncQuestionClientId,
  isAsyncQuestionReplyClientId,
  placeAnsweredAsyncQuestionsAtReplies,
} from '@cindy/maker-shared/interaction';
import {
  isHookSchedulerOrigin,
  readMessageSourceDevice,
  readMessageSourceGroup,
  readMessageSourceGroupRequest,
  readMessageSourceGroupThread,
  readMessageSourcePlugin,
  sanitizeSourceMessageClientId,
  sanitizeSourceName,
  splitPluginMessage,
  type MessageSourceDevice,
  type MessageSourceGroup,
  type MessageSourceGroupRequest,
  type MessageSourceGroupThread,
  type MessageSourcePlugin,
} from '@cindy/maker-shared/message-source';
import { sharedTaskAuthorAccountId, sharedTaskAuthorMemberId, sharedTaskAuthorName } from '@cindy/maker-shared';
import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import {
  formatToolResultCompactionBytes,
  parseToolResultCompactionMarker,
} from '@cindy/maker-shared/tool-result-compaction';
import {
  buildPayloadToolDiff,
  extractPayloadToolResultMedia,
  formatPayloadToolUseSummary,
  isPayloadDirectPreviewableUrl,
} from '@/session/messagePayload';
import { generatedImageStepImages } from '@cindy/maker-shared/tool-process-media';
import {
  parseOrcaPersistedMessage,
  buildOrcaDispatchCard,
  type OrcaCollabCard,
} from '@/session/orcaCollab';
import { isMobileImPlatform, orcaAutoBridgeBatchCount } from '@/session/messageSourceLabels';
import { isOrcaMessageSender, readMessageSender, type MessageSender } from '@cindy/maker-shared/message-sender';
import {
  parseMobilePersistedSessionReferenceMetadata,
  type MobilePersistedSessionReferenceMetadata,
} from '@/session/sessionReferences';
import {
  readSentPastedTextRanges,
  readSentSlashCommandRanges,
} from '@/session/sentMessageAtoms';
import {
  readAgentInputReferences,
  type AgentInputReference,
} from '@cindy/maker-shared/agent-input-projection';
import { readTurnCost, remoteMessageCompletesTurn, type RemoteMoney } from '@cindy/maker-shared/remote-turn-cost';
export { remoteMessageCompletesTurn } from '@cindy/maker-shared/remote-turn-cost';
import {
  localizeAgentError,
  localizeUnclassifiedAgentError,
  unclassifiedAgentErrorI18nKey,
  parseMobileToolLoopErrorDetails,
} from '@/session/agentErrorI18n';
import type { MobileToolInputProjection } from '@/session/messageToolPayloadProjection';

export type NormalizedRemoteMessageKind =
  | 'user'
  | 'assistant'
  | 'tool'
  | 'thinking'
  | 'ask_user'
  | 'plan_review'
  | 'system';

export interface NormalizedRemoteMessage {
  key: string;
  source: RemoteMessage;
  kind: NormalizedRemoteMessageKind;
  role: RemoteMessageRole;
  label: string;
  body: string;
  draftBody?: string;
  rawError?: string;
  errorSummaryKey?: string;
  quotesEncoded?: boolean;
  pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges?: Array<{ start: number; end: number }>;
  agentReferences?: AgentInputReference[];
  replyQuote?: ChatReplyQuote;
  secondaryBody?: string;
  toolResultIsError?: boolean;
  voiceCall?: VoiceCallRecord;
  authorization?: Record<string, unknown>;
  systemCardData?: MobileSystemCardData;
  systemCardType?: MobileSystemCardType;
  attachments?: NormalizedAttachment[];
  sessionReferences?: MobilePersistedSessionReferenceMetadata[];
  media?: NormalizedToolMedia[];
  files?: PayloadToolFile[];
  cardIds?: string[];
  turnEndCardIds?: string[];
  pluginInvocations?: PluginInvocation[];
  diff?: NormalizedToolDiff;
  align: 'user' | 'agent';
  createdAt: string;
  settledAt?: string;
  isStreaming?: boolean;
  turnCompleted?: boolean;
  failedSamplingAttempt?: boolean;
  turnMoney?: RemoteMoney;
  turnCostUsd?: number;
  turnTotalTokens?: number;
  errorReason?: string;
  errorProviderId?: string;
  actionRequired?: AcpActionRequiredDetails;
  modelMismatch?: { selected: string; actual: string; providerName?: string };
  orcaCard?: OrcaCollabCard;
  agentSender?: MessageSender;
  askUserCard?: {
    requestId?: string;
    classification: AskUserCardClassification;
    status: 'answered' | 'expired';
    answerImageCount?: number;
  };
  companion?: { kind: 'task'; meta: BotCollaborationMeta } | { kind: 'direct'; meta: BotDirectMessageMeta };
  botStartedTasks?: readonly MobileBotStartedTask[];
  orcaDispatchEvidence?: OrcaDispatchEvidence;
  toolSettled?: boolean;
  piToolResultUnconfirmed?: true;
  toolInputProjection?: MobileToolInputProjection;
  agentTaskStatus?: AgentTaskTerminalStatus;
  isTurnFinalAssistant?: boolean;
  automationOrigin?: NormalizedAutomationOrigin;
  sessionOrigin?: NormalizedSessionOrigin;
  hookSource?: NormalizedHookSource;
  sourceDevice?: MessageSourceDevice;
  sourcePlugin?: MessageSourcePlugin;
  sourceGroup?: MessageSourceGroup;
  explicitDelivery?: boolean;
  sharedAuthorName?: string;
  sharedAuthorMemberId?: string;
  sharedAuthorAccountId?: string;
  isSyntheticTrigger?: boolean;
}

export interface NormalizedSessionOrigin {
  senderSessionId?: string;
  senderMessageClientId?: string;
  senderSessionTitle?: string;
  senderBotName?: string;
  groupRequest?: MessageSourceGroupRequest;
  groupThread?: MessageSourceGroupThread;
}

export interface NormalizedAutomationOrigin {
  scheduleId?: string;
  scheduleName?: string;
}

export interface NormalizedHookSource {
  im: string;
  platformName?: string;
  senderName?: string;
  channelName?: string;
  userText: string;
  userTextContent: boolean;
  threadContext?: Array<{ author: string; text: string; isBot?: boolean }>;
}

export interface NormalizedAttachment {
  kind: 'image' | 'file';
  name: string;
  uri?: string;
  path?: string;
  mimeType?: string;
  sha256?: string;
  cacheKey?: string;
  previewable: boolean;
}

export interface NormalizedToolMedia {
  kind: 'image' | 'video' | 'audio';
  url: string;
  mimeType?: string;
  title?: string;
  cacheKey?: string;
  previewable: boolean;
  actions?: NormalizedToolMediaActions;
}

export interface NormalizedToolMediaActionButton {
  customId: string;
  label?: string;
  emoji?: string;
}

export interface NormalizedToolMediaActions {
  provider: 'mivo';
  jobId: string;
  buttons: NormalizedToolMediaActionButton[];
}

export interface NormalizedToolDiff {
  filePath: string;
  segments: Array<{ key: string; oldString: string; newString: string; label?: string }>;
  insertions: number;
  deletions: number;
}

interface ToolUsePayload extends MessageNormalizeToolUse {
  summary: string;
  diff?: NormalizedToolDiff;
}

interface SettledToolResultProjection {
  secondaryBody: string | undefined;
  toolName: string;
  identityName: string;
  media: NormalizedToolMedia[];
  files: PayloadToolFile[];
  cardIds: string[];
  turnEndCardIds: string[];
}

const toolResultPreviewByContent = new WeakMap<object, { language: string; preview: string }>();
const toolUsePayloadByMessage = new WeakMap<RemoteMessage, ToolUsePayload>();
const toolResultProjectionByMessage = new WeakMap<RemoteMessage, SettledToolResultProjection>();
const assistantInlineImageUrlsBySource = new WeakMap<RemoteMessage, { body: string; urls: readonly string[] }>();

export function normalizeRemoteMessages(
  messages: readonly RemoteMessage[],
  options: { preserveSourceOrder?: boolean; sessionSource?: string | null; includeInteractionTools?: boolean; pendingQuestionIds?: ReadonlySet<string> } = {},
): NormalizedRemoteMessage[] {
  const sorted = placeBotTaskCardsAfterIntroduction(
    options.preserveSourceOrder ? messages : sortMessagesByCreatedAt(messages),
    (message) => {
      if (message.role === 'user') {
        return message.agentMeta?.delivery !== 'steer' || message.agentMeta?.synthetic
          ? 'boundary' : 'other';
      }
      if (message.role !== 'assistant' || message.agentMeta?.parentUuid || message.systemCardType)
        return 'other';
      const task = readBotCollaborationMeta(message.agentMeta?.botCollaboration);
      if (task?.role === 'delegation-request') return 'task';
      if (task || message.agentMeta?.botDirectMessage || message.agentMeta?.botAuthorization)
        return 'other';
      return typeof message.content === 'string' && message.content.trim() ? 'prose' : 'other';
    },
  );
  const relocatedAskCreatedAt = new WeakMap<RemoteMessage, string>();
  const ordered = placeAnsweredAsyncQuestionsAtReplies(
    sorted,
    (message) => {
      if (message.role === 'ask_user') {
        const content = readRecord(message.content);
        const requestId = readString(content?.requestId);
        if (content?.status === 'answered' && requestId) {
          return {
            kind: 'answered-ask',
            requestId,
            optimisticTail: message.agentMeta?.optimisticAsyncAnswer === true,
          };
        }
        return null;
      }
      if (message.role === 'user') {
        const requestId = answeredAsyncQuestionRequestId(message.clientId);
        return requestId ? { kind: 'answer-reply', requestId } : null;
      }
      return null;
    },
    (askRow, replyRow) => {
      if (replyRow?.createdAt) {
        relocatedAskCreatedAt.set(askRow, replyRow.createdAt);
      } else {
        const autoReview = readRecord(askRow.agentMeta?.autoReviewUserText);
        const acceptedAt = typeof autoReview?.acceptedAt === 'number' && Number.isFinite(autoReview.acceptedAt)
          ? autoReview.acceptedAt
          : null;
        if (acceptedAt !== null) {
          relocatedAskCreatedAt.set(askRow, new Date(acceptedAt).toISOString());
        }
      }
      return askRow;
    },
  );
  const toolResultPairing = buildMessageToolResultPairing(ordered, {
    contentToPreview: toolResultContentToPreview,
    keepRawResults: true,
  });

  const repeatedReceipts = repeatedToolReceipts(ordered, toolResultPairing.toolNameByUseId);
  const confirmedPiToolResultUses = collectConfirmedPiToolResultUses(ordered);
  const result: NormalizedRemoteMessage[] = [];
  for (const message of ordered) {
    if (message.role === 'tool_result') continue;
    if (message.role === 'assistant') {
      const call = readVoiceCallRecord(message.agentMeta?.voiceCall);
      if (call) {
        if (hasVoiceCallContent(call)) {
          result.push({
            key: messageNormalizeKey(message), source: message, kind: 'system', role: message.role,
            label: 'voice-call', body: '', align: 'agent', createdAt: message.createdAt, voiceCall: call,
          });
        }
        continue;
      }
      const app = message.agentMeta?.mcpApp === true ? parseMcpAppHistory(message.content) : undefined;
      if (app) {
        result.push({ key: messageNormalizeKey(message), source: message, kind: 'system', role: message.role,
          label: 'system:mcp-app', body: '', systemCardType: 'mcp-app',
          systemCardData: { title: app.title, fallbackText: app.text, plugin: app.plugin, customMcp: app.customMcp, initialHeight: app.initialHeight }, align: 'agent', createdAt: message.createdAt });
        continue;
      }
      const authorization = readRecord(message.agentMeta?.botAuthorization);
      const snapshot = readRecord(authorization?.snapshot);
      if (authorization?.v === 1 && authorization.sessionId === message.sessionId && snapshot?.kind === 'plugin_setup') {
        result.push({ key: messageNormalizeKey(message), source: message, kind: 'system', role: message.role,
          label: 'authorization', body: typeof message.content === 'string' ? message.content : '', align: 'agent',
          createdAt: message.createdAt, authorization: snapshot });
        continue;
      }

      const task = readBotCollaborationMeta(message.agentMeta?.botCollaboration);
      const direct = readBotDirectMessageMeta(message.agentMeta?.botDirectMessage);
      const isTaskTrace = task?.role === 'delegation-request' || task?.role === 'delegation-result' || task?.role === 'interjection';
      if (isTaskTrace || direct) {
        result.push({
          key: messageNormalizeKey(message), source: message, kind: 'system', role: message.role,
          label: 'companion', body: isTaskTrace ? '' : typeof message.content === 'string' ? message.content : '',
          align: 'agent', createdAt: message.createdAt,
          companion: isTaskTrace
            ? { kind: 'task', meta: task } : { kind: 'direct', meta: direct! },
        });
        continue;
      }
    }

    if (message.role === 'tool_use') {
      const tool = parseToolUse(message);
      const toolInputProjection = message.mobileToolInputProjection;
      const agentTaskStatus = normalizeAgentTaskTerminalStatus(
        message.agentMeta?.agentTaskStatus,
      );
      const interactionTool = tool.toolName === 'AskUserQuestion' || tool.toolName === 'ExitPlanMode';
      if (interactionTool && !options.includeInteractionTools) continue;
      const identity = parseMessageToolUse(message);
      const dispatchTool = orcaDispatchToolFromCall(identity.mcpToolName ?? identity.toolName, identity.input);
      const orcaDispatchEvidence = dispatchTool && identity.toolUseId
        ? projectOrcaDispatchReceipt(dispatchTool, toolResultPairing.rawResultsByToolUseId?.get(identity.toolUseId))
        : undefined;
      const dispatchCard = buildOrcaDispatchCard(dispatchTool?.tool ?? tool.toolName, dispatchTool?.input ?? tool.input);
      if (dispatchCard) {
        result.push({
          key: messageNormalizeKey(message),
          source: message,
          kind: 'system',
          role: message.role,
          label: dispatchCard.title,
          body: dispatchCard.body,
          orcaCard: dispatchCard,
          orcaDispatchEvidence,
          align: 'agent',
          createdAt: message.createdAt,
          settledAt: toolResultPairing.resultCreatedAtFor(message, tool),
        });
        continue;
      }
      const receipt = dispatchTool ? undefined : repeatedReceipts.get(message);
      const secondaryBody = receipt ? receipt.body : toolResultContentFor(message, tool, toolResultPairing);
      const toolResultIsError = receipt ? receipt.isError : toolResultPairing.resultIsErrorFor(message, tool);
      const projection = projectToolResult(message, tool, secondaryBody, identity.mcpToolName ?? identity.toolName);
      result.push({
        key: messageNormalizeKey(message),
        source: message,
        kind: 'tool',
        role: message.role,
        label: tool.toolName || 'tool_use',
        body: interactionTool ? contentToPreview(tool.input) : tool.summary,
        secondaryBody,
        ...(toolResultIsError !== undefined ? { toolResultIsError } : {}),
        ...(orcaDispatchEvidence && { orcaDispatchEvidence }),
        media: projection.media,
        files: projection.files,
        cardIds: projection.cardIds,
        turnEndCardIds: projection.turnEndCardIds,
        diff: tool.diff,
        align: 'agent',
        createdAt: message.createdAt,
        settledAt: receipt ? receipt.at : toolResultPairing.resultCreatedAtFor(message, tool),
        toolSettled: receipt ? receipt.settled : toolResultPairing.hasResultFor(message, tool),
        ...(message.agentMeta?.piToolResultUnconfirmed === true && !confirmedPiToolResultUses.has(message)
          ? { piToolResultUnconfirmed: true } : {}),
        ...(toolInputProjection ? { toolInputProjection } : {}),
        ...(agentTaskStatus ? { agentTaskStatus } : {}),
      });
      continue;
    }

    if (message.role === 'ask_user') {
      const ask = normalizeAskUser(message, options.pendingQuestionIds, relocatedAskCreatedAt.get(message));
      if (ask) result.push(ask);
      continue;
    }

    if (message.role === 'plan_review') {
      result.push(normalizePlanReview(message));
      continue;
    }

    if (message.role === 'thinking') {
      const thinking = normalizeThinking(message);
      if (thinking) result.push(thinking);
      continue;
    }

    if (message.role === 'error') {
      const c = parseMaybeJsonObject(message.content);
      const rawText = typeof c?.message === 'string' ? c.message : contentToPreview(message.content);
      const errorReason = typeof c?.reason === 'string' ? c.reason : undefined;
      const errorProviderId =
        (typeof c?.providerId === 'string' && c.providerId.trim()) ||
        readString(message.agentMeta?.errorProviderId)?.trim() ||
        undefined;
      const toolLoop = parseMobileToolLoopErrorDetails(c?.toolLoop);
      const actionRequired = errorReason === ACP_ACTION_REQUIRED_REASON ? readAcpActionRequiredDetails(c?.actionRequired) : undefined;
      const guidance =
        (!actionRequired ? describeAgentAuthError(rawText) : null) ??
        localizeAgentError(
          c?.reason,
          toolLoop,
          rawText,
          c?.outputLimit,
          c?.reconnectHandoff,
          { providerId: errorProviderId, actionRequired },
        );
      const errText = guidance ?? localizeUnclassifiedAgentError(rawText, options.sessionSource);
      result.push({
        key: messageNormalizeKey(message),
        source: message,
        kind: 'system',
        role: message.role,
        label: 'error',
        body: errText,
        rawError: rawText,
        ...(errorReason ? { errorReason } : {}),
        ...(errorProviderId ? { errorProviderId } : {}),
        ...(actionRequired ? { actionRequired } : {}),
        ...(!guidance ? { errorSummaryKey: unclassifiedAgentErrorI18nKey(rawText, options.sessionSource) } : {}),
        align: 'agent',
        createdAt: message.createdAt,
      });
      continue;
    }

    if (message.role === 'assistant' && readRecord(message.agentMeta?.modelChange)) {
      result.push({
        key: messageNormalizeKey(message), source: message, kind: 'system',
        role: message.role, label: 'system:agent-switch', body: '',
        systemCardType: 'agent-switch', systemCardData: readRecord(message.agentMeta?.modelChange)!,
        align: 'agent', createdAt: message.createdAt,
      });
      continue;
    }
    if (message.role === 'assistant') {
      const rebuild = readRecord(message.agentMeta?.contextRebuild);
      if (rebuild) {
        result.push({
          key: messageNormalizeKey(message),
          source: message,
          kind: 'system',
          role: message.role,
          label: 'system:context-rebuild',
          body: '',
          systemCardType: 'context-rebuild',
          systemCardData: {
            reason: typeof rebuild.reason === 'string' ? rebuild.reason : 'context-overflow',
            handoff: typeof rebuild.handoff === 'string' ? rebuild.handoff : '',
            ...(rebuild.handoffCoverage === 'complete' || rebuild.handoffCoverage === 'condensed'
              ? { handoffCoverage: rebuild.handoffCoverage }
              : {}),
          },
          align: 'agent',
          createdAt: message.createdAt,
        });
        continue;
      }
    }

    if (message.role === 'assistant') {
      const goalCard = normalizeGoalCard(message);
      if (goalCard) {
        result.push(goalCard);
        continue;
      }
      const taskMove = readRecord(message.agentMeta?.taskMove);
      if (taskMove) {
        result.push({
          key: messageNormalizeKey(message),
          source: message,
          kind: 'system',
          role: message.role,
          label: 'system:task-move',
          body: '',
          systemCardType: 'task-move',
          systemCardData: taskMove,
          align: 'agent',
          createdAt: message.createdAt,
        });
        continue;
      }
      const routeNote = readRecord(message.agentMeta?.pluginModelRoute);
      if (routeNote) {
        result.push({
          key: messageNormalizeKey(message),
          source: message,
          kind: 'system',
          role: message.role,
          label: 'system:plugin-model-route',
          body: '',
          systemCardType: 'plugin-model-route',
          systemCardData: routeNote,
          align: 'agent',
          createdAt: message.createdAt,
        });
        continue;
      }
    }

    if (message.role === 'agent_switch') {
      const c = readRecord(message.content) ?? {};
      result.push({
        key: messageNormalizeKey(message),
        source: message,
        kind: 'system',
        role: message.role,
        label: 'system:agent-switch',
        body: '',
        systemCardType: 'agent-switch',
        systemCardData: c,
        align: 'agent',
        createdAt: message.createdAt,
      });
      continue;
    }

    const systemCardType = normalizeSystemCardType(message.systemCardType);
    if (systemCardType) {
      result.push({
        key: messageNormalizeKey(message),
        source: message,
        kind: 'system',
        role: message.role,
        label: `system:${systemCardType}`,
        body: '',
        systemCardType,
        systemCardData: readRecord(message.systemCardData) ?? {},
        align: 'agent',
        createdAt: message.createdAt,
      });
      continue;
    }

    if (message.role === 'user') {
      const orcaOrigin = readRecord(message.agentMeta?.origin);
      const reportCard = parseOrcaPersistedMessage(
        message.content,
        orcaOrigin?.kind === 'orca' ? readString(orcaOrigin.senderLabel) ?? undefined : undefined,
        orcaAutoBridgeBatchCount(orcaOrigin),
      );
      if (reportCard) {
        const agentSender = readMessageSender(message.content, message.agentMeta);
        result.push({
          key: messageNormalizeKey(message),
          source: message,
          kind: 'user',
          role: message.role,
          label: reportCard.variant === 'report' ? 'orca:report' : 'user',
          body: reportCard.body,
          orcaCard: reportCard,
          ...(isOrcaMessageSender(agentSender) ? { agentSender } : {}),
          align: 'agent',
          createdAt: message.createdAt,
          ...(orcaAutoBridgeBatchCount(orcaOrigin) ? {} : readSessionOrigin(message)),
        });
        continue;
      }
    }

    if (message.role === 'user' && message.agentMeta?.autoResume === true) {
      const autoResumeInfo = readRecord(message.agentMeta.autoResumeInfo) ?? {};
      const autoResumeOutcome = message.agentMeta.autoResumeOutcome;
      result.push({
        key: messageNormalizeKey(message),
        source: message,
        kind: 'user',
        role: message.role,
        label: 'user',
        body: '',
        systemCardType: 'auto-resume',
        isSyntheticTrigger: true,
        systemCardData: {
          ...autoResumeInfo,
          ...(autoResumeOutcome === 'succeeded' || autoResumeOutcome === 'failed'
            ? { outcome: autoResumeOutcome }
            : {}),
        },
        align: 'agent',
        createdAt: message.createdAt,
      });
      continue;
    }
    const userContent = message.role === 'user'
      ? parseUserContent(codexImportUserContentForDisplay(message.clientId, message.content))
      : null;
    if (userContent && isSyntheticTriggerText(userContent.text)) {
      const handoffRecord = parseInputHandoffEndRecord(userContent.text);
      if (handoffRecord) {
        result.push({
          key: messageNormalizeKey(message),
          source: message,
          kind: 'user',
          role: message.role,
          label: 'user',
          body: '',
          systemCardType: 'input-handoff',
          isSyntheticTrigger: true,
          systemCardData: { ...handoffRecord, at: message.createdAt },
          align: 'agent',
          createdAt: message.createdAt,
        });
        continue;
      }
      result.push({
        key: messageNormalizeKey(message),
        source: message,
        kind: 'user',
        role: message.role,
        label: 'user',
        body: '',
        isSyntheticTrigger: true,
        align: 'user',
        createdAt: message.createdAt,
      });
      continue;
    }
    if (userContent && isAnsweredAsyncQuestionClientId(message.clientId)) {
      result.push({
        key: messageNormalizeKey(message),
        source: message,
        kind: 'user',
        role: message.role,
        label: 'user',
        body: '',
        isSyntheticTrigger: true,
        align: 'user',
        createdAt: message.createdAt,
      });
      continue;
    }
    const rawBody = userContent
      ? (isAsyncQuestionReplyClientId(message.clientId) ? asyncQuestionReplyDisplayText(userContent.text) : userContent.text)
      : contentToPreview(message.content);
    const imHookSource = message.role === 'user' ? readHookSource(message, rawBody) : undefined;
    const pluginRelay = message.role === 'user' && !imHookSource
      ? readPluginRelayHookSource(message, rawBody, userContent?.pastedTextRanges)
      : undefined;
    const hookSource = imHookSource ?? pluginRelay?.hookSource;
    const body = pluginRelay ? pluginRelay.body
      : hookSource && !hookSource.userTextContent
      ? hookSource.userText
      : message.role === 'assistant' ? stripGoalVerdictBlock(rawBody)
        : readRecord(message.agentMeta?.origin)?.kind === 'session' ? forwardedRequestDisplayText(rawBody) : rawBody;
    const turnCost = readTurnCost(message);
    result.push({
      key: messageNormalizeKey(message),
      source: message,
      kind: message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : 'system',
      role: message.role,
      label: message.role,
      body,
      ...(message.role === 'user' && !hookSource && body !== rawBody ? { draftBody: rawBody } : {}),
      attachments: userContent?.attachments,
      ...(userContent?.quotesEncoded === true ? { quotesEncoded: true } : {}),
      sessionReferences: userContent?.sessionReferences,
      ...(userContent?.pastedTextRanges?.length && !pluginRelay
        ? { pastedTextRanges: userContent.pastedTextRanges }
        : {}),
      ...(userContent?.slashCommandRanges !== undefined
        ? { slashCommandRanges: userContent.slashCommandRanges }
        : {}),
      ...(userContent?.agentReferences?.length
        ? { agentReferences: userContent.agentReferences }
        : {}),
      ...(userContent?.replyQuote ? { replyQuote: userContent.replyQuote } : {}),
      align: message.role === 'user' && hookSource === undefined ? 'user' : 'agent',
      createdAt: message.createdAt,
      isStreaming: readMessageStreaming(message) || undefined,
      ...(remoteMessageCompletesTurn(message, turnCost)
        ? { turnCompleted: true }
        : {}),
      ...turnCost,
      ...readModelMismatch(message),
      ...(message.role === 'assistant' && message.agentMeta?.failedSamplingAttempt ? { failedSamplingAttempt: true } : {}),
      ...(message.role === 'assistant' ? { sourceGroup: readMessageSourceGroup(message.agentMeta) } : {}),
      ...(message.role === 'assistant' && message.agentMeta?.explicitDelivery === true ? { explicitDelivery: true } : {}),
      ...(message.role === 'user' ? readAutomationOrigin(message) : {}),
      ...(message.role === 'user' ? readSessionOrigin(message) : {}),
      ...(message.role === 'user' ? readMessageSourceFields(message) : {}),
      ...(hookSource ? { hookSource } : {}),
    });
    const quotaResumeInfo = readRecord(message.agentMeta?.autoResumeInfo);
    if (message.role === 'user' && quotaResumeInfo?.reason === 'usage-limit-reset') {
      result.push({
        key: `${messageNormalizeKey(message)}:usage-limit-resume`,
        source: message,
        kind: 'system',
        role: message.role,
        label: 'system:auto-resume',
        body: '',
        systemCardType: 'auto-resume',
        systemCardData: quotaResumeInfo,
        isSyntheticTrigger: true,
        align: 'agent',
        createdAt: message.createdAt,
      });
    }
  }

  const pluginInvocations = collectPluginInvocations(sorted, toolResultPairing);
  for (const row of result) {
    if (row.kind === 'user' && !row.isSyntheticTrigger && !row.hookSource && !row.automationOrigin) {
      row.pluginInvocations = pluginInvocations.get(row.source.clientId || row.source.id);
    }
  }
  dedupeToolImagesAgainstAssistantMarkdown(result);
  return result;
}

function dedupeToolImagesAgainstAssistantMarkdown(
  messages: NormalizedRemoteMessage[],
): void {
  const dedupeTurn = (lo: number, hi: number): void => {
    if (hi <= lo) return;
    const turn = messages.slice(lo, hi);
    const inlineUrls = new Set<string>();
    if (turn.some((message) => message.kind === 'tool' && message.media?.some((item) => item.kind === 'image'))) {
      for (const message of turn) {
        if (message.kind !== 'assistant') continue;
        for (const url of assistantInlineImageUrls(message.source, message.body)) inlineUrls.add(url);
      }
    }
    const cards = new Set<string>();
    for (const message of turn) {
      if (message.kind !== 'tool') continue;
      message.cardIds = message.cardIds?.filter((id) => {
        if (cards.has(id)) return false;
        cards.add(id);
        return true;
      });
      message.media = message.media?.filter(
        (item) => item.kind !== 'image' || !inlineUrls.has(item.url),
      );
    }
  };

  let turnStart = 0;
  for (let index = 0; index <= messages.length; index += 1) {
    const message = messages[index];
    const isBoundary =
      message?.kind === 'user' &&
      !message.isSyntheticTrigger &&
      message.source.agentMeta?.delivery !== 'steer';
    if (isBoundary && index > turnStart) {
      dedupeTurn(turnStart, index);
      turnStart = index;
    }
    if (index === messages.length) dedupeTurn(turnStart, index);
  }
}

function toolResultContentToPreview(content: unknown): string {
  if (content !== null && typeof content === 'object') {
    const language = i18n.resolvedLanguage ?? i18n.language;
    const cached = toolResultPreviewByContent.get(content);
    if (cached?.language === language) return cached.preview;
    const preview = uncachedToolResultContentToPreview(content);
    toolResultPreviewByContent.set(content, { language, preview });
    return preview;
  }
  return uncachedToolResultContentToPreview(content);
}

function uncachedToolResultContentToPreview(content: unknown): string {
  if (Array.isArray(readRecord(content)?.cindy_process_media)) return JSON.stringify(content);
  const compacted = parseToolResultCompactionMarker(content);
  if (!compacted) return contentToPreview(content);
  return i18n.t('message.renderer.toolResultCompacted', {
    size: formatToolResultCompactionBytes(compacted.originalBytes),
  });
}

function collectConfirmedPiToolResultUses(rows: readonly RemoteMessage[]): Set<RemoteMessage> {
  const confirmed = new Set<RemoteMessage>();
  if (!rows.some(row => row.role === 'tool_use' && row.agentMeta?.piToolResultUnconfirmed === true)) return confirmed;
  const candidateByIdentity = new Map<string, RemoteMessage | null>();
  for (const row of rows) {
    if (row.role !== 'tool_use' && row.role !== 'tool_result') continue;
    const id = row.toolUseId || readString(readRecord(row.content)?.toolUseId);
    if (!id) continue;
    const key = JSON.stringify([row.sessionId, readString(row.agentMeta?.parentUuid), id]);
    if (row.role === 'tool_use') {
      const candidate = !candidateByIdentity.has(key) && row.agentMeta?.piToolResultUnconfirmed === true
        ? row : null;
      candidateByIdentity.set(key, candidate);
    } else {
      const candidate = candidateByIdentity.get(key);
      if (candidate) confirmed.add(candidate);
      candidateByIdentity.set(key, null);
    }
  }
  return confirmed;
}

interface ReusedToolPresentation {
  settled: boolean;
  exact: boolean;
  body?: string;
  isError?: boolean;
  at?: string;
}

function repeatedToolReceipts(
  rows: readonly RemoteMessage[],
  toolNameByUseId: ReadonlyMap<string, string>,
): Map<RemoteMessage, ReusedToolPresentation> {
  const uses = new Set<string>();
  const orphanBoundary = new Map<string, number>();
  const repeated = new Set<string>();
  let boundary = 0;
  const idFor = (row: RemoteMessage) => row.toolUseId || readString(readRecord(row.content)?.toolUseId);
  const parent = (row: RemoteMessage) => readString(row.agentMeta?.parentUuid);

  for (const row of rows) {
    if (row.role === 'user' && row.agentMeta?.delivery !== 'steer' && !row.agentMeta?.synthetic) boundary++;
    if (row.role !== 'tool_use' && row.role !== 'tool_result') continue;
    const id = idFor(row);
    if (!id) continue;
    if (row.role === 'tool_use') {
      const earlier = orphanBoundary.get(id);
      if (uses.has(id) || (earlier !== undefined && earlier < boundary)) repeated.add(id);
      uses.add(id);
    } else if (!uses.has(id)) {
      orphanBoundary.set(id, boundary);
    }
  }

  const receipts = new Map<RemoteMessage, ReusedToolPresentation>();
  if (!repeated.size) return receipts;
  const active = new Map<string, { name: string; view: ReusedToolPresentation } | null>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.role !== 'tool_use' && row.role !== 'tool_result') continue;
    const id = idFor(row);
    if (!id || !repeated.has(id)) continue;
    const key = JSON.stringify([row.sessionId, parent(row), id]);
    const previous = active.get(key);
    if (row.role === 'tool_use') {
      const view: ReusedToolPresentation = { settled: false, exact: false };
      receipts.set(row, view);
      if (previous === null || (previous && !previous.view.settled)) {
        active.set(key, null);
        continue;
      }
      const name = parseMessageToolUse(row).toolName;
      active.set(key, { name, view });
      const next = rows[i + 1];
      if (next?.role === 'tool_result' && next.sessionId === row.sessionId
        && parent(next) === parent(row) && idFor(next) !== id) {
        const text = toolResultContentToPreview(next.content);
        if (isToolResultOfAnotherTool({ toolUseId: id, toolName: name }, { toolUseId: idFor(next), content: text }, toolNameByUseId)) continue;
        view.settled = true;
        if (!shouldHideToolResult(name, text)) {
          view.body = text;
          view.isError = readExplicitToolResultIsError(next.agentMeta);
        }
      }
    } else if (previous) {
      const view = previous.view;
      if (!view.exact) {
        delete view.body;
        delete view.isError;
      }
      view.exact = true;
      view.settled = true;
      if (row.createdAt) view.at = row.createdAt;
      const text = toolResultContentToPreview(row.content);
      if (!shouldHideToolResult(previous.name, text)) {
        view.body = text;
        view.isError = readExplicitToolResultIsError(row.agentMeta);
      }
    }
  }
  return receipts;
}

function toolResultContentFor(
  message: RemoteMessage,
  tool: ToolUsePayload,
  pairing: MessageToolResultPairing<RemoteMessage>,
): string | undefined {
  return pairing.resultContentFor(message, tool);
}

function projectToolResult(
  message: RemoteMessage,
  tool: ToolUsePayload,
  secondaryBody: string | undefined,
  identityName: string,
): SettledToolResultProjection {
  const cached = toolResultProjectionByMessage.get(message);
  if (cached && cached.secondaryBody === secondaryBody && cached.toolName === tool.toolName && cached.identityName === identityName) return cached;
  const turnFiles = extractTurnFiles(identityName, secondaryBody ?? '');
  const projection: SettledToolResultProjection = {
    secondaryBody,
    toolName: tool.toolName,
    identityName,
    media: toolStepMedia(tool.toolName, secondaryBody),
    files: [...turnFiles, ...extractPayloadToolResultFiles(secondaryBody ?? '').filter(file => !turnFiles.some(item => item.url === file.url))],
    cardIds: extractPayloadToolCardIds(secondaryBody ?? ''),
    turnEndCardIds: extractPayloadTurnEndCardIds(secondaryBody ?? ''),
  };
  toolResultProjectionByMessage.set(message, projection);
  return projection;
}

export function assistantInlineImageUrls(source: RemoteMessage, body: string): readonly string[] {
  const cached = assistantInlineImageUrlsBySource.get(source);
  if (cached && cached.body === body) return cached.urls;
  const urls = collectMobileMarkdownImages(body).map((image) => image.url);
  assistantInlineImageUrlsBySource.set(source, { body, urls });
  return urls;
}

function parseToolUse(message: RemoteMessage): ToolUsePayload {
  const cached = toolUsePayloadByMessage.get(message);
  if (cached) return cached;
  const sharedTool = parseMessageToolUse(message);
  const projection = message.mobileToolInputProjection;
  if (projection) {
    const payload = {
      ...sharedTool,
      toolName: projection.toolName,
      summary: projection.summary,
    };
    toolUsePayloadByMessage.set(message, payload);
    return payload;
  }
  const { toolName, input } = sharedTool;
  const summary = toolName ? formatToolUseSummary(toolName, input) : contentToPreview(message.content);
  const diff = buildToolDiff(toolName, input);
  const payload = { ...sharedTool, summary, diff };
  toolUsePayloadByMessage.set(message, payload);
  return payload;
}

export function remoteUserMessageIsSynthetic(content: unknown): boolean {
  const parsed = parseMaybeJsonObject(content);
  return isSyntheticTriggerText(typeof parsed?.text === 'string' ? parsed.text : contentToPreview(content));
}

function parseUserContent(content: unknown): {
  text: string;
  attachments: NormalizedAttachment[];
  quotesEncoded: boolean;
  sessionReferences: MobilePersistedSessionReferenceMetadata[];
  pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges?: Array<{ start: number; end: number }>;
  agentReferences?: AgentInputReference[];
  replyQuote?: ChatReplyQuote;
} {
  const parsed = parseMaybeJsonObject(content);
  if (!parsed) {
    return {
      text: contentToPreview(content),
      attachments: [],
      quotesEncoded: false,
      sessionReferences: [],
    };
  }
  const text = typeof parsed.text === 'string' ? parsed.text : contentToPreview(content);
  const pastedTextRanges = readSentPastedTextRanges(parsed.pastedTextRanges, text);
  const slashCommandRanges = readSentSlashCommandRanges(parsed.slashCommandRanges, text);
  const agentReferences = readAgentInputReferences(parsed.agentReferences, text);
  const replyQuote = readChatReplyQuote(parsed.replyQuote);
  return {
    text,
    ...(replyQuote ? { replyQuote } : {}),
    quotesEncoded: parsed.quotesEncoded === true,
    ...(pastedTextRanges ? { pastedTextRanges } : {}),
    ...(slashCommandRanges !== undefined ? { slashCommandRanges } : {}),
    ...(agentReferences.length > 0 ? { agentReferences } : {}),
    attachments: [
      ...readImageAttachments(parsed.images),
      ...readFileAttachments(parsed.files),
    ],
    sessionReferences: parseMobilePersistedSessionReferenceMetadata(parsed.sessionReferences),
  };
}

function readImageAttachments(value: unknown): NormalizedAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const record = readRecord(item);
    if (!record) return [];
    const url = readString(record.url);
    const base64 = readString(record.base64);
    const mimeType = readString(record.mimeType) ?? readString(record.type) ?? 'image/png';
    const name = readString(record.originalName) ?? readString(record.name) ?? `image-${index + 1}`;
    const sha256 = readString(record.sha256);
    const uri = url ?? (base64 ? `data:${mimeType};base64,${base64}` : undefined);
    if (!uri) return [];
    return [{
      kind: 'image' as const,
      name,
      uri,
      mimeType,
      ...(sha256 ? { sha256 } : {}),
      previewable: isPreviewableUri(uri),
    }];
  });
}

function readFileAttachments(value: unknown): NormalizedAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item, index) => {
    const record = readRecord(item);
    if (!record) return [];
    const path = readString(record.path) ?? readString(record.url);
    const name = readString(record.name) ?? readString(record.originalName) ?? path?.split(/[\\/]/).pop() ?? `file-${index + 1}`;
    if (!path && !name) return [];
    return [{
      kind: 'file' as const,
      name,
      path: path ?? undefined,
      mimeType: readString(record.mimeType) ?? undefined,
      previewable: false,
    }];
  });
}

function normalizeGoalCard(message: RemoteMessage): NormalizedRemoteMessage | null {
  const meta = message.agentMeta;
  if (!meta) return null;
  const completion = readRecord(meta.goalCompletion);
  const notice = typeof meta.goalNotice === 'string' ? meta.goalNotice : null;
  if (!completion && !notice) return null;
  const systemCardType = completion ? ('goal-complete' as const) : ('goal-resumed' as const);
  return {
    key: messageNormalizeKey(message),
    source: message,
    kind: 'system',
    role: message.role,
    label: `system:${systemCardType}`,
    body: '',
    systemCardType,
    systemCardData: completion ?? { kind: notice },
    align: 'agent',
    createdAt: message.createdAt,
  };
}

function normalizeAskUser(
  message: RemoteMessage,
  pendingQuestionIds?: ReadonlySet<string>,
  createdAtOverride?: string,
): NormalizedRemoteMessage | null {
  const content = readRecord(message.content);
  if (!content) return null;
  const withdrawalReason = content.status === 'cancelled' ? readString(content.withdrawalReason) : undefined;
  const requestId = readString(content.requestId) ?? undefined;
  if (content.status === 'pending' && (pendingQuestionIds === undefined || (requestId !== undefined && pendingQuestionIds.has(requestId)))) return null;
  if (!['answered', 'cancelled', 'expired', 'pending'].includes(String(content.status))) return null;

  const questions = normalizeAskQuestions(content.questions);
  const answers = readStringRecord(content.answers);
  const skippedKeys = normalizeAskSkippedKeys(content.skippedKeys);
  const answeredBy = normalizeAskQuestionResponder(content.answeredBy);
  const legacyQuestion = readString(content.question) ?? contentToPreview(message.content);
  const legacyReply = readString(content.reply);
  const effectiveStatus = content.status === 'answered' ? 'answered' : 'expired';

  const classification = classifyAskUserCard({
    status: effectiveStatus,
    questions,
    legacyQuestion,
    legacyReply,
    answers,
    skippedKeys,
    withdrawalReason: withdrawalReason ?? undefined,
    answeredBy,
  });

  const body = classification.items
    .filter((item) => item.question.question || item.answerItems.length > 0)
    .map((item) => {
      if (item.status === 'answered') {
        return `Q: ${item.question.question}\nA: ${item.answerItems.join(', ')}`;
      }
      if (item.status === 'skipped') {
        return `Q: ${item.question.question}\nA: (skipped)`;
      }
      if (item.status === 'withdrawn') {
        return `Q: ${item.question.question}\n${classification.withdrawalReason ? `${i18n.t('interaction.panel.questionWithdrawn')} · ${classification.withdrawalReason}` : i18n.t('interaction.panel.questionWithdrawn')}`;
      }
      return `Q: ${item.question.question}\n${i18n.t('interaction.panel.questionUnanswered')}`;
    })
    .join('\n\n');

  if (!body) return null;
  return {
    key: messageNormalizeKey(message),
    source: message,
    kind: 'ask_user',
    role: message.role,
    label: 'ask_user',
    body,
    askUserCard: {
      ...(requestId ? { requestId } : {}),
      classification,
      status: effectiveStatus,
      ...(effectiveStatus === 'answered' && Array.isArray(content.images)
        ? { answerImageCount: readImageAttachments(content.images).length } : {}),
    },
    align: 'agent',
    createdAt: createdAtOverride ?? message.createdAt,
  };
}

export function restoredAskUserCard(message: RemoteMessage): NonNullable<NormalizedRemoteMessage['askUserCard']> | null {
  const content = readRecord(message.content);
  if (message.role !== 'ask_user' || !content || content.status === 'answered') return null;
  return normalizeAskUser({ ...message, content: { ...content, status: 'cancelled' } })?.askUserCard ?? null;
}

function normalizePlanReview(message: RemoteMessage): NormalizedRemoteMessage {
  const content = readRecord(message.content);
  const rawStatus = readString(content?.status);
  const status = rawStatus === 'approved' || rawStatus === 'revised' || rawStatus === 'pending' || rawStatus === 'cancelled'
    ? rawStatus
    : 'expired';
  const plan = readString(content?.plan) ?? '';
  const feedback = readString(content?.feedback) ?? '';
  const summary = summarizePlan(plan);
  const body = status === 'revised'
    ? (feedback || summary)
    : summary;

  return {
    key: messageNormalizeKey(message),
    source: message,
    kind: 'plan_review',
    role: message.role,
    label: `plan_review:${status}`,
    body,
    secondaryBody: status === 'revised' && feedback && summary ? summary : undefined,
    align: 'agent',
    createdAt: message.createdAt,
  };
}

function normalizeThinking(message: RemoteMessage): NormalizedRemoteMessage | null {
  const content = readRecord(message.content);
  const text = readString(content?.text) ?? '';
  const durationMs = readNumber(content?.durationMs) ?? 0;
  const redacted = content?.isRedacted === true;
  if (!redacted && text === '' && durationMs === 0) return null;
  return {
    key: messageNormalizeKey(message),
    source: message,
    kind: 'thinking',
    role: message.role,
    label: durationMs > 0 ? `thinking ${formatDuration(durationMs)}` : 'thinking',
    body: redacted ? 'Thinking hidden' : text,
    align: 'agent',
    createdAt: normalizeThinkingCreatedAt(message.createdAt, content, durationMs),
    isStreaming: readMessageStreaming(message) || undefined,
  };
}

function formatToolUseSummary(toolName: string, input: unknown): string {
  return formatPayloadToolUseSummary(toolName, input);
}

function normalizeThinkingCreatedAt(
  createdAt: string,
  content: Record<string, unknown> | null,
  durationMs: number,
): string {
  const finishedAt = readTimestamp(content?.finishedAt) ?? readTimestamp(createdAt);
  if (finishedAt === null || durationMs <= 0) return createdAt;
  return new Date(finishedAt - durationMs).toISOString();
}

function buildToolDiff(toolName: string, input: unknown): NormalizedToolDiff | undefined {
  return buildPayloadToolDiff(toolName, input);
}

export function extractToolResultMedia(toolResult: string): NormalizedToolMedia[] {
  return extractPayloadToolResultMedia(toolResult);
}

function toolStepMedia(toolName: string, toolResult: string | undefined): NormalizedToolMedia[] {
  const media = extractToolResultMedia(toolResult ?? '');
  const generated = generatedImageStepImages(toolName, toolResult);
  return generated.length ? [...media, ...generated.map(({ kind, url }) => ({ kind, url, previewable: isPayloadDirectPreviewableUrl(url) }))] : media;
}

function readStringRecord(value: unknown): Record<string, string> | null {
  const record = readRecord(value);
  if (!record) return null;
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    out[key] = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
  }
  return out;
}

function summarizePlan(plan: string, maxLines = 3): string {
  const lines = plan.split('\n').map((line) => line.trim()).filter(Boolean);
  const head = lines.slice(0, maxLines).join('\n');
  return lines.length > maxLines ? `${head}\n...` : head;
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parseMaybeJsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') return parseJsonObject(value);
  return readRecord(value);
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    return readRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalizeSystemCardType(value: unknown): MobileSystemCardType | null {
  return value === 'help'
    || value === 'context'
    || value === 'cost'
    || value === 'pwd'
    || value === 'status'
    || value === 'compact'
    || value === 'context-rebuild'
    || value === 'cmd'
    || value === 'learn'
    ? value
    : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value) return null;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : null;
}

function readModelMismatch(message: RemoteMessage): Pick<NormalizedRemoteMessage, 'modelMismatch'> {
  if (message.role !== 'assistant') return {};
  const mm = readRecord(message.agentMeta?.modelMismatch);
  if (!mm) return {};
  const selected = readString(mm.selected);
  const actual = readString(mm.actual);
  if (!selected || !actual) return {};
  const providerName = readString(mm.providerName)?.trim() || undefined;
  return { modelMismatch: { selected, actual, ...(providerName ? { providerName } : {}) } };
}

function readSessionOrigin(message: RemoteMessage): Pick<NormalizedRemoteMessage, 'sessionOrigin'> {
  const origin = readRecord(message.agentMeta?.origin);
  if (!origin || (origin.kind !== 'session' && origin.kind !== 'orca')) return {};
  if (origin.kind === 'session') {
    const groupRequest = readMessageSourceGroupRequest(origin);
    if (groupRequest) return { sessionOrigin: { groupRequest } };
    const groupThread = readMessageSourceGroupThread(origin);
    if (groupThread) return { sessionOrigin: { groupThread } };
  }
  const senderSessionId = readString(origin.senderSessionId)?.trim();
  if (!senderSessionId) return origin.kind === 'session' ? { sessionOrigin: {} } : {};
  const senderMessageClientId = sanitizeSourceMessageClientId(origin.senderMessageClientId);
  const senderSessionTitle = origin.kind === 'session' ? readString(origin.senderSessionTitle)?.trim() : undefined;
  const senderBotName = origin.kind === 'session' && readString(origin.senderBotId)
    ? (readString(origin.senderBotName)?.trim() || readString(origin.senderBotId)?.trim())
    : undefined;
  return {
    sessionOrigin: {
      senderSessionId,
      ...(senderMessageClientId ? { senderMessageClientId } : {}),
      ...(senderSessionTitle ? { senderSessionTitle } : {}),
      ...(senderBotName ? { senderBotName } : {}),
    },
  };
}

function readAutomationOrigin(message: RemoteMessage): Pick<NormalizedRemoteMessage, 'automationOrigin'> {
  const origin = readRecord(message.agentMeta?.origin);
  if (!origin || origin.kind !== 'scheduler') return {};
  const scheduleId = readString(origin.scheduleId);
  if (isHookSchedulerOrigin(origin)) return {};
  if (!scheduleId) return { automationOrigin: {} };
  const scheduleName = readString(origin.scheduleName);
  return {
    automationOrigin: {
      scheduleId,
      ...(scheduleName ? { scheduleName } : {}),
    },
  };
}

function readMessageSourceFields(
  message: RemoteMessage,
): Pick<NormalizedRemoteMessage, 'sourceDevice' | 'sourcePlugin' | 'sharedAuthorName' | 'sharedAuthorMemberId' | 'sharedAuthorAccountId'> {
  const sourceDevice = readMessageSourceDevice(message.agentMeta);
  const sourcePlugin = readMessageSourcePlugin(message.agentMeta);
  const sharedAuthorName = sanitizeSourceName(sharedTaskAuthorName(message.agentMeta));
  const sharedAuthorMemberId = sharedAuthorName ? sharedTaskAuthorMemberId(message.agentMeta) : undefined;
  const sharedAuthorAccountId = sharedTaskAuthorAccountId(message.agentMeta);
  return {
    ...(sourceDevice ? { sourceDevice } : {}),
    ...(sourcePlugin ? { sourcePlugin } : {}),
    ...(sharedAuthorName ? { sharedAuthorName } : {}),
    ...(sharedAuthorMemberId ? { sharedAuthorMemberId } : {}),
    ...(sharedAuthorAccountId ? { sharedAuthorAccountId } : {}),
  };
}

function readHookSource(message: RemoteMessage, fallbackBody: string): NormalizedHookSource | undefined {
  const source = readRecord(message.agentMeta?.imSource) ?? readRecord(message.agentMeta?.hookSource);
  if (!source || !isMobileImPlatform(source.im)) {
    return undefined;
  }
  const userText = (
    typeof source.userText === 'string' ? source.userText : fallbackBody
  ).slice(0, 20_000);
  const channelName = readString(source.channelName)?.slice(0, 160);
  const rawContext = Array.isArray(source.threadContext) ? source.threadContext.slice(0, 20) : [];
  const threadContext = rawContext.flatMap((value) => {
    const entry = readRecord(value);
    const author = readString(entry?.author)?.slice(0, 128);
    const text = readString(entry?.text)?.slice(0, 4_000);
    if (!author || text == null) return [];
    return [{ author, text, ...(entry?.isBot === true ? { isBot: true } : {}) }];
  });
  return {
    im: source.im,
    userText,
    userTextContent: source.contentFormat === 'user-text',
    ...(channelName ? { channelName } : {}),
    ...(threadContext.length > 0 ? { threadContext } : {}),
  };
}

function readPluginRelayHookSource(
  message: RemoteMessage,
  rawBody: string,
  pastedTextRanges: Array<{ start: number; end: number }> | undefined,
): { hookSource: NormalizedHookSource; body: string } | undefined {
  const plugin = readMessageSourcePlugin(message.agentMeta);
  const relay = plugin?.relay;
  if (!relay) return undefined;
  const { text } = splitPluginMessage(rawBody, pastedTextRanges);
  return {
    hookSource: {
      im: relay.platform,
      ...(plugin?.name ? { platformName: plugin.name } : {}),
      ...(!relay.sender.isOwner ? { senderName: relay.sender.name } : {}),
      ...(relay.chatName ? { channelName: relay.chatName } : {}),
      userText: text.slice(0, 20_000),
      userTextContent: true,
    },
    body: text,
  };
}

export function readMessageStreaming(message: RemoteMessage): boolean {
  if (message.agentMeta?.isStreaming === true || message.agentMeta?.streaming === true) return true;
  const content = readRecord(message.content);
  return content?.isStreaming === true || content?.streaming === true;
}

function isPreviewableUri(uri: string): boolean {
  return uri.startsWith('http://') || uri.startsWith('https://') || uri.startsWith('data:image/');
}

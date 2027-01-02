import { ACP_ACTION_REQUIRED_REASON, readAcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { agentKindForSession, leadingSlashInvocation, slashCommandDisplayLabel } from './composerPalette';
import { lookupMobileSkillInvocation } from './newSession';
import { isPluginEngineSessionKind } from './pluginEngines';
import { parseOutputLimitDetails } from '@cindy/maker-shared';
import { readChatReplyQuote, type ChatReplyQuote } from '@cindy/maker-shared/chat-reply-quote';
import {
  buildAttachmentPersistFileRefs,
  buildAttachmentPersistImageRefs,
} from '@/session/attachments';
import { stripChatQuoteMarkerLines } from '@cindy/maker-shared/chat-quotes';
import {
  readAgentInputReferences,
  readAgentInputTailRecovery,
  type AgentInputReference,
} from '@cindy/maker-shared/agent-input-projection';
import type { InputProjection, QueuedRemoteMessage, RemoteImageRef, RemoteSession } from '@/session/types';
import type { RemoteSerializedAttachment } from '@/session/types';
import { parseMobileToolLoopErrorDetails } from '@/session/agentErrorI18n';
import { i18n } from '@/i18n';
import { resolveSystemLocale } from '@/i18n/locale';
import { currentClassicalStyleForLocale } from '@/i18n/classicalStyleStore';
import { defaultClassicalReplyStyleFor, replyStyleFamilyOf } from '@cindy/maker-shared/classical-reply';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import {
  composerDocumentsEqual,
  composerDocumentFromSerializedMessage,
  composerDocumentProjectedText,
  serializeComposerDocument,
  type ComposerDocument,
} from '@/session/composerDocument';
import {
  readSentPastedTextRanges,
  readSentSlashCommandRanges,
} from '@/session/sentMessageAtoms';
import {
  buildQueuePanelSummary as buildQueuePanelSummaryShared,
  buildQueueRowPresentation as buildQueueRowPresentationShared,
  type QueuePanelSummary,
  type QueueRowPresentation,
} from '@cindy/maker-shared/queue';
import { mobilePresentationLocalizer } from '@/i18n/presentationLocalizer';
export {
  isOrcaQueueItem,
  queueMoveTargetIndex,
  stopOptionsForProjection,
  type QueueRowActionId,
  type QueueRowActionPresentation,
} from '@cindy/maker-shared/queue';

export type { QueuePanelSummary, QueueRowPresentation };

export function buildQueuePanelSummary(
  projection: Parameters<typeof buildQueuePanelSummaryShared>[0],
  readOnlyReason?: Parameters<typeof buildQueuePanelSummaryShared>[1],
  collapsedVisibleRows?: Parameters<typeof buildQueuePanelSummaryShared>[2],
): QueuePanelSummary {
  return buildQueuePanelSummaryShared(
    projection,
    readOnlyReason,
    collapsedVisibleRows,
    mobilePresentationLocalizer,
  );
}

export function buildQueueRowPresentation(
  input: Parameters<typeof buildQueueRowPresentationShared>[0],
): QueueRowPresentation {
  return buildQueueRowPresentationShared(input, mobilePresentationLocalizer);
}

export const EMPTY_INPUT_PROJECTION: InputProjection = Object.freeze({
  sessionId: '',
  pendingQueue: [],
  steerUnsupported: false,
  steeringQueueClientIds: [],
  queuePaused: false,
  queueExpanded: false,
  queueInteractionLocks: [],
  queueEditLocks: [],
  queueAbortPending: false,
  error: null,
  errorReason: null,
  toolLoop: null,
  outputLimit: null,
  recovery: null,
  errorRetryText: null,
  credentialSwitchWait: null,
  continuationTurnClientId: null,
  continuationInFlightProjectionCapability: 'unknown',
});

export function confirmedQueueClientIds(projection: InputProjection, deviceId: string, connectionEpoch: number) {
  const receipt = projection.queueReceipt;
  return receipt?.deviceId === deviceId && receipt.connectionEpoch === connectionEpoch
    ? new Set(receipt.clientIds) : undefined;
}

export function normalizeInputProjection(value: unknown, fallbackSessionId = '', deviceId?: string): InputProjection {
  const record = readRecord(value);
  const boundary = record?.clearBoundaryMs;
  const pendingQueue = readQueuedMessages(record?.pendingQueue);
  const withdrawnQueueClientIds = readStringArray(record?.withdrawnQueueClientIds);
  const unsentInputs = Array.isArray(record?.unsentInputs) ? record.unsentInputs.flatMap(value => {
    const entry = readRecord(value);
    const generation = readString(entry?.generation);
    const [item] = readQueuedMessages([entry?.item]);
    if (!item || !generation || generation.length > 64) return [];
    return [{ item, generation, receivedAt: typeof entry?.receivedAt === 'number' ? entry.receivedAt : undefined }];
  }) : undefined;
  const continuationInFlightProjectionCapability = record === null
    ? 'unknown'
    : Object.prototype.hasOwnProperty.call(record, 'continuationTurnClientId')
      ? 'supported'
      : 'legacy';
  return {
    sessionId: readString(record?.sessionId) ?? fallbackSessionId,
    ...(deviceId && (boundary === null || (typeof boundary === 'number' && Number.isFinite(boundary) && boundary >= 0))
      ? { clearBoundary: { deviceId, value: boundary === null ? null : Math.floor(boundary) } } : {}),
    pendingQueue,
    ...(withdrawnQueueClientIds.length ? { withdrawnQueueClientIds } : {}),
    ...(Array.isArray(record?.restoredQuestionClientIds)
      ? { restoredQuestionClientIds: readStringArray(record.restoredQuestionClientIds).slice(0, 50) } : {}),
    ...(readString(record?.restoredQuestionBatch) ? { restoredQuestionBatch: readString(record?.restoredQuestionBatch) ?? undefined } : {}),
    ...(unsentInputs?.length ? { unsentInputs } : {}),
    steerUnsupported: record?.steerUnsupported === true,
    steeringQueueClientIds: readStringArray(record?.steeringQueueClientIds),
    ...(record?.compactQueued === true ? { compactQueued: true as const } : {}),
    queuePaused: record?.queuePaused === true,
    ...(record?.queueHoldPerMessage === true ? { queueHoldPerMessage: true } : {}),
    queueExpanded: record?.queueExpanded === true,
    queueInteractionLocks: readStringArray(record?.queueInteractionLocks),
    queueEditLocks: readStringArray(record?.queueEditLocks),
    queueAbortPending: record?.queueAbortPending === true,
    error: readString(record?.error),
    errorReason: readString(record?.errorReason),
    ...(record?.errorReason === ACP_ACTION_REQUIRED_REASON
      ? { actionRequired: readAcpActionRequiredDetails(record.actionRequired) } : {}),
    ...(readString(record?.errorInstanceId) ? { errorInstanceId: readString(record?.errorInstanceId) } : {}),
    ...(readString(record?.errorPersistId) ? { errorPersistId: readString(record?.errorPersistId) } : {}),
    ...(record?.reconnectHandoff === 'disabled' || record?.reconnectHandoff === 'exhausted'
      ? { reconnectHandoff: record.reconnectHandoff } : {}),
    toolLoop: parseMobileToolLoopErrorDetails(record?.toolLoop),
    outputLimit: parseOutputLimitDetails(record?.outputLimit) ?? null,
    recovery: record?.recovery,
    errorRetryText: readString(record?.errorRetryText),
    errorCanContinue: record?.errorCanContinue === true,
    tailRecovery: readAgentInputTailRecovery(record?.tailRecovery),
    autoResumePending: readRecord(record?.autoResumePending),
    continuationTurnClientId: readString(record?.continuationTurnClientId),
    continuationInFlightProjectionCapability,
    credentialSwitchWait: readCredentialSwitchWait(record?.credentialSwitchWait),
    usageLimitWait: readUsageLimitWait(record?.usageLimitWait),
    networkRecoveryWait: readNetworkRecoveryWait(record?.networkRecoveryWait),
  };
}

function readUsageLimitWait(value: unknown): InputProjection['usageLimitWait'] {
  const resumeAt = readRecord(value)?.resumeAt;
  return typeof resumeAt === 'number' && Number.isFinite(resumeAt) && resumeAt > 0
    ? { resumeAt }
    : null;
}

function readNetworkRecoveryWait(value: unknown): InputProjection['networkRecoveryWait'] {
  const record = readRecord(value);
  const expiresAt = record?.expiresAt;
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) {
    return null;
  }
  const reason =
    record?.reason === 'network' || record?.reason === 'remote-device'
      ? record.reason
      : undefined;
  return reason ? { expiresAt, reason } : { expiresAt };
}

function readCredentialSwitchWait(
  value: unknown,
): InputProjection['credentialSwitchWait'] {
  const record = readRecord(value);
  if (!record) return null;
  const blockedBySessionIds = readStringArray(record.blockedBySessionIds);
  if (blockedBySessionIds.length === 0) return null;
  const clientId = readString(record.clientId) ?? undefined;
  return { ...(clientId ? { clientId } : {}), blockedBySessionIds };
}

export async function buildQueuedMessageForEngine(
  maker: Pick<MobileMakerTransport, 'listAgentSkills'>,
  ...args: Parameters<typeof buildQueuedTextMessage>
): Promise<QueuedRemoteMessage> {
  const [session, text, now, clientId, options] = args;
  const ranges = options?.slashCommandRanges;
  const token = ranges?.length ? leadingSlashInvocation(text) : undefined;
  if (!token || !ranges?.some(range => range.start === token.start && range.end === token.end)) {
    return buildQueuedTextMessage(...args);
  }
  const shortName = slashCommandDisplayLabel('/' + token.name).slice(1);
  const targetIsPluginEngine = !!session.pluginEngineSwitchIntent
    || (isPluginEngineSessionKind(session.agentKind) && !session.agentSwitchIntent);
  const kind = targetIsPluginEngine
    ? ('acp' as const)
    : (session.agentSwitchIntent?.targetAgentKind ?? agentKindForSession(session));
  const sourceKind = token.name.startsWith('skill:') ? 'pi' : 'claude-code';
  if (shortName === token.name || kind === sourceKind) return buildQueuedTextMessage(...args);
  const intentAgentDeviceId = targetIsPluginEngine
    ? session.pluginEngineSwitchIntent?.agentDeviceId
    : session.agentSwitchIntent?.agentDeviceId;
  const agentDeviceId = intentAgentDeviceId === undefined ? session.agentDeviceId : intentAgentDeviceId;
  const name = agentDeviceId || session.remoteHostId ? shortName
    : kind === 'acp'
      ? await lookupMobileSkillInvocation(maker, kind, session.workingDir ?? '', shortName).catch(() => shortName)
      : await lookupMobileSkillInvocation(maker, kind, session.workingDir ?? '', shortName);
  const delta = name.length - token.name.length;
  const boundary = token.end;
  function rebase<T extends { start: number; end: number }>(range: T): T {
    return { ...range, start: range.start >= boundary ? range.start + delta : range.start,
      end: range.end >= boundary ? range.end + delta : range.end };
  }
  return buildQueuedTextMessage(session, text.slice(0, token.start) + '/' + name + text.slice(token.end), now, clientId, {
    ...options,
    slashCommandRanges: ranges.map(rebase),
    pastedTextRanges: options?.pastedTextRanges?.map(rebase),
    agentReferences: options?.agentReferences?.map(rebase),
  });
}

export function buildQueuedTextMessage(
  session: RemoteSession,
  text: string,
  now = new Date(),
  clientId = createUuid(),
  options: {
    attachments?: readonly RemoteSerializedAttachment[];
    planMode?: boolean;
    quotesEncoded?: boolean;
    agentReferences?: AgentInputReference[];
    pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
    slashCommandRanges?: Array<{ start: number; end: number }>;
    replyQuote?: ChatReplyQuote;
    voiceDictation?: boolean;
  } = {},
): QueuedRemoteMessage {
  const trimmed = text.trim();
  const attachments = options.attachments ?? [];
  const persistedImageRefs = buildAttachmentPersistImageRefs(attachments);
  const persistedFileRefs = buildAttachmentPersistFileRefs(attachments);
  const workingDir = session.workingDir || '';
  const effort = session.effort || '';
  const permissionMode = permissionModeOrAsk(session.permissionMode);
  const agentKind = session.agentKind === 'codex' || session.agentKind === 'pi'
    ? session.agentKind
    : 'claude-code';
  const persistedContent = stringifyUserContent(
    trimmed,
    persistedImageRefs,
    persistedFileRefs,
    options.quotesEncoded === true,
    options.pastedTextRanges,
    options.slashCommandRanges,
    options.agentReferences,
    options.replyQuote,
  );
  const createdAt = now.toISOString();
  const uiLanguage = resolveSystemLocale(i18n.resolvedLanguage || i18n.language);
  const classicalStyle = replyStyleFamilyOf(uiLanguage)
    ? currentClassicalStyleForLocale(uiLanguage) ?? defaultClassicalReplyStyleFor(uiLanguage)
    : undefined;

  return {
    clientId,
    text: trimmed,
    uiLanguage,
    ...(classicalStyle ? { classicalStyle } : {}),
    ...(options.voiceDictation === true ? { voiceDictation: true as const } : {}),
    persistedContent,
    ...(attachments.length > 0 ? { files: [...attachments] } : {}),
    ...(options.agentReferences?.length ? { agentReferences: options.agentReferences } : {}),
    model: session.model,
    effort,
    permissionMode,
    workingDir,
    chatMessage: {
      clientId,
      role: 'user',
      content: trimmed,
      ...(persistedImageRefs.length > 0 ? { images: persistedImageRefs } : {}),
      ...(persistedFileRefs.length > 0 ? { files: persistedFileRefs } : {}),
      ...(options.quotesEncoded === true ? { quotesEncoded: true } : {}),
      ...(options.pastedTextRanges?.length ? { pastedTextRanges: options.pastedTextRanges } : {}),
      ...(options.slashCommandRanges !== undefined ? { slashCommandRanges: options.slashCommandRanges } : {}),
      isStreaming: false,
      createdAt,
    },
    createOpts: {
      agentKind,
      ...(options.planMode !== undefined ? { planMode: options.planMode } : {}),
      workingDir,
      ...(session.projectDir ? { projectDir: session.projectDir } : {}),
      model: session.model,
      effort,
      permissionMode,
      fastMode: session.fastMode,
      displayReasoning: 'summarized',
      ...(session.sdkSessionId ? { resumeSessionId: session.sdkSessionId } : {}),
      ...(session.providerId ? { providerId: session.providerId } : {}),
      ...(session.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
    },
  };
}

function stringifyUserContent(
  text: string,
  images: RemoteImageRef[] = [],
  files: Array<{ name: string; path: string }> = [],
  quotesEncoded = false,
  pastedTextRanges: Array<{ start: number; end: number; display: string }> = [],
  slashCommandRanges?: Array<{ start: number; end: number }>,
  agentReferences: AgentInputReference[] = [],
  replyQuote?: ChatReplyQuote,
): string {
  return JSON.stringify({
    text,
    images,
    files,
    ...(quotesEncoded ? { quotesEncoded: true } : {}),
    ...(pastedTextRanges.length > 0 ? { pastedTextRanges } : {}),
    ...(slashCommandRanges !== undefined ? { slashCommandRanges } : {}),
    ...(agentReferences.length > 0 ? { agentReferences } : {}),
    ...(replyQuote ? { replyQuote } : {}),
  });
}

export function queuedMessageReplyQuote(
  message: Pick<QueuedRemoteMessage, 'persistedContent'>,
): ChatReplyQuote | undefined {
  try {
    return readChatReplyQuote(readRecord(JSON.parse(message.persistedContent))?.replyQuote) ?? undefined;
  } catch {
    return undefined;
  }
}

export function queuedMessageHasEncodedQuotes(
  message: Pick<QueuedRemoteMessage, 'persistedContent'>,
): boolean {
  try {
    return readRecord(JSON.parse(message.persistedContent))?.quotesEncoded === true;
  } catch {
    return false;
  }
}

function queuedFileIds(item: QueuedRemoteMessage | undefined): string[] {
  return Array.isArray(item?.files)
    ? item.files.flatMap((file) => typeof file?.id === 'string' ? [file.id] : [])
    : [];
}

export function queueEditMessageFileIds(
  editing: { messageFileIds: ReadonlySet<string> },
  projection: Pick<InputProjection, 'pendingQueue'>,
): Set<string> {
  return new Set([...editing.messageFileIds, ...projection.pendingQueue.flatMap(queuedFileIds)]);
}

export function queueEditConfirmedRemovals<T extends { id: string }>(
  editing: { clientId: string; removedMessageFiles: readonly T[] },
  saved: Pick<InputProjection, 'pendingQueue'>,
  latest: Pick<InputProjection, 'pendingQueue'>,
  savedFiles: readonly { id: string }[],
): T[] {
  const row = saved.pendingQueue.find((item) => item.clientId === editing.clientId);
  const rowFileIds = new Set(queuedFileIds(row));
  if (!row || rowFileIds.size !== savedFiles.length || savedFiles.some((file) => !rowFileIds.has(file.id))) return [];
  const referencedIds = new Set([...saved.pendingQueue, ...latest.pendingQueue].flatMap(queuedFileIds));
  return editing.removedMessageFiles.filter((file) => !referencedIds.has(file.id));
}

export interface QueueEditTextState {
  visibleText: string;
  encodedText: string;
  quotesEncoded: boolean;
  document: ComposerDocument;
  pastedTextRanges: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges: Array<{ start: number; end: number }> | undefined;
  agentReferences: AgentInputReference[];
}

export function createQueueEditTextState(
  message: Pick<QueuedRemoteMessage, 'text' | 'persistedContent'>,
): QueueEditTextState {
  const quotesEncoded = queuedMessageHasEncodedQuotes(message);
  const metadata = readQueuedTextMetadata(message.persistedContent, message.text);
  const document = composerDocumentFromSerializedMessage(message.text, {
    quotesEncoded,
    agentReferences: metadata.agentReferences,
    pastedTextRanges: metadata.pastedTextRanges,
    slashCommandRanges: metadata.slashCommandRanges,
  });
  return {
    visibleText: composerDocumentProjectedText(document),
    encodedText: message.text,
    quotesEncoded,
    document,
    pastedTextRanges: metadata.pastedTextRanges,
    slashCommandRanges: metadata.slashCommandRanges,
    agentReferences: metadata.agentReferences,
  };
}

export function resolveQueueEditTextSubmission(
  state: QueueEditTextState,
  document: ComposerDocument,
): {
  text: string;
  quotesEncoded: boolean;
  pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges?: Array<{ start: number; end: number }>;
  agentReferences: AgentInputReference[];
} {
  const documentUnchanged = composerDocumentsEqual(document, state.document);
  if (!documentUnchanged) {
    const serialized = serializeComposerDocument(document);
    return {
      text: serialized.text,
      quotesEncoded: serialized.quotesEncoded,
      agentReferences: serialized.agentReferences,
      ...(serialized.pastedTextRanges.length > 0
        ? { pastedTextRanges: serialized.pastedTextRanges }
        : {}),
      slashCommandRanges: serialized.slashCommandRanges,
    };
  }
  return {
    text: state.encodedText,
    quotesEncoded: state.quotesEncoded,
    agentReferences: state.agentReferences,
    ...(state.pastedTextRanges.length > 0
      ? { pastedTextRanges: state.pastedTextRanges }
      : {}),
    ...(state.slashCommandRanges !== undefined
      ? { slashCommandRanges: state.slashCommandRanges }
      : {}),
  };
}

function readQueuedTextMetadata(persistedContent: string, text: string): {
  pastedTextRanges: Array<{ start: number; end: number; display: string }>;
  slashCommandRanges: Array<{ start: number; end: number }> | undefined;
  agentReferences: AgentInputReference[];
} {
  try {
    const record = readRecord(JSON.parse(persistedContent));
    const pastedTextRanges = readSentPastedTextRanges(record?.pastedTextRanges, text) ?? [];
    const slashCommandRanges = readSentSlashCommandRanges(record?.slashCommandRanges, text);
    const agentReferences = readAgentInputReferences(record?.agentReferences, text);
    return { pastedTextRanges, slashCommandRanges, agentReferences };
  } catch {
    return { pastedTextRanges: [], slashCommandRanges: undefined, agentReferences: [] };
  }
}

function readQueuedMessages(value: unknown): QueuedRemoteMessage[] {
  if (!Array.isArray(value)) return [];
  const out: QueuedRemoteMessage[] = [];
  for (const item of value) {
    if (!isQueuedRemoteMessage(item)) continue;
    const projected = { ...(item as QueuedRemoteMessage) };
    delete projected.trustedSessionReferenceContexts;
    delete projected.sessionReferencesRequireTrustedSnapshot;
    out.push(projected);
  }
  return out;
}

function isQueuedRemoteMessage(value: unknown): boolean {
  const record = readRecord(value);
  const createOpts = readRecord(record?.createOpts);
  const chatMessage = readRecord(record?.chatMessage);
  return !!(
    record
    && readString(record.clientId)
    && typeof record.text === 'string'
    && typeof record.persistedContent === 'string'
    && typeof record.model === 'string'
    && typeof record.workingDir === 'string'
    && createOpts
    && chatMessage
    && chatMessage.role === 'user'
  );
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) out.push(item);
  }
  return out;
}

function createUuid(): string {
  const cryptoWithUuid = globalThis.crypto as Crypto | undefined;
  if (typeof cryptoWithUuid?.randomUUID === 'function') return cryptoWithUuid.randomUUID();
  return `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

import { DEFAULT_LOCALE, type SupportedLocale } from '../../shared/locale.js';
import { forwardedRequestCopyTable } from '../i18n.js';
import type { AutoReviewHistoryMessage } from './autoReviewUserIntent.js';
import { formatForwardedRequest as formatLocalizedForwardedRequest, readForwardedRequestSource, setForwardedRequestCopyTable, type AgentRequestReceipt, type ForwardedRequestSource } from '../../shared/forwardedRequest.js';

setForwardedRequestCopyTable(forwardedRequestCopyTable);

export interface RequestInputEvidence {
  clientId: string;
  authoredText?: string;
  originKind?: string;
  delegatedRequest?: ForwardedRequestSource;
}

export interface CapturedAgentRequest {
  message: string;
  autoReviewUserText: AgentRequestReceipt;
  legacy?: { message: string; autoReviewUserText: AgentRequestReceipt };
}

export interface DelegationTarget {
  sessionId?: string;
}

let readLocale: () => SupportedLocale = () => DEFAULT_LOCALE;
export function setForwardedRequestLocaleReader(reader: () => SupportedLocale): void {
  readLocale = reader;
}

export function requestSourceFromInput(sessionId: string, input: RequestInputEvidence): ForwardedRequestSource {
  if (input.delegatedRequest) {
    const source = readForwardedRequestSource(input.delegatedRequest);
    if (!input.originKind && source?.plainBody && source.delegatedText && source.sessionId === sessionId
      && input.clientId.startsWith('voice-task:')) {
      const retrySuffix = input.clientId.lastIndexOf(':retry:');
      const handoffId = retrySuffix === -1 ? input.clientId : input.clientId.slice(0, retrySuffix);
      if (handoffId.endsWith(`:${source.clientId}`)) return { ...source, clientId: input.clientId };
    }
    return source ?? { userText: null };
  }
  if (input.clientId.startsWith('teammate-bridge:')) return { userText: null };
  if ((!input.originKind || input.originKind === 'desktop') && typeof input.authoredText === 'string') {
    return { userText: input.authoredText, sessionId, clientId: input.clientId };
  }
  return { userText: null };
}

export async function ownerChannelInputEvidence(
  lane: { requesterIsOwner: boolean; inputClientId?: string } | null,
  readUserText: (clientId: string) => Promise<string | null>,
): Promise<RequestInputEvidence | null> {
  if (!lane?.requesterIsOwner || !lane.inputClientId) return null;
  const text = await readUserText(lane.inputClientId);
  return {
    clientId: lane.inputClientId,
    ...(text?.trim() ? { authoredText: text } : {}),
  };
}

export async function captureAgentRequest(
  sessionId: string,
  supplement: string,
  active: RequestInputEvidence | null,
  readLatestInput: () => Promise<AutoReviewHistoryMessage[]>,
  preserveUserRequest = false,
  ownerVerified = false,
  targetSessionId?: string,
): Promise<CapturedAgentRequest> {
  if (!preserveUserRequest) return { message: supplement, autoReviewUserText: { kind: 'agent-request' } };
  let source: ForwardedRequestSource;
  if (active) source = requestSourceFromInput(sessionId, active);
  else {
    const rows = await readLatestInput();
    const row = rows.at(-1);
    const receipt = row?.agentMeta?.autoReviewUserText;
    const delegated = receipt && typeof receipt === 'object' && 'kind' in receipt
      && (receipt.kind === 'delegated-continuation' || receipt.kind === 'agent-request') && 'request' in receipt
      ? readForwardedRequestSource(receipt.request) : null;
    source = row && row.role === 'user' ? requestSourceFromInput(sessionId, {
      clientId: row.clientId,
      authoredText: ['turn', 'steer'].includes(String(row.agentMeta?.delivery)) && typeof receipt === 'string'
        ? receipt : undefined,
      originKind: (row.agentMeta?.origin as { kind?: string } | undefined)?.kind,
      ...(delegated ? { delegatedRequest: delegated } : {}),
    }) : { userText: null };
  }
  if (source.userText === null || !source.sessionId || !source.clientId) {
    if (ownerVerified && active?.clientId && !active.clientId.startsWith('teammate-bridge:')) {
      const fallbackProvenance: ForwardedRequestSource = {
        sessionId,
        clientId: active.clientId,
        plainBody: true,
      };
      const legacy = { message: supplement, autoReviewUserText: { kind: 'agent-request' as const } };
      if (targetSessionId && targetSessionId === fallbackProvenance.sessionId) {
        return { message: supplement, legacy, autoReviewUserText: { kind: 'agent-request', request: fallbackProvenance } };
      }
      return {
        message: supplement,
        legacy,
        autoReviewUserText: { kind: 'agent-request', request: { ...fallbackProvenance, delegatedText: supplement } },
      };
    }
    return { message: supplement, autoReviewUserText: { kind: 'agent-request', request: { userText: null } } };
  }
  const provenance: ForwardedRequestSource = { sessionId: source.sessionId, clientId: source.clientId, plainBody: true };
  const verified = ownerVerified || active?.delegatedRequest?.ownerVerified === true
    || active?.delegatedRequest?.delegatedText !== undefined;
  const legacyRequest: ForwardedRequestSource | null = typeof source.userText === 'string'
    ? { userText: source.userText, sessionId: source.sessionId, clientId: source.clientId,
      ...(verified ? { ownerVerified: true as const } : {}) } : null;
  const legacy = legacyRequest ? { message: formatForwardedRequest(legacyRequest, supplement),
    autoReviewUserText: { kind: 'agent-request' as const, request: legacyRequest } }
    : { message: supplement, autoReviewUserText: { kind: 'agent-request' as const } };
  const plain: CapturedAgentRequest = { message: supplement,
    autoReviewUserText: { kind: 'agent-request', request: provenance }, legacy };
  if (!verified || (targetSessionId && targetSessionId === provenance.sessionId)) return plain;
  return { message: supplement, legacy, autoReviewUserText: { kind: 'agent-request',
    request: { ...provenance, delegatedText: supplement } } };
}

export function formatForwardedRequest(source: ForwardedRequestSource, supplement: string): string {
  return source.plainBody || source.userText == null ? supplement
    : formatLocalizedForwardedRequest(source, supplement, readLocale());
}

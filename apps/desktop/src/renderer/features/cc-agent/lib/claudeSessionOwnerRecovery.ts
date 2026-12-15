import type { JSONContent } from '@tiptap/core';
import { isClaudeSessionOwnerRefusedError } from '@cindy/maker-shared/error-redaction';
import { parseChatQuoteSegments } from '@/lib/chatQuotes';
import { quoteSegmentsToComposerDocument } from '@/lib/composerQuoteDocument';
import { plainTextToTiptapDoc } from '@/lib/composerDraftStore';
import { buildRewindDraftAttachments } from '@/lib/rewindDraftAttachments';
import type { AttachedFile } from '@/lib/fileTypes';
import type { Message } from '@/lib/ccAgent.types';
import type { ChatMessage } from '@/lib/makerChatStore';
import { listMessagesFor } from '@/lib/makerTransport';
import {
  hasEmbeddedImPrompt,
  parseOrcaCommunicationContent,
  resolveUserDisplayText,
} from '@/components/chat/userMessageDisplayText';

const HISTORY_PAGE_ROWS = 100;
const HISTORY_MAX_PAGES = 40;

export interface ClaudeHistoryOrigin {
  agentDeviceId: string | null;
  providerId: string | null;
}

type HistoryRow = Pick<Message, 'role' | 'content' | 'createdAt' | 'agentKind' | 'agentMeta'>;

interface OriginTrace {
  origin: ClaudeHistoryOrigin | null;
  settled: boolean;
}

export function traceClaudeHistoryOrigin(
  newestFirst: readonly HistoryRow[],
  from: ClaudeHistoryOrigin,
  startedAtMs = 0,
): OriginTrace {
  let origin = from;
  for (const row of newestFirst) {
    if (Date.parse(row.createdAt) < startedAtMs) return { origin, settled: true };
    if (row.agentMeta?.contextRebuild && (row.agentKind ?? 'cc') === 'cc') return { origin, settled: true };
    if (row.role !== 'agent_switch') continue;
    const boundary = (row.content && typeof row.content === 'object' ? row.content : {}) as Record<string, unknown>;
    if (boundary.modelOnly === true || boundary.toAgentKind !== 'cc') continue;
    if (boundary.nativeHistory === 'restored') {
      const { fromAgentDeviceId, fromProviderId } = boundary;
      if (fromAgentDeviceId !== null && typeof fromAgentDeviceId !== 'string') return { origin: null, settled: true };
      origin = {
        agentDeviceId: fromAgentDeviceId,
        providerId: typeof fromProviderId === 'string' ? fromProviderId : null,
      };
    } else if (boundary.resumed !== true) {
      return { origin, settled: true };
    }
  }
  return { origin, settled: false };
}

export async function findClaudeHistoryOrigin(
  sessionId: string,
  currentAgentDeviceId: string | null,
  startedAtMs = 0,
): Promise<ClaudeHistoryOrigin | null> {
  let origin: ClaudeHistoryOrigin = { agentDeviceId: currentAgentDeviceId, providerId: null };
  let before: string | undefined;
  for (let page = 0; page < HISTORY_MAX_PAGES; page += 1) {
    const rows = await listMessagesFor(sessionId, { limit: HISTORY_PAGE_ROWS, ...(before ? { before } : {}) });
    const trace = traceClaudeHistoryOrigin(rows, origin, startedAtMs);
    if (!trace.origin) return null;
    if (trace.settled || rows.length === 0) {
      return trace.origin.agentDeviceId === currentAgentDeviceId ? null : trace.origin;
    }
    origin = trace.origin;
    before = rows[rows.length - 1]!.id;
  }
  return null;
}

export interface ClaudeUnsentTurn {
  messageClientId: string;
  unsent: ChatMessage[];
}

function isRouteSwitch(message: ChatMessage): boolean {
  return message.systemCardType === 'agent-switch' && message.systemCardData?.dispatchModelBoundary !== true;
}

export function findClaudeUnsentTurn(messages: readonly ChatMessage[]): ClaudeUnsentTurn | null {
  const unsent: ChatMessage[] = [];
  let switchedSince = false;
  let firstInputOnCurrentRoute: string | null = null;
  const startCopyAt = (messageClientId: string): ClaudeUnsentTurn | null => {
    const start = switchedSince ? firstInputOnCurrentRoute : messageClientId;
    return start ? { messageClientId: start, unsent } : null;
  };
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (isRouteSwitch(message)) switchedSince = true;
    if (message.role === 'user' && !switchedSince) firstInputOnCurrentRoute = message.clientId;
    if (message.systemCardType || message.isSyntheticTrigger || message.diagnosticOnly) continue;
    if (message.role === 'error' && isClaudeSessionOwnerRefusedError(message.content, message.errorReason)) continue;
    if (message.role === 'user') {
      if (message.isPendingPersist || parseOrcaCommunicationContent(message.content) || hasEmbeddedImPrompt(message.hookSource)) {
        return null;
      }
      unsent.unshift(message);
      continue;
    }
    if (unsent.length > 0) return startCopyAt(unsent[0]!.clientId);
    return message.role === 'assistant' && !message.isStreaming ? startCopyAt(message.clientId) : null;
  }
  return null;
}

function unsentMessageDocument(message: ChatMessage): JSONContent | null {
  const text = message.automationOrigin?.kind === 'session' && !message.hookSource
    ? message.content
    : resolveUserDisplayText(message);
  if (!text.trim()) return null;
  return message.quotesEncoded
    ? quoteSegmentsToComposerDocument(parseChatQuoteSegments(text))
    : plainTextToTiptapDoc(text);
}

export function buildClaudeUnsentDraft(unsent: readonly ChatMessage[]): {
  document: JSONContent | null;
  attachments: AttachedFile[];
} {
  const content = unsent.flatMap((message) => unsentMessageDocument(message)?.content ?? []);
  return {
    document: content.length > 0 ? { type: 'doc', content } : null,
    attachments: unsent.flatMap(({ images, files }) => buildRewindDraftAttachments({ images, files })),
  };
}

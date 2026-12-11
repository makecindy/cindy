import type { SearchChatHistoryHit, SearchChatHistoryResult } from '@cindy/mcps';

import { SESSION_SOURCES, type SessionSource } from '../../shared/sessionSource';
import { visibleMessageTextForConversationSearch } from '../localDb/conversationSearch.pure';
import { createLogger } from '../logger';
import {
  EVIDENCE_CONTEXT_RADIUS,
  EVIDENCE_HIT_LIMIT,
  formatEvidenceBlock,
  truncateEvidence,
  type EvidenceItem,
} from './evidence.pure';
import { redactSensitive } from './redaction';

const log = createLogger('learn-host:evidence');

export type EvidenceSearchFn = (args: {
  query: string;
  sessionIds: string[] | null;
  workdir: string | null;
  fromMs: number | null;
  toMs: number | null;
  agentKind: null;
  roles: Array<'user' | 'assistant'>;
  contextRadius: number;
  limit: number;
  offset: number;
  excludeCleared?: boolean;
  sessionStatuses?: readonly ('active' | 'archived')[] | null;
  sessionSources?: readonly SessionSource[] | null;
}) => Promise<SearchChatHistoryResult>;

const EVIDENCE_SESSION_SOURCES: readonly SessionSource[] = SESSION_SOURCES.filter(
  (s) => s !== 'learn',
);

export interface EvidenceBundle {
  block: string;
  usedSessionEvidence: boolean;
  hitCount: number;
}

export async function collectEvidence(query: string, search: EvidenceSearchFn): Promise<EvidenceBundle> {
  const q = query.trim();
  if (!q) return { block: '', usedSessionEvidence: false, hitCount: 0 };

  let result: SearchChatHistoryResult;
  try {
    result = await search({
      query: q,
      sessionIds: null,
      workdir: null,
      fromMs: null,
      toMs: null,
      agentKind: null,
      roles: ['user', 'assistant'],
      contextRadius: EVIDENCE_CONTEXT_RADIUS,
      limit: EVIDENCE_HIT_LIMIT,
      offset: 0,
      excludeCleared: true,
      sessionStatuses: ['active', 'archived'],
      sessionSources: EVIDENCE_SESSION_SOURCES,
    });
  } catch (err) {
    log.warn('evidence search failed (continuing without evidence):', err);
    return { block: '', usedSessionEvidence: false, hitCount: 0 };
  }

  const items = result.hits.map((hit) => toEvidenceItem(hit)).filter((i): i is EvidenceItem => i !== null);
  const truncated = truncateEvidence(items);
  const block = formatEvidenceBlock(truncated);
  return {
    block,
    usedSessionEvidence: truncated.items.length > 0,
    hitCount: result.hits.length,
  };
}

function toEvidenceItem(hit: SearchChatHistoryHit): EvidenceItem | null {
  const lines: string[] = [];
  const contextMessages = hit.context.length > 0 ? hit.context : [];
  for (const msg of contextMessages) {
    const text = visibleMessageTextForConversationSearch(msg.role, msg.content);
    if (!text) continue;
    lines.push(`${msg.role === 'user' ? 'User' : 'Assistant'}: ${text}`);
  }
  if (lines.length === 0) return null;
  const { text } = redactSensitive(lines.join('\n'));
  return { sessionId: hit.sessionId, createdAt: hit.createdAt, text };
}

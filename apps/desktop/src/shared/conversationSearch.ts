import type { TaskTag } from '@cindy/maker-shared';
import { projectDraftSessionTitle } from '@cindy/maker-shared/session-title';

import type { SessionSource } from './sessionSource';

export type ConversationSearchAgentKind = 'cc' | 'codex' | 'pi' | 'acp';
export type ConversationSearchWorkspaceKind = 'project' | 'dialogue';
export type ConversationSearchSessionStatus = 'active' | 'archived' | 'deleted';
export type ConversationSearchOrcaRole = 'lead' | 'worker';
export type ConversationSearchMessageRole =
  'user' | 'assistant' | 'tool_use' | 'tool_result' | 'ask_user' | 'plan_review' | 'thinking';

export interface ConversationSearchRequest {
  query: string;
  limit?: number;
  sortBy?: ConversationSearchSortBy;
  semanticMode?: ConversationSearchSemanticMode;
  filters?: ConversationSearchFilters;
  includeArchived?: boolean;
  unnamedLabel?: string;
}

export type ConversationSearchSortBy = 'relevance' | 'activityDesc' | 'activityAsc';
export type ConversationSearchSemanticMode = 'hybrid' | 'keyword';
export type ConversationSearchStatusFilter = 'active' | 'archived' | 'all';
export type ConversationSearchAgentFilter = 'all' | ConversationSearchAgentKind;
export type ConversationSearchLastActivityFilter = 'all' | '1d' | '3d' | '7d' | '30d';

export interface ConversationSearchFilters {
  pinnedProjectKeys?: string[];
  projectTasksOnly?: boolean;
  pluginSource?: import('@cindy/maker-shared/conversation-search').ConversationSearchPluginSource;
  status?: ConversationSearchStatusFilter;
  agentKind?: ConversationSearchAgentFilter;
  lastActivity?: ConversationSearchLastActivityFilter;
  sessionIds?: string[] | null;
  workingDirs?: string[] | null;
}

export type ConversationSearchMatchKind = 'title' | 'content' | 'both';

export interface ConversationSearchSessionSummary {
  pluginSession?: import('@cindy/maker-shared/mcp-apps').PluginSessionSource;
  tags?: TaskTag[];
  id: string;
  title: string;
  workingDir: string | null;
  projectDir?: string | null;
  taskProjectDir?: string;
  workspaceKind: ConversationSearchWorkspaceKind;
  agentKind: ConversationSearchAgentKind;
  status: ConversationSearchSessionStatus;
  source?: SessionSource;
  importSource?: string;
  orcaRole?: ConversationSearchOrcaRole | null;
  parentSessionId?: string | null;
  companion?: {
    id: string;
    name: string;
    role: 'canonical' | 'history' | 'channel';
    readOnly: boolean;
  };
  userSendAt: string | null;
  updatedAt: string;
  createdAt: string;
  _count: { messages: number };
  deviceLinkDeviceId?: string | null;
  deviceLinkDeviceName?: string | null;
}

export interface ConversationSearchContentHit {
  messageId: string;
  messageClientId: string;
  role: ConversationSearchMessageRole;
  createdAt: string;
  snippet: string | null;
  preview: string;
  score: number;
  ftsRank: number | null;
  vectorRank: number | null;
}

export interface ConversationSearchResultItem {
  session: ConversationSearchSessionSummary;
  matchKind: ConversationSearchMatchKind;
  titleMatchIndices: number[];
  titleScore: number | null;
  contentHit: ConversationSearchContentHit | null;
  contentHits: ConversationSearchContentHit[];
  rankScore: number;
}

export function conversationSearchTitle(title: string, unnamedLabel?: string | null): string {
  return projectDraftSessionTitle(title, unnamedLabel);
}

const COMPOUND_RAW_RUN_RE = /[\p{L}\p{N}_.:-][\p{L}\p{N}\p{M}\u{E0100}-\u{E01EF}_.:-]*/gu;
const HAS_LETTER_OR_NUMBER_RE = /[\p{L}\p{N}]/u;
const COMPOUND_CONNECTOR_RE = /[_.:-]/u;

function isTrailingTrimConnector(ch: string): boolean {
  return ch === '.' || ch === ':' || ch === '-';
}

export function hasCompoundSearchConnector(token: string): boolean {
  return COMPOUND_CONNECTOR_RE.test(token);
}

export function extractCompoundSearchTokens(query: string): string[] {
  const runs = query.match(COMPOUND_RAW_RUN_RE);
  if (!runs || runs.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of runs) {
    let end = raw.length;
    while (end > 0 && isTrailingTrimConnector(raw[end - 1]!)) {
      end -= 1;
    }
    if (end === 0) continue;
    const token = end === raw.length ? raw : raw.slice(0, end);
    if (!HAS_LETTER_OR_NUMBER_RE.test(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export interface ConversationSearchResponse {
  querySyntaxVersion?: 1;
  query: string;
  results: ConversationSearchResultItem[];
  vectorUsed: boolean;
  vectorSkipReason: string | null;
  poolCapped: boolean;
  remoteResults?: ConversationSearchResultItem[];
}

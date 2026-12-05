/**
 * Context Breakdown Inspector shared wire contract.
 *
 * Provides JSON-serializable types for token attribution across context categories
 * (user, assistant, tools, media, system) and the highest-consumption items.
 */

export type ContextBreakdownCategoryKey = 'user' | 'assistant' | 'tools' | 'media' | 'unattributed';

export interface ContextBreakdownCategory {
  key: ContextBreakdownCategoryKey;
  estimatedTokens: number;
  share: number;
  itemCount: number;
}

export interface ContextBreakdownTopItem {
  clientId: string;
  category: Exclude<ContextBreakdownCategoryKey, 'unattributed'>;
  role: string;
  label: string;
  preview: string;
  estimatedTokens: number;
  share: number;
  createdAt: number;
  mediaCount?: number;
  truncated?: boolean;
}

export interface ContextBreakdownResult {
  sessionId: string;
  reportedContextTokens: number;
  reportedContextWindow: number;
  estimatedVisibleTokens: number;
  totalBasisTokens: number;
  messageCount: number;
  categories: ContextBreakdownCategory[];
  topItems: ContextBreakdownTopItem[];
  hasTruncatedToolResults: boolean;
  hasContextRebuild: boolean;
  computedAt: number;
}

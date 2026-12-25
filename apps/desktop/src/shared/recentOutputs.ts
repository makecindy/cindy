export const RECENT_OUTPUTS_DEFAULT_LIMIT = 40;
export const RECENT_OUTPUTS_MAX_LIMIT = 100;
export const RECENT_OUTPUTS_MAX_QUERY_CHARS = 200;

export interface RecentOutputsCursor {
  createdAt: number;
  id: string;
}

export interface RecentOutputsPageOptions {
  limit?: number;
  before?: RecentOutputsCursor | null;
  query?: string;
}

export interface RecentOutputAnchor {
  messageId: string;
  messageClientId: string;
}

export interface RecentOutputItem {
  key: string;
  path: string;
  name: string;
  createdAt: number;
  missing: boolean;
  delivered: boolean;
  sessionId: string;
  sessionTitle: string;
  anchor: RecentOutputAnchor | null;
}

export interface RecentOutputsPage {
  items: RecentOutputItem[];
  supersededKeys: string[];
  nextCursor: RecentOutputsCursor | null;
}

import type { SendToSessionCreateBreaker } from '@cindy/mcps';

export type QuotaRequest = { sessionId?: string; daily?: number | null; hostDaily?: number };
export type QuotaDetails = ReturnType<SendToSessionCreateBreaker['snapshot']> & {
  daily: number | null;
  hostDaily: number;
  defaults: { daily: number; hostDaily: number };
  sessions: { id: string; title: string | null }[];
};

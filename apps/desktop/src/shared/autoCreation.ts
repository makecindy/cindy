export type QuotaRequest = { sessionId?: string; daily?: number | null; hostDaily?: number };

type QuotaWindow = {
  windowMs: number;
  inFlight: number;
  limit: number | null;
  remaining: number | null;
  nextAt: number | null;
};

export type QuotaDetails = {
  daily: number | null;
  hostDaily: number;
  defaults: { daily: number; hostDaily: number };
  sessions: { id: string; title: string | null }[];
  caller: QuotaWindow[] | null;
  host: QuotaWindow[];
};

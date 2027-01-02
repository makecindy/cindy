export const SESSION_RECAP_CHANNEL = 'maker:session-recap';
export const SESSION_RECAP_QUIET_MS = 5 * 60_000;

export type SessionRecapMode = 'cached' | 'generate' | 'dismiss';

export interface SessionRecapRequest {
  sessionId: string;
  mode: SessionRecapMode;
  revision?: string;
}

export interface SessionRecap {
  revision: string;
  text: string;
}

export interface SessionRecapResult {
  recap: SessionRecap | null;
}

const MODES: readonly string[] = ['cached', 'generate', 'dismiss'] satisfies SessionRecapMode[];

export function parseSessionRecapRequest(value: unknown): SessionRecapRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { sessionId, mode, revision } = value as Record<string, unknown>;
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  if (typeof mode !== 'string' || !MODES.includes(mode)) return null;
  if (revision !== undefined && typeof revision !== 'string') return null;
  if (mode === 'dismiss' && !revision) return null;
  return { sessionId, mode: mode as SessionRecapMode, ...(revision ? { revision } : {}) };
}

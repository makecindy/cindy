import type { DataOwnerPushStamp } from './dataOwnerPush.js';

export interface SessionModelPreference {
  sessionId: string;
  agent: 'claude-code' | 'codex' | 'pi';
  providerId: string;
  model: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
}

export interface SessionPreferenceReceipt {
  owner: DataOwnerPushStamp;
  sequence: number;
  ticket: string;
  expiresAt: number;
}

export type SessionPreferencePhase = 'prepare' | 'apply';
export type SessionPreferenceAck = 'ready' | 'saved' | 'failed';
export type SessionPreferencePush = SessionModelPreference & {
  phase: SessionPreferencePhase;
  receipt: SessionPreferenceReceipt;
};

export function parseSessionModelPreference(raw: unknown): SessionModelPreference | undefined {
  if (!raw || typeof raw !== 'object') return;
  const { sessionId, agent, providerId, model, effort, fast } = raw as Partial<SessionModelPreference>;
  if (typeof sessionId !== 'string' || !sessionId.trim()
    || (agent !== 'claude-code' && agent !== 'codex' && agent !== 'pi')
    || typeof providerId !== 'string' || !providerId.trim() || typeof model !== 'string' || !model.trim()
    || (effort !== undefined && typeof effort !== 'string')
    || (fast !== undefined && typeof fast !== 'boolean' && fast !== 'ultrafast')) return;
  return { sessionId, agent, providerId, model, ...(effort !== undefined && { effort }), ...(fast !== undefined && { fast }) };
}

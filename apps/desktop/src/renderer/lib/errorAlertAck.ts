import { clearSessionAttention } from './sessionAttentionStore';

export function ackErrorAlertHandled(sessionId: string): void {
  clearSessionAttention(sessionId, { intent: 'explicit' });
}

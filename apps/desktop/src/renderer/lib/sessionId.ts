export function shortSessionId(sessionId: string): string {
  if (sessionId.length <= 13) return sessionId;
  return `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}`;
}

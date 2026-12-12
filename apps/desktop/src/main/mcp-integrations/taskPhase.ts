export const SUMMARY_MAX_CHARS = 140;

export function truncateSummary(text: string, max = SUMMARY_MAX_CHARS): string {
  const compact = text.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(compact);
  return chars.length <= max ? compact : `${chars.slice(0, max - 1).join('')}…`;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function readableToolName(name: string): string {
  const match = /^mcp__(.+?)__(.+)$/u.exec(name.trim());
  return match ? `${match[1]} · ${match[2]}` : name;
}

export interface InteractionSummary {
  summary: string | null;
  waitingFor: 'permission' | 'answer';
  requestId: string | null;
  interactionId: string | null;
}

export function summarizeInteraction(raw: unknown): InteractionSummary | null {
  const request = record(raw);
  if (!request) return null;
  const kind = text(request.kind);
  if (kind === 'permission') {
    const name = text(request.title) ?? text(request.displayName) ?? text(request.toolName);
    return { summary: name ? truncateSummary(readableToolName(name)) : null, waitingFor: 'permission', requestId: text(request.requestId), interactionId: text(request.requestId) };
  }
  if (kind === 'ask_user_question') {
    const questions = Array.isArray(request.questions) ? request.questions : [];
    const first = record(questions[0]);
    const question = text(first?.question) ?? text(first?.header);
    return { summary: question ? truncateSummary(question) : null, waitingFor: 'answer', requestId: null, interactionId: text(request.requestId) };
  }
  return { summary: null, waitingFor: kind?.includes('confirm') ? 'permission' : 'answer', requestId: null, interactionId: text(request.requestId) };
}

export function parseActiveSessionList(response: unknown): unknown[] | null {
  if (Array.isArray(response)) return response;
  const wrapped = record(response);
  return wrapped && Array.isArray(wrapped.sessions) ? wrapped.sessions : null;
}

const CHAT_KEY = 'cc-agent.lastChatView.v1';
const DOC_KEY = 'cc-agent.lastDocView.v1';

export type LastChatView =
  | { kind: 'session'; sessionId: string }
  | { kind: 'new' };

export interface LastDocView {
  sessionId: string;
}

function isValidChat(v: unknown): v is LastChatView {
  if (!v || typeof v !== 'object') return false;
  const obj = v as Record<string, unknown>;
  if (obj.kind === 'new') return true;
  if (obj.kind === 'session') {
    return typeof obj.sessionId === 'string' && obj.sessionId.length > 0;
  }
  return false;
}

function isValidDoc(v: unknown): v is LastDocView {
  if (!v || typeof v !== 'object') return false;
  const obj = v as Record<string, unknown>;
  return typeof obj.sessionId === 'string' && obj.sessionId.length > 0;
}

function readJSON(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeJSON(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
  }
}

export function loadLastChatView(): LastChatView | null {
  const parsed = readJSON(CHAT_KEY);
  return isValidChat(parsed) ? parsed : null;
}

export function saveLastChatView(view: LastChatView): void {
  writeJSON(CHAT_KEY, view);
}

export function loadLastDocView(): LastDocView | null {
  const parsed = readJSON(DOC_KEY);
  return isValidDoc(parsed) ? parsed : null;
}

export function saveLastDocView(view: LastDocView): void {
  writeJSON(DOC_KEY, view);
}

export function clearLastView(): void {
  try {
    localStorage.removeItem(CHAT_KEY);
    localStorage.removeItem(DOC_KEY);
  } catch {
  }
}

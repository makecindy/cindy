export const CONVERSATION_SESSION_HEADER = 'x-opencode-session';
export const CODEX_THREAD_ID_HEADER = 'thread-id';
export const CHAT_BRIDGE_USER_AGENT = 'Cindy-CodexChatBridge/1';

const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function headerValue(headers: Readonly<Record<string, string>>, name: string): string {
  const direct = headers[name];
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

export function resolveConversationSessionHeaders(
  requestHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!requestHeaders) return {};
  const explicit = headerValue(requestHeaders, CONVERSATION_SESSION_HEADER);
  const candidate = explicit || headerValue(requestHeaders, CODEX_THREAD_ID_HEADER);
  if (!candidate || !SESSION_ID_PATTERN.test(candidate)) return {};
  return { [CONVERSATION_SESSION_HEADER]: candidate };
}

export function withChatBridgeUserAgent(
  providerHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
  const hasUserAgent = Object.keys(providerHeaders).some((key) => key.toLowerCase() === 'user-agent');
  return hasUserAgent ? { ...providerHeaders } : { ...providerHeaders, 'user-agent': CHAT_BRIDGE_USER_AGENT };
}

export function overrideHeadersCaseInsensitive(
  base: Readonly<Record<string, string>>,
  overrides: Readonly<Record<string, string>>,
): Record<string, string> {
  const overridden = new Set(Object.keys(overrides).map((key) => key.toLowerCase()));
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (!overridden.has(key.toLowerCase())) merged[key] = value;
  }
  return { ...merged, ...overrides };
}

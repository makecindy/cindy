/** A missing optional tool list has a known count only at a recognized request boundary.
 * Keep this helper self-contained: Pi embeds the same function in its native extension. */
export function requestToolCount(body: Record<string, unknown>, wire?: string): number | null {
  if (Array.isArray(body.tools)) return body.tools.length;
  if ('tools' in body || 'functions' in body || 'function_call' in body ||
      typeof body.model !== 'string' || !body.model.trim()) return null;
  if ((wire === 'chat-completions' || wire === 'anthropic-messages') && Array.isArray(body.messages) &&
      body.messages.length > 0 && typeof body.messages[0]?.role === 'string') return 0;
  if (wire === 'responses' && (typeof body.input === 'string' || Array.isArray(body.input))) return 0;
  return null;
}

/** Match only the URL pathname. No host, query or credentials enter telemetry. */
export function requestWire(pathname: string): string | undefined {
  if (/\/chat\/completions\/?$/.test(pathname)) return 'chat-completions';
  if (/\/messages\/?$/.test(pathname)) return 'anthropic-messages';
  if (/\/responses\/?$/.test(pathname)) return 'responses';
  return undefined;
}

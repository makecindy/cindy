export function buildApiKeyHeaders(configured: Record<string, string> | undefined, key: string | null | undefined): Record<string, string> {
  const headers = new Headers(configured);
  const trimmed = key?.trim();
  const legacyKey = headers.get('x-api-key');
  const authorization = trimmed ? `Bearer ${trimmed}`
    : headers.get('authorization') || (legacyKey ? `Bearer ${legacyKey}` : null);
  const result: Record<string, string> = {};
  if (authorization) result.Authorization = authorization;
  for (const name of ['OpenAI-Organization', 'OpenAI-Project']) {
    const value = headers.get(name);
    if (value) result[name] = value;
  }
  return result;
}

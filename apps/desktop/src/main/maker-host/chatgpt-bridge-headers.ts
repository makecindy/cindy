export interface ChatgptBridgeHeaderInput {
  accessToken: string;
  accountId: string | null;
  sessionId?: string;
}

export function buildChatgptBridgeHeaders({
  accessToken,
  accountId,
  sessionId,
}: ChatgptBridgeHeaderInput): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${accessToken}`,
    'openai-beta': 'responses=experimental',
    originator: 'codex_cli_rs',
    session_id: sessionId ?? '',
    'user-agent': 'codex_cli_rs/0.0.0 (xdt-maker bridge)',
  };
  if (accountId) headers['chatgpt-account-id'] = accountId;
  return headers;
}

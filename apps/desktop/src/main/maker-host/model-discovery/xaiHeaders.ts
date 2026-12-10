export const XAI_ACCOUNT_USER_URL = 'https://cli-chat-proxy.grok.com/v1/user?include=subscription';
export const XAI_ACCOUNT_MODELS_URL = 'https://cli-chat-proxy.grok.com/v1/models';
export const XAI_GROK_CLIENT_VERSION = '1.0.3';

export function buildXaiCliProxyHeaders(
  accessToken: string,
  extras?: { userId?: string },
): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'X-XAI-Token-Auth': 'xai-grok-cli',
    'x-grok-client-version': XAI_GROK_CLIENT_VERSION,
    'x-grok-client-mode': 'interactive',
    ...(extras?.userId ? { 'x-userid': extras.userId } : {}),
  };
}

export const ACCOUNT_PROVIDER_ID = 'codex-account-fixture';

export const CODEX_AUTH_ADAPTER_ENTRY_INPUTS: readonly string[] = [
  '- | -',
  '- | gateway-key',
  '- | oauth-bearer',
  '- | provider-oauth',
  `${ACCOUNT_PROVIDER_ID} | oauth-bearer`,
];

export const CODEX_AUTH_ADAPTER_INPUTS_BY_PATH: Readonly<Record<string, readonly string[]>> = {
  'session (none)': ['- | -'],
  'session xd': ['- | -', '- | gateway-key'],
  'session cindy': ['- | provider-oauth'],
  'session openai': ['- | oauth-bearer'],
  'session xai': ['- | provider-oauth'],
  'session cprov-custom': ['- | provider-oauth'],
  'session account': [`${ACCOUNT_PROVIDER_ID} | oauth-bearer`],
  'refresh after login': ['- | oauth-bearer'],
  'refresh for an account': [`${ACCOUNT_PROVIDER_ID} | oauth-bearer`],
  'refresh for API models': ['- | provider-oauth'],
  'rate limits': ['- | oauth-bearer'],
  'rate limits for an account': [`${ACCOUNT_PROVIDER_ID} | oauth-bearer`],
  'skill discovery': ['- | -'],
};

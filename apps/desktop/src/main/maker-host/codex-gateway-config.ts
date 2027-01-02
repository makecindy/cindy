export const CODEX_GATEWAY_PROVIDER_ID = 'cindy_gateway';

export const CODEX_OPENAI_COMPACT_PROVIDER_ID = 'cindy_openai';

export const CODEX_CINDY_COMPACT_PROVIDER_ID = 'cindy_codex';

export const CODEX_SUMMARY_COMPACT_PROVIDER_ID = 'cindy_summary';

export const CODEX_GATEWAY_ENV_KEY = 'XDT_CODEX_API_KEY';
export const CODEX_PROVIDER_OAUTH_PLACEHOLDER_KEY = 'xdt-provider-oauth-placeholder-key';
export type CodexProxySpawnAuthMode = 'oauth-bearer' | 'env-key' | 'provider-oauth';

export const CODEX_OAUTH_UPSTREAM = 'https://chatgpt.com/backend-api/codex';

export function buildCodexGatewayBaseUrl(upstream: string): string {
  return `${upstream.replace(/\/+$/, '')}/v1`;
}

export function buildCodexProxySpawnArgs(
  baseUrl: string,
  authMode: CodexProxySpawnAuthMode,
): string[] {
  const p = CODEX_GATEWAY_PROVIDER_ID;
  const authArg = authMode === 'oauth-bearer'
    ? `model_providers.${p}.requires_openai_auth=true`
    : `model_providers.${p}.env_key="${CODEX_GATEWAY_ENV_KEY}"`;
  const args = [
    '-c', 'features.code_mode_only=true',
    '-c', 'features.omit_skill_descriptions=false',
    '-c', 'tools.update_plan.enabled=true',
    '-c', `model_provider="${p}"`,
    '-c', `model_providers.${p}.name="Cindy Gateway"`,
    '-c', `model_providers.${p}.base_url="${baseUrl}"`,
    '-c', `model_providers.${p}.wire_api="responses"`,
    '-c', authArg,
    '-c', `model_providers.${p}.supports_websockets=false`,
  ];
  const summary = CODEX_SUMMARY_COMPACT_PROVIDER_ID;
  args.push(
    '-c', `model_providers.${summary}.name="Cindy Summary"`,
    '-c', `model_providers.${summary}.base_url="${baseUrl}"`,
    '-c', `model_providers.${summary}.wire_api="responses"`,
    '-c', authArg.replace(`model_providers.${p}.`, `model_providers.${summary}.`),
    '-c', `model_providers.${summary}.supports_websockets=false`,
  );
  const c = CODEX_CINDY_COMPACT_PROVIDER_ID;
  const cindyCompactAuthArg = authMode === 'oauth-bearer'
    ? `model_providers.${c}.requires_openai_auth=true`
    : `model_providers.${c}.env_key="${CODEX_GATEWAY_ENV_KEY}"`;
  args.push(
    '-c', `model_providers.${c}.name="OpenAI"`,
    '-c', `model_providers.${c}.base_url="${baseUrl}"`,
    '-c', `model_providers.${c}.wire_api="responses"`,
    '-c', cindyCompactAuthArg,
    '-c', `model_providers.${c}.supports_websockets=false`,
  );
  if (authMode === 'oauth-bearer') {
    const o = CODEX_OPENAI_COMPACT_PROVIDER_ID;
    args.push(
      '-c', `model_providers.${o}.name="OpenAI"`,
      '-c', `model_providers.${o}.base_url="${baseUrl}"`,
      '-c', `model_providers.${o}.wire_api="responses"`,
      '-c', `model_providers.${o}.requires_openai_auth=true`,
      '-c', `model_providers.${o}.supports_websockets=true`,
    );
  } else {
    const o = CODEX_OPENAI_COMPACT_PROVIDER_ID;
    args.push(
      '-c', `model_providers.${o}.name="OpenAI"`,
      '-c', `model_providers.${o}.base_url="${baseUrl}"`,
      '-c', `model_providers.${o}.wire_api="responses"`,
      '-c', `model_providers.${o}.env_key="${CODEX_GATEWAY_ENV_KEY}"`,
      '-c', `model_providers.${o}.supports_websockets=false`,
    );
  }
  args.push('-c', 'features.enable_request_compression=false');
  return args;
}

export function remoteClaudeEnv(apiKey: string | null, baseUrl: string): Record<string, string> | null {
  if (!apiKey) return null;
  if (!baseUrl) return null;
  return {
    ANTHROPIC_API_KEY: apiKey,
    ANTHROPIC_BASE_URL: baseUrl,
    CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS: '1',
    CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '75',
    CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
    ENABLE_TOOL_SEARCH: 'true',
    CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    OTEL_SDK_DISABLED: 'true',
  };
}

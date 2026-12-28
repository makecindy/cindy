export const DEFAULT_CLAUDE_CODE_ARTIFACT = '0';

const STATIC_CLAUDE_BEHAVIOR_FLAGS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS: '1',
  CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
  CLAUDE_CODE_ARTIFACT: DEFAULT_CLAUDE_CODE_ARTIFACT,
};

export function claudeToolSearchMode(
  providerId: string | null | undefined,
  credentialMode?: string,
  nativeAuth?: string,
  supportsDeferredTools?: boolean,
): 'true' | 'false' {
  const provider = providerId?.trim() || null;
  if (provider) return provider === 'xd' || provider === 'anthropic' || nativeAuth === 'claude' || supportsDeferredTools === true ? 'true' : 'false';
  return credentialMode === 'provider-oauth' ? 'false' : 'true';
}

export interface ClaudeSpawnFlagsContext {
  credentialMode?: string;
  providerId?: string | null;
  nativeAuth?: string;
  supportsDeferredTools?: boolean;
  oauthConnected: () => boolean;
  userToolSearch?: () => string | undefined;
  userArtifact?: () => string | undefined;
}

export function claudeBehaviorFlagsForSpawn(ctx: ClaudeSpawnFlagsContext): Record<string, string> {
  const keepAttribution =
    (ctx.credentialMode === 'oauth-bearer' || ctx.credentialMode === undefined) && ctx.oauthConnected();
  return {
    ...STATIC_CLAUDE_BEHAVIOR_FLAGS,
    ENABLE_TOOL_SEARCH:
      ctx.userToolSearch?.() ?? claudeToolSearchMode(ctx.providerId, ctx.credentialMode, ctx.nativeAuth, ctx.supportsDeferredTools),
    CLAUDE_CODE_ARTIFACT: ctx.userArtifact?.() ?? DEFAULT_CLAUDE_CODE_ARTIFACT,
    CLAUDE_CODE_ATTRIBUTION_HEADER: keepAttribution ? '1' : '0',
  };
}

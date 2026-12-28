import type { AgentCredentialMode, AuthAdapter, NativeSubscriptionAccount } from '../../interfaces/auth-adapter.js';
import type { AgentRuntimeConfig } from '../../interfaces/runtime-config.js';
import { applyPlainTextTerminalEnv } from '../shared/terminal-output.js';

export const MAKER_MODEL_CONTEXT_WINDOWS_ENV = 'XDT_MAKER_MODEL_CONTEXT_WINDOWS';

interface ModelContextWindowSource {
  id: string;
  contextWindow: number;
  mirrorOneMillionSuffix?: boolean;
}

interface ClaudeEnvBuildOptions {
  nativeSubscriptionAccount?: NativeSubscriptionAccount;
  modelContextWindows?: readonly ModelContextWindowSource[];
  activeModel?: string;
  mode?: 'local' | 'remote';
  credentialMode?: AgentCredentialMode;
  nativeCliAuth?: boolean;
  authModel?: string;
  sessionProviderId?: string | null;
  smallFastModel?: string;
  subagentModel?: string | null;
  preResolvedLocalEndpoint?: string;
  allowUserSettingsOverride?: boolean;
}

function serializeModelContextWindows(
  models: readonly ModelContextWindowSource[] | undefined,
): string | undefined {
  if (!models || models.length === 0) return undefined;

  const entries: Record<string, number> = {};
  for (const model of models) {
    if (!model.id || !Number.isFinite(model.contextWindow) || model.contextWindow <= 0) {
      continue;
    }
    const window = Math.floor(model.contextWindow);
    entries[model.id] = window;
    const hasOneMillionSuffix = /\[1m\]$/i.test(model.id);
    if (model.mirrorOneMillionSuffix !== false && !hasOneMillionSuffix) {
      entries[`${model.id}[1m]`] = window;
    }
  }

  return Object.keys(entries).length > 0 ? JSON.stringify(entries) : undefined;
}

export const SENSITIVE_ANTHROPIC_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CINDY_CLAUDE_ACCOUNT_PROVIDER_ID',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_SUBSCRIPTION_TYPE',
  'CLAUDE_CODE_RATE_LIMIT_TIER',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_UNIX_SOCKET',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR',
  'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
] as const;

export const REMOTE_ROUTE_OVERRIDE_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CINDY_CLAUDE_ACCOUNT_PROVIDER_ID',
  'CLAUDE_CODE_OAUTH_SCOPES',
  'CLAUDE_CODE_SUBSCRIPTION_TYPE',
  'CLAUDE_CODE_RATE_LIMIT_TIER',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_BASE_URL',
] as const;

export function applyClaudeEntrypoint(env: Record<string, string>, nativeCliAuth = false): void {
  env.CLAUDE_CODE_ENTRYPOINT = nativeCliAuth || env.CLAUDE_CODE_OAUTH_TOKEN
    ? 'claude-desktop'
    : 'sdk-ts';
}

export function stripSensitiveAnthropicEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const stripped: string[] = [];
  for (const key of SENSITIVE_ANTHROPIC_ENV_KEYS) {
    if (env[key] !== undefined) {
      delete env[key];
      stripped.push(key);
    }
  }
  return stripped;
}

export function cleanProcessEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const sensitive = new Set<string>(SENSITIVE_ANTHROPIC_ENV_KEYS);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (sensitive.has(k)) continue;
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

export function applySubagentModelEnv(
  env: Record<string, string>,
  decision: string | null | undefined,
): void {
  if (decision === undefined) return;
  const value = (decision ?? '').trim();
  if (value) env.CLAUDE_CODE_SUBAGENT_MODEL = value;
  else delete env.CLAUDE_CODE_SUBAGENT_MODEL;
}

export const EXPLORE_INHERIT_CAP_DISABLE_ENV = 'CLAUDE_CODE_DISABLE_EXPLORE_INHERIT_CAP';

const EXPLORE_CAP_TIER_WORDS = ['haiku', 'sonnet', 'opus'] as const;

const CLAUDE_FAMILY_MARKERS = ['claude', 'fable'] as const;

export function shouldDisableExploreInheritCap(activeModel: string | undefined): boolean {
  const model = activeModel?.trim().toLowerCase();
  if (!model) return false;
  if (EXPLORE_CAP_TIER_WORDS.some((word) => model.includes(word))) return false;
  if (CLAUDE_FAMILY_MARKERS.some((word) => model.includes(word))) return false;
  return true;
}

export function applyExploreInheritCapEnv(
  env: Record<string, string>,
  activeModel: string | undefined,
  mode: 'if-undefined' | 'replace',
): void {
  const disable = shouldDisableExploreInheritCap(activeModel);
  if (mode === 'if-undefined') {
    if (env[EXPLORE_INHERIT_CAP_DISABLE_ENV] === undefined && disable) {
      env[EXPLORE_INHERIT_CAP_DISABLE_ENV] = '1';
    }
    return;
  }
  const current = env[EXPLORE_INHERIT_CAP_DISABLE_ENV];
  if (current !== undefined && current !== '1') return;
  if (disable) env[EXPLORE_INHERIT_CAP_DISABLE_ENV] = '1';
  else delete env[EXPLORE_INHERIT_CAP_DISABLE_ENV];
}

export function exploreInheritCapEnvNeedsSync(
  env: Record<string, string>,
  activeModel: string | undefined,
): boolean {
  const current = env[EXPLORE_INHERIT_CAP_DISABLE_ENV];
  if (current !== undefined && current !== '1') return false;
  return shouldDisableExploreInheritCap(activeModel) !== (current === '1');
}

export async function buildClaudeEnv(
  auth: AuthAdapter,
  runtimeConfig: AgentRuntimeConfig,
  options: ClaudeEnvBuildOptions = {},
): Promise<Record<string, string>> {
  const mode = options.mode ?? 'local';
  const nativeCliAuth = options.nativeCliAuth === true && mode === 'local';
  const cleanEnv = mode === 'remote' ? {} : cleanProcessEnv();
  const env: Record<string, string> = { ...cleanEnv };

  const behaviorFlags =
    typeof runtimeConfig.behaviorFlags === 'function'
      ? runtimeConfig.behaviorFlags({
          credentialMode: options.credentialMode,
          sessionProviderId: options.sessionProviderId,
          spawnMode: mode,
        })
      : runtimeConfig.behaviorFlags;
  if (behaviorFlags) {
    Object.assign(env, behaviorFlags);
  }
  const authOptions = options.credentialMode
    ? {
        credentialMode: options.credentialMode,
        ...(options.credentialMode !== 'gateway-key' && options.sessionProviderId
          ? { providerId: options.sessionProviderId }
          : {}),
      }
    : options.authModel
      ? { model: options.authModel }
      : undefined;
  const initialClaudeConfigDir =
    mode === 'local'
    && nativeCliAuth
    && options.nativeSubscriptionAccount
    && !options.nativeSubscriptionAccount.defaultProfile
      ? options.nativeSubscriptionAccount.configDir
      : undefined;
  const allowUserSettingsOverride = mode === 'local' && options.allowUserSettingsOverride !== false;
  const [toolSearchResult, endpointResult, authEnvResult, artifactResult] = await Promise.allSettled([
    Promise.resolve().then(() =>
      runtimeConfig.resolveClaudeToolSearch
        ? runtimeConfig.resolveClaudeToolSearch({
            credentialMode: options.credentialMode,
            sessionProviderId: options.sessionProviderId,
            spawnMode: mode,
          })
        : undefined,
    ),
    Promise.resolve().then(() =>
      nativeCliAuth
        ? undefined
        : mode === 'local' && options.preResolvedLocalEndpoint !== undefined
          ? options.preResolvedLocalEndpoint
          : mode === 'local' && runtimeConfig.resolveLocalEndpoint
            ? runtimeConfig.resolveLocalEndpoint()
            : mode === 'remote' && runtimeConfig.remoteEndpoint
              ? runtimeConfig.remoteEndpoint
              : runtimeConfig.endpoint,
    ),
    Promise.resolve().then(() =>
      auth.getAuthEnv({
        ...authOptions,
        ...(mode === 'local' && nativeCliAuth && options.nativeSubscriptionAccount
          ? { nativeSubscriptionAccount: options.nativeSubscriptionAccount }
          : {}),
      }),
    ),
    Promise.resolve().then(() =>
      runtimeConfig.resolveClaudeArtifact && (mode === 'remote' || allowUserSettingsOverride)
        ? runtimeConfig.resolveClaudeArtifact({
            credentialMode: options.credentialMode,
            sessionProviderId: options.sessionProviderId,
            spawnMode: mode,
            ...(initialClaudeConfigDir ? { claudeConfigDir: initialClaudeConfigDir } : {}),
          })
        : undefined,
    ),
  ]);
  if (toolSearchResult.status === 'rejected') throw toolSearchResult.reason;
  if (endpointResult.status === 'rejected') throw endpointResult.reason;
  if (authEnvResult.status === 'rejected') throw authEnvResult.reason;
  if (artifactResult.status === 'rejected') throw artifactResult.reason;
  if (toolSearchResult.value !== undefined) {
    env.ENABLE_TOOL_SEARCH = toolSearchResult.value;
  }
  if (artifactResult.value !== undefined) {
    env.CLAUDE_CODE_ARTIFACT = artifactResult.value;
  }
  const endpoint = endpointResult.value;
  if (nativeCliAuth) {
    delete env.ANTHROPIC_BASE_URL;
  } else if (endpoint) {
    env.ANTHROPIC_BASE_URL = endpoint;
  }
  const authEnv = { ...authEnvResult.value };
  if (mode === 'remote') {
    delete authEnv.CLAUDE_CONFIG_DIR;
  }
  Object.assign(env, authEnv);
  if (nativeCliAuth) {
    for (const key of REMOTE_ROUTE_OVERRIDE_ENV_KEYS) delete env[key];
  }
  if (
    allowUserSettingsOverride
    && runtimeConfig.resolveClaudeArtifact
    && authEnv.CLAUDE_CONFIG_DIR
    && authEnv.CLAUDE_CONFIG_DIR !== initialClaudeConfigDir
  ) {
    env.CLAUDE_CODE_ARTIFACT = await runtimeConfig.resolveClaudeArtifact({
      credentialMode: options.credentialMode,
      sessionProviderId: options.sessionProviderId,
      spawnMode: mode,
      claudeConfigDir: authEnv.CLAUDE_CONFIG_DIR,
    });
  }

  applySubagentModelEnv(
    env,
    options.subagentModel !== undefined
      ? options.subagentModel
      : ((runtimeConfig.subagentModelForRoute
          ? runtimeConfig.subagentModelForRoute(
              options.sessionProviderId ?? null,
              options.credentialMode,
            )
          : runtimeConfig.subagentModel
        )?.trim() || undefined),
  );

  if (options.smallFastModel && env.ANTHROPIC_SMALL_FAST_MODEL === undefined) {
    env.ANTHROPIC_SMALL_FAST_MODEL = options.smallFastModel;
  }

  applyExploreInheritCapEnv(env, options.activeModel, 'if-undefined');

  if (nativeCliAuth) {
    delete env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
  } else {
    env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = '1';
  }

  applyClaudeEntrypoint(env, nativeCliAuth);

  env.CLAUDE_CODE_DISABLE_CRON = '1';

  const modelContextWindows = serializeModelContextWindows(options.modelContextWindows);
  if (modelContextWindows) {
    env[MAKER_MODEL_CONTEXT_WINDOWS_ENV] = modelContextWindows;
  } else {
    delete env[MAKER_MODEL_CONTEXT_WINDOWS_ENV];
  }

  const activeContextWindow = options.modelContextWindows?.find(
    (model) => model.id === options.activeModel,
  )?.contextWindow
    ?? options.modelContextWindows?.find(
      (model) => model.id.replace(/\[1m\]$/i, '')
        === options.activeModel?.replace(/\[1m\]$/i, ''),
    )?.contextWindow;
  applyClaudeContextWindow(env, activeContextWindow, runtimeConfig.autoCompactThresholdPct);

  if (!nativeCliAuth && env.DISABLE_TELEMETRY === undefined) env.DISABLE_TELEMETRY = '1';
  if (env.DISABLE_ERROR_REPORTING === undefined) env.DISABLE_ERROR_REPORTING = '1';
  if (env.OTEL_SDK_DISABLED === undefined) env.OTEL_SDK_DISABLED = 'true';

  if (env.PYTHONUTF8 === undefined) env.PYTHONUTF8 = '1';
  if (env.PYTHONIOENCODING === undefined) env.PYTHONIOENCODING = 'utf-8';
  applyPlainTextTerminalEnv(env);

  if (env.CLAUDE_ENABLE_STREAM_WATCHDOG === undefined) env.CLAUDE_ENABLE_STREAM_WATCHDOG = 'true';
  if (env.CLAUDE_STREAM_IDLE_TIMEOUT_MS === undefined) env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '300000';
  if (env.API_TIMEOUT_MS === undefined) env.API_TIMEOUT_MS = '900000';

  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ANTHROPIC_LOG') delete env[key];
  }
  if (process.env.XDT_CC_DEBUG_NET === '1') {
    env.NODE_DEBUG = process.env.NODE_DEBUG ?? 'http,https,net,tls';
  }

  return env;
}

export function applyClaudeContextWindow(
  env: Record<string, string>,
  activeContextWindow: number | undefined,
  autoCompactThresholdPct: number | undefined,
): void {
  if (
    activeContextWindow !== undefined
    && Number.isFinite(activeContextWindow)
    && activeContextWindow > 0
  ) {
    env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(Math.floor(activeContextWindow));
    env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(Math.floor(activeContextWindow));
  } else {
    delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
    delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  }

  const configuredCompactPct = Math.round(autoCompactThresholdPct ?? Number.NaN);
  if (configuredCompactPct >= 50 && configuredCompactPct <= 95) {
    const windowScale = activeContextWindow !== undefined && activeContextWindow > 0
      ? Math.min(1, activeContextWindow / 100_000) : 1;
    env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(configuredCompactPct * windowScale);
  } else if (
    activeContextWindow !== undefined
    && Number.isFinite(activeContextWindow)
    && activeContextWindow > 0
    && activeContextWindow < 100_000
  ) {
    env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(Math.max(1, Math.round((activeContextWindow / 100_000) * 100)));
  } else {
    delete env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE;
  }
}

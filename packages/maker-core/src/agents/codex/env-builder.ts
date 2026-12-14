import path from 'node:path';

import type { AuthAdapter, AuthAdapterOptions } from '../../interfaces/auth-adapter.js';
import type { AgentRuntimeConfig } from '../../interfaces/runtime-config.js';
import { applyPlainTextTerminalEnv } from '../shared/terminal-output.js';
import { withResponseTimingLogFilter } from './app-server/response-timing.js';

function prependPath(env: Record<string, string>, prepends: string[]): void {
  const cleaned = prepends.map((p) => p.trim()).filter(Boolean);
  if (cleaned.length === 0) return;

  const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path');
  const key = pathKeys[0] ?? (process.platform === 'win32' ? 'Path' : 'PATH');
  const current = env[key] ?? '';

  for (const k of pathKeys) {
    if (k !== key) delete env[k];
  }

  env[key] = [...cleaned, current].filter(Boolean).join(path.delimiter);
}

export async function buildCodexEnv(
  auth: AuthAdapter,
  runtimeConfig: AgentRuntimeConfig,
  options: AuthAdapterOptions = {},
): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') env[k] = v;
  }

  const behaviorFlags =
    typeof runtimeConfig.behaviorFlags === 'function'
      ? runtimeConfig.behaviorFlags({ credentialMode: options.credentialMode, spawnMode: 'local' })
      : runtimeConfig.behaviorFlags;
  if (behaviorFlags) {
    Object.assign(env, behaviorFlags);
  }
  const authOptions = options.credentialMode || options.providerId || options.nativeSubscriptionAccount
    ? options
    : undefined;
  Object.assign(env, await auth.getAuthEnv(authOptions));
  if (options.nativeSubscriptionAccount) {
    const replaced = new Set(['CODEX_HOME', 'CODEX_ACCESS_TOKEN', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
      'OPENAI_FEDERATION_RULE_ID', 'OPENAI_IDENTITY_TOKEN_FILE', 'OPENAI_WORKLOAD_IDENTITY_CONTEXT']);
    for (const key of Object.keys(env)) if (replaced.has(key.toUpperCase())) delete env[key];
    env.CODEX_HOME = options.nativeSubscriptionAccount.configDir;
  }
  prependPath(env, runtimeConfig.pathPrepends ?? []);

  if (env.PYTHONUTF8 === undefined) env.PYTHONUTF8 = '1';
  if (env.PYTHONIOENCODING === undefined) env.PYTHONIOENCODING = 'utf-8';
  applyPlainTextTerminalEnv(env);
  env.RUST_LOG = withResponseTimingLogFilter(env.RUST_LOG);

  const existingNoProxy = [env.NO_PROXY, env.no_proxy]
    .filter((v): v is string => typeof v === 'string')
    .flatMap((s) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  const localhostEntries = ['127.0.0.1', 'localhost', '::1'];
  env.NO_PROXY = Array.from(new Set([...existingNoProxy, ...localhostEntries])).join(',');
  delete env.no_proxy;

  return env;
}

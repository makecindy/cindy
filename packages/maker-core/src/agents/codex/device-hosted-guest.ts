import { promises as fs } from 'node:fs';
import path from 'node:path';

const SPAWN_MODEL_OVERRIDES_KEY = 'features.multi_agent_v2.expose_spawn_agent_model_overrides';

export function withoutCodexSpawnModelOverrides(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    const next = args[index + 1];
    if ((value === '-c' || value === '--config') && next?.trim().startsWith(SPAWN_MODEL_OVERRIDES_KEY)) {
      index += 1;
      continue;
    }
    kept.push(value);
  }
  return kept;
}

export const CODEX_DEVICE_HOSTED_GUEST_THREAD_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({
  'features.hooks': false,
  'features.plugin_hooks': false,
  'features.apps': false,
  'features.plugins': false,
  'features.remote_plugin': false,
  'features.tool_suggest': false,
  'features.skill_mcp_dependency_install': false,
  'features.skill_env_var_dependency_prompt': false,
  'features.js_repl': false,
  'features.code_mode': false,
  'features.code_mode_only': false,
  'features.browser_use': false,
  'features.browser_use_external': false,
  'features.in_app_browser': false,
  'features.computer_use': false,
  'memories.generate_memories': false,
  'memories.use_memories': false,
});

export const CODEX_DEVICE_HOSTED_GUEST_KEPT_FEATURES: ReadonlySet<string> = new Set([
  'shell_tool', 'unified_exec', 'unified_exec_tty', 'write_stdin_approval', 'view_image', 'shell_snapshot',
  'multi_agent', 'multi_agent_v2', 'skill_search', 'sleep_tool', 'mentions_v2',
  'guardian_approval', 'guardian_reuse_parent_compaction', 'auth_elicitation', 'tool_call_mcp_elicitation',
  'goals', 'fast_mode',
  'secret_auth_storage', 'enable_request_compression', 'system_proxy_fallback', 'unbounded_connection_retries',
  'content_item_kinds', 'compaction_image_budget',
]);

export interface CodexFeatureState {
  name: string;
  stage: string;
  enabled: boolean;
}

export async function listCodexFeatures(
  requestPage: (cursor: string | undefined) => Promise<unknown>,
): Promise<CodexFeatureState[]> {
  const features: CodexFeatureState[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const response = await requestPage(cursor) as { data?: unknown; nextCursor?: unknown } | null | undefined;
    if (!response || !Array.isArray(response.data)) throw new Error('Codex returned no feature list.');
    for (const item of response.data as Array<Record<string, unknown> | null>) {
      if (!item || typeof item.name !== 'string' || typeof item.stage !== 'string' || typeof item.enabled !== 'boolean') {
        throw new Error('Codex returned a feature entry Cindy cannot read.');
      }
      features.push({ name: item.name, stage: item.stage, enabled: item.enabled });
    }
    if (typeof response.nextCursor !== 'string' || response.nextCursor.length === 0) {
      if (features.length === 0) throw new Error('Codex returned an empty feature list.');
      return features;
    }
    cursor = response.nextCursor;
  }
  throw new Error('Codex returned too many feature pages.');
}

export function codexGuestFeatureOverrides(features: readonly CodexFeatureState[]): Record<string, false> {
  const out: Record<string, false> = {};
  for (const feature of features) {
    if (CODEX_DEVICE_HOSTED_GUEST_KEPT_FEATURES.has(feature.name)) continue;
    if (feature.stage === 'removed') continue;
    if (feature.stage === 'deprecated' && !feature.enabled) continue;
    out[`features.${feature.name}`] = false;
  }
  return out;
}

export const CODEX_USER_INSTRUCTION_FILE_NAMES = ['AGENTS.override.md', 'AGENTS.md'] as const;

export async function assertNoCodexUserInstructions(codexHome: string | null | undefined): Promise<void> {
  if (!codexHome) {
    throw new Error('[REMOTE_AGENT_UNSUPPORTED] Codex did not report its home directory, so Cindy cannot confirm that personal Codex instructions stay on this computer.');
  }
  for (const name of CODEX_USER_INSTRUCTION_FILE_NAMES) {
    let content: string;
    try {
      content = await fs.readFile(path.join(codexHome, name), 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') continue;
      throw new Error(`Cindy could not check personal Codex instructions on this computer: ${code ?? 'read failed'}`);
    }
    if (content.trim().length > 0) {
      throw new Error(
        '[REMOTE_AGENT_UNSUPPORTED] Codex on this computer has personal global instructions (AGENTS.md), so it is not available to shared users yet.',
      );
    }
  }
}

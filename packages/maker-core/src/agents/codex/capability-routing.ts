import type {
  CapabilityRouteOverride,
  CapabilityRoutingPolicy,
} from '../../types/capability-routing.js';
import type { BotRuntimeMcpPolicy, BotRuntimeSkillPolicy } from '../base-agent.js';
import { canonicalSkillPath } from '../shared/skill-activation.js';
import { isBotMcpServerAllowed } from '../shared/bot-runtime-policy.js';

const CODEX_HARNESS_ID = 'codex';

interface CodexSkillState {
  path: string;
  enabled: boolean;
}

export function buildCodexBotSkillConfigOverrides(
  policy: BotRuntimeSkillPolicy | undefined,
  refreshed?: { skills: readonly { path: string; enabled?: boolean }[]; grants: ReadonlySet<string> },
): Record<string, unknown> {
  if (!policy) return {};
  const byPath = new Map<string, { path: string; enabled: boolean }>();
  const allowed = policy.mode === 'allowlist'
    ? new Set(policy.configured.map((item) => item.trim()))
    : new Set<string>();
  for (const item of policy.catalog) {
    const skillPath = item.path?.trim();
    if (!skillPath) continue;
    const runtimeName = item.runtimeCommandName?.trim();
    byPath.set(skillPath, {
      path: skillPath,
      enabled: item.enabled !== false && item.runtimeStatus !== 'failed' &&
        (!refreshed || refreshed.grants.has(canonicalSkillPath(skillPath))) &&
        (allowed.has(item.name.trim()) || (!!runtimeName && allowed.has(runtimeName))),
    });
  }
  for (const item of refreshed?.skills ?? []) {
    byPath.set(item.path, {
      path: item.path,
      enabled: item.enabled !== false && refreshed!.grants.has(canonicalSkillPath(item.path)),
    });
  }
  for (const item of policy.ownSkills ?? []) {
    const skillPath = item.filePath?.trim() || item.path?.trim();
    if (!skillPath) continue;
    byPath.set(skillPath, { path: skillPath, enabled: true });
  }
  return byPath.size > 0
    ? { 'skills.config': [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)) }
    : {};
}

export function mergeCodexSkillConfigOverrides(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...base, ...overlay };
  const entries = new Map<string, { path: string; enabled: boolean }>();
  for (const source of [base['skills.config'], overlay['skills.config']]) {
    if (!Array.isArray(source)) continue;
    for (const raw of source) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as { path?: unknown; enabled?: unknown };
      if (typeof item.path !== 'string' || typeof item.enabled !== 'boolean') continue;
      const previous = entries.get(item.path);
      entries.set(item.path, {
        path: item.path,
        enabled: (previous?.enabled ?? true) && item.enabled,
      });
    }
  }
  if (entries.size > 0) {
    merged['skills.config'] = [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  }
  return merged;
}

export function buildCodexBotMcpConfigOverrides(
  policy: BotRuntimeMcpPolicy | undefined,
  transportServerNames: ReadonlySet<string>,
): Record<string, unknown> {
  if (!policy || policy.mode !== 'allowlist') return {};
  const result: Record<string, unknown> = {};
  if (!isBotMcpServerAllowed(policy, 'codex_apps')) result['features.apps'] = false;
  for (const name of transportServerNames) {
    const restricted = name === 'cindy_group_history';
    if (!restricted && isBotMcpServerAllowed(policy, name)) continue;
    result[`mcp_servers.${renderThreadConfigKeySegment(name)}.enabled`] = false;
  }
  return result;
}

interface CodexPluginCacheIdentity {
  pluginName: string;
  marketplace: string;
}

interface CodexSkillDisableTarget {
  plugin: CodexPluginCacheIdentity;
  skillArtifactId?: string;
}

export interface CodexCapabilityRoutingOptions {
  isolatedPluginOverlays?: boolean;
}

export interface CodexSessionCapabilityRoutingOptions {
  cindyHostReplacementsAvailable: boolean;
}

function quoteTomlKeySegment(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function renderThreadConfigKeySegment(value: string): string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : quoteTomlKeySegment(value);
}

function isCodexHarnessPluginDirective(
  directive: CapabilityRouteOverride,
): boolean {
  return (
    directive.source.kind === 'harness-plugin' &&
    directive.source.harness === CODEX_HARNESS_ID
  );
}

function isDisabledCodexSkillSourceDirective(
  directive: CapabilityRouteOverride,
): boolean {
  return (
    isCodexHarnessPluginDirective(directive) &&
    (directive.source.surface === 'plugin' ||
      directive.source.surface === 'skill') &&
    directive.invocation === 'disabled'
  );
}

function parseCodexPluginCacheIdentity(
  pluginId: string,
): CodexPluginCacheIdentity | null {
  const separator = pluginId.lastIndexOf('@');
  if (separator <= 0 || separator === pluginId.length - 1) return null;
  return {
    pluginName: pluginId.slice(0, separator),
    marketplace: pluginId.slice(separator + 1),
  };
}

function isSkillFromPluginDistribution(
  skillPath: string,
  target: CodexSkillDisableTarget,
): boolean {
  const segments = skillPath.replace(/\\/g, '/').split('/');
  for (let index = 0; index < segments.length; index += 1) {
    if (
      index + 6 < segments.length &&
      segments[index] === 'plugins' &&
      segments[index + 1] === 'cache' &&
      segments[index + 2] === target.plugin.marketplace &&
      segments[index + 3] === target.plugin.pluginName &&
      segments[index + 4] !== '' &&
      segments[index + 5] === 'skills' &&
      (target.skillArtifactId === undefined ||
        segments[index + 6] === target.skillArtifactId)
    ) {
      return true;
    }
    const bundledMarketplace = segments[index + 1];
    if (
      index + 5 < segments.length &&
      segments[index] === 'bundled-marketplaces' &&
      (bundledMarketplace === target.plugin.marketplace ||
        bundledMarketplace?.startsWith(
          `${target.plugin.marketplace}.staging-`,
        )) &&
      segments[index + 2] === 'plugins' &&
      segments[index + 3] === target.plugin.pluginName &&
      segments[index + 4] === 'skills' &&
      (target.skillArtifactId === undefined ||
        segments[index + 5] === target.skillArtifactId)
    ) {
      return true;
    }
  }
  return false;
}

function hasCodexPluginIdentity(pluginId: string | undefined): boolean {
  return !!pluginId && parseCodexPluginCacheIdentity(pluginId) !== null;
}

function codexSkillDisableTarget(
  directive: CapabilityRouteOverride,
): CodexSkillDisableTarget {
  const pluginId = directive.source.surface === 'plugin'
    ? directive.source.id
    : directive.source.containerId;
  if (!pluginId) {
    const requiredField = directive.source.surface === 'plugin'
      ? 'source.id'
      : 'source.containerId';
    throw new Error(
      `Cannot disable Codex Skill ${directive.source.id}: ${requiredField} is required`,
    );
  }
  const plugin = parseCodexPluginCacheIdentity(pluginId);
  if (!plugin) {
    throw new Error(
      `Cannot enforce disabled Codex Skill routing for ${directive.source.id}: expected plugin id in <name>@<marketplace> form`,
    );
  }
  const skillArtifactId = directive.source.surface === 'skill'
    ? directive.source.artifactId
    : undefined;
  if (directive.source.surface === 'skill' && !skillArtifactId) {
    throw new Error(
      `Cannot disable Codex Skill ${directive.source.id}: source.artifactId is required`,
    );
  }
  return {
    plugin,
    ...(skillArtifactId ? { skillArtifactId } : {}),
  };
}

export function isCodexExplicitOnlyOverlayRoute(
  directive: CapabilityRouteOverride,
): boolean {
  if (
    !isCodexHarnessPluginDirective(directive) ||
    directive.invocation !== 'explicit-only' ||
    !hasCodexPluginIdentity(directive.source.containerId)
  ) {
    return false;
  }
  const { surface, id, artifactId } = directive.source;
  return surface === 'skill' ||
    (surface === 'mcp' && !!artifactId && artifactId !== id);
}

export function isCodexCapabilityRouteEnforced(
  directive: CapabilityRouteOverride,
): boolean {
  if (isDisabledCodexSkillSourceDirective(directive)) {
    try {
      codexSkillDisableTarget(directive);
      return true;
    } catch {
      return false;
    }
  }
  if (
    isCodexHarnessPluginDirective(directive) &&
    directive.invocation === 'disabled'
  ) {
    return directive.source.surface === 'mcp';
  }
  return isCodexExplicitOnlyOverlayRoute(directive);
}

export function buildCodexSessionCapabilityRoutingPolicy(
  policy: CapabilityRoutingPolicy | undefined,
  opts: CodexSessionCapabilityRoutingOptions,
): CapabilityRoutingPolicy | undefined {
  if (opts.cindyHostReplacementsAvailable || !policy) return policy;
  const overrides = policy.overrides.filter(
    (directive) => directive.replacement?.kind !== 'cindy-host',
  );
  return overrides.length === policy.overrides.length ? policy : { overrides };
}

export function requiresCodexCapabilitySkillDiscovery(
  policy: CapabilityRoutingPolicy | undefined,
): boolean {
  return policy?.overrides.some(isDisabledCodexSkillSourceDirective) ?? false;
}

export function buildCodexCapabilitySkillConfigOverrides(
  policy: CapabilityRoutingPolicy | undefined,
  skills: readonly CodexSkillState[],
): Record<string, unknown> {
  const targets: CodexSkillDisableTarget[] = [];
  for (const directive of policy?.overrides ?? []) {
    if (!isDisabledCodexSkillSourceDirective(directive)) continue;
    targets.push(codexSkillDisableTarget(directive));
  }
  if (targets.length === 0) return {};

  const routedSkillPaths = skills
    .filter((skill) =>
      targets.some((target) =>
        isSkillFromPluginDistribution(skill.path, target),
      ),
    )
    .map((skill) => skill.path);
  if (routedSkillPaths.length === 0) return {};

  const disabledPaths = new Set([
    ...skills.filter((skill) => !skill.enabled).map((skill) => skill.path),
    ...routedSkillPaths,
  ]);
  return {
    'skills.config': [...disabledPaths]
      .sort()
      .map((skillPath) => ({ path: skillPath, enabled: false })),
  };
}

export function buildCodexCapabilityConfigOverrides(
  policy: CapabilityRoutingPolicy | undefined,
  opts: CodexCapabilityRoutingOptions = {},
): Record<string, unknown> {
  const config: Record<string, unknown> = Object.create(null);
  if (!policy) return config;

  for (const directive of policy.overrides) {
    if (!isCodexHarnessPluginDirective(directive)) continue;
    if (
      opts.isolatedPluginOverlays === false &&
      directive.invocation === 'explicit-only'
    ) {
      const pluginId =
        directive.source.surface === 'plugin'
          ? directive.source.id
          : directive.source.containerId;
      if (!pluginId) {
        const requiredField =
          directive.source.surface === 'plugin'
            ? 'source.id'
            : 'source.containerId';
        throw new Error(
          `Cannot enforce explicit-only Codex capability ${directive.capabilityId} without an isolated plugin overlay: ${requiredField} is required for ${directive.source.surface} source ${directive.source.id}`,
        );
      }
      config[`plugins.${quoteTomlKeySegment(pluginId)}.enabled`] = false;
      continue;
    }
    if (
      directive.source.surface === 'plugin' &&
      directive.invocation === 'disabled'
    ) {
      config[`plugins.${quoteTomlKeySegment(directive.source.id)}.enabled`] =
        false;
      continue;
    }
    if (
      directive.source.surface === 'mcp' &&
      directive.invocation === 'disabled'
    ) {
      config[
        `mcp_servers.${renderThreadConfigKeySegment(directive.source.id)}.enabled`
      ] = false;
      continue;
    }
    if (
      directive.source.surface === 'mcp' &&
      directive.invocation === 'explicit-only' &&
      directive.source.containerId
    ) {
      const artifactId = directive.source.artifactId;
      if (artifactId && artifactId !== directive.source.id) {
        config[
          `plugins.${quoteTomlKeySegment(directive.source.containerId)}.mcp_servers.${renderThreadConfigKeySegment(artifactId)}.enabled`
        ] = false;
      }
      config[
        `plugins.${quoteTomlKeySegment(directive.source.containerId)}.mcp_servers.${renderThreadConfigKeySegment(directive.source.id)}.default_tools_approval_mode`
      ] = 'prompt';
    }
  }
  return config;
}

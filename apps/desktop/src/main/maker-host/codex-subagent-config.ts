import type { SubagentModelSettings } from '../../shared/subagentModelSettings.js';

export interface CodexSubagentRouteSnapshot {
  providerId: string;
  catalogModel: string;
  reasoningEffort?:
    'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent' | null;
}

export interface CodexSmartSubagentConfig {
  catalogPath: string;
  modelCatalog: {
    models: Array<Record<string, unknown> & { slug: string }>;
  };
  routes: CodexSubagentRouteSnapshot[];
  routingSignature: string;
}

function tomlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function smartRoutingHint(routes: readonly CodexSubagentRouteSnapshot[]): string {
  const models = routes.map((route) => route.catalogModel).join(', ');
  return (
    'Delegate independent exploration when it saves time. Choose the least expensive capable ' +
    'Subagent model and report conclusions back to the parent; keep implementation and final ' +
    `verification in the parent. Additional available models: ${models}.`
  );
}

export function codexHostUsesSmartSubagentRouting(
  settings: SubagentModelSettings,
  ctx: {
    hostPurpose?: 'control-plane' | 'review' | 'custom-context';
    deviceHostedGuestProviderId?: string;
  },
): boolean {
  return settings.codexSmartSubagentRouting === true
    && ctx.hostPurpose !== 'control-plane'
    && ctx.hostPurpose !== 'review'
    && !ctx.deviceHostedGuestProviderId;
}

export function buildCodexSubagentSpawnArgs(
  settings: SubagentModelSettings,
  smartConfig?: CodexSmartSubagentConfig,
): string[] {
  if (!settings.codexSmartSubagentRouting || !smartConfig || smartConfig.routes.length === 0) {
    return [];
  }
  return [
    '-c',
    `model_catalog_json=${tomlString(smartConfig.catalogPath)}`,
    '-c',
    'features.multi_agent_v2.expose_spawn_agent_model_overrides=true',
    '-c',
    `features.multi_agent_v2.multi_agent_mode_hint_text=${tomlString(smartRoutingHint(smartConfig.routes))}`,
  ];
}

export function resolveCodexSubagentRoutingProfile(
  settings: SubagentModelSettings,
  smartConfig?: CodexSmartSubagentConfig,
): 'default' | 'smart' {
  return settings.codexSmartSubagentRouting && smartConfig && smartConfig.routes.length > 0
    ? 'smart'
    : 'default';
}

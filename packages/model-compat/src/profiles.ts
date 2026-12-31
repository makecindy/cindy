import { isXaiSchemaTarget } from './upstream/adapters/xai-tool-schema';
import { modelRecordValue } from './upstream/reasoning-effort';
import profiles from './upstream-profiles.json';
import { isPlainObject } from './object';

import type { CompatibilityHarness, CompatibilityProtocol } from './protocol';
export type { CompatibilityHarness, CompatibilityProtocol } from './protocol';
export interface CompatibilityRoute {
  harness: CompatibilityHarness;
  protocol: CompatibilityProtocol;
  upstreamBase: string;
  model: string;
  authMode?: 'oauth' | 'api-key';
}
export type ProviderCompatibilityProfile = Record<string, unknown> & { id: string; baseUrl: string; adapter: string };

function servesEndpoint(base: string, actual: string): boolean {
  try {
    const expected = new URL(base);
    const target = new URL(actual);
    const prefix = expected.pathname.replace(/\/+$/, '');
    return expected.origin === target.origin && (target.pathname === prefix || target.pathname.startsWith(prefix + '/'));
  } catch { return false; }
}

function policySignature(profile: ProviderCompatibilityProfile): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  };
  const policy = Object.fromEntries(Object.entries(profile).filter(([key]) => key !== 'id' && key !== 'authKind'));
  return JSON.stringify(canonical(policy));
}

const BAILIAN_DEEPSEEK_V41_FLASH =
  /^deepseek-v4\.1-flash(?:-(?:(?:20\d{2})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:20\d{2}|2[4-9])?(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])))?$/i;

const BAILIAN_DEEPSEEK_V41_EFFORT_MAP = {
  low: 'low',
  medium: 'high',
  high: 'high',
  xhigh: 'high',
  max: 'max',
};

export function resolveProviderCompatibilityProfile(route: CompatibilityRoute): ProviderCompatibilityProfile | null {
  const mimoModels = ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'];
  const mimoBase = route.protocol === 'openai-chat' && mimoModels.includes(route.model)
    ? ['api', 'token-plan-cn', 'token-plan-ams', 'token-plan-sgp']
      .map(host => `https://${host}.xiaomimimo.com/v1`)
      .find(base => servesEndpoint(base, route.upstreamBase)) : undefined;
  if (mimoBase) return {
    id: 'cindy-mimo-v2.6-chat', baseUrl: mimoBase, adapter: 'openai-chat',
    thinkingToggleModels: mimoModels,
    modelReasoningEffortMap: Object.fromEntries(mimoModels.map(model => [model, {
      none: 'disabled', off: 'disabled', minimal: 'enabled', low: 'enabled',
      medium: 'enabled', high: 'enabled', xhigh: 'enabled', max: 'enabled',
    }])),
  };
  const bailianBase = route.protocol === 'openai-chat' && BAILIAN_DEEPSEEK_V41_FLASH.test(route.model)
    ? ['cn-beijing', 'ap-southeast-1']
      .map(region => `https://token-plan.${region}.maas.aliyuncs.com/compatible-mode/v1`)
      .find(base => servesEndpoint(base, route.upstreamBase)) : undefined;
  if (bailianBase) {
    const profile = (profiles as ProviderCompatibilityProfile[]).find(candidate => candidate.baseUrl === bailianBase);
    const effortMap = profileModelValue(profile?.modelReasoningEffortMap, route.model.toLowerCase());
    return {
      id: bailianBase.includes('ap-southeast-1')
        ? 'cindy-alibaba-token-plan-intl-deepseek-v4.1-flash'
        : 'cindy-alibaba-token-plan-deepseek-v4.1-flash',
      baseUrl: bailianBase,
      adapter: 'openai-chat',
      modelReasoningEffortMap: { [route.model]: effortMap ?? BAILIAN_DEEPSEEK_V41_EFFORT_MAP },
      preserveReasoningContentModels: [route.model],
    };
  }
  if (isXaiSchemaTarget({ baseUrl: route.upstreamBase })) {
    return (profiles as ProviderCompatibilityProfile[]).find(profile => profile.id === 'xai') ?? null;
  }
  const matches = (profiles as ProviderCompatibilityProfile[]).filter(profile =>
    servesEndpoint(profile.baseUrl, route.upstreamBase) ||
    (profile.id === 'opencode-go' && servesEndpoint('https://opencode.ai/inference/go/openai/v1', route.upstreamBase)),
  );
  matches.sort((a, b) => b.baseUrl.length - a.baseUrl.length);
  if (!matches.length) return null;
  let candidates = matches.filter(profile => profile.baseUrl === matches[0]!.baseUrl);
  const authKind = route.authMode === 'api-key' ? 'key' : route.authMode;
  if (authKind) {
    const authenticated = candidates.filter(profile => profile.authKind === authKind);
    if (authenticated.length) candidates = authenticated;
  }
  const first = candidates[0]!;
  if (!candidates.every(profile => policySignature(profile) === policySignature(first))) return null;
  return first;
}

export function profileModelValue(value: unknown, model: string): unknown {
  if (!isPlainObject(value)) return undefined;
  return modelRecordValue(value, model);
}
export function profileModelListed(value: unknown, model: string): boolean {
  if (!Array.isArray(value)) return false;
  return value.includes(model) || (model.includes(':') && value.includes(model.slice(0, model.indexOf(':'))));
}

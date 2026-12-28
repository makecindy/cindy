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
  const modelscopeBase = route.protocol === 'openai-chat'
    && servesEndpoint('https://api-inference.modelscope.cn/v1', route.upstreamBase)
    ? 'https://api-inference.modelscope.cn/v1' : undefined;
  if (modelscopeBase) {
    const qwen38 = { none: 'none', minimal: 'low', low: 'low', medium: 'medium', high: 'medium', xhigh: 'xhigh', max: 'xhigh' };
    const qwen4 = { none: 'none', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'xhigh', max: 'xhigh' };
    const deepseek = { none: 'none', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' };
    return {
      id: 'cindy-modelscope-chat', baseUrl: modelscopeBase, adapter: 'openai-chat',
      modelReasoningEffortMap: {
        'Qwen/Qwen3.8-27B': qwen38,
        'Qwen/Qwen3.8-Flash-Next': qwen38,
        'Qwen/Qwen4-35B-A3B': qwen4,
        'deepseek-ai/DeepSeek-V4.1-Flash-1214': deepseek,
        'deepseek-ai/DeepSeek-V4.1-Flash-1017': deepseek,
      },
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
  return candidates.every(profile => policySignature(profile) === policySignature(first)) ? first : null;
}

export function profileModelValue(value: unknown, model: string): unknown {
  if (!isPlainObject(value)) return undefined;
  return modelRecordValue(value, model);
}
export function profileModelListed(value: unknown, model: string): boolean {
  if (!Array.isArray(value)) return false;
  return value.includes(model) || (model.includes(':') && value.includes(model.slice(0, model.indexOf(':'))));
}

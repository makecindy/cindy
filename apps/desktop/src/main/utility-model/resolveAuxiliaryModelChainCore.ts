import {
  AUTO_AUXILIARY_MODEL_CHAIN,
  auxiliaryRouteRefId,
  parseAuxiliaryModelRef,
  type ParsedAuxiliaryModelRef,
} from '../../shared/auxiliaryModelChain.js';
import { encodeCatalogModelPin } from '../../shared/catalogModelPin.js';
import {
  DEFAULT_UTILITY_MODEL_PROVIDER_KIND,
  getUtilityModelProfile,
  resolveUtilityModelProviderKindAlias,
  utilityTransportLabel,
} from '../../shared/utilityModelProfiles.js';
import type { AuxiliaryModelSettings } from '../../shared/auxiliaryModelSettings.js';

export type AuxiliaryModelChainSource = 'custom' | 'auto' | 'env';

export type EffectiveAuxiliaryModelChain = {
  source: AuxiliaryModelChainSource;
  refs: string[];
};

const routeSnapshots = new WeakMap<EffectiveAuxiliaryModelChain, string>();

export function auxiliaryChainIdentity(chain: EffectiveAuxiliaryModelChain): string {
  return routeSnapshots.get(chain) ?? JSON.stringify([chain.source, chain.refs]);
}

export interface AuxiliaryModelChainResolverPorts {
  readAuxiliaryModelSettings(): AuxiliaryModelSettings;
  expandRouteRef?(routeId: string): string[];
  expandRouteRefStable?(routeId: string): string[];
}

export function createAuxiliaryModelChainResolver(ports: AuxiliaryModelChainResolverPorts) {
const { readAuxiliaryModelSettings, expandRouteRef, expandRouteRefStable } = ports;

function expandCustomRefs(custom: readonly string[], expand = expandRouteRef): string[] {
  const refs: string[] = [];
  for (const ref of custom) {
    const routeId = auxiliaryRouteRefId(ref);
    for (const item of routeId ? (expand?.(routeId) ?? []) : [ref]) {
      if (!refs.includes(item)) refs.push(item);
    }
  }
  return refs;
}

function firstNonBlank(...values: Array<string | undefined>): string | undefined {
  return values.find((value) => typeof value === 'string' && value.trim().length > 0)?.trim();
}

function resolveEnvHeadRef(providerRaw: string | undefined, modelRaw: string | undefined): string | null {
  const provider = resolveUtilityModelProviderKindAlias(providerRaw ?? '')
    ?? resolveUtilityModelProviderKindAlias('');
  if (!provider) return null;
  const profile = getUtilityModelProfile(provider);
  const model = modelRaw?.trim();
  if (!model || model === profile.model) return provider;
  const modelAlias = resolveUtilityModelProviderKindAlias(model);
  if (
    modelAlias
    && getUtilityModelProfile(modelAlias).transport === profile.transport
  ) {
    return modelAlias;
  }
  return encodeCatalogModelPin({
    providerId: profile.transport === 'codex-responses' ? 'openai' : 'xd',
    agentKind: 'codex',
    model,
  });
}

function readEnvUtilityChain(): string[] | null {
  const chainRaw = firstNonBlank(
    process.env.XDT_UTILITY_MODEL_PROVIDER_CHAIN,
    process.env.XDT_VOICE_INPUT_REFINER_PROVIDER_CHAIN,
  );
  const headRaw = firstNonBlank(
    process.env.XDT_UTILITY_MODEL_PROVIDER,
    process.env.XDT_VOICE_INPUT_REFINER_PROVIDER,
  );
  const modelRaw = firstNonBlank(
    process.env.XDT_UTILITY_MODEL,
    process.env.XDT_VOICE_INPUT_REFINER_MODEL,
  );
  const entries: string[] = [];
  if (typeof chainRaw === 'string' && chainRaw.trim()) {
    for (const part of chainRaw.split(',')) {
      const resolved = resolveUtilityModelProviderKindAlias(part.trim());
      if (resolved && !entries.includes(resolved)) entries.push(resolved);
    }
  }
  const hasHeadOrModelOverride = Boolean(headRaw || modelRaw);
  if (hasHeadOrModelOverride) {
    const headRef = resolveEnvHeadRef(headRaw, modelRaw);
    if (headRef) {
      const headProvider = resolveUtilityModelProviderKindAlias(headRaw ?? '')
        ?? resolveUtilityModelProviderKindAlias('');
      const rest = entries.filter((entry) => entry !== headProvider && entry !== headRef);
      return [headRef, ...rest];
    }
  }
  if (entries.length > 0) {
    return [
      DEFAULT_UTILITY_MODEL_PROVIDER_KIND,
      ...entries.filter((entry) => entry !== DEFAULT_UTILITY_MODEL_PROVIDER_KIND),
    ];
  }
  return null;
}

function resolveEffectiveAuxiliaryModelChain(
  custom: readonly string[] = readAuxiliaryModelSettings().models,
  expand = expandRouteRef,
): EffectiveAuxiliaryModelChain {
  if (custom.length > 0) {
    const refs = expandCustomRefs(custom, expand);
    if (refs.length > 0) return { source: 'custom', refs };
  }
  const envChain = readEnvUtilityChain();
  if (envChain) {
    return { source: 'env', refs: envChain };
  }
  return { source: 'auto', refs: [...AUTO_AUXILIARY_MODEL_CHAIN] };
}

function getEffectiveAuxiliaryModelChain(custom: readonly string[] = readAuxiliaryModelSettings().models): EffectiveAuxiliaryModelChain {
  const chain = resolveEffectiveAuxiliaryModelChain(custom, expandRouteRef);
  if (chain.source === 'custom' && expandRouteRefStable && custom.some(ref => auxiliaryRouteRefId(ref))) {
    routeSnapshots.set(chain, customSnapshot(custom, expandRouteRefStable));
  }
  return chain;
}

function getEffectiveAuxiliaryModelChainSnapshot(): string {
  const custom = readAuxiliaryModelSettings().models;
  const expand = expandRouteRefStable ?? expandRouteRef;
  const chain = resolveEffectiveAuxiliaryModelChain(custom, expand);
  if (chain.source !== 'custom') {
    return JSON.stringify({ source: chain.source, refs: chain.refs });
  }
  return customSnapshot(custom, expand);
}

function customSnapshot(custom: readonly string[], expand: AuxiliaryModelChainResolverPorts['expandRouteRef']): string {
  const slots = custom.map((ref) => {
    const routeId = auxiliaryRouteRefId(ref);
    return routeId ? { ref, members: expand?.(routeId) ?? [] } : { ref };
  });
  return JSON.stringify({ source: 'custom', slots });
}

function getEffectiveAuxiliaryModelRefs(): string[] {
  return getEffectiveAuxiliaryModelChain().refs;
}

function formatAuxiliaryModelRefLabel(ref: string): string {
  const parsed = parseAuxiliaryModelRef(ref);
  if (!parsed) return ref;
  if (parsed.kind === 'profile') {
    const profile = getUtilityModelProfile(parsed.id);
    return `${profile.model} · ${utilityTransportLabel(profile.transport)}`;
  }
  if (parsed.route.providerId === 'xd') {
    return `${parsed.route.model} · Cindy AI`;
  }
  const agent = parsed.route.agentKind === 'claude-code'
    ? 'Claude'
    : parsed.route.agentKind === 'pi' ? 'Pi' : 'Codex';
  const provider = parsed.route.providerId === 'anthropic' || parsed.route.providerId === 'openai'
    ? agent
    : parsed.route.providerId;
  return `${parsed.route.model} · ${provider}`;
}

function parsedAuxiliaryModelRefs(refs: readonly string[]): ParsedAuxiliaryModelRef[] {
  const parsed: ParsedAuxiliaryModelRef[] = [];
  for (const ref of refs) {
    const item = parseAuxiliaryModelRef(ref);
    if (item && !(item.kind === 'catalog' && item.route.agentDeviceId)) parsed.push(item);
  }
  return parsed;
}

function getEffectiveAuxiliaryModelLabel(): string | null {
  const first = parsedAuxiliaryModelRefs(getEffectiveAuxiliaryModelChain().refs)[0];
  if (!first) return null;
  return formatAuxiliaryModelRefLabel(first.kind === 'profile' ? first.id : encodeCatalogModelPin(first.route));
}

return { getEffectiveAuxiliaryModelChain, getEffectiveAuxiliaryModelChainSnapshot, getEffectiveAuxiliaryModelRefs, getEffectiveAuxiliaryModelLabel, formatAuxiliaryModelRefLabel, parsedAuxiliaryModelRefs };
}

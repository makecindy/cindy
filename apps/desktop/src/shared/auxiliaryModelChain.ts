import {
  decodeCatalogModelPin,
  encodeCatalogModelPin,
  type CatalogModelPinRoute,
} from './catalogModelPin.js';
import {
  isUtilityModelProviderKind,
  type UtilityModelProviderKind,
} from './utilityModelProfiles.js';

export const AUXILIARY_MODEL_CHAIN_MAX = 3;

export const AUTO_AUXILIARY_MODEL_CHAIN = [
  encodeCatalogModelPin({
    providerId: 'xd',
    agentKind: 'codex',
    model: 'deepseek/deepseek-v4-flash',
  }),
  encodeCatalogModelPin({
    providerId: 'xd',
    agentKind: 'codex',
    model: 'tencent/hy4-flash',
  }),
  encodeCatalogModelPin({
    providerId: 'xd',
    agentKind: 'codex',
    model: 'qwen/qwen3.8-flash',
  }),
] as const;

export type AuxiliaryModelRefKind = 'profile' | 'catalog';

export type ParsedAuxiliaryModelRef =
  | { kind: 'profile'; id: UtilityModelProviderKind }
  | { kind: 'catalog'; route: CatalogModelPinRoute };

export function parseAuxiliaryModelRef(value: string): ParsedAuxiliaryModelRef | null {
  if (isUtilityModelProviderKind(value)) {
    return { kind: 'profile', id: value };
  }
  const route = decodeCatalogModelPin(value);
  return route ? { kind: 'catalog', route } : null;
}

export const AUXILIARY_ROUTE_REF_PREFIX = 'route:';

export function auxiliaryRouteRefId(value: string): string | null {
  if (!value.startsWith(AUXILIARY_ROUTE_REF_PREFIX)) return null;
  const id = value.slice(AUXILIARY_ROUTE_REF_PREFIX.length);
  return id.length > 0 && id.trim() === id ? id : null;
}

export function encodeAuxiliaryRouteRef(routeId: string): string {
  return `${AUXILIARY_ROUTE_REF_PREFIX}${routeId}`;
}

export function isAuxiliaryModelRef(value: string): boolean {
  return parseAuxiliaryModelRef(value) !== null || auxiliaryRouteRefId(value) !== null;
}

export const AUTO_AUXILIARY_MODEL_CHAIN_I18N_KEYS = [
  'cindyDeepseekV4Flash',
  'cindyHy4Flash',
  'cindyQwen38Flash',
] as const;

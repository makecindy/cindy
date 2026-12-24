import type { ProviderShareFavoriteSource } from '@cindy/device-link';

export type DeviceApiKeyStatus = 'present' | 'absent' | 'unknown';

export interface MobileModelPrice {
  inputUsdPerMtok: number;
  outputUsdPerMtok: number;
  costDiscount?: number;
}

export type MobileModelPricingMap = Record<string, MobileModelPrice>;

export const COMPANION_MODEL_GROUP_STRATEGIES = [
  'expiring',
  'order',
  'rotate',
  'cheapest',
  'drain',
  'headroom',
  'weighted',
] as const;

export type CompanionModelGroupStrategy = (typeof COMPANION_MODEL_GROUP_STRATEGIES)[number];

export interface CompanionModelGroupCandidateEffort {
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  agentDeviceId?: string;
  effort: string;
  mergedId?: string;
  mergedModel?: string;
}

export interface CompanionModelGroup {
  id: string;
  name: string;
  note?: string;
  sources: number;
  effort?: string;
  mixedEffort?: boolean;
  routeEffort?: string;
  candidateEfforts?: CompanionModelGroupCandidateEffort[];
  strategy?: CompanionModelGroupStrategy;
  fallback?: { harness: 'claude' | 'codex' | 'pi'; model: string; providerId: string; agentDeviceId?: string };
}

export const PLUGIN_ENGINE_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type PluginEngineEffort = (typeof PLUGIN_ENGINE_EFFORTS)[number];

export interface MobilePluginEngineModel {
  id: string;
  displayName: string;
  description?: string;
  efforts: PluginEngineEffort[];
  defaultEffort?: PluginEngineEffort;
}

export interface MobilePluginEngine {
  key: string;
  reportsUsage?: true;
  providerId: string;
  ghostId?: string;
  name: string;
  harnessBrand?: 'antigravity';
  description?: string;
  iconDataUrl?: string;
  availability: { state: 'available' | 'unavailable' | 'unknown'; message?: string };
  hidden?: true;
  defaultModelAllowed?: false;
  boundByok?: { pluginOwnLogin: boolean };
  remoteUse?: { supported: boolean; enabled: boolean; shareSupported?: boolean };
  deviceId?: string;
  deviceName?: string;
  favoriteSource?: ProviderShareFavoriteSource;
  accountProviderOf?: string;
  hostModelRouting?: {
    protocols: ('openai-responses' | 'openai-chat' | 'anthropic-messages' | 'google-generative-ai')[];
    providers?: string[];
  };
  hostModelRoutingDeclared?: true;
  standaloneProvider?: true;
  hasAccounts?: true;
  models: MobilePluginEngineModel[];
  permissionModes: { id: string; displayName: string }[];
  defaultPermissionMode: string;
}

export interface ControlledPluginEngineLocation {
  agentDeviceId: string;
  name: string;
  favoriteSource?: ProviderShareFavoriteSource;
}

export interface HostSourceRouteMember {
  providerId: string;
  agentDeviceId?: string;
  accountId?: string;
  off?: boolean;
  sameModelsOnly?: boolean;
}

export interface HostSourceRoute {
  id: string;
  name: string;
  customName?: boolean;
  hidden?: boolean;
  sources: HostSourceRouteMember[];
}

export const MAX_EXPANDED_ROUTE_CANDIDATES = 512;

export interface HostExpandedCandidate {
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  off?: boolean;
}

export interface HostUserRouteCandidate {
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  providerId: string;
  model: string;
  agentDeviceId?: string;
  accountId?: string;
  off?: boolean;
  mergedRouteId?: string;
  mergedModel?: string;
}

export interface HostUserRoute {
  id: string;
  name: string;
  candidates: HostUserRouteCandidate[];
}

export interface HostExpandedRoute {
  id: string;
  name: string;
  hidden?: boolean;
  shown?: boolean;
  parent: { id: string; name: string; model?: string };
  candidates: HostExpandedCandidate[];
}

export interface HostModelGroupsPayload {
  groups: CompanionModelGroup[];
  sourceRoutes: HostSourceRoute[];
  expandedRoutes: HostExpandedRoute[];
  userRoutes?: HostUserRoute[];
}

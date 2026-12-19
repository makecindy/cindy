import type { AgentKind, CustomProviderConfig, DeploymentProvider, DiscoveredModel, ProviderPreset, ProviderRuntimeModelConfig, ProviderVideoApi, ProviderWireProtocol } from '@cindy/model-providers';
import type { ProviderErrorCode } from './providerErrors.js';

export interface DetectionCatalog {
  ok: boolean;
  models?: DiscoveredModel[];
  code?: ProviderErrorCode;
  status?: number;
}
export interface DeploymentDetectionResult {
  candidates: DeploymentProvider[];
  reason: 'matched' | 'conflict' | 'insufficient_evidence' | 'budget_exhausted';
  catalog?: DetectionCatalog;
}
export interface DetectedProviderDraftRuntime {
  baseUrl: string;
  requestPath: string;
  apiKey: string;
  wireProtocol: ProviderWireProtocol;
  models: ProviderRuntimeModelConfig[];
  modelRouteBaseUrl?: string;
  headers: { name: string; value: string }[];
  modelsUrl: string;
  piCatalogProviderId?: string;
  catalogPresetId?: string;
  supportsImageGeneration: boolean;
  imageApi?: 'openai-images';
  videoApi?: ProviderVideoApi;
  headersState?: 'configured' | 'unknown';
}
export interface DetectedProviderDraft {
  preset: ProviderPreset;
  agent: AgentKind;
  config: CustomProviderConfig;
  apiKey: string;
  keys?: Partial<Record<AgentKind, string>>;
  partialRuntimes?: Partial<Record<AgentKind, DetectedProviderDraftRuntime>>;
  piProtocolChosen?: boolean;
  verifiedPiModels?: string[];
  catalog?: DetectionCatalog;
}

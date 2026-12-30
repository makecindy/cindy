import { parseCopilotAccountUrl } from './copilotAccountUrl.js';
import { isOpenRouterApiBaseUrl } from './modelDiscovery.js';
import { previousModelGenerations } from './modelGeneration.js';
import type { CatalogModelIdentity } from './registryModelIdentity.js';
import { sourceProviderForPreset } from './providerPresetIdentity.js';
import { providerEndpointBindings } from './providerEndpointTemplate.js';
import { declaredModelInterface } from './providerInterfaceRoutes.js';
import registryData from "../catalog/model-registry.json" with { type: "json" };
import generated from "../catalog/provider-models.json" with { type: "json" };
import { pickModelMetadata, type ModelMetadata } from "./modelMetadataLayers.js";
import type { ModelCost, PiModelApi, ProviderWireProtocol } from "./types.js";

export interface ProviderModelRecord extends ModelMetadata {
  inheritedFrom?: string;
  id: string;
  name: string;
  upstream: string;
  contextWindow?: number;
  maxOutput?: number;
  modalities?: { input: string[]; output: string[] };
  supportsImageInput?: boolean;
  supportsFastMode?: boolean;
  reasoning?: boolean;
  thinkingToggle?: boolean;
  efforts?: NonNullable<ModelMetadata["efforts"]>;
  defaultEffort?: ModelMetadata["defaultEffort"];
  cost?: ModelCost;
  execution: {
    pi: {
      api: string;
      headers?: Record<string, string>;
      thinkingLevelMap?: Record<string, string | null>;
      compat?: Record<string, unknown>;
      samplingParams?: Record<string, unknown>;
    };
  };
}

type ProviderModelCatalogShape = {
  schemaVersion: number;
  generatedAt: string;
  providers: Record<string, ProviderModelRecord[]>;
};

interface CatalogState {
  catalog: ProviderModelCatalogShape;
  byEndpointAndId: Map<string, ProviderModelRecord[]>;
  apisByEndpoint: Map<string, Set<string>>;
  generationRows: ProviderModelRecord[];
  manufacturerGenerationRows: ProviderModelRecord[];
}

const normalize = (url: string) => {
  const trimmed = url.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end--;
  return trimmed.slice(0, end);
};

let catalogState: CatalogState | null = null;

function getCatalogState(): CatalogState {
  if (catalogState) return catalogState;
  const sourceCatalog = generated as unknown as ProviderModelCatalogShape;
  const catalog: ProviderModelCatalogShape = {
    schemaVersion: sourceCatalog.schemaVersion,
    generatedAt: sourceCatalog.generatedAt,
    providers: { ...sourceCatalog.providers },
  };

  for (const provider of new Set(registryData.interfaceProfiles.map(profile => profile.providerId))) {
    const rows = catalog.providers[provider];
    if (!rows) continue;
    catalog.providers[provider] = rows.map(row => {
      const declaration = declaredModelInterface(provider, row.id);
      if (!declaration || new URL(declaration.baseUrl).origin !== new URL(row.upstream).origin) return row;
      return { ...row, upstream: declaration.baseUrl, execution: { ...row.execution, pi: { ...row.execution.pi, api: declaration.api } } };
    });
  }

  const byEndpointAndId = new Map<string, ProviderModelRecord[]>();
  const apisByEndpoint = new Map<string, Set<string>>();
  for (const rows of Object.values(catalog.providers)) {
    for (const row of rows) {
      const endpoint = normalize(row.upstream);
      const apis = apisByEndpoint.get(endpoint) ?? new Set<string>();
      apis.add(row.execution.pi.api);
      apisByEndpoint.set(endpoint, apis);
      const key = `${endpoint}\n${row.id}`;
      const existing = byEndpointAndId.get(key) ?? [];
      if (!existing.some(candidate => JSON.stringify(candidate) === JSON.stringify(row))) {
        byEndpointAndId.set(key, [...existing, row]);
      }
    }
  }

  const generationRows = Object.values(catalog.providers).flat();
  const manufacturerGenerationRows = ['openai', 'anthropic', 'google', 'xai', 'deepseek', 'qwen']
    .flatMap(provider => catalog.providers[provider] ?? []);

  catalogState = {
    catalog,
    byEndpointAndId,
    apisByEndpoint,
    generationRows,
    manufacturerGenerationRows,
  };
  return catalogState;
}

export const PROVIDER_MODEL_CATALOG: ProviderModelCatalogShape = new Proxy(
  {} as ProviderModelCatalogShape,
  {
    get(_target, prop, receiver) {
      return Reflect.get(getCatalogState().catalog, prop, receiver);
    },
    has(_target, prop) {
      return Reflect.has(getCatalogState().catalog, prop);
    },
    ownKeys() {
      return Reflect.ownKeys(getCatalogState().catalog);
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(getCatalogState().catalog, prop);
    },
  },
);

function copilotCatalogEndpoint(endpoint: string): string {
  const url = parseCopilotAccountUrl(endpoint);
  return url && !url.search && !url.hash && /^\/(?:v1)?$/.test(url.pathname)
    ? 'https://api.individual.githubcopilot.com' : endpoint;
}

export function providerModelRecord(
  modelId: string,
  upstream: string,
  protocol?: ProviderWireProtocol | PiModelApi,
  allowMixedProtocol = false,
): ProviderModelRecord | undefined {
  const api = protocol === "openai-chat" ? "openai-completions" : protocol;
  const { apisByEndpoint, byEndpointAndId } = getCatalogState();
  const endpoint = normalize(upstream);
  const catalogEndpoint = copilotCatalogEndpoint(endpoint);
  const mixed = allowMixedProtocol && (apisByEndpoint.get(catalogEndpoint)?.size ?? 0) > 1;
  const matches = byEndpointAndId
    .get(`${catalogEndpoint}\n${modelId}`)
    ?.filter((row) => mixed || api === undefined || row.execution.pi.api === api);
  if (matches?.length !== 1) return undefined;
  return endpoint === catalogEndpoint ? matches[0] : { ...matches[0], upstream };
}

export function providerModelGenerationRecord(
  modelId: string,
  upstream: string,
  protocol?: ProviderWireProtocol | PiModelApi,
  presetId?: string,
  identity?: CatalogModelIdentity,
): ProviderModelRecord | undefined {
  const api = protocol === 'openai-chat' ? 'openai-completions' : protocol;
  if (!api) return undefined;
  const { catalog, generationRows, manufacturerGenerationRows } = getCatalogState();
  const endpointRows = generationRows
    .filter(row => normalize(row.upstream) === normalize(upstream) && row.execution.pi.api === api);
  const manufacturerRows = manufacturerGenerationRows
    .filter(row => row.execution.pi.api === api);
  const presetRows = presetId ? (catalog.providers[sourceProviderForPreset(presetId)] ?? [])
    .filter(row => row.execution.pi.api === api) : [];
  const candidates = [...manufacturerRows, ...presetRows, ...endpointRows];
  const previous = candidates.filter(row => row.id === modelId).at(-1)
    ?? previousModelGenerations(modelId, candidates, row => row.id, identity).at(-1);
  if (!previous) return undefined;
  const { cost: _cost, execution, ...metadata } = previous;
  const { headers: _headers, ...parameters } = execution.pi;
  return { ...metadata, id: modelId, name: modelId, upstream, inheritedFrom: previous.id,
    execution: { pi: piParametersForEndpoint(parameters, previous.upstream, upstream) } };
}

function piParametersForEndpoint(
  parameters: ProviderModelRecord['execution']['pi'],
  declaredUpstream: string,
  upstream: string,
): ProviderModelRecord['execution']['pi'] {
  const inherited = structuredClone(parameters);
  let endpoint = normalize(upstream);
  try { endpoint = normalize(new URL(endpoint).href); } catch { }
  if (parameters.api === 'anthropic-messages' && inherited.compat?.supportsMidConvoEffort === true &&
      providerEndpointBindings(normalize(declaredUpstream), endpoint) === null) {
    delete inherited.compat.supportsMidConvoEffort;
  }
  const format = inherited.compat?.thinkingFormat;
  if (typeof format === 'string' && format !== 'openai' && !sameUpstreamTemplate(declaredUpstream, endpoint)) {
    const { thinkingFormat: _thinkingFormat, ...compat } = inherited.compat ?? {};
    return { ...inherited, ...(Object.keys(compat).length > 0 ? { compat } : { compat: undefined }) };
  }
  return inherited;
}

function sameUpstreamTemplate(template: string, endpoint: string): boolean {
  if (template.includes('{')) {
    if (template.includes('{endpoint}')) return false;
    return providerEndpointBindings(template, endpoint) !== null;
  }
  const source = normalize(template);
  const target = normalize(endpoint);
  if (source === target) return true;
  const withVersion = `${source}/v1`;
  return target === withVersion || target.startsWith(`${withVersion}/`);
}

export function providerPresetModelRecord(presetId: string | undefined, modelId: string, api?: PiModelApi, upstream?: string): ProviderModelRecord | undefined {
  if (!presetId) return undefined;
  const provider = sourceProviderForPreset(presetId);
  const matches = PROVIDER_MODEL_CATALOG.providers[provider]?.filter(row => row.id === modelId && (!api || row.execution.pi.api === api));
  const row = matches?.length === 1 ? matches[0] : undefined;
  return row && upstream !== undefined
    ? { ...row, execution: { pi: piParametersForEndpoint(row.execution.pi, row.upstream, upstream) } }
    : row;
}

export function providerModelAdapterId(
  row: ProviderModelRecord,
  presetId?: string,
  identity?: CatalogModelIdentity,
): string | undefined {
  const presetProvider = presetId ? sourceProviderForPreset(presetId) : undefined;
  const catalogEndpoint = copilotCatalogEndpoint(normalize(row.upstream));
  const matches = Object.entries(PROVIDER_MODEL_CATALOG.providers).filter(([provider, rows]) => {
    const connectionRows = rows.filter(candidate => candidate.execution.pi.api === row.execution.pi.api &&
      (normalize(candidate.upstream) === catalogEndpoint ||
        (candidate.upstream.includes('{') && providerEndpointBindings(candidate.upstream, row.upstream) !== null) ||
        (row.inheritedFrom !== undefined && provider === presetProvider)));
    return connectionRows.some(candidate => candidate.id === row.id) ||
      (row.inheritedFrom !== undefined && previousModelGenerations(row.id, connectionRows, candidate => candidate.id, identity).length > 0);
  });
  return matches.length === 1 ? matches[0][0] : undefined;
}

export function providerModelMetadata(row: ProviderModelRecord): ModelMetadata {
  const off = row.execution.pi.thinkingLevelMap?.off;
  return {
    ...pickModelMetadata(row),
    name: row.name,
    contextWindow: row.contextWindow,
    ...(row.maxOutput ? { maxOutputTokens: row.maxOutput } : {}),
    modalities: row.modalities,
    supportsImageInput: row.supportsImageInput,
    ...(row.supportsFastMode !== undefined ? { supportsFastMode: row.supportsFastMode } : {}),
    efforts: row.efforts,
    defaultEffort: row.defaultEffort,
    ...(off === null
      ? { reasoningRequired: true }
      : typeof off === 'string' && row.reasoningRequired === undefined
        ? { reasoningRequired: false }
        : {}),
  };
}

export function providerCatalogForPi() {
  return {
    generatedAt: PROVIDER_MODEL_CATALOG.generatedAt,
    providers: Object.fromEntries(
      Object.entries(PROVIDER_MODEL_CATALOG.providers).map(
        ([provider, rows]) => [
          provider,
          rows.map((row) => ({
            id: row.id,
            name: row.name,
            provider,
            baseUrl: row.upstream,
            contextWindow: row.contextWindow,
            maxTokens: row.maxOutput,
            input: row.modalities?.input,
            reasoning: row.reasoning,
            ...(row.cost ? { cost: row.cost } : {}),
            ...row.execution.pi,
          })),
        ],
      ),
    ),
  };
}

export function isRetiredPresetCandidate(row: ProviderModelRecord): boolean {
  const upstream = normalize(row.upstream);
  if (upstream === 'https://integrate.api.nvidia.com/v1') {
    return row.id === 'deepseek-ai/deepseek-v4.1-flash';
  }
  return upstream === 'https://api.xiaomimimo.com/v1'
    && (row.id === 'mimo-v2.5' || row.id === 'mimo-v2.5-pro');
}

export function isExcludedPresetCandidate(row: ProviderModelRecord): boolean {
  return isRetiredPresetCandidate(row)
    || (isOpenRouterApiBaseUrl(normalize(row.upstream)) && /:batch$/i.test(row.id));
}

export function providerModelsForRoute(
  upstream: string,
  protocol?: ProviderWireProtocol | PiModelApi,
): ProviderModelRecord[] {
  const { generationRows } = getCatalogState();
  const catalogEndpoint = copilotCatalogEndpoint(normalize(upstream));
  const ids = new Set(generationRows
    .filter(row => normalize(row.upstream) === catalogEndpoint && !isExcludedPresetCandidate(row))
    .map(row => row.id));
  const models: ProviderModelRecord[] = [];
  for (const id of ids) {
    const record = providerModelRecord(id, upstream, protocol);
    if (record) models.push(record);
  }
  return models;
}

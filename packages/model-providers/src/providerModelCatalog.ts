import { parseCopilotAccountUrl } from './copilotAccountUrl.js';
import { previousModelGenerations } from './modelGeneration.js';
import { sourceProviderForPreset } from './providerPresetIdentity.js';
import { providerEndpointBindings } from './providerEndpointTemplate.js';
import { declaredModelInterface } from './providerInterfaceRoutes.js';
import registryData from "../catalog/model-registry.json" with { type: "json" };
import generated from "../catalog/provider-models.json" with { type: "json" };
import { pickModelMetadata, type ModelMetadata } from "./modelMetadataLayers.js";
import type { ModelCost, PiModelApi, ProviderWireProtocol } from "./types.js";

export interface ProviderModelRecord extends ModelMetadata {
  /** Internal fallback provenance, not an upstream capability declaration. */
  inheritedFrom?: string;
  id: string;
  name: string;
  upstream: string;
  contextWindow?: number;
  maxOutput?: number;
  modalities?: { input: string[]; output: string[] };
  supportsImageInput?: boolean;
  /** Connection-scoped declaration; absent does not authorize a Fast request. */
  supportsFastMode?: boolean;
  reasoning?: boolean;
  /** UI on/off capability; native Pi reasoning levels stay in execution.pi. */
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

  // Official per-model contracts override the pinned Pi serializer choice, without
  // borrowing another supplier's metadata or adding unlisted models to an account.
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
      // Upstream may publish the exact same record in several subscription catalogs.
      // Duplicate evidence is not a conflict; differing records must stay ambiguous.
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

export const PROVIDER_MODEL_CATALOG: ProviderModelCatalogShape = /*#__PURE__*/ new Proxy(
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

// Account roots share model records, while each account keeps its own destination.
function copilotCatalogEndpoint(endpoint: string): string {
  const url = parseCopilotAccountUrl(endpoint);
  return url && !url.search && !url.hash && /^\/(?:v1)?$/.test(url.pathname)
    ? 'https://api.individual.githubcopilot.com' : endpoint;
}

/** Exact route identity, shared by every harness. */
export function providerModelRecord(
  modelId: string,
  upstream: string,
  protocol?: ProviderWireProtocol | PiModelApi,
  allowMixedProtocol = false,
): ProviderModelRecord | undefined {
  const api = protocol === "openai-chat" ? "openai-completions" : protocol;
  // A mixed catalog declares per-model APIs. A single-protocol endpoint does not
  // override a caller's explicitly selected transport.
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

/** A new generation reuses parameters, but keeps its own connection and identity. */
export function providerModelGenerationRecord(modelId: string, upstream: string, protocol?: ProviderWireProtocol | PiModelApi, presetId?: string): ProviderModelRecord | undefined {
  const api = protocol === 'openai-chat' ? 'openai-completions' : protocol;
  // Transport must already be selected; inheritance never changes a connection's API.
  if (!api) return undefined;
  const { catalog, generationRows, manufacturerGenerationRows } = getCatalogState();
  const endpointRows = generationRows
    .filter(row => normalize(row.upstream) === normalize(upstream) && row.execution.pi.api === api);
  // Manufacturer adapters are reusable across compatible relays. Never borrow another
  // relay's headers, endpoint, prices or adapter identity.
  const manufacturerRows = manufacturerGenerationRows
    .filter(row => row.execution.pi.api === api);
  const presetRows = presetId ? (catalog.providers[sourceProviderForPreset(presetId)] ?? [])
    .filter(row => row.execution.pi.api === api) : [];
  const candidates = [...manufacturerRows, ...presetRows, ...endpointRows];
  // A relay endpoint mismatch does not make a known model a new generation.
  // Reuse its own same-protocol adapter before considering older models.
  const previous = candidates.filter(row => row.id === modelId).at(-1)
    ?? previousModelGenerations(modelId, candidates, row => row.id).at(-1);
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
  try { endpoint = normalize(new URL(endpoint).href); } catch { /* Invalid endpoints cannot match a catalog route. */ }
  // A saved preset ID survives URL edits; it is not a declaration that the new
  // channel understands message-scoped effort. Match the actual endpoint or a
  // declared account template. SDK path aliases are resolved by the caller.
  if (parameters.api === 'anthropic-messages' && inherited.compat?.supportsMidConvoEffort === true &&
      providerEndpointBindings(normalize(declaredUpstream), endpoint) === null) {
    delete inherited.compat.supportsMidConvoEffort;
  }
  // A vendor thinking dialect is a promise about one endpoint. Pi sends DeepSeek's
  // top-level `thinking` object only when `thinkingFormat` is explicit; keeping the
  // dialect on an unrelated host would make a strict OpenAI-compatible gateway receive
  // a payload it never agreed to. Pinned catalog rows and declared account templates
  // keep it; self-hosted templates bind every URL and therefore count as unrelated.
  const format = inherited.compat?.thinkingFormat;
  if (typeof format === 'string' && format !== 'openai' && !sameUpstreamTemplate(declaredUpstream, endpoint)) {
    const { thinkingFormat: _thinkingFormat, ...compat } = inherited.compat ?? {};
    return { ...inherited, ...(Object.keys(compat).length > 0 ? { compat } : { compat: undefined }) };
  }
  return inherited;
}

/**
 * True when the caller is the host the dialect was published for. Catalog rows pin a
 * concrete path (`https://api.deepseek.com`), while a saved connection may append `/v1`.
 * Account-pinned templates (Cloudflare account/gateway, Azure resource, Vertex location)
 * still name one vendor host, so a successful binding counts; the self-hosted
 * `{endpoint}` template binds any URL and never counts.
 */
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

/** Account-specific endpoints may still explicitly reference a maintained connection template. */
export function providerPresetModelRecord(presetId: string | undefined, modelId: string, api?: PiModelApi, upstream?: string): ProviderModelRecord | undefined {
  if (!presetId) return undefined;
  const provider = sourceProviderForPreset(presetId);
  const matches = PROVIDER_MODEL_CATALOG.providers[provider]?.filter(row => row.id === modelId && (!api || row.execution.pi.api === api));
  const row = matches?.length === 1 ? matches[0] : undefined;
  return row && upstream !== undefined
    ? { ...row, execution: { pi: piParametersForEndpoint(row.execution.pi, row.upstream, upstream) } }
    : row;
}

/** Preserve the upstream adapter identity, independently of a user's connection UUID. */
export function providerModelAdapterId(row: ProviderModelRecord, presetId?: string): string | undefined {
  const presetProvider = presetId ? sourceProviderForPreset(presetId) : undefined;
  const catalogEndpoint = copilotCatalogEndpoint(normalize(row.upstream));
  const matches = Object.entries(PROVIDER_MODEL_CATALOG.providers).filter(([provider, rows]) => {
    const connectionRows = rows.filter(candidate => candidate.execution.pi.api === row.execution.pi.api &&
      (normalize(candidate.upstream) === catalogEndpoint ||
        (candidate.upstream.includes('{') && providerEndpointBindings(candidate.upstream, row.upstream) !== null) ||
        (row.inheritedFrom !== undefined && provider === presetProvider)));
    return connectionRows.some(candidate => candidate.id === row.id) ||
      // Only the matched connection/preset lends transport identity. Manufacturer
      // capability fallback on an unrelated relay must not lend its adapter.
      (row.inheritedFrom !== undefined && previousModelGenerations(row.id, connectionRows, candidate => candidate.id).length > 0);
  });
  // Duplicated subscription catalogs can share endpoints; never guess between distinct identities.
  return matches.length === 1 ? matches[0][0] : undefined;
}

export function providerModelMetadata(row: ProviderModelRecord): ModelMetadata {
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
    ...(row.execution.pi.thinkingLevelMap?.off === null
      ? { reasoningRequired: true }
      : {}),
  };
}

/** Adapter only: reconstruct Pi's wire names from the same standard catalog used by UI/Codex. */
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

/** Offline membership for an exact, supported endpoint; never infer a proxy's inventory. */
export function providerModelsForRoute(
  upstream: string,
  protocol?: ProviderWireProtocol | PiModelApi,
): ProviderModelRecord[] {
  const { generationRows } = getCatalogState();
  const catalogEndpoint = copilotCatalogEndpoint(normalize(upstream));
  const ids = new Set(generationRows
    .filter(row => normalize(row.upstream) === catalogEndpoint)
    .map(row => row.id));
  const models: ProviderModelRecord[] = [];
  for (const id of ids) {
    const record = providerModelRecord(id, upstream, protocol);
    if (record) models.push(record);
  }
  return models;
}

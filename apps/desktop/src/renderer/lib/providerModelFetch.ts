import {
  buildUserProvider,
  BUNDLED_CATALOG,
  findBaseModel,
  type ProviderPreset,
  isAgentSelectableModel,
  isOpenRouterChatImageModel,
  isLoopbackProviderUrl,
  resolvePiModelRoute,
  providerWireProtocolForApi,
  vertexPublisherModelsUrl,
  type AgentKind,
  type CatalogModel,
  type PiModelApi,
  type ProviderModelRouteConfig,
  type ProviderWireProtocol,
} from '@cindy/model-providers';

export type CustomProviderAuthMode = 'apiKey' | 'oauth' | 'none';

export function vertexCatalogUnavailable(
  route: { baseUrl: string; modelsUrl?: string | null; wireProtocol?: ProviderWireProtocol },
  authMode: CustomProviderAuthMode,
  code?: string,
): boolean {
  if (authMode !== 'apiKey' || route.wireProtocol !== 'google-generative-ai' ||
      (code !== 'AUTH_INVALID' && code !== 'AUTH_FORBIDDEN' && code !== 'ENDPOINT_NOT_FOUND')) return false;
  const catalog = vertexPublisherModelsUrl(route.baseUrl);
  const explicit = route.modelsUrl?.trim();
  return !!catalog && (!explicit || explicit.split(/[?#]/)[0].replace(/\/$/, '') === catalog);
}

export interface ProviderModelFetchSignatureFields {
  wireProtocol?: ProviderWireProtocol;
  baseUrl: string;
  requestPath: string;
  modelsUrl: string;
  apiKey: string;
  headers: ReadonlyArray<{ name: string; value: string }>;
}

export interface ProviderConnectionTestSignatureFields extends ProviderModelFetchSignatureFields {
  catalogPresetId?: string;
  wireProtocol: ProviderWireProtocol;
  models: ReadonlyArray<Pick<CatalogModel, 'id' | 'mode' | 'discoveredMetadata' | 'api' | 'piApi' | 'route'>>;
  catalogModels?: ReadonlyArray<Pick<CatalogModel, 'id' | 'mode' | 'userModelConfig' | 'supportsChatOutput'>>;
}

export function firstProviderChatModel<T extends Pick<CatalogModel, 'id' | 'mode' | 'discoveredMetadata' | 'supportsChatOutput' | 'route'>>(
  models: readonly T[],
  catalogModels: ProviderConnectionTestSignatureFields['catalogModels'] = [],
  baseUrl?: string,
): T | undefined {
  return models.find(model => {
    const id = model.id.trim();
    if (!id) return false;
    const catalog = catalogModels.find(current => current.id === id && current.userModelConfig?.mode === undefined);
    const mode = model.mode ?? model.discoveredMetadata?.mode ?? catalog?.mode
      ?? findBaseModel(BUNDLED_CATALOG.modelRegistry, id)?.defaults.mode;
    const supportsChatOutput = model.supportsChatOutput || (model.mode === undefined &&
      (model.discoveredMetadata?.mode === undefined ? catalog?.supportsChatOutput
        : isOpenRouterChatImageModel(model.route?.baseUrl ?? baseUrl, model.discoveredMetadata)));
    return isAgentSelectableModel({ id, mode, supportsChatOutput, group: 'custom' }, { userProvider: true });
  });
}

type ProviderProbeAgent = Extract<AgentKind, 'claude-code' | 'codex' | 'pi'>;

export interface ProviderConnectionProbeRoute {
  api?: PiModelApi;
  baseUrl: string;
  wireProtocol: ProviderWireProtocol;
  requestPath?: string;
}

export function resolveProviderConnectionProbeRoute(
  agent: ProviderProbeAgent,
  fields: Pick<
    ProviderConnectionTestSignatureFields,
    'baseUrl' | 'requestPath' | 'wireProtocol' | 'models' | 'catalogPresetId' | 'catalogModels'
  >,
  presets: readonly ProviderPreset[] = [],
): ProviderConnectionProbeRoute | null {
  const projectedModels = fields.catalogPresetId ? buildUserProvider({
    id: 'connection-probe', name: 'Connection', runtimes: { [agent]: {
      baseUrl: fields.baseUrl, wireProtocol: fields.wireProtocol,
      requestPath: fields.requestPath || undefined, catalogPresetId: fields.catalogPresetId,
      models: fields.models.map(model => ({ ...model, name: model.id })),
    } },
  }, { presets }).models[agent] : undefined;
  const firstModel = firstProviderChatModel(projectedModels ?? fields.models, fields.catalogModels, fields.baseUrl);
  const api = firstModel?.api ?? firstModel?.piApi;
  if (api && ['google-generative-ai', 'google-vertex', 'azure-openai-responses', 'bedrock-converse-stream', 'mistral-conversations'].includes(api)) {
    return { api, baseUrl: firstModel?.route?.baseUrl ?? fields.baseUrl,
      wireProtocol: providerWireProtocolForApi(api) ?? fields.wireProtocol };
  }
  if (agent === 'pi') {
    const wire = firstModel?.route?.wireProtocol ?? fields.wireProtocol;
    if (!api && wire === 'google-generative-ai') {
      return { api: 'google-generative-ai', baseUrl: firstModel?.route?.baseUrl ?? fields.baseUrl,
        wireProtocol: 'google-generative-ai' };
    }
    const route = resolvePiModelRoute(firstModel, {
      baseUrl: fields.baseUrl,
      wireProtocol: fields.wireProtocol,
    });
    return route ? { baseUrl: route.baseUrl.trim(), wireProtocol: route.wireProtocol } : null;
  }

  const modelRoute = firstModel?.route;
  const requestPath = (modelRoute?.requestPath ?? fields.requestPath).trim();
  return {
    baseUrl: (modelRoute?.baseUrl ?? fields.baseUrl).trim(),
    wireProtocol: modelRoute?.wireProtocol ?? fields.wireProtocol,
    ...(requestPath ? { requestPath } : {}),
  };
}

export function stripCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const normalized = name.toLowerCase();
      return normalized !== 'authorization' && normalized !== 'x-api-key';
    }),
  );
}

export function areProviderRequestUrlsAllowed(
  authMode: CustomProviderAuthMode,
  baseUrl: string,
  modelsUrl?: string,
): boolean {
  if (authMode !== 'none') return true;
  return (
    isLoopbackProviderUrl(baseUrl.trim()) &&
    (!modelsUrl?.trim() || isLoopbackProviderUrl(modelsUrl.trim()))
  );
}

export function providerModelFetchRequestSignature(
  fields: ProviderModelFetchSignatureFields,
  authMode: CustomProviderAuthMode,
): string {
  const headers: Record<string, string> = {};
  for (const header of fields.headers) {
    const name = header.name.trim();
    if (name) headers[name] = header.value.trim();
  }
  const effectiveHeaders = authMode === 'apiKey' ? headers : stripCredentialHeaders(headers);
  return JSON.stringify({
    authMode,
    baseUrl: fields.baseUrl.trim(),
    requestPath: fields.requestPath.trim(),
    wireProtocol: fields.wireProtocol,
    modelsUrl: fields.modelsUrl.trim(),
    apiKey: authMode === 'apiKey' ? fields.apiKey.trim() : null,
    headers: Object.entries(effectiveHeaders).sort(([a], [b]) => a.localeCompare(b)),
  });
}

export interface SavedProviderProbeBaseline {
  baseUrl: string;
  requestPath: string;
  modelsUrl: string;
  wireProtocol: string;
  authMode: CustomProviderAuthMode;
  apiKey: string;
  headers: ReadonlyArray<{ name: string; value: string }>;
  modelPiApi?: string;
  modelApi?: string;
  catalogPresetId?: string;
  modelRoute?: ProviderModelRouteConfig;
}

function normalizedModelRoute(route: ProviderModelRouteConfig | undefined): object | null {
  if (!route) return null;
  return {
    baseUrl: route.baseUrl.trim(),
    wireProtocol: route.wireProtocol,
    requestPath: route.requestPath?.trim() || null,
  };
}

function normalizeHeaderRows(
  rows: ReadonlyArray<{ name: string; value: string }>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const name = row.name.trim();
    if (name) out[name] = row.value.trim();
  }
  return out;
}

function headerRowsEqual(
  a: ReadonlyArray<{ name: string; value: string }>,
  b: ReadonlyArray<{ name: string; value: string }>,
): boolean {
  const na = normalizeHeaderRows(a);
  const nb = normalizeHeaderRows(b);
  const ka = Object.keys(na).sort();
  const kb = Object.keys(nb).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((key, i) => key === kb[i] && na[key] === nb[kb[i]]);
}

export function modelFetchCanReuseSavedCredentials(
  form: Pick<ProviderModelFetchSignatureFields, 'baseUrl' | 'modelsUrl'> &
    Partial<Pick<ProviderModelFetchSignatureFields, 'requestPath'>>,
  baseline: Pick<SavedProviderProbeBaseline, 'baseUrl' | 'modelsUrl' | 'authMode'>,
  authMode: CustomProviderAuthMode,
): boolean {
  return (
    authMode === baseline.authMode &&
    form.baseUrl.trim() === baseline.baseUrl.trim() &&
    form.modelsUrl.trim() === baseline.modelsUrl.trim()
  );
}

export function restoreHydratedApiKey<
  T extends Pick<ProviderModelFetchSignatureFields, 'baseUrl' | 'modelsUrl' | 'apiKey'>,
>(
  form: T,
  baseline: Pick<SavedProviderProbeBaseline, 'baseUrl' | 'modelsUrl' | 'authMode' | 'apiKey'>,
  authMode: CustomProviderAuthMode,
  keyEditRevision: number,
): T {
  if (
    authMode !== 'apiKey' ||
    keyEditRevision !== 0 ||
    form.apiKey.trim() ||
    !baseline.apiKey.trim() ||
    !modelFetchCanReuseSavedCredentials(form, baseline, authMode)
  ) {
    return form;
  }
  return { ...form, apiKey: baseline.apiKey };
}

export function canSendHydratedApiKey(
  form: Pick<ProviderModelFetchSignatureFields, 'baseUrl' | 'modelsUrl'> &
    Partial<Pick<ProviderModelFetchSignatureFields, 'requestPath'>>,
  baseline: Pick<SavedProviderProbeBaseline, 'baseUrl' | 'modelsUrl' | 'authMode'> &
    Partial<Pick<SavedProviderProbeBaseline, 'requestPath'>>,
  authMode: CustomProviderAuthMode,
  keyEditRevision: number,
): boolean {
  if (keyEditRevision > 0) return true;
  return (
    authMode === baseline.authMode &&
    form.baseUrl.trim() === baseline.baseUrl.trim() &&
    form.modelsUrl.trim() === baseline.modelsUrl.trim()
  );
}

export function connectionTestCanUseSaved(
  form: ProviderConnectionTestSignatureFields,
  baseline: SavedProviderProbeBaseline,
  authMode: CustomProviderAuthMode,
): boolean {
  if (authMode !== baseline.authMode) return false;
  if (form.baseUrl.trim() !== baseline.baseUrl.trim()) return false;
  if (form.requestPath.trim() !== baseline.requestPath.trim()) return false;
  if (form.wireProtocol !== baseline.wireProtocol) return false;
  if ((form.catalogPresetId ?? null) !== (baseline.catalogPresetId ?? null)) return false;
  const firstModel = firstProviderChatModel(form.models, form.catalogModels, form.baseUrl);
  if ((firstModel?.piApi ?? null) !== (baseline.modelPiApi ?? null)) return false;
  if ((firstModel?.api ?? null) !== (baseline.modelApi ?? null)) return false;
  if (
    JSON.stringify(normalizedModelRoute(firstModel?.route)) !==
    JSON.stringify(normalizedModelRoute(baseline.modelRoute))
  )
    return false;
  if (authMode === 'apiKey' && form.apiKey.trim() !== baseline.apiKey.trim()) return false;
  return headerRowsEqual(form.headers, baseline.headers);
}

export function providerConnectionTestRequestSignature(
  fields: ProviderConnectionTestSignatureFields,
  authMode: CustomProviderAuthMode,
): string {
  const firstModel = firstProviderChatModel(fields.models, fields.catalogModels, fields.baseUrl);
  return JSON.stringify({
    request: providerModelFetchRequestSignature(fields, authMode),
    wireProtocol: fields.wireProtocol,
    modelId: firstModel?.id.trim() ?? null,
    modelPiApi: firstModel?.piApi ?? null,
    modelApi: firstModel?.api ?? null,
    catalogPresetId: fields.catalogPresetId ?? null,
    modelRoute: normalizedModelRoute(firstModel?.route),
  });
}

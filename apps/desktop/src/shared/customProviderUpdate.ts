import { defaultWireProtocol, type AgentKind, type CustomProviderConfig } from '@cindy/model-providers';

import { extractIpcError } from './ipcError';

export type CodexImageGenerationRestartPolicy = 'interrupt';

type ConnectionSettings = ReturnType<typeof connectionSettings>;
type ProtocolSnapshotFields = 'modelApis' | 'protocolCapabilities';

export type CustomProviderEndpoints = Partial<Record<AgentKind,
  Omit<ConnectionSettings, ProtocolSnapshotFields> & Partial<Pick<ConnectionSettings, ProtocolSnapshotFields>> & {
    noAuth?: true;
    authBinding?: string;
  }>>;
export const PROVIDER_CONNECTION_CHANGED = 'provider-connection-changed';
export function isProviderConnectionChanged(error: unknown) {
  const ipc = extractIpcError(error);
  return ipc?.code === 'PRECONDITION_FAILED' && ipc.message.replace(/^\[[A-Z0-9_]+\]\s*/, '') === PROVIDER_CONNECTION_CHANGED;
}

export interface CustomProviderUpdateOptions {
  originalEndpoints?: CustomProviderEndpoints;
  bindGeminiImages?: true;
  source?: 'manual-settings';
  appendSpeechModelsOnly?: true;
  appendRealtimeModelsOnly?: true;
  speechReferenceRefreshAgents?: AgentKind[];
  codexImageGenerationRestartPolicy?: CodexImageGenerationRestartPolicy;
  removeWithdrawnModels?: WithdrawnModelTarget[];
  listingReceipts?: Partial<Record<AgentKind, string>>;
}

type Runtime = NonNullable<CustomProviderConfig['runtimes'][AgentKind]>;
export const writtenAddress = (url?: string) => {
  const address = (url ?? '').trim();
  const suffixAt = address.search(/[?#]/);
  if (suffixAt === -1) return address.replace(/\/+$/, '');
  return address.slice(0, suffixAt).replace(/\/+$/, '') + address.slice(suffixAt);
};

export function connectionSettings(runtime: Runtime, agent: AgentKind) {
  const { baseUrl, modelsUrl, requestPath, wireProtocol, models } = runtime;
  return {
    baseUrl: writtenAddress(baseUrl), modelsUrl: writtenAddress(modelsUrl),
    requestPath: requestPath ?? '', wireProtocol: wireProtocol ?? defaultWireProtocol(agent),
    routes: Object.fromEntries(models.map(({ id, route }) => [id, route ? {
      baseUrl: writtenAddress(route.baseUrl), wireProtocol: route.wireProtocol, requestPath: route.requestPath ?? '',
    } : null] as const)),
    modelApis: Object.fromEntries(models.map(({ id, api, piApi, interfaceId }) => [id, {
      ...(api ? { api } : {}), ...(piApi ? { piApi } : {}), ...(interfaceId ? { interfaceId } : {}),
    }] as const)),
    protocolCapabilities: {
      supportsDeferredTools: runtime.supportsDeferredTools === true,
      supportsImageGeneration: runtime.supportsImageGeneration === true,
    },
  };
}

function sortedStringRecord(
  value: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!value) return undefined;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)));
}

export function customProviderAuthBinding(config: CustomProviderConfig): string {
  if (config.auth?.method !== 'oauth') return config.auth?.method ?? 'apiKey';
  if (config.auth.native) return `native:${config.auth.native}`;
  const oauth = config.auth.oauth;
  const common = {
    tokenUrl: oauth.tokenUrl,
    clientId: oauth.clientId,
    scopes: oauth.scopes,
    modelsDiscoveryUrl: oauth.modelsDiscoveryUrl,
  };
  return oauth.flow === 'device-code'
    ? JSON.stringify({
        ...common,
        flow: 'device-code',
        deviceAuthorizationUrl: oauth.deviceAuthorizationUrl,
        extraDeviceParams: sortedStringRecord(oauth.extraDeviceParams),
      })
    : JSON.stringify({
        ...common,
        flow: 'authorization-code',
        authorizeUrl: oauth.authorizeUrl,
        redirectPort: oauth.redirectPort,
        extraAuthParams: sortedStringRecord(oauth.extraAuthParams),
      });
}

export function customProviderEndpoints(config: CustomProviderConfig): CustomProviderEndpoints {
  const authBinding = customProviderAuthBinding(config);
  return Object.fromEntries(Object.entries(config.runtimes).map(([agent, runtime]) =>
    [agent, { ...connectionSettings(runtime!, agent as AgentKind), authBinding }]));
}

export const MODEL_DISCOVERY_CONTEXT_CHANGED = 'model discovery context changed';

export function isCompleteModelListing(result: { complete?: boolean; glmFlashProbe?: 'unknown' | 'unavailable' }) {
  return result.complete === true && result.glmFlashProbe !== 'unknown';
}

export const PROVIDER_CREDENTIALS_NOT_WRITTEN = 'credentials-not-written';

export function isProviderCredentialsNotWritten(error: unknown): boolean {
  const ipc = extractIpcError(error);
  return ipc?.code === 'PRECONDITION_FAILED'
    && ipc.message.replace(/^\[[A-Z0-9_]+\]\s*/, '') === PROVIDER_CREDENTIALS_NOT_WRITTEN;
}

export interface WithdrawnModelTarget {
  agent: AgentKind;
  modelId: string;
}

export type CustomProviderUpdateResult =
  | {
      ok: true;
      speechReferenceAdded?: true;
      withdrawnRemoved?: WithdrawnModelTarget[];
      withdrawnGoneIds?: string[];
    }
  | {
      ok: false;
      confirmationRequired: 'codex-image-generation-reload';
      busyCount: number;
    };

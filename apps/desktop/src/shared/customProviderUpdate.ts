import type { AgentKind, CustomProviderConfig } from '@cindy/model-providers';

import { extractIpcError } from './ipcError';

export type CodexImageGenerationRestartPolicy = 'interrupt';

export type CustomProviderEndpoints = Partial<Record<AgentKind, { baseUrl: string; modelsUrl?: string }>>;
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

export function customProviderEndpoints(config: CustomProviderConfig): CustomProviderEndpoints {
  return Object.fromEntries(Object.entries(config.runtimes).map(([agent, runtime]) =>
    [agent, { baseUrl: runtime!.baseUrl, ...(runtime!.modelsUrl ? { modelsUrl: runtime!.modelsUrl } : {}) }]));
}

export const MODEL_DISCOVERY_CONTEXT_CHANGED = 'model discovery context changed';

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

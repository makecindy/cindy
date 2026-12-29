import type { AgentKind } from '@cindy/model-providers';

import { extractIpcError } from './ipcError';

export type CodexImageGenerationRestartPolicy = 'interrupt';

export interface CustomProviderUpdateOptions {
  bindGeminiImages?: true;
  source?: 'manual-settings';
  appendSpeechModelsOnly?: true;
  appendRealtimeModelsOnly?: true;
  speechReferenceRefreshAgents?: AgentKind[];
  codexImageGenerationRestartPolicy?: CodexImageGenerationRestartPolicy;
  removeWithdrawnModels?: WithdrawnModelTarget[];
  listingReceipts?: Partial<Record<AgentKind, string>>;
  mergeExistingHeaderAgents?: AgentKind[];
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

import type { AgentKind } from '@cindy/model-providers';

import { extractIpcError } from './ipcError';

export type CodexImageGenerationRestartPolicy = 'interrupt';

export interface CustomProviderUpdateOptions {
  /** Explicit opt-in from the Google Gemini API add wizard, on create only. */
  bindGeminiImages?: true;
  source?: 'manual-settings';
  /** Local Settings additions, merged against the latest connection in Main. */
  appendSpeechModelsOnly?: true;
  appendRealtimeModelsOnly?: true;
  /** Successful manual discovery routes; Main classifies the merged config before filling a reference. */
  speechReferenceRefreshAgents?: AgentKind[];
  codexImageGenerationRestartPolicy?: CodexImageGenerationRestartPolicy;
  /**
   * #11298: confirmed withdrawals. Main applies them to the latest saved connection
   * inside the provider mutation queue and removes only rows still marked
   * `listedUpstream` (not routed, not manual); the submitted config is ignored.
   */
  removeWithdrawnModels?: WithdrawnModelTarget[];
  /**
   * #11298: per-runtime listing receipts returned by the models fetch of this refresh.
   * Main accepts newly submitted `listedUpstream` / `missingUpstream` markers only for a
   * runtime whose receipt still matches the connection's credential and config
   * generation; a save from another window in between voids them.
   */
  listingReceipts?: Partial<Record<AgentKind, string>>;
}

/**
 * The PRECONDITION_FAILED reason a Host change answers when a desktop hold stopped it after it
 * wrote: the connection may be saved without its key (or Gemini image binding). Nothing of the
 * change is written later; the window lists the connection as it is.
 */
export const PROVIDER_CREDENTIALS_NOT_WRITTEN = 'credentials-not-written';

/** Whether an error is that answer, thrown in process (`[CODE] reason`) or received over IPC. */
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
      /** Rows actually removed by `removeWithdrawnModels` (may be fewer than requested). */
      withdrawnRemoved?: WithdrawnModelTarget[];
      /** Removed IDs no runtime keeps any more; provider-wide choices may be cleared. */
      withdrawnGoneIds?: string[];
    }
  | {
      ok: false;
      confirmationRequired: 'codex-image-generation-reload';
      busyCount: number;
    };

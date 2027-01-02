import {
  isCindyAutoModelId,
  MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION,
  parseListModelsResponse,
  type RealtimeVoiceDefaults,
} from '@cindy/model-providers';
import type { ModelAccessExchangeRate } from '@cindy/model-providers';
import type {
  ModelAccessAccountTier,
  ModelAccessGatewayModel,
  ModelAccessModelsResponse,
  ModelAccessStatus,
} from '../../shared/modelAccess.js';
import type { CredentialsSync } from './credentialsSync.js';

export const XD_MODELS_SYNC_TIMEOUT_MS = 20_000;
export const XD_MODELS_SYNC_PATH =
  `/api/model-access/models?schemaVersion=${MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION}` as const;

export type ModelsSyncPayloadParseResult =
  | {
      ok: true;
      models: ModelAccessGatewayModel[];
      accountTier: ModelAccessAccountTier;
      realtimeVoiceDefaults?: RealtimeVoiceDefaults;
      exchangeRate?: ModelAccessExchangeRate;
    }
  | { ok: false; error: string };

export function cindyAutoModelIdsChanged(
  before: readonly { id: string }[],
  after: readonly { id: string }[],
): boolean {
  const autoIds = (models: readonly { id: string }[]) =>
    new Set(models.map((model) => model.id).filter(isCindyAutoModelId));
  const previous = autoIds(before);
  const next = autoIds(after);
  return previous.size !== next.size || [...previous].some((id) => !next.has(id));
}

export function modelsWithoutStalePaymentUpsell(
  models: readonly ModelAccessGatewayModel[],
): ModelAccessGatewayModel[] {
  return models.filter((model) => model.availability !== 'requires_payment' && model.mode !== 'realtime');
}

export function shouldPreservePaymentRequiredRoutes(status: ModelAccessStatus): boolean {
  return status.state === 'failed';
}

export function parseModelsSyncPayload(value: unknown): ModelsSyncPayloadParseResult {
  const parsed = parseListModelsResponse(value);
  if (!parsed.ok) return parsed;
  if (parsed.value.schemaVersion !== MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `response.schemaVersion must be ${MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION} for Desktop model sync`,
    };
  }
  const response: ModelAccessModelsResponse = parsed.value;
  return {
    ok: true,
    models: response.models,
    accountTier: response.accountTier!,
    ...(response.realtimeVoiceDefaults
      ? { realtimeVoiceDefaults: response.realtimeVoiceDefaults }
      : {}),
    ...(response.exchangeRate ? { exchangeRate: response.exchangeRate } : {}),
  };
}

export function withModelsSyncOverallDeadline<T>(
  operation: Promise<T>,
  timeoutMs = XD_MODELS_SYNC_TIMEOUT_MS,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(
      () => reject(new Error(`Cindy AI model list refresh timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timeout.unref?.();
  });
  return Promise.race([operation, deadline]).finally(() => {
    if (timeout !== null) clearTimeout(timeout);
  });
}

export const MODEL_ACCESS_CAPABILITIES = 'audio_speech,display_pricing,evaluation,exchange_rate,realtime,realtime_aliases,realtime_guides,realtime_endpoints,realtime_protocol:dashscope.realtime,realtime_protocol:openai.live,rerank';

export function buildModelsSyncRequest(baseUrl: string | (() => string), canSwitchAutoEngines = false): {
  path: typeof XD_MODELS_SYNC_PATH;
  options: { baseUrl: string | (() => string); timeoutMs: number; cache: 'no-store'; headers: Record<string, string> };
} {
  return {
    path: XD_MODELS_SYNC_PATH,
    options: {
      baseUrl,
      timeoutMs: XD_MODELS_SYNC_TIMEOUT_MS,
      headers: {
        'X-Cindy-Model-Capabilities': MODEL_ACCESS_CAPABILITIES
          + (canSwitchAutoEngines ? ',silent_switch' : ''),
      },
      cache: 'no-store',
    },
  };
}

export interface ModelsSyncFlightSnapshot {
  flight: Promise<void> | null;
  generation: number;
  attempt: number;
}

export type ModelsSyncRefreshOutcome = 'succeeded' | 'failed' | 'not-started' | 'account-changed';

export async function ensureCredentialsReadyForModelsRefresh(
  sync: Pick<CredentialsSync, 'getStatus' | 'retry'>,
): Promise<ModelAccessStatus> {
  const status = sync.getStatus();
  return status.state === 'ok' ? status : sync.retry();
}

export async function waitForModelsSyncRefresh(input: {
  expectedGeneration: number;
  minimumAttempt: number;
  schedule(): void;
  snapshot(): ModelsSyncFlightSnapshot;
  currentGeneration(): number;
  lastSuccessfulAttempt(): number;
}): Promise<ModelsSyncRefreshOutcome> {
  for (;;) {
    input.schedule();
    const { flight, generation, attempt } = input.snapshot();
    if (!flight) return 'not-started';
    await flight;
    if (input.currentGeneration() !== input.expectedGeneration) return 'account-changed';
    if (generation !== input.expectedGeneration) continue;
    if (attempt < input.minimumAttempt) continue;
    return input.lastSuccessfulAttempt() === attempt ? 'succeeded' : 'failed';
  }
}

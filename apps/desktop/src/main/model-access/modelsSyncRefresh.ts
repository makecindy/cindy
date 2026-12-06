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

/** Bound the shared single-flight so a black-hole connection cannot block later refreshes. */
export const XD_MODELS_SYNC_TIMEOUT_MS = 20_000;
export const XD_MODELS_SYNC_PATH =
  `/api/model-access/models?schemaVersion=${MODEL_ACCESS_CATALOG_V5_SCHEMA_VERSION}` as const;

export type ModelsSyncPayloadParseResult =
  | {
      ok: true;
      models: ModelAccessGatewayModel[];
      accountTier: ModelAccessAccountTier;
      realtimeVoiceDefaults?: RealtimeVoiceDefaults;
      /** Present only when the server answered the `exchange_rate` capability with a valid rate. */
      exchangeRate?: ModelAccessExchangeRate;
    }
  | { ok: false; error: string };

/**
 * 同一个 Cindy Auto（预设 auto 与 auto/<组ID>）会随管理员改目标在 Cindy AI 与企业号池之间换位置；
 * 任一边列表里的 Auto 有增减，说明另一边很可能也变了，需要一起刷新后再判断进行中任务的跟随。
 */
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

/** 失败后的 LKG 只保留可执行模型；不保留付费差集或无法重新确认的实时语音权限。 */
export function modelsWithoutStalePaymentUpsell(
  models: readonly ModelAccessGatewayModel[],
): ModelAccessGatewayModel[] {
  return models.filter((model) => model.availability !== 'requires_payment' && model.mode !== 'realtime');
}

/** 同账号凭据临时失败会保留本地 key，因此必须继续保留最近一次明确的付费拒绝。 */
export function shouldPreservePaymentRequiredRoutes(status: ModelAccessStatus): boolean {
  return status.state === 'failed';
}

/**
 * Validate the actual `/models` wire envelope before it can replace the last-known-good snapshot.
 * The client-owned parser is the version boundary: it can validate every published contract,
 * but Desktop sync only accepts the current v5 response instead of partially interpreting an
 * older or unknown version.
 */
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

/**
 * Bound the whole serverApiFetch lifecycle, including its non-abortable token-rotation refresh.
 * The input promise is intentionally not cancelled: aborting `/api/auth/refresh` after the server
 * rotates a token can invalidate the session. Promise.race still observes its eventual settlement,
 * while the model single-flight is released at the advertised deadline.
 */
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

export function buildModelsSyncRequest(baseUrl: string | (() => string), canSwitchAutoEngines = false): {
  path: typeof XD_MODELS_SYNC_PATH;
  options: { baseUrl: string | (() => string); timeoutMs: number; cache: 'no-store'; headers: Record<string, string> };
} {
  return {
    path: XD_MODELS_SYNC_PATH,
    options: {
      baseUrl,
      timeoutMs: XD_MODELS_SYNC_TIMEOUT_MS,
      // Client V5 requests landed in cbb830cb6 (2026-08-27); standalone audio parsing
      // followed in 5c47051ac (2026-09-10). Earlier V5 parsers reject the whole list
      // for standalone media modes with agents: [], so schemaVersion=5 alone cannot
      // prove support (audio_speech, evaluation, realtime, realtime_aliases, realtime_guides, rerank each opt in here).
      // exchange_rate: published V5 parsers reject unknown top-level fields, so the
      // USD→CNY reference rate is only sent to clients that declare it.
      headers: {
        'X-Cindy-Model-Capabilities': 'audio_speech,display_pricing,evaluation,exchange_rate,realtime,realtime_aliases,realtime_guides,realtime_endpoints,realtime_protocol:dashscope.realtime,rerank'
          + (canSwitchAutoEngines ? ',silent_switch' : ''),
      },
      // 模型权限随订阅权益变化，强制刷新不能命中 Electron HTTP cache。
      cache: 'no-store',
    },
  };
}

/**
 * Wait for the model-list request that belongs to one Cindy account generation.
 *
 * The credential retry may initially encounter an older account's in-flight request;
 * callers provide the existing scheduler/snapshot so this helper can wait through
 * that boundary without ever following a later account indefinitely.
 */

export interface ModelsSyncFlightSnapshot {
  flight: Promise<void> | null;
  generation: number;
  attempt: number;
}

export type ModelsSyncRefreshOutcome = 'succeeded' | 'failed' | 'not-started' | 'account-changed';

/**
 * A model-only refresh must not reacquire credentials when the current credentials
 * are already ready. Reacquisition can transition the shared status to `failed`
 * during a transient endpoint outage, which would invalidate an otherwise usable
 * model snapshot before the `/models` request even starts.
 */
export async function ensureCredentialsReadyForModelsRefresh(
  sync: Pick<CredentialsSync, 'getStatus' | 'retry'>,
): Promise<ModelAccessStatus> {
  const status = sync.getStatus();
  return status.state === 'ok' ? status : sync.retry();
}

export async function waitForModelsSyncRefresh(input: {
  expectedGeneration: number;
  /** The first attempt that is known to have started after this explicit refresh request. */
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

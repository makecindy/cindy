import {
  isByokProviderId,
  LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID,
  storedCustomProviderId,
  type AgentKind,
  type CustomProviderConfig,
} from '@cindy/model-providers';
import { AgentStartupStoppedError, PiByomModelAbsentError, PiByomRouteAbsentError } from '@cindy/maker-core';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';

export type ColdPiRehydrationFailureCategory =
  | 'session-lookup-failed'
  | 'session-row-missing'
  | 'not-local-pi'
  | 'native-session-missing'
  | 'working-dir-missing'
  | 'working-dir-probe-failed'
  | 'session-options-failed'
  | 'bootstrap-failed'
  | 'runtime-not-live'
  | 'unknown';

export interface ColdPiRehydrationFailure {
  category: ColdPiRehydrationFailureCategory;
  reason: string;
  detail: string;
}

const REASON_MAX_LENGTH = 240;
const DETAIL_MAX_LENGTH = 120;

export class ColdPiRehydrationError extends Error {
  readonly detail: string;

  constructor(
    readonly category: ColdPiRehydrationFailureCategory,
    message: string,
    options?: { cause?: unknown; detail?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ColdPiRehydrationError';
    this.detail = redactLocalPaths(
      options?.detail ?? (options?.cause === undefined ? message : describeCauseForIpc(options.cause)),
    );
  }
}

const CUSTOM_PROVIDER_ID_RE = /^[a-z0-9_-]{1,40}$/;
const SPLIT_SUBSCRIPTION_PROVIDER_ID_RE = /^(openai|anthropic)-sub-[a-f0-9]{8}$/;
const RESERVED_BUILTIN_PROVIDER_IDS = new Set(['anthropic', 'openai', 'gemini', 'xai', 'xd', 'cindy']);

function isCustomProviderRuntimeId(providerId: string | null | undefined): providerId is string {
  const isLegacyXaiCustom = providerId === LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID;
  return Boolean(
    providerId &&
    (isLegacyXaiCustom || (
      CUSTOM_PROVIDER_ID_RE.test(providerId) &&
      !SPLIT_SUBSCRIPTION_PROVIDER_ID_RE.test(providerId) &&
      !RESERVED_BUILTIN_PROVIDER_IDS.has(providerId) &&
      !isByokProviderId(providerId)
    )),
  );
}

function storedIdForCustomProviderRuntimeId(providerId: string): string {
  return providerId === LEGACY_XAI_CUSTOM_PROVIDER_RUNTIME_ID
    ? storedCustomProviderId(providerId)
    : providerId;
}

export async function isMissingSavedCustomProvider(input: {
  providerId: string | null | undefined;
  providers: readonly { id: string }[];
  providerExists: (id: string) => Promise<boolean>;
}): Promise<boolean> {
  const { providerId } = input;
  if (!isCustomProviderRuntimeId(providerId) || input.providers.some(provider => provider.id === providerId)) {
    return false;
  }
  const exists = await input.providerExists(storedIdForCustomProviderRuntimeId(providerId)).catch(() => undefined);
  return exists === false;
}

export interface CustomModelCatalogProvider {
  id: string;
  source?: string;
  connected?: boolean;
  suspended?: boolean;
  removed?: boolean;
  auth?: { native?: string };
  subscriptionPool?: string;
  models?: Partial<Record<AgentKind, readonly { id: string }[]>>;
}

function matchesSavedCustomModelId(candidateId: string, modelId: string, agentKind: AgentKind): boolean {
  if (candidateId === modelId) return true;
  return agentKind === 'claude-code' && modelId.endsWith('[1m]') && candidateId === modelId.slice(0, -'[1m]'.length);
}

export async function isMissingSavedCustomModel(input: {
  providerId: string | null | undefined;
  modelId: string | null | undefined;
  agentKind: AgentKind;
  providers: readonly CustomModelCatalogProvider[];
  getCustomProvider: (id: string) => Promise<CustomProviderConfig | null>;
  log?: { warn(...args: unknown[]): void };
}): Promise<boolean> {
  const { providerId, modelId, agentKind } = input;
  if (!isCustomProviderRuntimeId(providerId) || !modelId) return false;
  const provider = input.providers.find(item => item.id === providerId);
  if (
    !provider ||
    provider.source !== 'user' ||
    provider.connected !== true ||
    provider.suspended === true ||
    provider.removed === true ||
    Boolean(provider.auth?.native) ||
    Boolean(provider.subscriptionPool)
  ) {
    return false;
  }
  if ((provider.models?.[agentKind] ?? []).some(candidate => matchesSavedCustomModelId(candidate.id, modelId, agentKind))) {
    return false;
  }
  const stored = await input.getCustomProvider(storedIdForCustomProviderRuntimeId(providerId)).catch((error: unknown) => {
    input.log?.warn('set-model: custom provider lookup failed while verifying missing model', {
      providerId,
      agentKind,
      detail: redactLocalPaths(describeCauseForIpc(error)),
    });
    return undefined;
  });
  if (!stored || stored.auth?.native) return false;
  return !(stored.runtimes[agentKind]?.models ?? []).some(candidate =>
    matchesSavedCustomModelId(candidate.id, modelId, agentKind),
  );
}

export async function describeMissingColdPiConnection(input: {
  error: unknown;
  currentProviderId: string | null | undefined;
  providers: readonly { id: string }[];
  providerExists: (id: string) => Promise<boolean>;
  applyingOnSend?: boolean;
}): Promise<{ category: string; detail: string } | null> {
  const { error, currentProviderId } = input;
  if (!(error instanceof ColdPiRehydrationError) || error.category !== 'bootstrap-failed') return null;
  const cause = error.cause instanceof AgentStartupStoppedError ? error.cause.cause : error.cause;
  if (!(cause instanceof PiByomRouteAbsentError) || cause.providerId !== currentProviderId) return null;
  if (!await isMissingSavedCustomProvider({
    providerId: currentProviderId,
    providers: input.providers,
    providerExists: input.providerExists,
  })) {
    return null;
  }
  return {
    category: 'current-provider-missing',
    detail: `the previous model connection '${currentProviderId}' is missing on this computer` +
      (input.applyingOnSend ? '; the message was not sent' : ''),
  };
}

export async function describeMissingColdPiModel(input: {
  error: unknown;
  currentProviderId: string | null | undefined;
  currentModelId: string | null | undefined;
  providers: readonly CustomModelCatalogProvider[];
  getCustomProvider: (id: string) => Promise<CustomProviderConfig | null>;
  log?: { warn(...args: unknown[]): void };
  applyingOnSend?: boolean;
}): Promise<{ category: string; detail: string } | null> {
  const { error, currentProviderId, currentModelId } = input;
  if (!(error instanceof ColdPiRehydrationError) || error.category !== 'bootstrap-failed') return null;
  const cause = error.cause instanceof AgentStartupStoppedError ? error.cause.cause : error.cause;
  if (
    !(cause instanceof PiByomModelAbsentError) ||
    cause.providerId !== currentProviderId ||
    cause.modelId !== currentModelId
  ) {
    return null;
  }
  if (!await isMissingSavedCustomModel({
    providerId: currentProviderId,
    modelId: currentModelId,
    agentKind: 'pi',
    providers: input.providers,
    getCustomProvider: input.getCustomProvider,
    log: input.log,
  })) {
    return null;
  }
  return {
    category: 'current-model-missing',
    detail: `the previous model '${currentModelId}' is no longer available on connection '${currentProviderId}'` +
      (input.applyingOnSend ? '; the message was not sent' : ''),
  };
}

export function sanitizeColdPiRehydrationReason(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw ?? '');
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (!singleLine) return 'no error detail';
  return singleLine.length > REASON_MAX_LENGTH
    ? `${singleLine.slice(0, REASON_MAX_LENGTH - 1)}…`
    : singleLine;
}

export function describeCauseForIpc(cause: unknown): string {
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const name = cause.name && cause.name !== 'Error' ? cause.name : 'Error';
    return typeof code === 'string' && code ? `${name} ${code}` : name;
  }
  if (cause === null || cause === undefined) return 'no error detail';
  return `non-error ${typeof cause}`;
}

export function redactLocalPathText(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine
    .replace(/~[\\/][^\s'"`<>|]*/g, '<path>')
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"`<>|]+[\\/])+[^\s'"`<>|]*/g, '<path>');
}

export function redactLocalPaths(text: string): string {
  const redacted = redactLocalPathText(text) || 'no error detail';
  return redacted.length > DETAIL_MAX_LENGTH
    ? `${redacted.slice(0, DETAIL_MAX_LENGTH - 1)}…`
    : redacted;
}

export function describeColdPiRehydrationFailure(error: unknown): ColdPiRehydrationFailure {
  if (error instanceof ColdPiRehydrationError) {
    return {
      category: error.category,
      reason: sanitizeColdPiRehydrationReason(error),
      detail: error.detail,
    };
  }
  return {
    category: 'unknown',
    reason: sanitizeColdPiRehydrationReason(error),
    detail: redactLocalPaths(describeCauseForIpc(error)),
  };
}

export function coldPiRehydrationFailureMessage(failure: ColdPiRehydrationFailure): string {
  return `Pi current runtime could not be verified (${failure.category}: ${failure.detail}); runtime selection was not changed`;
}

export interface ColdPiRehydrationFailureContext {
  sessionId: string;
  fromModel: string | null;
  toModel: string;
  currentProviderId: string | null | undefined;
  nextProviderId: string | null | undefined;
}

export interface ColdPiRehydrationFailureReporterDeps {
  log: { warn(...args: unknown[]): void };
  throwIpcError: (code: IpcErrorCode, message: string) => never;
  errorCode: IpcErrorCode;
}

export interface ColdPiRehydrationFailureLoggerDeps {
  log: { warn(...args: unknown[]): void };
}

export const COLD_PI_REHYDRATION_FAILURE_LOG_MESSAGE =
  'set-model: cold Pi runtime rehydration failed; runtime selection unchanged';

export const COLD_PI_REHYDRATION_DEGRADED_LOG_MESSAGE =
  'set-model: cold Pi window verification degraded; continuing with the selected route';

function logColdPiRehydrationFields(
  log: { warn(...args: unknown[]): void },
  message: string,
  context: ColdPiRehydrationFailureContext,
  failure: ColdPiRehydrationFailure,
): void {
  log.warn(message, {
    sessionId: context.sessionId,
    category: failure.category,
    reason: failure.reason,
    detail: failure.detail,
    fromModel: context.fromModel,
    toModel: context.toModel,
    currentProviderId: context.currentProviderId,
    nextProviderId: context.nextProviderId,
  });
}

export function logColdPiRehydrationFailure(
  deps: ColdPiRehydrationFailureLoggerDeps,
  context: ColdPiRehydrationFailureContext,
  error: unknown,
): void {
  logColdPiRehydrationFields(
    deps.log,
    COLD_PI_REHYDRATION_DEGRADED_LOG_MESSAGE,
    context,
    describeColdPiRehydrationFailure(error),
  );
}

export function reportColdPiRehydrationFailure(
  deps: ColdPiRehydrationFailureReporterDeps,
  context: ColdPiRehydrationFailureContext,
  error: unknown,
): never {
  const failure = describeColdPiRehydrationFailure(error);
  logColdPiRehydrationFields(deps.log, COLD_PI_REHYDRATION_FAILURE_LOG_MESSAGE, context, failure);
  return deps.throwIpcError(deps.errorCode, coldPiRehydrationFailureMessage(failure));
}

import { CredentialModeSwitchBusyError, CodexCredentialModeSwitchBusyError, isCredentialModeSwitchBusyError } from './credentialSwitchError.js';
export { CredentialModeSwitchBusyError, CodexCredentialModeSwitchBusyError, isCredentialModeSwitchBusyError } from './credentialSwitchError.js';
import { isOpenAiSubscriptionProvider, providerCatalogId, sourceProviderForPreset } from '@cindy/model-providers';
import {
  canReuseCodexHostForCredentialMode,
  canReuseHostForCredentialMode,
  isCindyProviderCodexRemoteCompactionRoute,
  resolveAgentCredentialMode as resolveBaseCredentialMode,
  type AgentCredentialMode,
  type AgentKind,
  type EngineKind,
} from '@cindy/maker-core';

import { claudeToolSearchMode } from './claude-behavior-flags.js';
import { isAnthropicWireModel } from './claude-gateway-config.js';
import { hasClaudeNativeLogin } from './claude-native-auth.js';
import {
  CODEX_CINDY_COMPACT_PROVIDER_ID,
  CODEX_SUMMARY_COMPACT_PROVIDER_ID,
  CODEX_GATEWAY_PROVIDER_ID,
  CODEX_OPENAI_COMPACT_PROVIDER_ID,
} from './codex-gateway-config.js';
import {
  crossesCodexAppliedCustomProviderIdentity,
  deriveCodexCustomProviderRoutes,
  isAppliedCodexCustomProviderIdentity,
  resolveCodexCustomProviderModelProviderId,
} from './codex-custom-provider-route.js';
import type { CodexProxyAuthInjection } from './codex-proxy-host.desktop.js';
import { withRehydrateCloseSuppressed } from './rehydrateCloseSuppression.js';
import { getActiveCatalog } from './active-catalog.js';
import { isPoolSessionExecutionCurrent, readPoolSessionExecution } from '../subscription-accounts/session.js';

function resolveAgentCredentialMode(input: Parameters<typeof resolveBaseCredentialMode>[0]): AgentCredentialMode | undefined {
  if (input.agentKind === 'codex' && getActiveCatalog().providers.some((provider) => {
    if (provider.id !== input.providerId) return false;
    return provider.auth.native === 'codex' || isOpenAiSubscriptionProvider(provider);
  })) return 'oauth-bearer';
  return resolveBaseCredentialMode(input);
}

export interface ShouldCloseSessionForCredentialSwitchInput {
  appliedClaudeToolSearch?: string;
  sessionId?: string;
  agentKind: AgentKind;
  remoteHostId?: string | null;
  currentProviderId: string | null;
  nextProviderId: string | null;
  currentModel: string;
  nextModel: string;
  currentCodexProxyActive?: boolean | null;
  currentCodexThreadModelProviderId?: string | null;
  currentCodexCindyRemoteCompactionCompatible?: boolean | null;
  codexAuthInjection?: CodexProxyAuthInjection | null;
}

function credentialFamilyFromAuthInjection(
  injection: CodexProxyAuthInjection | null | undefined,
): AgentCredentialMode | undefined {
  if (injection === 'oauth-bearer') return 'oauth-bearer';
  if (injection === 'env-key') return 'gateway-key';
  if (injection === 'provider-oauth') return 'provider-oauth';
  return undefined;
}

interface LocalAgentSession {
  codexHostKey?: string;
  id: string;
  agentKind: EngineKind;
  remoteHostId?: string | null;
  isTurnRunning?: () => boolean;
  isCompacting?: () => boolean;
}

interface LocalCredentialModeSwitchMaker {
  listActiveSessions: () => LocalAgentSession[];
  closeSession: (sessionId: string, reason?: 'runtime-refresh') => Promise<void>;
}

export interface PrepareLocalCodexCredentialModeSwitchInput {
  hostKey?: string;
  hostKeys?: readonly string[];
  maker: LocalCredentialModeSwitchMaker;
  isSessionInTurn?: (sessionId: string) => boolean;
  signal?: AbortSignal;
  fromMode?: string;
  fromModeEffective?: string;
  toMode?: string;
}

export interface PrepareLocalCodexCredentialModeSwitchResult {
  closedSessionIds: string[];
}

export interface PrepareLocalSessionCredentialModeSwitchInput {
  maker: LocalCredentialModeSwitchMaker;
  sessionId: string;
  isSessionInTurn?: (sessionId: string) => boolean;
  signal?: AbortSignal;
}

export interface PrepareLocalSessionCredentialModeSwitchResult {
  closedSessionIds: string[];
}


function normalizeProviderId(providerId: string | null | undefined): string | null {
  const trimmed = providerId?.trim();
  return trimmed || null;
}

export function readCodexPoolExecution(input: Pick<ShouldCloseSessionForCredentialSwitchInput,
  'sessionId' | 'agentKind' | 'remoteHostId'>) {
  return input.agentKind === 'codex' && !input.remoteHostId
    ? readPoolSessionExecution(input.sessionId) : undefined;
}

function poolExecutionMatchesSwitch(
  execution: NonNullable<ReturnType<typeof readCodexPoolExecution>>,
  input: ShouldCloseSessionForCredentialSwitchInput,
): boolean {
  return normalizeProviderId(input.currentProviderId) === execution.providerId &&
    isPoolSessionExecutionCurrent(input.sessionId, execution, normalizeProviderId(input.nextProviderId), input.nextModel);
}

export function crossesCodexSessionCustomProviderIdentity(input: ShouldCloseSessionForCredentialSwitchInput): boolean {
  const execution = readCodexPoolExecution(input);
  return crossesCodexAppliedCustomProviderIdentity({
    agentKind: input.agentKind,
    remoteHostId: input.remoteHostId,
    currentCodexProxyActive: input.currentCodexProxyActive,
    currentThreadModelProviderId: input.currentCodexThreadModelProviderId,
    targetProviderId: execution && poolExecutionMatchesSwitch(execution, input)
      ? execution.connectionId : input.nextProviderId,
    targetModel: input.nextModel,
  });
}

function expectedCodexBuiltinThreadModelProviderId(input: {
  providerId: string | null;
  model: string;
  codexAuthInjection?: CodexProxyAuthInjection | null;
  cindyRemoteCompactionCompatible?: boolean | null;
}): string | null {
  if (isCindyProviderCodexRemoteCompactionRoute({ providerId: input.providerId, model: input.model })) {
    return input.cindyRemoteCompactionCompatible === false
      ? CODEX_GATEWAY_PROVIDER_ID
      : CODEX_CINDY_COMPACT_PROVIDER_ID;
  }
  const mode = resolveAgentCredentialMode({ agentKind: 'codex', providerId: input.providerId, model: input.model })
    ?? credentialFamilyFromAuthInjection(input.codexAuthInjection);
  if (mode === 'oauth-bearer') return CODEX_OPENAI_COMPACT_PROVIDER_ID;
  return mode !== undefined ? CODEX_GATEWAY_PROVIDER_ID : null;
}

export function codexImportedThreadModelProviderId(input: {
  providerId: string | null;
  model: string;
  codexAuthInjection?: CodexProxyAuthInjection | null;
}): string {
  return resolveCodexCustomProviderModelProviderId(
    deriveCodexCustomProviderRoutes(getActiveCatalog()),
    input.providerId,
    input.model,
  ) ?? expectedCodexBuiltinThreadModelProviderId(input) ?? CODEX_GATEWAY_PROVIDER_ID;
}

export function isCodexThreadModelProviderIdentityMismatch(
  input: ShouldCloseSessionForCredentialSwitchInput,
): boolean {
  const execution = readCodexPoolExecution(input);
  if (execution && !poolExecutionMatchesSwitch(execution, input)) return true;
  return codexThreadIdentityMismatch(execution ? { ...input, nextProviderId: execution.connectionId } : input);
}

function codexThreadIdentityMismatch(input: ShouldCloseSessionForCredentialSwitchInput): boolean {
  if (input.remoteHostId || input.agentKind !== 'codex' || input.currentCodexProxyActive !== true) {
    return false;
  }

  if (
    crossesCodexAppliedCustomProviderIdentity({
      agentKind: input.agentKind,
      remoteHostId: input.remoteHostId,
      currentCodexProxyActive: input.currentCodexProxyActive,
      currentThreadModelProviderId: input.currentCodexThreadModelProviderId,
      targetProviderId: input.nextProviderId,
      targetModel: input.nextModel,
    })
  ) {
    return true;
  }

  if (input.currentCodexThreadModelProviderId === CODEX_SUMMARY_COMPACT_PROVIDER_ID) return false;

  const nextProviderId = normalizeProviderId(input.nextProviderId);
  const effectiveNextMode = resolveAgentCredentialMode({
    agentKind: input.agentKind,
    providerId: nextProviderId,
    model: input.nextModel,
  }) ?? credentialFamilyFromAuthInjection(input.codexAuthInjection);
  const expectedThreadModelProviderId = expectedCodexBuiltinThreadModelProviderId({
    providerId: nextProviderId,
    model: input.nextModel,
    codexAuthInjection: input.codexAuthInjection,
    cindyRemoteCompactionCompatible: input.currentCodexCindyRemoteCompactionCompatible,
  });
  const actualThreadModelProviderId = normalizeProviderId(input.currentCodexThreadModelProviderId);
  const actualIsAppliedCustomProviderIdentity = isAppliedCodexCustomProviderIdentity(
    actualThreadModelProviderId,
  );
  const targetProvider = getActiveCatalog().providers.find(
    (provider) => provider.id === nextProviderId,
  );
  const targetCatalogId = targetProvider ? providerCatalogId(targetProvider) : null;
  const targetRawProviderIds = new Set(
    targetProvider?.models.codex?.flatMap((model) => [
      model.catalogPresetId,
      model.catalogPresetId ? sourceProviderForPreset(model.catalogPresetId) : undefined,
      model.api === 'azure-openai-responses' ? 'azure' : undefined,
    ].filter((id): id is string => typeof id === 'string')) ?? [],
  );
  const actualMatchesTargetLogicalProvider =
    actualThreadModelProviderId !== null &&
    (actualThreadModelProviderId === nextProviderId ||
      actualThreadModelProviderId === targetCatalogId ||
      targetRawProviderIds.has(actualThreadModelProviderId) ||
      (nextProviderId === null &&
        effectiveNextMode === 'oauth-bearer' &&
        actualThreadModelProviderId === 'openai'));
  return (
    !actualIsAppliedCustomProviderIdentity &&
    !actualMatchesTargetLogicalProvider &&
    actualThreadModelProviderId !== null &&
    expectedThreadModelProviderId !== null &&
    actualThreadModelProviderId !== expectedThreadModelProviderId
  );
}

function isLocalSession(session: LocalAgentSession): boolean {
  return !session.remoteHostId;
}

function isLocalCodexSession(session: LocalAgentSession): boolean {
  return session.agentKind === 'codex' && !session.remoteHostId;
}

export function isLocalSessionBusy(
  session: Pick<LocalAgentSession, 'id' | 'isTurnRunning' | 'isCompacting'>,
  isSessionInTurn?: (sessionId: string) => boolean,
): boolean {
  return session.isTurnRunning?.() === true || session.isCompacting?.() === true
    || isSessionInTurn?.(session.id) === true;
}

const isSessionBusy = isLocalSessionBusy;

function throwIfCredentialSwitchAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error('credential mode switch aborted');
  }
}

export function shouldCloseSessionForCredentialSwitch(
  input: ShouldCloseSessionForCredentialSwitchInput,
): boolean {
  if (input.remoteHostId) return false;

  if (input.agentKind === 'pi') return false;

  const execution = readCodexPoolExecution(input);
  if (execution && !poolExecutionMatchesSwitch(execution, input)) return true;
  const currentProviderId = execution?.connectionId ?? normalizeProviderId(input.currentProviderId);
  const nextProviderId = execution?.connectionId ?? normalizeProviderId(input.nextProviderId);
  const currentMode = resolveAgentCredentialMode({
    agentKind: input.agentKind,
    providerId: currentProviderId,
    model: input.currentModel,
  });
  const nextMode = resolveAgentCredentialMode({
    agentKind: input.agentKind,
    providerId: nextProviderId,
    model: input.nextModel,
  });

  if (input.agentKind === 'claude-code') {
    const providers = getActiveCatalog().providers;
    const current = providers.find(provider => provider.id === currentProviderId);
    const next = providers.find(provider => provider.id === nextProviderId);
    if (currentProviderId !== nextProviderId && [current, next].some(
      provider => provider && providerCatalogId(provider) === 'anthropic',
    )) return true;
    if (
      (currentProviderId === null || nextProviderId === null) &&
      (currentProviderId !== nextProviderId ||
        isAnthropicWireModel(input.currentModel) !== isAnthropicWireModel(input.nextModel)) &&
      hasClaudeNativeLogin()
    ) return true;
    if (input.appliedClaudeToolSearch === undefined && (currentProviderId !== nextProviderId || input.currentModel !== input.nextModel)) {
      const target = claudeToolSearchMode(nextProviderId, nextMode, next?.auth.native, next?.routing['claude-code']?.supportsDeferredTools);
      const applied = claudeToolSearchMode(currentProviderId, currentMode, current?.auth.native, current?.routing['claude-code']?.supportsDeferredTools);
      if (applied !== target) return true;
    }
  }

  if (input.agentKind === 'codex' && input.currentCodexProxyActive === true) {
    const fallbackFamily = credentialFamilyFromAuthInjection(input.codexAuthInjection);
    const effCurrent = currentMode ?? fallbackFamily;
    const effNext = nextMode ?? fallbackFamily;

    if (codexThreadIdentityMismatch({ ...input, nextProviderId })) {
      return true;
    }
    const mayTouchRemoteCompaction =
      effCurrent === 'oauth-bearer' || effNext === 'oauth-bearer' ||
      effCurrent === undefined || effNext === undefined;
    if (effCurrent !== effNext && mayTouchRemoteCompaction) return true;
  }

  if (
    input.agentKind === 'codex' &&
    nextMode === 'provider-oauth' &&
    currentMode !== 'provider-oauth' &&
    input.currentCodexProxyActive !== true
  ) {
    return true;
  }
  if (
    input.agentKind === 'codex' &&
    nextMode === 'provider-oauth' &&
    input.currentCodexProxyActive === true
  ) {
    return false;
  }

  if (input.agentKind === 'codex' && input.currentCodexProxyActive === true) {
    return !canReuseCodexHostForCredentialMode(currentMode, nextMode);
  }

  return !canReuseHostForCredentialMode(currentMode, nextMode);
}

export async function prepareLocalSessionCredentialModeSwitch(
  input: PrepareLocalSessionCredentialModeSwitchInput,
): Promise<PrepareLocalSessionCredentialModeSwitchResult> {
  throwIfCredentialSwitchAborted(input.signal);
  const session = input.maker
    .listActiveSessions()
    .find((candidate) => candidate.id === input.sessionId);
  if (!session || !isLocalSession(session)) return { closedSessionIds: [] };
  if (isSessionBusy(session, input.isSessionInTurn)) {
    throw new CredentialModeSwitchBusyError([session.id]);
  }

  await withRehydrateCloseSuppressed(session.id, async () => {
    throwIfCredentialSwitchAborted(input.signal);
    await input.maker.closeSession(session.id, 'runtime-refresh');
  });
  return { closedSessionIds: [session.id] };
}

export async function prepareLocalCodexCredentialModeSwitch(
  input: PrepareLocalCodexCredentialModeSwitchInput,
): Promise<PrepareLocalCodexCredentialModeSwitchResult> {
  throwIfCredentialSwitchAborted(input.signal);
  const localCodexSessions = input.maker.listActiveSessions().filter((session) =>
    isLocalCodexSession(session) &&
    (input.hostKey === undefined || (session.codexHostKey ?? 'local') === input.hostKey)
    && (input.hostKeys === undefined || input.hostKeys.includes(session.codexHostKey ?? 'local')),
  );
  const busySessions = localCodexSessions.filter((session) =>
    isSessionBusy(session, input.isSessionInTurn),
  );
  if (busySessions.length > 0) {
    throw new CodexCredentialModeSwitchBusyError(
      busySessions.map((session) => session.id),
      {
        fromMode: input.fromMode,
        fromModeEffective: input.fromModeEffective,
        toMode: input.toMode,
      },
    );
  }

  const closedSessionIds: string[] = [];
  for (const session of localCodexSessions) {
    throwIfCredentialSwitchAborted(input.signal);
    await withRehydrateCloseSuppressed(session.id, async () => {
      throwIfCredentialSwitchAborted(input.signal);
      await input.maker.closeSession(session.id, 'runtime-refresh');
    });
    closedSessionIds.push(session.id);
  }
  return { closedSessionIds };
}

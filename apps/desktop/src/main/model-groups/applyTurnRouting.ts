import { isSamePluginEngine } from '../../shared/pluginEngineProviderId.js';
import type { SessionModelChoiceCommit, StoredSessionModelChoice } from '../localDb/sessionModelChoice.js';
import { randomUUID } from 'node:crypto';
import { formatUnavailableModelGroup } from '@cindy/maker-shared/error-redaction';
import type { EngineKind } from '@cindy/maker-core';
import { isIpcError } from '../../shared/ipc-errors.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { modelGroupAlignmentExpired } from './alignmentCore.js';
import { reconcileAlignmentOptions } from './scheduledBindingRecovery.js';
import { dbToMakerEngineKind, makerToDbEngineKind, type MakerEngineKindWire } from '../../shared/agentKindConversion.js';
import {
  expandMergedSources,
  findModelGroupRoute,
  isExpandedModelGroupId,
  modelGroupCandidateKey,
  modelGroupCandidateAccountId,
  modelGroupCandidateBaseKey,
  type ModelGroupResolveRequest,
  type ModelGroupResolveResult,
  type ModelGroupAgentKind,
  type ModelGroupRouteNote,
  type ModelGroupSelection,
} from '../../shared/modelGroups.js';
import { modelGroupWhyText } from '../../shared/modelGroupRouteNoteText.js';
import { withSendToSessionLock } from '../maker-ipc/sendToSessionLock.js';
import { ScheduledModelSelectionBusyError } from '../maker-ipc/modelSelectionBusyError.js';
import { createLogger } from '../logger.js';
import { readModelGroupsConfigForSelected } from './store.js';
import { getSessionRuntimeControlSnapshot, type SessionRuntimeRouteChangeAttribution } from '../maker-ipc/sessionRuntimeControl.js';
import { reportRouteCooldownSkip } from './sourceCooldown.js';
import { bindModelGroupSession, claimModelGroupAlignment, clearModelGroupAlignments, clearModelGroupRecoveryTarget, isModelGroupSessionDetachedForDispatch, markModelGroupRecoveryTarget, readModelGroupBindingForDispatch, readModelGroupSessionBinding, targetMatchesPickedKey } from './sessionBindings.js';
import { currentCodexAccountReadRetryIdentity, type IsAwaitingCodexAccount } from '../subscription-accounts/accountServiceError.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type {
  ModelGroupTurnContext,
  ModelGroupTurnCurrentRoute,
  ModelGroupTurnDecision,
  ModelGroupTurnDecisionSwitch,
  ModelGroupTurnSwitchNoteDetail,
  ScheduledOfflineRecovery,
} from './turnRouting.js';

const log = createLogger('model-groups:turn-routing');

export function messageContainsImage(message: unknown, persistUserMessageContent?: unknown): boolean {
  if (message && typeof message === 'object') {
    const content = (message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image') {
          return true;
        }
      }
    }
  }
  if (typeof persistUserMessageContent === 'string' && persistUserMessageContent.startsWith('{')) {
    try {
      const parsed = JSON.parse(persistUserMessageContent) as {
        images?: unknown[];
        files?: Array<{ category?: unknown }>;
      };
      if (Array.isArray(parsed.images) && parsed.images.length > 0) return true;
      if (Array.isArray(parsed.files) && parsed.files.some((f) => f?.category === 'image')) return true;
    } catch {
    }
  }
  return false;
}

export interface RunModelGroupBeforeSendSessionRow {
  source?: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  model?: string | null;
  effort?: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  readOnlyLocal?: boolean;
  sdkSessionId?: string | null;
  lastTurnEndedAt?: number | null;
  contextTokens?: number | null;
  contextWindow?: number | null;
  scheduledModelBaseline?: string | null;
  permissionMode?: string | null;
}

export interface RunModelGroupBeforeSendPorts {
  readSession(sessionId: string): Promise<RunModelGroupBeforeSendSessionRow | null>;
  readBotProfileModelGroup?(sessionId: string): Promise<ModelGroupSelection | null>;
  readTaskAccount?(sessionId: string, providerId: string, nativeSessionId?: string | null): string | undefined;
  readNativeAccount?(providerId: string, nativeSessionId: string): string | undefined;
  clearPreparedTaskAccount?(sessionId: string, providerId: string): Promise<boolean>;
  providerAccountSlot?(providerId: string): string | null;
  isAwaitingCodexAccount?: IsAwaitingCodexAccount;
  evaluateTurnRouting(
    sessionId: string,
    current: ModelGroupTurnCurrentRoute,
    turn: ModelGroupTurnContext,
  ): Promise<ModelGroupTurnDecision>;
  readDeferredChoice?(sessionId: string): Promise<StoredSessionModelChoice | null>;
  clearDeferredChoice?(sessionId: string, expected: string): Promise<boolean>;
  restoreScheduledBaseline?(sessionId: string): Promise<void>;
  retireScheduledBaseline?(
    sessionId: string,
    expectedBaseline: string,
    target: {
      agentKind: ModelGroupAgentKind;
      providerId: string;
      model: string;
      agentDeviceId: string | null;
    },
    assertCurrent?: () => void,
  ): Promise<boolean>;
  retargetScheduledBaseline?(
    sessionId: string,
    expectedBaseline: string,
    target: {
      agentKind: MakerEngineKindWire;
      providerId: string;
      model: string;
      agentDeviceId: string | null;
      accountId?: string;
    },
    assertCurrent?: () => void,
  ): Promise<boolean>;
  commitUnchangedDeferredChoice?(sessionId: string, commit: SessionModelChoiceCommit): Promise<void>;
  settleAppliedChoice?(sessionId: string): Promise<void>;
  resolveDeferredSelection?(request: ModelGroupResolveRequest, limits?: { readOnlyLocal?: boolean }): Promise<ModelGroupResolveResult>;
  commitDeferredSelection?(decisionId: string): void;
  applySameEngineRoute(params: {
    modelChoiceCommit?: SessionModelChoiceCommit;
    sessionId: string;
    model: string;
    providerId: string;
    effort: string | null;
    fastMode: boolean | 'ultrafast';
    effortExplicit?: boolean;
    fastExplicit?: boolean;
    applyingUnattendedSelection: true;
    routeChangeAttribution: Required<SessionRuntimeRouteChangeAttribution>;
  }): Promise<{
    deferred?: boolean;
    superseded?: boolean;
    persistedRoute?: boolean;
    effectiveModelId?: string;
    effectiveProviderId?: string | null;
    contextWindowConfirmationRequired?: number;
  }>;
  performCrossSwitch(params: {
    modelChoiceCommit?: SessionModelChoiceCommit;
    sessionId: string;
    targetAgentKind: EngineKind;
    agentDeviceId: string | null;
    model: string;
    providerId: string;
    effort?: string;
    fastMode?: boolean | 'ultrafast';
    fastModeCarried?: true;
    skipBootstrap: boolean;
    routeChangeAttribution: Required<SessionRuntimeRouteChangeAttribution>;
    accountId?: string;
    accountChanges?: boolean;
    commitLocalRoute?(): void;
  }): Promise<{ switched: boolean }>;
  usesLocalSubscriptionAccounts?(providerId: string): boolean;
  pinLocalSource?(sessionId: string, route: { providerId: string; accountId?: string }): Promise<void> | void;
  releaseLocalProviderGroup?(sessionId: string, providerId: string): Promise<void> | void;
  releaseForeignProviderGroup?(sessionId: string, target: { agentDeviceId: string | null; providerId: string }): Promise<void> | void;
  writeSwitchNote?(sessionId: string, note: ModelGroupRouteNote, clientId: string): Promise<void>;
  describeCause?(cause: ModelGroupTurnDecisionSwitch['cause'], detail?: ModelGroupTurnSwitchNoteDetail): string;
  onSwitchCandidateFailed?(target: ModelGroupTurnDecisionSwitch['target'], error: unknown): void;
  commitRoutePick(decisionId: string): void;
  runAsOwner?<T>(work: () => Promise<T>): Promise<T>;
  bootstrapSwitchedSession?(sessionId: string): Promise<void>;
  assertRouteCurrent?(): void;
}

const DEFAULT_CAUSE_LABELS: Record<ModelGroupTurnDecisionSwitch['cause'], string> = {
  'preflight-unavailable': 'Current source unavailable before send',
  'source-disabled': 'Source disabled',
  'image-input': 'Switched to a vision-capable source for images',
  'cache-expired': 'Re-evaluated after prompt cache expired',
  alignment: 'Adjusted to match the route ratio',
};

export function describeModelGroupTurnSwitchCause(
  translate: (key: string) => string,
  cause: ModelGroupTurnDecisionSwitch['cause'],
  detail?: ModelGroupTurnSwitchNoteDetail,
): string {
  if (cause === 'alignment' && detail?.destination) {
    const { source, destination } = detail;
    return translate('modelGroups.turnSwitch.alignment')
      .replace(/\{\{(from|to)\}\}/g, (_, which) => which === 'from' ? source : destination);
  }
  if (cause === 'alignment') return DEFAULT_CAUSE_LABELS.alignment;
  if (cause === 'preflight-unavailable' && detail?.cooldown) {
    return modelGroupWhyText(
      { ...detail.cooldown, why: 'cooldown', quota: null },
      (key, values) => translate(key).replace(/\{\{(\w+)\}\}/g, (match, name: string) => String(values?.[name] ?? match)),
      'en',
    );
  }
  if (cause === 'preflight-unavailable') return translate('modelGroups.turnSwitch.preflightUnavailable');
  if (cause === 'image-input') return translate('modelGroups.turnSwitch.imageInput');
  if (cause === 'cache-expired') return translate('modelGroups.turnSwitch.cacheExpired');
  const key = detail?.disabledModel
    ? (detail.usesCredits ? 'modelGroups.turnSwitch.modelDisabledCredits' : 'modelGroups.turnSwitch.modelDisabled')
    : (detail?.usesCredits ? 'modelGroups.turnSwitch.sourceDisabledCredits' : 'modelGroups.turnSwitch.sourceDisabled');
  return translate(key).replaceAll('{{source}}', detail?.source ?? '');
}

type ModelGroupSwitchNote = Pick<ModelGroupTurnDecisionSwitch, 'cause' | 'groupName' | 'fromLabel' | 'toLabel' | 'fromSource' | 'toSource' | 'usesCredits' | 'disabledModel' | 'cooldown'> & {
  target: Pick<ModelGroupTurnDecisionSwitch['target'], 'effort'>;
};

function describeSwitchReason(
  ports: Pick<RunModelGroupBeforeSendPorts, 'describeCause'>,
  decision: ModelGroupSwitchNote,
): string {
  if (decision.cause === 'alignment' && ports.describeCause) {
    return ports.describeCause(decision.cause, {
      source: decision.fromSource ?? decision.fromLabel,
      destination: decision.toSource ?? decision.toLabel,
    });
  }
  if (decision.cooldown && ports.describeCause) {
    const { modelName } = decision.cooldown;
    return `${modelName} → ${ports.describeCause(decision.cause, { source: modelName, cooldown: decision.cooldown })}`;
  }
  if (decision.cause === 'source-disabled' && ports.describeCause) {
    return ports.describeCause(decision.cause, {
      source: decision.fromSource ?? decision.groupName,
      ...(decision.disabledModel ? { disabledModel: true } : {}),
      ...(decision.usesCredits ? { usesCredits: true } : {}),
    });
  }
  return `${decision.fromLabel} → ${ports.describeCause?.(decision.cause) ?? DEFAULT_CAUSE_LABELS[decision.cause]}`;
}

export async function writeModelGroupSwitchNote(
  ports: Pick<RunModelGroupBeforeSendPorts, 'writeSwitchNote' | 'describeCause'>,
  sessionId: string,
  decision: ModelGroupSwitchNote,
): Promise<void> {
  if (!ports.writeSwitchNote) return;
  const note: ModelGroupRouteNote = {
    pluginName: decision.groupName,
    outcome: 'routed',
    modelName: decision.toLabel,
    ...(decision.target.effort ? { effort: decision.target.effort } : {}),
    reason: describeSwitchReason(ports, decision),
    source: 'model-group',
  };
  await ports.writeSwitchNote(sessionId, note, `model-group-turn:${sessionId}:${randomUUID()}`).catch((error) => {
    log.warn('model group mid-task switch note failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

function asModelGroupAgentKind(value: string | null | undefined): ModelGroupAgentKind | null {
  if (value === 'cc' || value === 'claude-code') return 'cc';
  if (value === 'codex' || value === 'pi' || value === 'acp') return value;
  return null;
}

function configuredBaselineKey(
  baseline: { agentKind: string; providerId?: string | null; model: string; agentDeviceId?: string | null; accountId?: string | null },
  selection: ModelGroupSelection,
  agentKind: ModelGroupAgentKind,
  rowDeviceId: string | null | undefined,
  currentPickedKey?: string,
  preferExplicit = false,
): string {
  const deviceId = baseline.agentDeviceId !== undefined ? baseline.agentDeviceId : rowDeviceId;
  const canonical = modelGroupCandidateKey({
    agentKind,
    providerId: baseline.providerId ?? '',
    model: baseline.model,
    agentDeviceId: deviceId ?? undefined,
  });
  if (!baseline.accountId) return canonical;
  const config = readModelGroupsConfigForSelected();
  const route = findModelGroupRoute(config, selection);
  const candidates = route ? expandMergedSources(route, config).candidates : [];
  const matches = candidates.filter(candidate =>
    modelGroupCandidateBaseKey(modelGroupCandidateKey(candidate)) === modelGroupCandidateBaseKey(canonical));
  const explicitAccount = matches.some(candidate => candidate.accountId === baseline.accountId);
  const accountless = matches.some(candidate => !candidate.accountId);
  if (explicitAccount && (!accountless || currentPickedKey !== canonical || preferExplicit)) {
    return modelGroupCandidateKey({
      agentKind,
      providerId: baseline.providerId ?? '',
      model: baseline.model,
      agentDeviceId: deviceId ?? undefined,
      accountId: baseline.accountId,
    });
  }
  if (accountless || matches.length > 0) return canonical;
  return modelGroupCandidateKey({
    agentKind,
    providerId: baseline.providerId ?? '',
    model: baseline.model,
    agentDeviceId: deviceId ?? undefined,
    accountId: baseline.accountId,
  });
}

export type ScheduledGroupRecovery = string | ScheduledOfflineRecovery;

export async function recoverScheduledGroupBeforeSend(
  sessionId: string,
  recovery: ScheduledGroupRecovery,
  signal: AbortSignal | undefined,
  run: (options: Parameters<typeof runModelGroupBeforeSend>[2]) => Promise<{ switched: boolean }>,
): Promise<boolean> {
  const recover = async () => {
    signal?.throwIfAborted();
    const result = await run({
      scheduled: true,
      bootstrapAfterSwitch: false,
      forceCurrentUnavailable: true,
      signal,
      ...(typeof recovery === 'string'
        ? { fallbackSelection: { type: 'route' as const, id: recovery } }
        : { scheduledOffline: recovery }),
    });
    return result.switched;
  };
  return typeof recovery === 'string' ? withSendToSessionLock(sessionId, recover) : recover();
}

export async function runModelGroupBeforeSend(
  ports: RunModelGroupBeforeSendPorts,
  sessionId: string,
  options: {
    hasImages?: boolean;
    autoResume?: boolean;
    bootstrapAfterSwitch?: boolean;
    scheduled?: boolean;
    fallbackSelection?: ModelGroupSelection;
    scheduledOffline?: ScheduledOfflineRecovery;
    forceCurrentUnavailable?: boolean;
    hardDisabledOnly?: boolean;
    expectedScheduledBaseline?: string;
    signal?: AbortSignal;
  } = {},
): Promise<{ switched: boolean; decision?: ModelGroupTurnDecisionSwitch }> {
  if (options.signal?.aborted) return { switched: false };

  let applyingDeferredChoice = false;
  let hardBlocked = false;
  let bindingBlocked = false;
  let unsavedRetirement = false;
  let retainAlignment = false;
  const execute = async (): Promise<{ switched: boolean; decision?: ModelGroupTurnDecisionSwitch }> => {
    const row = await ports.readSession(sessionId);
    const offline = options.scheduledOffline;
    if (offline && (row?.agentDeviceId !== offline.failedDeviceId || row.remoteHostId || row.scheduledModelBaseline)) {
      return { switched: false };
    }
    const expectedBaseline = options.expectedScheduledBaseline;
    const restoringDisabledBaseline = options.hardDisabledOnly === true && expectedBaseline !== undefined;
    const scheduledBaselineHold = !!(row?.scheduledModelBaseline && options.scheduled && !options.forceCurrentUnavailable && !restoringDisabledBaseline);
    const baselineConflict = () => new ScheduledModelSelectionBusyError('Scheduled model selection changed during source recovery');
    if (expectedBaseline !== undefined && expectedBaseline !== row?.scheduledModelBaseline) throw baselineConflict();
    const binding = await readModelGroupBindingForDispatch(sessionId);
    const stored = ports.readDeferredChoice ? await ports.readDeferredChoice(sessionId) : null;
    if (restoringDisabledBaseline && stored) throw baselineConflict();
    if ((options.hardDisabledOnly || offline) && stored) return { switched: false };
    const readRestorationState = async () => {
      try {
        const current = await ports.readSession(sessionId);
        return { current, pending: await ports.readDeferredChoice?.(sessionId) };
      } catch {
        throw baselineConflict();
      }
    };
    const assertRestorationBindingCurrent = () => {
      const saved = readModelGroupSessionBinding(sessionId, { repair: false });
      if (!binding || !saved || saved.at !== binding.at || saved.pickedKey !== binding.pickedKey
        || saved.manualChoiceRevision !== binding.manualChoiceRevision
        || saved.selection.type !== binding.selection.type || saved.selection.id !== binding.selection.id
        || (saved.selection.deviceId ?? null) !== (binding.selection.deviceId ?? null)) throw baselineConflict();
    };
    const assertRestorationCurrent = async () => {
      const { current, pending } = await readRestorationState();
      if (current?.scheduledModelBaseline !== expectedBaseline || pending) throw baselineConflict();
      assertRestorationBindingCurrent();
    };
    const deferred = stored?.choice.kind === 'route' ? stored.choice : undefined;
    applyingDeferredChoice = !!stored;
    if (stored?.choice.kind === 'manual' || (deferred && !ports.resolveDeferredSelection)) {
      throwIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed; retry with the latest selection');
    }
    if (stored?.choice.kind === 'applied') {
      await ports.settleAppliedChoice?.(sessionId);
      applyingDeferredChoice = false;
      if (row?.scheduledModelBaseline) return { switched: false };
    }
    if (!row || ((!row.model || !row.providerId) && !applyingDeferredChoice)) return { switched: false };
    const agentKind = asModelGroupAgentKind(row.agentKind);
    if (!agentKind) return { switched: false };

    const savedScheduledBaseline = !deferred && row.scheduledModelBaseline
      ? parseScheduledModelBaseline(row.scheduledModelBaseline)
      : null;
    if (!deferred && row.scheduledModelBaseline && (!savedScheduledBaseline || savedScheduledBaseline.pendingBotProfileVersion)) {
      return { switched: false };
    }
    const recoveringScheduledBaseline = savedScheduledBaseline !== null;
    const liveAccountId = !row.agentDeviceId && row.providerId
      ? row.sdkSessionId && ports.readNativeAccount
        ? ports.readNativeAccount(row.providerId, row.sdkSessionId)
        : ports.readTaskAccount?.(sessionId, row.providerId, row.sdkSessionId)
      : undefined;
    const priorAccounts = savedScheduledBaseline?.priorTaskAccounts;
    const exactPrior = savedScheduledBaseline?.providerId ? priorAccounts?.[savedScheduledBaseline.providerId] : undefined;
    const baselineSlot = exactPrior === undefined && savedScheduledBaseline?.providerId
      ? ports.providerAccountSlot?.(savedScheduledBaseline.providerId) : null;
    const slotPrior = baselineSlot
      ? Object.entries(priorAccounts ?? {}).find(([providerId]) => ports.providerAccountSlot?.(providerId) === baselineSlot)?.[1]
      : undefined;
    const restoredAccountId = exactPrior !== undefined ? exactPrior : slotPrior;
    const baselineKey = savedScheduledBaseline ? modelGroupCandidateKey({
      agentKind: asModelGroupAgentKind(makerToDbEngineKind(savedScheduledBaseline.agentKind)) ?? agentKind,
      providerId: savedScheduledBaseline.providerId ?? '',
      model: savedScheduledBaseline.model,
      agentDeviceId: savedScheduledBaseline.agentDeviceId !== undefined
        ? savedScheduledBaseline.agentDeviceId : (row.agentDeviceId ?? undefined),
    }) : undefined;
    const bindingAccountId = binding && baselineKey
      && modelGroupCandidateBaseKey(binding.pickedKey) === modelGroupCandidateBaseKey(baselineKey)
      ? modelGroupCandidateAccountId(binding.pickedKey) : undefined;
    const baselineAccountId = savedScheduledBaseline?.accountId !== undefined
      ? (savedScheduledBaseline.accountId ?? undefined)
      : (bindingAccountId ?? restoredAccountId);
    const baselineRouteMatchesRow = !!savedScheduledBaseline
      && asModelGroupAgentKind(row.agentKind) === asModelGroupAgentKind(makerToDbEngineKind(savedScheduledBaseline.agentKind))
      && (row.providerId ?? '') === (savedScheduledBaseline.providerId ?? '')
      && (row.model ?? '') === savedScheduledBaseline.model
      && (row.agentDeviceId ?? null) === (savedScheduledBaseline.agentDeviceId === undefined
        ? (row.agentDeviceId ?? null) : savedScheduledBaseline.agentDeviceId)
      && (!!savedScheduledBaseline.agentDeviceId || baselineAccountId === undefined
        || (liveAccountId ?? null) === baselineAccountId);
    const baselineMatchesRow = baselineRouteMatchesRow
      && (row.effort || null) === (savedScheduledBaseline.effort ?? null)
      && (row.fastMode ?? false) === (savedScheduledBaseline.fastMode ?? false)
      && (savedScheduledBaseline.permissionMode === undefined
        || savedScheduledBaseline.permissionMode === row.permissionMode);

    const detached = await isModelGroupSessionDetachedForDispatch(sessionId);
    if (offline && detached) return { switched: false };
    const current: ModelGroupTurnCurrentRoute = {
      source: row.source,
      agentKind,
      providerId: row.providerId ?? '',
      model: row.model ?? '',
      agentDeviceId: row.agentDeviceId ?? null,
      effort: row.effort ?? null,
      fastMode: row.fastMode ?? false,
      remoteHostId: row.remoteHostId ?? null,
      ...(row.readOnlyLocal ? { readOnlyLocal: true } : {}),
      sdkSessionId: row.sdkSessionId ?? null,
      lastTurnEndedAt: row.lastTurnEndedAt ?? null,
      contextTokens: row.contextTokens ?? null,
      contextWindow: row.contextWindow ?? null,
    };
    const evaluationCurrent: ModelGroupTurnCurrentRoute = recoveringScheduledBaseline && !options.forceCurrentUnavailable
      ? {
          ...current,
          agentKind: makerToDbEngineKind(savedScheduledBaseline.agentKind),
          providerId: savedScheduledBaseline.providerId ?? '',
          model: savedScheduledBaseline.model,
          agentDeviceId: savedScheduledBaseline.agentDeviceId !== undefined
            ? savedScheduledBaseline.agentDeviceId
            : (row.agentDeviceId ?? null),
          effort: savedScheduledBaseline.effort ?? null,
          fastMode: savedScheduledBaseline.fastMode,
        }
      : current;
    if (!options.forceCurrentUnavailable && !restoringDisabledBaseline && !deferred && binding) {
      const liveAgentKind = asModelGroupAgentKind(row.agentKind);
      const liveKey = liveAgentKind ? modelGroupCandidateKey({
        agentKind: liveAgentKind,
        providerId: row.providerId ?? '',
        model: row.model ?? '',
        agentDeviceId: row.agentDeviceId ?? undefined,
        accountId: liveAccountId,
      }) : null;
      const baselineExactKey = savedScheduledBaseline ? modelGroupCandidateKey({
        agentKind: asModelGroupAgentKind(makerToDbEngineKind(savedScheduledBaseline.agentKind)) ?? agentKind,
        providerId: savedScheduledBaseline.providerId ?? '',
        model: savedScheduledBaseline.model,
        agentDeviceId: savedScheduledBaseline.agentDeviceId !== undefined
          ? savedScheduledBaseline.agentDeviceId ?? undefined
          : (row.agentDeviceId ?? undefined),
        accountId: baselineAccountId,
      }) : undefined;
      const baselineRetargeted = !savedScheduledBaseline || baselineExactKey !== binding.pickedKey;
      const markedKey = binding.recoveryTargetKey;
      const markedMatchesLive = !!liveKey && !!markedKey && (markedKey === liveKey
        || (modelGroupCandidateAccountId(markedKey) === undefined
          && modelGroupCandidateBaseKey(liveKey) === markedKey
          && liveKey !== binding.pickedKey));
      if (liveKey && markedMatchesLive && (!binding.alignment || !row.scheduledModelBaseline)) {
        if (savedScheduledBaseline && row.scheduledModelBaseline) {
          if (!ports.retireScheduledBaseline) return { switched: false };
          ports.assertRouteCurrent?.();
          const retireTarget = {
            agentKind: liveAgentKind!,
            providerId: row.providerId ?? '',
            model: row.model ?? '',
            agentDeviceId: row.agentDeviceId ?? null,
          };
          let retired = false;
          try {
            retired = ports.assertRouteCurrent
              ? await ports.retireScheduledBaseline(sessionId, row.scheduledModelBaseline, retireTarget, ports.assertRouteCurrent)
              : await ports.retireScheduledBaseline(sessionId, row.scheduledModelBaseline, retireTarget);
          } catch (error) {
            ports.assertRouteCurrent?.();
            log.warn('model group failed to retire scheduled baseline after switch', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            unsavedRetirement = true;
            throwIpcError('HARNESS_SWITCH_NOT_READY', 'The scheduled model has not been retired; retry the send');
          }
          if (!retired) {
            unsavedRetirement = true;
            throwIpcError('HARNESS_SWITCH_NOT_READY', 'The scheduled model has not been retired; retry the send');
          }
        }
        if (options.signal?.aborted) return { switched: false };
        ports.assertRouteCurrent?.();
        const latest = await readModelGroupBindingForDispatch(sessionId);
        if (!latest || latest.recoveryTargetKey !== markedKey || latest.pickedKey !== binding.pickedKey) {
          throw new ScheduledModelSelectionBusyError('Scheduled model recovery is pending; retry the send');
        }
        ports.assertRouteCurrent?.();
        const saved = bindModelGroupSession(sessionId, latest.selection, markedKey!, Date.now(), {
          ...(latest.taskEffort ? { taskEffort: true, taskEffortLevel: latest.taskEffortLevel } : {}),
          ...reconcileAlignmentOptions(latest, markedKey!),
        });
        if (!saved) {
          bindingBlocked = true;
          throwIpcError('PRECONDITION_FAILED', 'The selected route could not be saved');
        }
        return execute();
      }
      if (markedKey && !binding.alignment && !markedMatchesLive) {
        ports.assertRouteCurrent?.();
        await ports.clearPreparedTaskAccount?.(sessionId, savedScheduledBaseline?.providerId ?? row.providerId ?? '');
        ports.assertRouteCurrent?.();
        if (!clearModelGroupRecoveryTarget(sessionId)) {
          throw new ScheduledModelSelectionBusyError('The model group recovery marker could not be cleared; retry the send');
        }
        return execute();
      }
      if (liveKey && baselineRetargeted) {
        const aligned = binding.alignment;
        const alignedMatchesLive = !!aligned && (aligned.targetKey === liveKey
          || (modelGroupCandidateAccountId(aligned.targetKey) === undefined
            && modelGroupCandidateBaseKey(liveKey) === aligned.targetKey
            && liveKey !== binding.pickedKey));
        const baselineAccountKey = savedScheduledBaseline && baselineKey
          ? configuredBaselineKey(
              savedScheduledBaseline,
              binding.selection,
              asModelGroupAgentKind(makerToDbEngineKind(savedScheduledBaseline.agentKind)) ?? agentKind,
              row.agentDeviceId,
              binding.pickedKey,
              !!binding.undoneAlignmentId,
            )
          : baselineKey;
        const recoveredKey = savedScheduledBaseline
          ? (baselineRouteMatchesRow ? (alignedMatchesLive ? aligned!.targetKey : baselineAccountKey) : null)
          : (alignedMatchesLive ? aligned!.targetKey : markedMatchesLive ? markedKey! : null);
        const canonicalAccountless = modelGroupCandidateBaseKey(binding.pickedKey)
            === modelGroupCandidateBaseKey(liveKey)
          && modelGroupCandidateAccountId(binding.pickedKey) === undefined
          && !!recoveredKey && modelGroupCandidateAccountId(recoveredKey) === undefined;
        if (!canonicalAccountless && (!aligned || alignedMatchesLive) && recoveredKey
          && (recoveredKey !== binding.pickedKey || (alignedMatchesLive && aligned))) {
          if (options.signal?.aborted) return { switched: false };
          ports.assertRouteCurrent?.();
          const saved = bindModelGroupSession(sessionId, binding.selection, recoveredKey, Date.now(), {
            ...(alignedMatchesLive ? { completeAlignment: aligned! } : {}),
            ...(binding.taskEffort ? { taskEffort: true, taskEffortLevel: binding.taskEffortLevel } : {}),
          });
          if (!saved) {
            bindingBlocked = true;
            throwIpcError('PRECONDITION_FAILED', 'The selected route could not be saved');
          }
          return execute();
        }
      }
    }
    if (scheduledBaselineHold && !binding?.alignment && !baselineMatchesRow) {
      applyingDeferredChoice = false;
      return { switched: false };
    }
    if (scheduledBaselineHold && !baselineMatchesRow) {
      if (!binding?.alignment || !savedScheduledBaseline) return { switched: false };
      const alignment = binding.alignment;
      if (modelGroupAlignmentExpired(alignment, Date.now())) {
        ports.assertRouteCurrent?.();
        clearModelGroupAlignments(alignment.routeId, alignment.id, sessionId);
        return { switched: false };
      }
      const liveAgentKind = asModelGroupAgentKind(row.agentKind);
      if (!liveAgentKind) return { switched: false };
      const liveKey = modelGroupCandidateKey({
        agentKind: liveAgentKind,
        providerId: row.providerId ?? '',
        model: row.model ?? '',
        agentDeviceId: row.agentDeviceId ?? undefined,
        accountId: liveAccountId,
      });
      const targetIsAccountless = modelGroupCandidateAccountId(alignment.targetKey) === undefined;
      const targetMatchesLive = alignment.targetKey === liveKey
        || (targetIsAccountless && modelGroupCandidateBaseKey(liveKey) === alignment.targetKey
          && (liveKey !== binding.pickedKey || !baselineMatchesRow));
      if (!targetMatchesLive
        && !(targetIsAccountless && modelGroupCandidateBaseKey(liveKey) === alignment.targetKey
          && liveKey === binding.pickedKey)) return { switched: false };
      if (targetMatchesLive) {
        const validation = await ports.evaluateTurnRouting(sessionId, evaluationCurrent, {
          hasImages: options.hasImages === true,
          autoResume: options.autoResume === true,
          scheduled: true,
          alignmentOnly: true,
          useBindingAccount: true,
          ...(ports.assertRouteCurrent ? { assertRouteCurrent: ports.assertRouteCurrent } : {}),
        });
        if (validation.action !== 'switch' || validation.cause !== 'alignment') return { switched: false };
        if (options.signal?.aborted) return { switched: false };
        ports.assertRouteCurrent?.();
        const release = claimModelGroupAlignment(sessionId, alignment);
        if (!release) return { switched: false };
        try {
          const alignmentAccountId = modelGroupCandidateAccountId(alignment.targetKey);
          const retargetAccountId = alignmentAccountId
            ?? (alignment.targetKey === liveKey ? liveAccountId : undefined);
          const retargetTarget = {
            agentKind: dbToMakerEngineKind(row.agentKind),
            providerId: row.providerId ?? '',
            model: row.model ?? '',
            agentDeviceId: row.agentDeviceId ?? null,
            ...(retargetAccountId ? { accountId: retargetAccountId } : {}),
          };
          let retargeted = false;
          try {
            retargeted = await (ports.assertRouteCurrent
              ? ports.retargetScheduledBaseline?.(sessionId, row.scheduledModelBaseline!, retargetTarget, ports.assertRouteCurrent)
              : ports.retargetScheduledBaseline?.(sessionId, row.scheduledModelBaseline!, retargetTarget)) ?? false;
          } catch (error) {
            ports.assertRouteCurrent?.();
            log.warn('model group failed to retarget scheduled baseline', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            bindingBlocked = true;
            throwIpcError('PRECONDITION_FAILED', 'The scheduled baseline could not be retargeted');
          }
          if (!retargeted) {
            bindingBlocked = true;
            throwIpcError('PRECONDITION_FAILED', 'The scheduled baseline could not be retargeted');
          }
          ports.assertRouteCurrent?.();
          const saved = bindModelGroupSession(sessionId, binding.selection, alignment.targetKey, Date.now(), {
            completeAlignment: alignment,
            ...(binding.taskEffort ? { taskEffort: true, taskEffortLevel: binding.taskEffortLevel } : {}),
          });
          if (!saved) {
            bindingBlocked = true;
            throwIpcError('PRECONDITION_FAILED', 'The selected route could not be saved');
          }
          return { switched: false };
        } finally {
          release();
        }
      }
    }

    const baselineSelection = options.forceCurrentUnavailable && savedScheduledBaseline && binding
      && targetMatchesPickedKey(binding.pickedKey, {
        ...savedScheduledBaseline,
        agentDeviceId: savedScheduledBaseline.agentDeviceId === undefined ? row.agentDeviceId : savedScheduledBaseline.agentDeviceId,
      }) ? binding.selection : null;
    const overrideSelection = detached ? null : baselineSelection ?? (
      row.source === 'bot' ? await ports.readBotProfileModelGroup?.(sessionId).catch(() => null) : null
    ) ?? options.fallbackSelection ?? null;
    const excludedCandidateKeys = new Set(options.autoResume
      ? getSessionRuntimeControlSnapshot(sessionId).visitedRoutes.map(key => key.replace(/^claude-code\u0000/, 'cc\u0000'))
      : []);
    let decision: ModelGroupTurnDecision;
    let decisionId: string | undefined;
    let deferredBindingOptions: { taskEffort: boolean; taskEffortLevel?: string } | undefined;
    if (deferred && stored && ports.resolveDeferredSelection) {
      const explicitDeferredTaskEffort = deferred.options.taskEffort === true && !!deferred.options.effort;
      const keepTaskEffort = !deferred.options.effort && !explicitDeferredTaskEffort
        && binding?.taskEffort && binding.selection.type === deferred.selection.type
        && binding.selection.id === deferred.selection.id && binding.selection.deviceId === deferred.selection.deviceId
        && deferred.options.taskEffort !== undefined;
      const effectiveDeferredEffort = explicitDeferredTaskEffort
        ? deferred.options.effort
        : keepTaskEffort
          ? (binding?.taskEffortLevel ?? current.effort ?? undefined)
          : deferred.options.effort;
      const useTaskEffort = explicitDeferredTaskEffort || !!keepTaskEffort;
      deferredBindingOptions = useTaskEffort
        ? { taskEffort: true, ...(effectiveDeferredEffort ? { taskEffortLevel: effectiveDeferredEffort } : {}) }
        : { taskEffort: false };
      const resolved = await ports.resolveDeferredSelection({
        selection: deferred.selection,
        ...(row.remoteHostId ? { sshHostId: row.remoteHostId } : {}),
        ...(deferred.options.location ? { location: deferred.options.location } : {}),
        context: {
          effort: effectiveDeferredEffort,
          ...(useTaskEffort ? { taskEffort: true } : {}),
          fastMode: deferred.options.fastMode || undefined,
          ...(options.hasImages ? { hasImages: true } : {}),
          ...(options.scheduled ? { scheduled: true } : {}),
        },
      }, row.readOnlyLocal ? { readOnlyLocal: true } : undefined);
      options.signal?.throwIfAborted();
      if (resolved.outcome === 'missing' && !isExpandedModelGroupId(deferred.selection.id)) {
        if (!await ports.clearDeferredChoice?.(sessionId, stored.raw)) {
          throwIpcError('HARNESS_SWITCH_NOT_READY', 'Model selection changed; retry with the latest selection');
        }
        if (row.scheduledModelBaseline) {
          await ports.restoreScheduledBaseline?.(sessionId);
          if ((await ports.readSession(sessionId))?.scheduledModelBaseline) {
            throwIpcError('HARNESS_SWITCH_NOT_READY', 'The scheduled model has not been restored; retry the send');
          }
        }
        return { switched: false };
      }
      if (resolved.outcome !== 'routed') {
        const reasons = [...new Set(resolved.trace.filter(entry => entry.state === 'skipped').map(entry => entry.why))];
        throwIpcError('MODEL_SELECTION_UNAVAILABLE', formatUnavailableModelGroup(resolved.groupName, reasons));
      }
      const target = { ...resolved.route, agentDeviceId: resolved.route.agentDeviceId ?? null };
      const targetFastMode = deferred.options.fastMode === false ? false : target.fastMode;
      decisionId = resolved.decisionId;
      const currentAccountId = current.providerId
        ? ports.readTaskAccount?.(sessionId, current.providerId, current.sdkSessionId)
        : undefined;
      const pickedKey = modelGroupCandidateKey(resolved.route);
      const savedPermission = parseScheduledModelBaseline(row.scheduledModelBaseline)?.permissionMode;
      const override = getSessionRuntimeControlSnapshot(sessionId).effectiveOverride;
      const runtimeMatches = !override || (targetMatchesPickedKey(pickedKey, override)
        && override.effort === current.effort && override.fastMode === current.fastMode);
      if (runtimeMatches && targetMatchesPickedKey(pickedKey, { ...current, accountId: currentAccountId }) &&
          (target.accountId ?? null) === (currentAccountId ?? null) &&
          (savedPermission === undefined || savedPermission === row.permissionMode) &&
          (!target.effort || target.effort === current.effort) &&
          (targetFastMode === undefined || targetFastMode === current.fastMode)) {
        await ports.commitUnchangedDeferredChoice?.(sessionId, {
          expected: stored.raw, scheduledBaseline: row.scheduledModelBaseline,
          binding: { selection: deferred.selection, pickedKey, options: deferredBindingOptions },
        });
        await ports.settleAppliedChoice?.(sessionId);
        if (!target.agentDeviceId) {
          await ports.releaseLocalProviderGroup?.(sessionId, target.providerId);
        } else {
          await ports.releaseForeignProviderGroup?.(sessionId, {
            agentDeviceId: target.agentDeviceId,
            providerId: target.providerId,
          });
        }
        if (decisionId) ports.commitDeferredSelection?.(decisionId);
        return { switched: false };
      }
      const crossEngine = target.agentKind !== current.agentKind ||
        (target.agentKind === 'acp' && target.providerId !== current.providerId);
      const crossLocation = target.agentDeviceId !== current.agentDeviceId;
      decision = {
        action: 'switch', cause: 'preflight-unavailable', selection: deferred.selection,
        groupName: resolved.groupName, fromLabel: current.model, toLabel: resolved.modelName, target, crossEngine, crossLocation,
        ...(target.accountId && !crossLocation && current.providerId === target.providerId &&
          target.accountId !== currentAccountId ? { crossAccount: true } : {}),
      };
    } else {
      decision = await ports.evaluateTurnRouting(sessionId, evaluationCurrent, {
        hasImages: options.hasImages === true,
        autoResume: options.autoResume === true,
        scheduled: options.scheduled === true,
        overrideSelection,
        ...(excludedCandidateKeys.size > 0 ? { excludedCandidateKeys } : {}),
        ...(offline ? { scheduledOffline: offline } : {}),
        ...(options.forceCurrentUnavailable ? { forceCurrentUnavailable: true } : {}),
        ...(scheduledBaselineHold ? { alignmentOnly: true } : {}),
        ...(scheduledBaselineHold || binding?.alignment ? { useBindingAccount: true } : {}),
        ...(ports.assertRouteCurrent ? { assertRouteCurrent: ports.assertRouteCurrent } : {}),
        ...(options.hardDisabledOnly ? { hardDisabledOnly: true } : {}),
      });
    }

    if (scheduledBaselineHold && (decision.action !== 'switch' || decision.cause !== 'alignment')) {
      return { switched: false };
    }

    const applySwitchDecision = async (
      switchDecision: ModelGroupTurnDecisionSwitch,
    ): Promise<{ switched: boolean; decision?: ModelGroupTurnDecisionSwitch; stopRetry?: true }> => {
      const targetMakerAgent = dbToMakerEngineKind(switchDecision.target.agentKind);
      let committedModel = switchDecision.target.model;
      let committedProviderId = switchDecision.target.providerId;
      let switched = false;
      let stopRetry = false;
      let deferredBootstrap = false;
      const selectedFastMode = deferred?.options.fastMode === false ? false : switchDecision.target.fastMode;
      const fallbackFastMode = recoveringScheduledBaseline
        ? savedScheduledBaseline.fastMode
        : (row.fastMode ?? false);
      const leavesPluginSpeed = (evaluationCurrent.agentKind === 'acp' || switchDecision.target.agentKind === 'acp')
        && !isSamePluginEngine(evaluationCurrent.providerId, switchDecision.target.providerId);
      const nextFastMode = leavesPluginSpeed
        ? selectedFastMode ?? false
        : (selectedFastMode ?? fallbackFastMode);

      const rowAccountId = recoveringScheduledBaseline && row.providerId
        && !row.agentDeviceId && !row.remoteHostId
        ? ports.readTaskAccount?.(sessionId, row.providerId, row.sdkSessionId)
        : undefined;
      const effectiveCrossEngine = recoveringScheduledBaseline
        ? (switchDecision.target.agentKind !== agentKind
          || (switchDecision.target.agentKind === 'acp' && switchDecision.target.providerId !== (row.providerId ?? '')))
        : switchDecision.crossEngine;
      const effectiveCrossLocation = recoveringScheduledBaseline
        ? ((switchDecision.target.agentDeviceId ?? null) !== (row.agentDeviceId ?? null))
        : switchDecision.crossLocation;
      const effectiveCrossAccount = recoveringScheduledBaseline
        ? (!effectiveCrossLocation && switchDecision.target.providerId === (row.providerId ?? '')
          && (switchDecision.target.accountId ?? null) !== (rowAccountId ?? null)
          && Boolean(switchDecision.target.accountId || rowAccountId))
        : switchDecision.crossAccount === true;
      const target = switchDecision.target;
      const localSubscriptionTarget = target.agentKind !== 'acp' && !target.agentDeviceId && !row.remoteHostId
        && (ports.usesLocalSubscriptionAccounts?.(target.providerId)
          || (!current.agentDeviceId && ports.usesLocalSubscriptionAccounts?.(current.providerId)));
      const previousBinding = localSubscriptionTarget && !effectiveCrossLocation && !effectiveCrossAccount && !target.accountId
        ? await readModelGroupBindingForDispatch(sessionId) : null;
      const leavesExplicitAccount = previousBinding && targetMatchesPickedKey(previousBinding.pickedKey, current)
        && modelGroupCandidateAccountId(previousBinding.pickedKey) !== undefined;
      const localSourceChanges = localSubscriptionTarget &&
        (effectiveCrossLocation || effectiveCrossAccount || row.providerId !== target.providerId || !!leavesExplicitAccount);
      const useCrossPath = effectiveCrossEngine || effectiveCrossLocation || effectiveCrossAccount || localSourceChanges;
      const modelChoiceCommit = deferred && stored ? {
        expected: stored.raw, scheduledBaseline: row.scheduledModelBaseline,
        binding: { selection: switchDecision.selection, pickedKey: modelGroupCandidateKey(switchDecision.target), options: deferredBindingOptions },
      } : undefined;
      const choiceOptions = modelChoiceCommit ? { modelChoiceCommit } : {};
      const routeChangeAttribution: Required<SessionRuntimeRouteChangeAttribution> = modelChoiceCommit
        ? { by: 'user', reason: 'explicit' }
        : { by: 'model-group', reason: switchDecision.cause };
      const committedTarget = () => ({
        agentKind: makerToDbEngineKind(targetMakerAgent),
        providerId: committedProviderId,
        model: committedModel,
        agentDeviceId: switchDecision.target.agentDeviceId,
        accountId: switchDecision.target.accountId,
      });
      let routeCommitted = false;
      const targetRouteKey = () => modelGroupCandidateKey({
        agentKind: makerToDbEngineKind(targetMakerAgent),
        providerId: committedProviderId,
        model: committedModel,
        agentDeviceId: switchDecision.target.agentDeviceId || undefined,
        accountId: switchDecision.target.accountId,
      });
      const needsRecoveryMarker = !restoringDisabledBaseline && recoveringScheduledBaseline && !!row.scheduledModelBaseline && !!binding;
      const recoveryMarkerTarget = needsRecoveryMarker ? targetRouteKey() : undefined;
      const ensureRecoveryMarker = (): boolean => {
        if (!needsRecoveryMarker) return true;
        ports.assertRouteCurrent?.();
        if (!markModelGroupRecoveryTarget(sessionId, targetRouteKey())) {
          log.warn('model group recovery target not saved', { sessionId });
          return false;
        }
        return true;
      };
      const clearPreparedMarker = () => {
        if (!needsRecoveryMarker) return;
        try {
          ports.assertRouteCurrent?.();
        } catch {
          return;
        }
        clearModelGroupRecoveryTarget(sessionId);
      };
      const retainMarkerAfterFailure = async (): Promise<boolean> => {
        if (!needsRecoveryMarker || !recoveryMarkerTarget) return false;
        try {
          const live = await ports.readSession(sessionId);
          const liveKind = live ? asModelGroupAgentKind(live.agentKind) : null;
          if (!live || !liveKind) return true;
          const liveBase = modelGroupCandidateBaseKey(modelGroupCandidateKey({
            agentKind: liveKind,
            providerId: live.providerId ?? '',
            model: live.model ?? '',
            agentDeviceId: live.agentDeviceId ?? undefined,
          }));
          return liveBase === modelGroupCandidateBaseKey(recoveryMarkerTarget);
        } catch (error) {
          const rawCode = (error as { code?: unknown } | null)?.code;
          const code = typeof rawCode === 'string' && /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : 'UNKNOWN';
          log.warn('model group recovery probe failed', { sessionId, stage: 'recovery-probe', code });
          return true;
        }
      };
      const commitRoute = (): boolean => {
        if (routeCommitted || modelChoiceCommit) return true;
        ports.assertRouteCurrent?.();
        routeCommitted = bindModelGroupSession(
          sessionId,
          switchDecision.selection,
          targetRouteKey(),
          Date.now(),
          switchDecision.alignment ? { completeAlignment: switchDecision.alignment } : undefined,
        );
        if (!routeCommitted) log.warn('model group route binding not saved', { sessionId });
        return routeCommitted;
      };
      const localRoute = switchDecision.target.agentDeviceId ? {} : {
        ...(switchDecision.target.accountId ? { accountId: switchDecision.target.accountId } : {}),
        ...(effectiveCrossAccount || localSourceChanges ? { accountChanges: true } : {}),
        ...(!modelChoiceCommit && !restoringDisabledBaseline && !recoveringScheduledBaseline ? { commitLocalRoute: commitRoute } : {}),
      };
      const fallbackEffort = recoveringScheduledBaseline
        ? (savedScheduledBaseline.effort ?? row.effort ?? null)
        : (row.effort ?? null);
      const nextEffort = switchDecision.target.effort ?? fallbackEffort;
      const crossEffort = recoveringScheduledBaseline ? nextEffort ?? undefined : switchDecision.target.effort;
      const crossFastMode = leavesPluginSpeed || recoveringScheduledBaseline || switchDecision.target.agentKind === 'acp'
        ? nextFastMode
        : selectedFastMode;
      if (!useCrossPath) {
        if (switchDecision.target.agentDeviceId && switchDecision.requiresHandoffForWindow) {
          return { switched: false, stopRetry: true };
        }
        if (!ensureRecoveryMarker()) {
          if (switchDecision.alignment) retainAlignment = true;
          return { switched: false };
        }
        if (!switchDecision.target.agentDeviceId && ports.pinLocalSource) {
          if (restoringDisabledBaseline) await assertRestorationCurrent();
          await ports.pinLocalSource(sessionId, {
            providerId: switchDecision.target.providerId,
            ...(switchDecision.target.accountId ? { accountId: switchDecision.target.accountId } : {}),
          });
        }
        let sameRes: Awaited<ReturnType<RunModelGroupBeforeSendPorts['applySameEngineRoute']>>;
        try {
          if (restoringDisabledBaseline) await assertRestorationCurrent();
          sameRes = await ports.applySameEngineRoute({
            ...choiceOptions,
            sessionId,
            model: switchDecision.target.model,
            providerId: switchDecision.target.providerId,
            effort: nextEffort,
            fastMode: nextFastMode,
            effortExplicit: Boolean(switchDecision.target.effort),
            fastExplicit: selectedFastMode !== undefined,
            applyingUnattendedSelection: true,
            routeChangeAttribution,
          });
        } catch (error) {
          if (!await retainMarkerAfterFailure()) clearPreparedMarker();
          if (!applyingDeferredChoice && isIpcError(error) &&
            (error.code.startsWith('MODEL_WINDOW_') || error.code === 'MODEL_CONTEXT_USAGE_UNKNOWN')) {
            return { switched: false, stopRetry: true };
          }
          throw error;
        }
        if (sameRes.contextWindowConfirmationRequired || sameRes.deferred || sameRes.superseded) {
          clearPreparedMarker();
          stopRetry = true;
        } else {
          switched = true;
          committedModel = sameRes.effectiveModelId ?? committedModel;
          if (sameRes.effectiveProviderId) committedProviderId = sameRes.effectiveProviderId;
          if (!switchDecision.target.agentDeviceId) {
            await ports.releaseLocalProviderGroup?.(sessionId, committedProviderId);
          } else {
            await ports.releaseForeignProviderGroup?.(sessionId, {
              agentDeviceId: switchDecision.target.agentDeviceId,
              providerId: committedProviderId,
            });
          }
        }
      } else {
        if (!ensureRecoveryMarker()) {
          if (switchDecision.alignment) retainAlignment = true;
          return { switched: false };
        }
        if (restoringDisabledBaseline) await assertRestorationCurrent();
        const deferBootstrap = options.bootstrapAfterSwitch === true && !!ports.bootstrapSwitchedSession;
        let crossRes: Awaited<ReturnType<RunModelGroupBeforeSendPorts['performCrossSwitch']>>;
        try {
          crossRes = await ports.performCrossSwitch({
            ...choiceOptions,
            sessionId,
            targetAgentKind: targetMakerAgent,
            agentDeviceId: switchDecision.target.agentDeviceId,
            model: switchDecision.target.model,
            providerId: switchDecision.target.providerId,
            effort: crossEffort,
            fastMode: crossFastMode,
            ...(selectedFastMode === undefined && switchDecision.target.agentKind === 'acp' ? { fastModeCarried: true as const } : {}),
            skipBootstrap: !options.bootstrapAfterSwitch || deferBootstrap,
            routeChangeAttribution,
            ...localRoute,
          });
        } catch (error) {
          if (!await retainMarkerAfterFailure()) clearPreparedMarker();
          throw error;
        }
        switched = crossRes.switched;
        deferredBootstrap = switched && deferBootstrap;
        if (!switched) clearPreparedMarker();
      }

      if (!switched) {
        if (applyingDeferredChoice) throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected route could not be applied');
        return { switched: false, ...(stopRetry ? { stopRetry: true } : {}) };
      }

      if (restoringDisabledBaseline) {
        const target = committedTarget();
        const pickedKey = modelGroupCandidateKey(target);
        const { current: landed, pending: landedPending } = await readRestorationState();
        if (!landed || !targetMatchesPickedKey(pickedKey, landed) || landedPending
          || (landed.scheduledModelBaseline && landed.scheduledModelBaseline !== expectedBaseline)) throw baselineConflict();
        assertRestorationBindingCurrent();
        if (landed.scheduledModelBaseline === expectedBaseline) {
          let retired = false;
          try {
            retired = (await ports.retireScheduledBaseline?.(sessionId, expectedBaseline, target)) === true;
          } catch {
          }
          if (!retired) {
            const { current, pending } = await readRestorationState();
            if (!current || current.scheduledModelBaseline || pending
              || !targetMatchesPickedKey(pickedKey, current)) throw baselineConflict();
          }
          assertRestorationBindingCurrent();
        }
        try {
          commitRoute();
        } catch {
        }
        if (!routeCommitted) {
          const saved = await readModelGroupBindingForDispatch(sessionId).catch(() => { throw baselineConflict(); });
          if (!saved || saved.pickedKey !== pickedKey
            || saved.selection.type !== switchDecision.selection.type || saved.selection.id !== switchDecision.selection.id
            || (saved.selection.deviceId ?? null) !== (switchDecision.selection.deviceId ?? null)) throw baselineConflict();
        }
      } else {
        if (recoveringScheduledBaseline && row.scheduledModelBaseline) {
          const retireTarget = {
            agentKind: makerToDbEngineKind(targetMakerAgent),
            providerId: committedProviderId,
            model: committedModel,
            agentDeviceId: switchDecision.target.agentDeviceId,
          };
          if (needsRecoveryMarker && targetRouteKey() !== recoveryMarkerTarget) {
            ports.assertRouteCurrent?.();
            if (!markModelGroupRecoveryTarget(sessionId, targetRouteKey())) {
              log.warn('model group recovery target not saved', { sessionId });
              if (switchDecision.alignment) retainAlignment = true;
              return { switched: false };
            }
          }
          const retire = ports.assertRouteCurrent
            ? ports.retireScheduledBaseline?.(sessionId, row.scheduledModelBaseline, retireTarget, ports.assertRouteCurrent)
            : ports.retireScheduledBaseline?.(sessionId, row.scheduledModelBaseline, retireTarget);
          const retired = await retire?.catch((error) => {
            ports.assertRouteCurrent?.();
            log.warn('model group failed to retire scheduled baseline after switch', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
            unsavedRetirement = true;
            bindingBlocked = true;
            throwIpcError('HARNESS_SWITCH_NOT_READY', 'The scheduled model has not been retired; retry the send');
          });
          if (retired === false) {
            unsavedRetirement = true;
            bindingBlocked = true;
            const live = await ports.readSession(sessionId);
            if (live?.scheduledModelBaseline) {
              throwIpcError('HARNESS_SWITCH_NOT_READY', 'The scheduled model has not been retired; retry the send');
            }
            unsavedRetirement = false;
            bindingBlocked = false;
          }
        }
        if (!commitRoute()) {
          bindingBlocked = true;
          throwIpcError('PRECONDITION_FAILED', 'The selected route could not be saved');
        }
      }
      if (deferredBootstrap) {
        try {
          await ports.bootstrapSwitchedSession!(sessionId);
        } catch (error) {
          ports.assertRouteCurrent?.();
          log.warn('model group switch bootstrap failed; next send will lazy-create', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (applyingDeferredChoice) {
        await ports.settleAppliedChoice?.(sessionId);
        if (decisionId) ports.commitDeferredSelection?.(decisionId);
        return { switched: true, decision: switchDecision };
      }

      if (switchDecision.decisionId) ports.commitRoutePick(switchDecision.decisionId);

      await writeModelGroupSwitchNote(ports, sessionId, switchDecision);

      if (switchDecision.cooldown && switchDecision.cooldownUntilMs !== undefined) {
        reportRouteCooldownSkip('before-send', {
          kind: switchDecision.cooldown.cooldownKind,
          scope: switchDecision.cooldown.cooldownScope,
          untilMs: switchDecision.cooldownUntilMs,
          remainingSeconds: switchDecision.cooldown.cooldownRemainingSeconds,
        }, switchDecision);
      }
      log.info('model group mid-task switch applied before send', {
        sessionId,
        cause: switchDecision.cause,
        from: switchDecision.fromLabel,
        to: switchDecision.toLabel,
        crossEngine: switchDecision.crossEngine,
        crossLocation: switchDecision.crossLocation,
      });
      return { switched: true, decision: switchDecision };
    };

    if (applyingDeferredChoice) {
      if (decision.action !== 'switch' || options.signal?.aborted) {
        return { switched: false };
      }
      return applySwitchDecision(decision);
    }

    const throwReserveBlocked = (groupName: string, reasons?: readonly string[]): never => {
      hardBlocked = true;
      throwIpcError(
        'MODEL_SELECTION_UNAVAILABLE',
        formatUnavailableModelGroup(groupName, reasons && reasons.length > 0 ? [...reasons] : ['belowReserve']),
      );
    };

    let mustBlockOnSwitchFailure = false;
    let blockGroupName = '';
    const MAX_PRE_SEND_SWITCH_ATTEMPTS = 4;
    for (let attempt = 0; attempt < MAX_PRE_SEND_SWITCH_ATTEMPTS; attempt++) {
      if (options.signal?.aborted) return { switched: false };
      let currentDecision: ModelGroupTurnDecision;
      try {
        currentDecision = attempt === 0
          ? decision
          : await ports.evaluateTurnRouting(sessionId, evaluationCurrent, {
              hasImages: options.hasImages === true,
              autoResume: options.autoResume === true,
              scheduled: options.scheduled === true,
              overrideSelection,
              excludedCandidateKeys,
              ...(offline ? { scheduledOffline: offline } : {}),
              ...(options.forceCurrentUnavailable ? { forceCurrentUnavailable: true } : {}),
              ...(scheduledBaselineHold ? { alignmentOnly: true } : {}),
              ...(scheduledBaselineHold || binding?.alignment ? { useBindingAccount: true } : {}),
              ...(ports.assertRouteCurrent ? { assertRouteCurrent: ports.assertRouteCurrent } : {}),
              ...(options.hardDisabledOnly ? { hardDisabledOnly: true } : {}),
            });
      } catch (error) {
        if (mustBlockOnSwitchFailure) throwReserveBlocked(blockGroupName);
        throw error;
      }
      if (offline) {
        offline.assertCurrent();
        log.info('scheduled offline route evaluated', {
          sessionId,
          action: currentDecision.action,
          reason: currentDecision.action === 'keep' ? currentDecision.reason : undefined,
          attempt: attempt + 1,
        });
      }
      if (currentDecision.action === 'block') {
        throwReserveBlocked(currentDecision.groupName, currentDecision.reasons);
      }
      if (currentDecision.action !== 'switch' || options.signal?.aborted) {
        if (mustBlockOnSwitchFailure && !options.signal?.aborted) {
          throwReserveBlocked(blockGroupName);
        }
        return { switched: false };
      }
      if (currentDecision.currentBelowReserve) {
        mustBlockOnSwitchFailure = true;
        blockGroupName = currentDecision.groupName;
      }
      const staysOnAccount = !recoveringScheduledBaseline && !currentDecision.crossEngine && !currentDecision.crossLocation
        && !currentDecision.crossAccount && currentDecision.target.providerId === row.providerId;
      if (!staysOnAccount && ports.isAwaitingCodexAccount?.(sessionId, row)) {
        if (mustBlockOnSwitchFailure) throwReserveBlocked(blockGroupName);
        if (currentDecision.cause === 'source-disabled' && currentCodexAccountReadRetryIdentity(row)) {
          throwReserveBlocked(currentDecision.groupName, ['off']);
        }
        return { switched: false };
      }
      if (currentDecision.alignment) {
        const alignment = currentDecision.alignment;
        const release = claimModelGroupAlignment(sessionId, alignment);
        if (release) {
          try {
            const applied = await applySwitchDecision(currentDecision);
            if (applied.switched) return applied;
          } catch (error) {
            if (bindingBlocked || error instanceof ScheduledModelSelectionBusyError) throw error;
            log.warn('model group alignment could not be applied', {
              sessionId, error: error instanceof Error ? error.name : 'unknown',
            });
            if (unsavedRetirement) {
              unsavedRetirement = false;
              bindingBlocked = true;
              throwIpcError('HARNESS_SWITCH_NOT_READY', 'The scheduled model has not been retired; retry the send');
            }
          } finally {
            release();
          }
          if (retainAlignment) {
            retainAlignment = false;
            return { switched: false };
          }
          ports.assertRouteCurrent?.();
          clearModelGroupAlignments(alignment.routeId, alignment.id, sessionId);
        }
        continue;
      }
      const canRetryNextCandidate = currentDecision.cause === 'preflight-unavailable'
        || currentDecision.cause === 'source-disabled'
        || currentDecision.cause === 'image-input';
      try {
        const applied = await applySwitchDecision(currentDecision);
        if (applied.stopRetry) {
          if (mustBlockOnSwitchFailure) throwReserveBlocked(blockGroupName);
          return { switched: false };
        }
        if (applied.switched) return applied;
        if (!canRetryNextCandidate) {
          if (mustBlockOnSwitchFailure) throwReserveBlocked(blockGroupName);
          return applied;
        }
      } catch (error) {
        if (bindingBlocked || hardBlocked || error instanceof ScheduledModelSelectionBusyError) throw error;
        if (isIpcError(error) && error.code === 'SESSION_RUNNING') {
          if (mustBlockOnSwitchFailure) throwReserveBlocked(blockGroupName);
          return { switched: false };
        }
        if (!canRetryNextCandidate) {
          if (mustBlockOnSwitchFailure) throwReserveBlocked(blockGroupName);
          throw error;
        }
        ports.onSwitchCandidateFailed?.(currentDecision.target, error);
        log.warn('model group pre-send switch candidate failed; trying next candidate', {
          sessionId,
          cause: currentDecision.cause,
          target: currentDecision.toLabel,
          attempt: attempt + 1,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const failedKey = modelGroupCandidateKey(currentDecision.target);
      if (excludedCandidateKeys.has(failedKey)) {
        if (mustBlockOnSwitchFailure) throwReserveBlocked(blockGroupName);
        return { switched: false };
      }
      excludedCandidateKeys.add(failedKey);
    }
    if (mustBlockOnSwitchFailure) throwReserveBlocked(blockGroupName);
    return { switched: false };
  };

  try {
    return ports.runAsOwner ? await ports.runAsOwner(execute) : await execute();
  } catch (error) {
    if (unsavedRetirement) {
      unsavedRetirement = false;
      throwIpcError('HARNESS_SWITCH_NOT_READY', 'The scheduled model has not been retired; retry the send');
    }
    if (applyingDeferredChoice || hardBlocked || bindingBlocked || error instanceof ScheduledModelSelectionBusyError) throw error;
    log.warn('model group pre-send evaluation skipped after error', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { switched: false };
  }
}

import { eq } from 'drizzle-orm';
import type { AgentKind, CodexContextWindowInfo } from '@cindy/maker-core';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { Catalog, ProviderView } from '@cindy/model-providers';

import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { resolveModelDefaultContextWindow } from '../../../desktop/src/main/maker-host/catalog-to-descriptors.js';
import {
  isChatEmbeddingOwnerStampCurrent,
  parseChatEmbeddingOwnerStamp,
} from '../../../desktop/src/main/maker-host/chat-embedding-owner-stamp.js';
import {
  readCodexContextWindowInfo,
  readCodexTaskContextWindowInfo,
} from '../../../desktop/src/main/maker-host/codex-context-window.js';
import { prepareCodexCustomContextCatalog } from '../../../desktop/src/main/maker-host/codex-custom-context-catalog.js';
import {
  isModelContextLimitCustomized,
  readGlobalModelCompactionPolicy,
  readModelCompactionPolicy,
  readModelContextLimit,
  resolveModelCompactionPct,
  writeGlobalModelCompactionWithRefresh,
  writeModelCompactionWithRefresh,
  writeModelContextLimitsWithRefresh,
} from '../../../desktop/src/main/maker-host/model-context-limit-store.js';
import {
  isSessionContextWindowBudgetCustomized,
  readSessionContextWindowBudget,
} from '../../../desktop/src/main/maker-host/session-context-budget-store.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { dbToMakerAgentKind } from '../../../desktop/src/shared/agentKindConversion.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../desktop/src/shared/llamaCpp.js';
import {
  MAX_GLOBAL_COMPACTION_PCT,
  MAX_MODEL_COMPACTION_PCT,
  MIN_MODEL_COMPACTION_PCT,
  modelCompactionTarget,
  type ModelContextLimitView,
} from '../../../desktop/src/shared/modelContextLimit.js';
import type { ModelPriceOverrideTarget } from '../../../desktop/src/shared/modelPriceOverride.js';
import { isPluginEngineKind } from '../../../desktop/src/shared/pluginEngines.js';
import {
  MAX_CONTEXT_WINDOW_BUDGET,
  MIN_CONTEXT_WINDOW_BUDGET,
} from '../../../desktop/src/shared/sessionContextWindowBudget.js';
import {
  normalizeSessionContextWindowBoundsRoute,
  type SessionContextWindowBounds,
} from '../../../desktop/src/shared/sessionContextWindowBounds.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

const MAX_CONTEXT_ID_LENGTH = 256;
const BUILTIN_AGENTS: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];

export interface ContextWindowLiveSession {
  readonly agentKind: string;
  readonly model: string;
  getCodexContextWindowInfo(): Promise<CodexContextWindowInfo | null>;
}

export interface MakerContextWindowDeps {
  readonly getContextLiveSession: (sessionId: string) => ContextWindowLiveSession | undefined;
  readonly getCodexHome: () => string | null;
  readonly getCodexBinaryPath: () => string | null;
  readonly getSelectableCatalog: () => Catalog;
  readonly resolveContextWindowBounds: (input: {
    catalog: Pick<Catalog, 'providers'>;
    agent: AgentKind;
    providerId: string | null | undefined;
    modelId: string;
    budget?: number | null;
    budgetCustomized?: boolean;
  }) => SessionContextWindowBounds;
  readonly listProviderViews: () => Promise<ProviderView[]>;
  readonly isOwnerBoundaryPending: () => boolean;
  readonly isOwnerCurrent: (ingress: HostIpcOwnerStamp) => boolean;
  readonly assertWritable: () => void;
  readonly assertReviewSettingsUnlocked: (sessionId: string) => Promise<void>;
  readonly updateSessionContextWindowBudget: (sessionId: string, budget: number | null) => Promise<void>;
  readonly refreshContextSettings: (targets?: readonly ModelPriceOverrideTarget[]) => Promise<void>;
  readonly broadcastProviderChanged: () => void;
}

const SESSION_BOUNDS_FIELDS = {
  budget: 'required',
  budgetCustomized: 'required',
  defaultEffectiveWindow: 'required',
  defaultWindow: 'required',
  effectiveWindowsReported: 'required',
  maxEffectiveWindow: 'required',
  maxWindow: 'required',
  modelLimit: 'required',
  providerId: 'required',
} as const satisfies ResultFields<SessionContextWindowBounds>;

const MODEL_CONTEXT_VIEW_FIELDS = {
  codexContext: 'optional',
  compaction: 'optional',
  isCustomized: 'required',
  limit: 'required',
  mixed: 'optional',
} as const satisfies ResultFields<ModelContextLimitView>;

const MODEL_COMPACTION_FIELDS = {
  isCustomized: 'required',
  pct: 'required',
  // Older Hosts omit source; current Host always supplies it.
  source: 'optional',
} as const satisfies ResultFields<Omit<NonNullable<ModelContextLimitView['compaction']>, 'source'> & { source?: NonNullable<ModelContextLimitView['compaction']>['source'] }>;

/** #12517: the global compaction view answers { pct, source } with source ∈ global | default. */
const GLOBAL_COMPACTION_FIELDS = {
  pct: 'required',
  source: 'required',
} as const satisfies ResultFields<{ pct: number; source: 'global' | 'default' }>;

const CODEX_CONTEXT_FIELDS = {
  autoCompactTokenLimit: 'required',
  contextWindow: 'required',
  fallbackModel: 'required',
  modelMaxContextWindow: 'required',
  pendingApply: 'optional',
  source: 'required',
  usableContextWindow: 'required',
} as const satisfies ResultFields<CodexContextWindowInfo>;

const MODEL_CONTEXT_VIEW_TABLES = {
  result: MODEL_CONTEXT_VIEW_FIELDS,
  'result.codexContext': CODEX_CONTEXT_FIELDS,
  'result.compaction': MODEL_COMPACTION_FIELDS,
} as const;

/** #12517: the global compaction view answers { pct, source } with source ∈ global | default. */
const GLOBAL_COMPACTION_VIEW_TABLES = {
  result: GLOBAL_COMPACTION_FIELDS,
} as const satisfies HostIpcResultFields;

export const MAKER_CONTEXT_WINDOW_RESULT_FIELDS = {
  'maker:get-context-window-bounds': { result: SESSION_BOUNDS_FIELDS },
  'maker:model-compaction:global:get': GLOBAL_COMPACTION_VIEW_TABLES,
  'maker:model-compaction:set': MODEL_CONTEXT_VIEW_TABLES,
  'maker:model-context-limit:get': MODEL_CONTEXT_VIEW_TABLES,
  'maker:model-context-limit:reset': MODEL_CONTEXT_VIEW_TABLES,
  'maker:model-context-limit:set': MODEL_CONTEXT_VIEW_TABLES,
} as const satisfies HostIpcResultFields;

function parseSingleTarget(value: unknown): ModelPriceOverrideTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', 'price override target must be an object');
  }
  const target = value as Record<string, unknown>;
  if (
    typeof target.providerId !== 'string' ||
    target.providerId.length === 0 ||
    target.providerId.length > MAX_CONTEXT_ID_LENGTH ||
    !BUILTIN_AGENTS.includes(target.agent as AgentKind) ||
    typeof target.modelId !== 'string' ||
    target.modelId.length === 0 ||
    target.modelId.length > MAX_CONTEXT_ID_LENGTH
  ) {
    throwIpcError('INVALID_PARAMS', 'invalid price override target');
  }
  return {
    providerId: target.providerId,
    agent: target.agent as AgentKind,
    modelId: target.modelId,
  };
}

function parseContextTargets(input: unknown): ModelPriceOverrideTarget[] {
  const target = parseSingleTarget(input);
  const related = (input as { relatedTargets?: unknown }).relatedTargets;
  if (related === undefined) return [target];
  if (!Array.isArray(related) || related.length > 2) {
    throwIpcError('INVALID_PARAMS', 'invalid related context targets');
  }
  const targets = [target, ...related.map(parseSingleTarget)];
  if (
    targets.some((entry) => entry.providerId !== target.providerId) ||
    new Set(targets.map((entry) => entry.agent)).size !== targets.length
  ) {
    throwIpcError('INVALID_PARAMS', 'context targets must name distinct harnesses of one provider');
  }
  return targets;
}

function assertContextOwner(
  rawOwner: unknown,
  ctx: HostIpcHandlerContext,
  isOwnerBoundaryPending: () => boolean,
): void {
  const expected = parseChatEmbeddingOwnerStamp(rawOwner);
  if (!expected || expected.ownerGeneration < 0) throwIpcError('INVALID_PARAMS', 'context mutation requires an owner stamp');
  if (!isChatEmbeddingOwnerStampCurrent(expected, ctx.owner, isOwnerBoundaryPending())) {
    throwIpcError('PRECONDITION_FAILED', 'active account changed');
  }
}

function readContextTargets(targets: readonly ModelPriceOverrideTarget[]): ModelContextLimitView {
  const views = targets.map((target) => ({
    limit: readModelContextLimit(target.agent, target.providerId, target.modelId),
    isCustomized: isModelContextLimitCustomized(target.agent, target.providerId, target.modelId),
  }));
  const first = targets[0]!;
  const provider = getActiveCatalog().providers.find((entry) => entry.id === first.providerId);
  const identity = provider ? modelCompactionTarget(provider, first.agent, first.modelId) : first;
  return {
    compaction: readModelCompactionPolicy(identity),
    limit: views.find((view) => view.limit !== null)?.limit ?? null,
    isCustomized: views.some((view) => view.isCustomized),
    mixed: views.some((view) => view.limit !== views[0]!.limit),
  };
}

export async function readHostSessionContextWindowRoute(
  sessionId: string,
  requestedRoute: ReturnType<typeof normalizeSessionContextWindowBoundsRoute>,
  resolveContextWindowBounds: MakerContextWindowDeps['resolveContextWindowBounds'],
): Promise<{ agent: AgentKind; providerId: string | null; modelId: string; bounds: SessionContextWindowBounds } | null> {
  const [row] = await getDbClient()
    .drizzle.select({
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  if (!requestedRoute && isPluginEngineKind(row?.agentKind)) return null;
  const agent = requestedRoute ? requestedRoute.agent! : dbToMakerAgentKind(row?.agentKind);
  const providerId = requestedRoute
    ? (requestedRoute.providerId ?? null)
    : (getSessionProvider(sessionId) ?? row?.providerId ?? null);
  const modelId = requestedRoute?.model ?? row?.model ?? null;
  if (!modelId) return null;
  return {
    agent,
    providerId,
    modelId,
    bounds: resolveContextWindowBounds({
      catalog: getActiveCatalog(),
      agent,
      providerId,
      modelId,
      budget: readSessionContextWindowBudget(sessionId),
      budgetCustomized: isSessionContextWindowBudgetCustomized(sessionId),
    }),
  };
}

export function makerContextWindowIpcBindings(deps: MakerContextWindowDeps): Record<string, HostIpcBinding> {
  let mutationTail: Promise<unknown> = Promise.resolve();
  const enqueueMutation = <T>(run: () => T | Promise<T>): Promise<T> => {
    const next = mutationTail.catch(() => undefined).then(run);
    mutationTail = next.then(() => undefined, () => undefined);
    return next;
  };

  const assertStillCurrent = (ctx: HostIpcHandlerContext, message: string) => {
    if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(ctx.owner)) {
      throwIpcError('PRECONDITION_FAILED', message);
    }
  };

  const assertCanWrite = (ctx: HostIpcHandlerContext, message: string) => {
    deps.assertWritable();
    assertStillCurrent(ctx, message);
  };

  const rethrowContextMutationError = (error: unknown, ctx: HostIpcHandlerContext, fallbackMessage: string): never => {
    assertStillCurrent(ctx, 'active account changed during context mutation');
    if (error instanceof Error && (error.message === 'OWNER_CHANGED' || error.message === 'PROVIDER_OWNER_CHANGED')) {
      throwIpcError('PRECONDITION_FAILED', 'active account changed during context mutation');
    }
    if (isIpcError(error)) throw error;
    throwIpcError('INTERNAL', fallbackMessage);
  };

  const requireTargetsInCatalog = async (targets: readonly ModelPriceOverrideTarget[]) => {
    const providers = await deps.listProviderViews();
    for (const target of targets) {
      const provider = providers.find((candidate) => candidate.id === target.providerId);
      const known = provider?.models[target.agent]?.some((model) => model.id === target.modelId);
      if (!provider || !known) {
        throwIpcError('INVALID_PARAMS', 'price override target is not in the active catalog');
      }
    }
  };

  const assertNotManagedLlamaCpp = (targets: readonly ModelPriceOverrideTarget[]) => {
    if (targets.some((target) => target.providerId === MANAGED_LLAMACPP_PROVIDER_ID)) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Managed local model context settings are not supported in host client mode');
    }
  };

  return {
    'maker:get-context-window-bounds': async ([rawSessionId, rawRoute]) => {
      if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      const requestedRoute = normalizeSessionContextWindowBoundsRoute(rawRoute);
      return (await readHostSessionContextWindowRoute(rawSessionId, requestedRoute, deps.resolveContextWindowBounds))?.bounds ?? null;
    },

    'maker:model-compaction:global:get': async () => {
      return readGlobalModelCompactionPolicy();
    },

    'maker:model-compaction:global:set': async ([pctInput, ownerInput], ctx) => {
      assertContextOwner(ownerInput, ctx, deps.isOwnerBoundaryPending);
      // The global tier shares the per-model floor of 50; its ceiling of 90 is also the
      // built-in default (#12517: sliding to the top means following the default).
      if (
        pctInput !== null &&
        (typeof pctInput !== 'number' ||
          !Number.isInteger(pctInput) ||
          pctInput < MIN_MODEL_COMPACTION_PCT ||
          pctInput > MAX_GLOBAL_COMPACTION_PCT)
      ) {
        throwIpcError(
          'INVALID_PARAMS',
          `global compaction percentage must be ${MIN_MODEL_COMPACTION_PCT}–${MAX_GLOBAL_COMPACTION_PCT} or null`,
        );
      }
      return enqueueMutation(async () => {
        assertCanWrite(ctx, 'active account changed before setting global compaction');
        try {
          await writeGlobalModelCompactionWithRefresh(
            pctInput as number | null,
            // The global value affects every model without a per-model override, so the
            // refresh must converge all active sessions, not only matching targets.
            () => deps.refreshContextSettings(),
            () => deps.refreshContextSettings(),
          );
        } catch (error) {
          rethrowContextMutationError(error, ctx, 'failed to persist global model compaction');
        }
        assertStillCurrent(ctx, 'active account changed after setting global compaction');
        deps.broadcastProviderChanged();
      });
    },

    'maker:model-compaction:set': async ([input, pctInput, ownerInput], ctx) => {
      assertContextOwner(ownerInput, ctx, deps.isOwnerBoundaryPending);
      const targets = parseContextTargets(input);
      if (
        pctInput !== null &&
        (typeof pctInput !== 'number' ||
          !Number.isInteger(pctInput) ||
          pctInput < MIN_MODEL_COMPACTION_PCT ||
          pctInput > MAX_MODEL_COMPACTION_PCT)
      ) {
        throwIpcError(
          'INVALID_PARAMS',
          `compaction percentage must be ${MIN_MODEL_COMPACTION_PCT}–${MAX_MODEL_COMPACTION_PCT} or null`,
        );
      }
      return enqueueMutation(async () => {
        assertCanWrite(ctx, 'active account changed before setting compaction');
        if (pctInput !== null) await requireTargetsInCatalog(targets);
        assertCanWrite(ctx, 'active account changed before setting compaction');
        const catalog = getActiveCatalog();
        const identities = targets.map((target) => {
          const provider = catalog.providers.find((entry) => entry.id === target.providerId);
          return provider ? modelCompactionTarget(provider, target.agent, target.modelId) : target;
        });
        const affectedTargets: ModelPriceOverrideTarget[] = [...targets];
        for (const provider of catalog.providers) {
          for (const agent of BUILTIN_AGENTS) {
            for (const model of provider.models[agent] ?? []) {
              const identity = modelCompactionTarget(provider, agent, model.id);
              if (identities.some((entry) => entry.providerId === identity.providerId && entry.modelId === identity.modelId)) {
                affectedTargets.push({ agent, providerId: provider.id, modelId: model.id });
              }
            }
          }
        }
        try {
          await writeModelCompactionWithRefresh(
            identities,
            pctInput as number | null,
            () => deps.refreshContextSettings(affectedTargets),
            () => deps.refreshContextSettings(affectedTargets),
          );
        } catch (error) {
          rethrowContextMutationError(error, ctx, 'failed to persist model compaction');
        }
        assertStillCurrent(ctx, 'active account changed after setting compaction');
        deps.broadcastProviderChanged();
        return readContextTargets(targets);
      });
    },

    'maker:model-context-limit:get': async ([input], ctx) => {
      const targets = parseContextTargets(input);
      const view = readContextTargets(targets);
      if (targets.length === 1 && targets[0]!.agent === 'codex') {
        const rawSessionId = (input as { sessionId?: unknown }).sessionId;
        const sessionId = rawSessionId === null ? undefined : rawSessionId;
        if (sessionId !== undefined && (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 200)) {
          throwIpcError('INVALID_PARAMS', 'invalid context session id');
        }
        let codexContext: CodexContextWindowInfo | null = null;
        if (sessionId && deps.getContextLiveSession(sessionId)) {
          codexContext = await readCodexTaskContextWindowInfo(
            targets[0]!,
            sessionId,
            deps.getContextLiveSession,
            getSessionProvider,
          );
        } else {
          const codexHome = deps.getCodexHome();
          if (codexHome) {
            const configured = await readCodexContextWindowInfo({
              codexHome,
              binaryPath: deps.getCodexBinaryPath() ?? undefined,
              modelId: targets[0]!.modelId,
              compactionPctOverride: resolveModelCompactionPct(
                getActiveCatalog(),
                'codex',
                targets[0]!.providerId,
                targets[0]!.modelId,
              ),
              contextWindowOverride:
                readModelContextLimit('codex', targets[0]!.providerId, targets[0]!.modelId) ??
                resolveModelDefaultContextWindow(
                  deps.getSelectableCatalog(),
                  'codex',
                  targets[0]!.providerId,
                  targets[0]!.modelId,
                ),
            });
            codexContext = configured && sessionId ? { ...configured, pendingApply: true } : configured;
          }
        }
        assertStillCurrent(ctx, 'active account changed during context read');
        return { ...view, codexContext };
      }
      return view;
    },

    'maker:model-context-limit:reset': async ([input, ownerInput], ctx) => {
      assertContextOwner(ownerInput, ctx, deps.isOwnerBoundaryPending);
      const targets = parseContextTargets(input);
      assertNotManagedLlamaCpp(targets);
      return enqueueMutation(async () => {
        assertCanWrite(ctx, 'active account changed before resetting context limit override');
        try {
          await writeModelContextLimitsWithRefresh(
            targets,
            null,
            () => deps.refreshContextSettings(targets),
            () => deps.refreshContextSettings(),
          );
        } catch (error) {
          rethrowContextMutationError(error, ctx, 'failed to reset model context limit');
        }
        assertStillCurrent(ctx, 'active account changed after resetting context limit override');
        deps.broadcastProviderChanged();
        return readContextTargets(targets);
      });
    },

    'maker:model-context-limit:set': async ([targetInput, limitInput, ownerInput], ctx) => {
      assertContextOwner(ownerInput, ctx, deps.isOwnerBoundaryPending);
      const targets = parseContextTargets(targetInput);
      assertNotManagedLlamaCpp(targets);
      if (
        limitInput !== null &&
        (typeof limitInput !== 'number' || !Number.isSafeInteger(limitInput) || limitInput < 1_000 || limitInput > 100_000_000)
      ) {
        throwIpcError('INVALID_PARAMS', 'context limit must be a positive number or null');
      }
      const limit = limitInput as number | null;
      return enqueueMutation(async () => {
        assertCanWrite(ctx, 'active account changed before setting context limit override');
        if (limit !== null) {
          await requireTargetsInCatalog(targets);
          assertCanWrite(ctx, 'active account changed before preparing Codex context catalog');
          const codexTargets = targets.filter((target) => target.agent === 'codex');
          if (codexTargets.length > 0) {
            const binaryPath = deps.getCodexBinaryPath();
            const codexHome = deps.getCodexHome();
            if (!binaryPath || !codexHome) {
              throwIpcError('UNSUPPORTED_CAPABILITY', 'Codex runtime is unavailable');
            }
            for (const target of codexTargets) {
              await prepareCodexCustomContextCatalog({
                binaryPath,
                codexHome,
                modelId: target.modelId,
                contextWindow: limit,
              });
            }
          }
        }
        assertCanWrite(ctx, 'active account changed before persisting context limit override');
        try {
          await writeModelContextLimitsWithRefresh(
            targets,
            limit,
            () => deps.refreshContextSettings(targets),
            () => deps.refreshContextSettings(),
          );
        } catch (error) {
          rethrowContextMutationError(error, ctx, 'failed to persist model context limit');
        }
        assertStillCurrent(ctx, 'active account changed after persisting context limit override');
        deps.broadcastProviderChanged();
        return readContextTargets(targets);
      });
    },

    'maker:set-context-window-budget': async ([rawSessionId, rawBudget], ctx) => {
      if (typeof rawSessionId !== 'string' || rawSessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      if (
        rawBudget !== null &&
        (typeof rawBudget !== 'number' ||
          !Number.isFinite(rawBudget) ||
          !Number.isInteger(rawBudget) ||
          rawBudget < MIN_CONTEXT_WINDOW_BUDGET ||
          rawBudget > MAX_CONTEXT_WINDOW_BUDGET)
      ) {
        throwIpcError(
          'INVALID_PARAMS',
          `context window budget must be null or an integer within [${MIN_CONTEXT_WINDOW_BUDGET}, ${MAX_CONTEXT_WINDOW_BUDGET}]`,
        );
      }
      await deps.assertReviewSettingsUnlocked(rawSessionId);
      assertCanWrite(ctx, 'active account changed before updating context window budget');
      await deps.updateSessionContextWindowBudget(rawSessionId, rawBudget as number | null);
    },
  };
}

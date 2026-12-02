import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL, type PluginEngineView } from '../../shared/pluginEngines.js';
import { findExistingCindyRow, parseJson } from '../localDb/ipc/botProfileWriterCore.js';
import { openSession } from '../localDb/sessionOpening.js';
import type { createBotModelChainStore } from '../maker-host/bot-model-chain-settingsCore.js';
import { getRemoteNewMakerDefaults } from '../maker-host/newMakerDefaultsCache.js';
import type { createModelGroupSessionStart } from '../model-groups/sessionStart.js';
import type { groupCindyModelCatalog, GroupCindyProbe } from './groupCindyModelCatalog.js';
import { admitPluginEngineSwitchTarget } from './pluginEngineSessionAdmission.js';
import { dbToMakerEngineKind, type MakerEngineKindWire } from '../../shared/agentKindConversion.js';
import { modelGroupCandidateKey } from '../../shared/modelGroups.js';
import { getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { getSessionRuntimeControlSnapshot } from './sessionRuntimeControl.js';
import { readGroupCindyTaskSelection, writeGroupCindyTaskSelection } from './groupCindyTaskSelection.js';
import { SessionModelUnavailableError } from './sessionExecutionSelection.js';

export interface GroupCindyOpeningPorts {
  client: Parameters<typeof findExistingCindyRow>[0];
  readSelection: ReturnType<typeof createBotModelChainStore>['readEffectiveBotModelSelection'];
  groups: Pick<ReturnType<typeof createModelGroupSessionStart>, 'prepare' | 'attach'>;
  catalog(probe?: GroupCindyProbe): ReturnType<typeof groupCindyModelCatalog>;
  engines(): readonly PluginEngineView[];
}

/** Only an explicit override (or the owner's customized companion default) counts. The legacy
 * scalar model is also written by old automatic selection and cannot prove user intent. */
export async function readGroupCindyPreference(ports: Pick<GroupCindyOpeningPorts, 'client' | 'readSelection'>) {
  const row = await findExistingCindyRow(ports.client);
  const config = row?.status === 'active' ? parseJson(row.config) : {};
  const selection = await ports.readSelection({ modelChainOverride: config.modelChainOverride ?? null, modelOverride: null });
  return selection.followsCindyDefault ? [] : selection.chain;
}

export interface GroupCindyCandidate {
  route: BotModelRoute;
  token?: string;
  modelFallback?: { name?: string };
  billing?: 'included' | 'credits' | 'metered';
}

export async function* groupCindyCandidates(ports: GroupCindyOpeningPorts, assertCurrent: () => void,
  taskRoute?: BotModelRoute, legacyRoute?: BotModelRoute): AsyncGenerator<GroupCindyCandidate> {
  async function* concrete(route: BotModelRoute): AsyncGenerator<GroupCindyCandidate> {
    if (route.harness === 'acp') { yield { route }; return; }
    const available = await ports.catalog({ harness: route.harness, model: route.model, providerId: route.providerId });
    assertCurrent();
    const matches = available.filter(candidate => candidate.route.harness === route.harness && candidate.route.model === route.model
      && (!route.providerId || candidate.route.providerId === route.providerId));
    if (matches.length === 1) yield { route: { ...route, providerId: matches[0]!.route.providerId } };
  }
  if (taskRoute && !taskRoute.agentDeviceId) yield* concrete(taskRoute);
  const preferred = await readGroupCindyPreference(ports);
  assertCurrent();
  for (const route of preferred) {
    if (route.agentDeviceId) continue;
    if (route.modelGroup) {
      const prepared = await ports.groups.prepare(route.modelGroup, { keptModelName: route.model, localOnly: true });
      assertCurrent();
      const pick = prepared?.route;
      if (pick && !pick.agentDeviceId) {
        yield { route: { harness: pick.agentKind === 'cc' ? 'claude' : pick.agentKind,
          providerId: pick.providerId, model: pick.model, effort: pick.effort ?? '', fastMode: pick.fastMode ?? false }, token: prepared.token };
      }
      // The saved concrete route may be a source that has since been disabled inside this group.
      continue;
    }
    yield* concrete(route);
  }
  // A healthy upgrade route is useful when no configured choice can run.
  if (legacyRoute && !legacyRoute.agentDeviceId) yield* concrete(legacyRoute);
  yield* localGroupCindyCandidates(ports, assertCurrent);
}

async function* localGroupCindyCandidates(ports: Pick<GroupCindyOpeningPorts, 'catalog' | 'engines'>,
  assertCurrent: () => void): AsyncGenerator<GroupCindyCandidate> {
  const catalog = await ports.catalog();
  assertCurrent();
  for (const candidate of catalog) {
    yield { route: candidate.route, modelFallback: { name: candidate.name }, billing: candidate.billing };
  }
  // Keep the existing, local ACP-only installation operational when its engine omits a model list.
  for (const engine of ports.engines()) {
    if (engine.hidden || engine.suspended || engine.availability.state === 'unavailable') continue;
    const models = engine.models.filter(model => {
      const window = engine.reportedModelDetails?.find(detail => detail.modelId === model.id)?.contextWindow;
      return window === undefined || window >= 16_384;
    }).map(model => model.id);
    if (!engine.models.length && !engine.disabledModels?.length && engine.defaultModelAllowed !== false)
      models.push(PLUGIN_ENGINE_DEFAULT_MODEL);
    for (const model of models) {
      yield { route: { harness: 'acp', providerId: engine.providerId, model, effort: '', fastMode: false },
        modelFallback: model === PLUGIN_ENGINE_DEFAULT_MODEL ? {} : { name: model } };
    }
  }
}

export async function openGroupCindySession(input: { title: string; projectDir: string | null },
  ports: GroupCindyOpeningPorts, assertCurrent: () => void) {
  const seen = new Set<string>();
  for await (const { route, token, modelFallback } of groupCindyCandidates(ports, assertCurrent)) {
    if (route.agentDeviceId || !route.providerId) continue;
    const key = JSON.stringify([route.harness, route.providerId, route.model]);
    if (seen.has(key)) continue;
    seen.add(key);
    const engine = route.harness === 'claude' ? 'claude-code' : route.harness;
    try {
      const axes = engine === 'acp' ? admitPluginEngineSwitchTarget(route, ports.engines()) : {
        model: route.model, effort: route.effort, fastMode: route.fastMode,
        permissionMode: permissionModeOrAsk(getRemoteNewMakerDefaults(engine).permissionMode),
      };
      const { row } = await openSession({ assertCurrent, body: {
        title: input.title, projectDir: input.projectDir, workspaceKind: input.projectDir ? 'project' : 'dialogue',
        workingDir: input.projectDir ?? undefined, agentKind: engine === 'claude-code' ? 'cc' : engine,
        providerId: route.providerId, ...axes,
      } });
      // The task already exists. A failed metadata write leaves it on the upgrade compatibility path.
      try { writeGroupCindyTaskSelection(row.id, null); } catch { /* preserve the created session */ }
      if (token) ports.groups.attach(row.id, token);
      return { row, modelFallback };
    } catch (error) {
      if (!(error instanceof SessionModelUnavailableError)) throw error;
      assertCurrent();
    }
  }
  throw new SessionModelUnavailableError('MODEL_UNAVAILABLE');
}

/** Re-resolve after this input owns the queue head, under the same lock as picker changes. */
export function prepareGroupCindyInputRoute(sessionId: string, ports: GroupCindyOpeningPorts,
  apply: (id: string, route: { agentKind: MakerEngineKindWire; providerId: string; model: string;
    effort: string | null; fastMode: boolean | 'ultrafast' }, current: MakerEngineKindWire, provider: string | null) => Promise<'applied' | 'staged'>,
  assertCurrent: () => void) {
  return withSessionRouteLock(sessionId, async () => {
    assertCurrent();
    const row = await getSessionRowSnapshotStrict(sessionId);
    assertCurrent();
    if (!row || row.status !== 'active' || row.agentDeviceId || row.remoteHostId) throw new Error('STALE_EXECUTOR');
    const agent = dbToMakerEngineKind(row.agentKind);
    const manual = readGroupCindyTaskSelection(sessionId);
    const cooling = new Set(getSessionRuntimeControlSnapshot(sessionId).coolingRoutes);
    // Upgrade rows carry an actual model but no provenance. Probe it without marking it as a manual preference.
    const old: BotModelRoute | undefined = manual === undefined && row.model ? {
      harness: agent === 'claude-code' ? 'claude' : agent, providerId: row.providerId,
      model: row.model, effort: row.effort ?? '', fastMode: row.fastMode ?? false,
    } : undefined;
    const candidates = groupCindyCandidates(ports, assertCurrent, manual ?? undefined, old);
    for await (const { route, token, modelFallback, billing } of candidates) {
      assertCurrent();
      if (!route.providerId || route.agentDeviceId) continue;
      const agentKind = route.harness === 'claude' ? 'claude-code' : route.harness;
      if (cooling.has(modelGroupCandidateKey({ agentKind,
        model: route.model, providerId: route.providerId }))) continue;
      try {
        if (agentKind === 'acp') admitPluginEngineSwitchTarget(route, ports.engines());
        if (agent !== agentKind || row.model !== route.model || row.providerId !== route.providerId ||
          (row.effort || '') !== route.effort || (row.fastMode ?? false) !== route.fastMode) {
          const state = await apply(sessionId, { agentKind, model: route.model, providerId: route.providerId,
            effort: route.effort || null, fastMode: route.fastMode }, agent, row.providerId);
          assertCurrent();
          if (state === 'staged') throw new Error('MODEL_SELECTION_PENDING');
        }
        if (token) ports.groups.attach(sessionId, token);
        if (modelFallback) return { model: modelFallback.name ?? route.model, metered: billing === 'metered' || billing === 'credits' };
        return;
      } catch (error) {
        if (!(error instanceof SessionModelUnavailableError)) throw error;
      }
    }
    throw new SessionModelUnavailableError('MODEL_UNAVAILABLE');
  });
}

export function groupCindyFallback(getPorts: () => GroupCindyOpeningPorts): import('./groupCindyQueuedRoute.js').GroupCindyFallback {
  return async (current, excluded) => {
    const ports = getPorts();
    const skip = new Set([...excluded, modelGroupCandidateKey({ ...current, providerId: current.providerId ?? '' })]);
    for await (const { route } of groupCindyCandidates(ports, () => {})) {
      if (!route.providerId || route.agentDeviceId) continue;
      const agentKind = route.harness === 'claude' ? 'claude-code' : route.harness;
      if (agentKind === 'acp') {
        try { admitPluginEngineSwitchTarget(route, ports.engines()); }
        catch (error) { if (error instanceof SessionModelUnavailableError) continue; throw error; }
      }
      if (skip.has(modelGroupCandidateKey({ agentKind, model: route.model, providerId: route.providerId }))) continue;
      return { agentKind, agentDeviceId: null, model: route.model, providerId: route.providerId,
        effort: route.effort as import('./sessionRuntimeControl.js').FallbackRouteProfile['effort'] || null, fastMode: route.fastMode };
    }
    return null;
  };
}

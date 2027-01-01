import type { AgentKind } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import { admitDispatchedPluginEngineTarget } from '../maker-ipc/pluginEngineSessionAdmission.js';
import { resolveLenientRoute } from '../maker-host/model-route-guard.js';
import { deviceOffersModel } from '../remote-agent/controller/deviceRouteCheck.js';
import type { ShareImportDraftPrefs } from '../session-share/sessionShareImport.js';
import type { XdtshareAgentKind, XdtshareFidelity } from '../session-share/xdtshareFormat.pure.js';

export interface MovedPrefs {
  agentKind: XdtshareAgentKind;
  model: string | null;
  effort: string | null;
  permissionMode: string | null;
  planMode: boolean;
  fastMode: boolean | 'ultrafast';
  providerId: string | null;
  agentDeviceId?: string;
  textOnly?: true;
}

export interface MovedModelNote {
  model?: { from: string; to: string };
  modelHost?: string;
  needsModel?: true;
}

export type DeviceModelRoute = Pick<MovedPrefs, 'agentKind' | 'model' | 'providerId'>;

const makerKind = (agent: Exclude<XdtshareAgentKind, 'acp'>): AgentKind =>
  agent === 'cc' ? 'claude-code' : agent;

export function createDeviceModelCheck(read: {
  providers(deviceId: string, preSend: () => void): Promise<ProviderView[]>;
  engines(deviceId: string, preSend: () => void): Promise<PluginEngineView[]>;
}) {
  return async (deviceId: string, route: DeviceModelRoute, preSend: () => void): Promise<boolean> => {
    if (route.agentKind === 'acp') {
      const engines = await read.engines(deviceId, preSend);
      try {
        admitDispatchedPluginEngineTarget(
          { providerId: route.providerId, model: route.model ?? undefined },
          engines,
        );
        return true;
      } catch {
        return false;
      }
    }
    if (!route.model) return false;
    return deviceOffersModel(
      await read.providers(deviceId, preSend),
      makerKind(route.agentKind),
      route.providerId,
      route.model,
    );
  };
}

function localRoute(providers: readonly ProviderView[], kept: MovedPrefs) {
  if (kept.agentKind === 'acp' || !kept.model) return null;
  const agent = makerKind(kept.agentKind);
  const options = kept.effort ? { desiredEffort: kept.effort } : {};
  for (const source of new Set([kept.providerId, null])) {
    const route = resolveLenientRoute(providers, agent, kept.model, source, options);
    if (route.model === kept.model && deviceOffersModel(providers, agent, route.providerId, route.model))
      return route;
  }
  return null;
}

export async function resolveMovedMember(input: {
  kept: MovedPrefs;
  providers: readonly ProviderView[];
  fallback: ShareImportDraftPrefs | undefined;
  engines: Partial<Record<XdtshareAgentKind, ShareImportDraftPrefs>>;
  hasLocalEngine: boolean;
  selfId: string;
  sourceDeviceId: string;
  offersModel(deviceId: string, route: DeviceModelRoute): Promise<boolean>;
}): Promise<{ prefs: ShareImportDraftPrefs; note?: MovedModelNote }> {
  const { kept, fallback } = input;
  const acp = kept.agentKind === 'acp';
  const handoffOnly = kept.agentDeviceId || kept.textOnly ? { handoffOnly: true as const } : {};
  const permission = kept.permissionMode ? { permissionMode: kept.permissionMode } : {};
  const original: ShareImportDraftPrefs = {
    ...(kept.model ? { model: kept.model } : {}),
    providerId: kept.providerId,
    ...(kept.effort ? { effort: kept.effort } : {}),
    ...permission,
    planMode: kept.planMode,
    fastMode: kept.fastMode,
    handoffOnly: true,
  };
  if (acp && input.hasLocalEngine)
    return { prefs: { ...fallback, permissionMode: kept.permissionMode ?? 'ask', ...handoffOnly } };
  const local = localRoute(input.providers, kept);
  if (local)
    return {
      prefs: {
        model: local.model,
        providerId: local.providerId,
        effort: local.effort ?? kept.effort ?? undefined,
        ...permission,
        planMode: kept.planMode,
        fastMode: kept.fastMode,
        ...handoffOnly,
      },
    };
  const home = kept.agentDeviceId ?? input.sourceDeviceId;
  if (home !== input.selfId && await input.offersModel(home, kept))
    return { prefs: { ...original, agentDeviceId: home }, note: { modelHost: home } };
  if (!acp && fallback?.model)
    return {
      prefs: {
        model: fallback.model,
        providerId: fallback.providerId ?? null,
        effort: fallback.effort,
        ...permission,
        planMode: kept.planMode,
        fastMode: false,
        ...handoffOnly,
      },
      ...(kept.model && fallback.model !== kept.model
        ? { note: { model: { from: kept.model, to: fallback.model } } }
        : {}),
    };
  for (const agentKind of ['cc', 'codex', 'pi'] as const) {
    const engine = input.engines[agentKind];
    if (agentKind === kept.agentKind || !engine?.model) continue;
    return {
      prefs: {
        ...engine,
        ...permission,
        planMode: kept.planMode,
        fastMode: false,
        agentKind,
        handoffOnly: true,
      },
      ...(kept.model ? { note: { model: { from: kept.model, to: engine.model } } } : {}),
    };
  }
  return { prefs: original, note: { needsModel: true } };
}

export function transferredFidelity(
  members: ReadonlyArray<{ agentKind: XdtshareAgentKind; agentDeviceId?: string | null; textOnly?: true }>,
): XdtshareFidelity {
  const withoutTranscript = members.filter(
    (member) => member.agentKind === 'acp' || !!member.agentDeviceId || !!member.textOnly,
  );
  if (!withoutTranscript.length) return 'full';
  return withoutTranscript.length === members.length ? 'db-only' : 'partial';
}

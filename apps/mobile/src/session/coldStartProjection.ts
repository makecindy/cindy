import {
  parseAgentDeviceFavoriteSource,
  parseProviderShareFavoriteSource,
  parseSharedTaskPeer,
  type ProviderShareFavoriteSource,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import { isProviderLogoKind } from '@cindy/model-providers/branding';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { DeviceProvidersPayload } from '../device-link/deviceProvidersCache';
import type { ProviderShareCatalogEntry } from '../device-link/providerShareCatalogCache';
import type { MobileAgentCapabilities } from './agentCapabilities';
import type {
  CompanionModelGroup,
  CompanionModelGroupCandidateEffort,
  CompanionModelGroupStrategy,
  ControlledPluginEngineLocation,
  DeviceApiKeyStatus,
  HostExpandedCandidate,
  HostExpandedRoute,
  HostModelGroupsPayload,
  HostSourceRoute,
  HostSourceRouteMember,
  HostUserRoute,
  HostUserRouteCandidate,
  MobileModelPricingMap,
  MobilePluginEngine,
  MobilePluginEngineModel,
  PluginEngineEffort,
} from './coldStartProjectionTypes';
import { isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import type { NewSessionAgentKind, NewSessionRuntime, RecentWorkspaceOption } from './newSessionTypes';

const agents = ['claude-code', 'codex', 'pi'] as const;
const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
const pluginEfforts: readonly PluginEngineEffort[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const groupEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const groupStrategies: readonly CompanionModelGroupStrategy[] = [
  'expiring',
  'order',
  'rotate',
  'cheapest',
  'drain',
  'headroom',
  'weighted',
];
const hostRoutingProtocols = [
  'openai-responses',
  'openai-chat',
  'anthropic-messages',
  'google-generative-ai',
] as const;
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
function text(v: unknown, max = 160): string | undefined {
  if (typeof v !== 'string' || !v.trim() || v.length > max
    || /[\u0000-\u001f\u007f]|:\/\/|(?:https?|file|data|urn|mailto):|(?:^|\s)Bearer\s|-----BEGIN|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}|eyJ[\w-]+\.[\w-]+\./i.test(v)) return undefined;
  return v;
}
export function coldStartId(v: unknown): v is string {
  return !!text(v) && /^[a-z\d][a-z\d._:/@+-]*$/i.test(v as string);
}
function safeKey(v: unknown, max = 256): v is string {
  return !!text(v, max) && /^[a-z\d_][a-z\d._:/@+~[\]-]*$/i.test(v as string);
}
export function coldStartDeviceId(v: unknown): v is string {
  if (coldStartId(v)) return true;
  const peer = parseSharedTaskPeer(v);
  return !!peer && coldStartId(peer.deviceId) && coldStartId(peer.sharedTaskId)
    && (peer.role === 'host' || coldStartId(peer.memberId));
}
const validAgents = (v: unknown) => agents.filter(a => list(v).includes(a));
const validEfforts = (v: unknown) => list(v).filter((e): e is typeof efforts[number] => efforts.some(a => a === e));
const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
function choices(v: unknown) {
  return list(v).flatMap(item => {
    const { id, label } = record(item);
    return coldStartId(id) ? [{ id, label: text(label) ?? id }] : [];
  });
}
function effortNames(value: unknown, ids: string[]) {
  const names = record(value);
  return Object.fromEntries(ids.flatMap(id => text(names[id]) ? [[id, text(names[id])!]] : []));
}

function providerRow(input: unknown, stored: boolean, allowMissingSource = false) {
  const p = record(input);
  const source = ['builtin', 'user', 'organization'].includes(String(p.source))
    ? (p.source as ProviderView['source'])
    : allowMissingSource && p.source === undefined
      ? ('user' as const)
      : null;
  if (!coldStartId(p.id) || !source
    || typeof p.connected !== 'boolean' || !Array.isArray(p.agents) || !p.models) return [];
  const routes = record(p.routing);
  const engines = validAgents(p.agents).filter(agent => stored || (routes[agent] && record(routes[agent]).disabled !== true));
  const models: ProviderView['models'] = {};
  for (const agent of engines) {
    models[agent] = list(record(p.models)[agent]).flatMap(item => {
      const m = record(item);
      if (!coldStartId(m.id)) return [];
      const levels = validEfforts(m.efforts);
      return [{ id: m.id, name: text(m.name) ?? m.id, efforts: levels,
        defaultEffort: validEfforts([m.defaultEffort])[0] ?? null, contextWindow: number(m.contextWindow),
        effortDisplayNames: effortNames(m.effortDisplayNames, levels),
        supportsFastMode: m.supportsFastMode === true, supportsUltrafastMode: m.supportsUltrafastMode === true,
        newSessionDefault: validAgents(m.newSessionDefault), disabled: m.disabled === true,
        ...(m.availability === 'requires_payment' ? { availability: 'requires_payment' as const } : {}),
        ...(text(m.group) ? { group: text(m.group) } : {}), ...(text(m.mode) ? { mode: text(m.mode) } : {}),
        ...(m.defaultEnabled === false ? { defaultEnabled: false } : {}),
        ...(m.interfaceUnavailable === true ? { interfaceUnavailable: true } : {}),
      }];
    });
  }
  const remoteModelIds = Array.isArray(p.remoteModelIds)
    ? list(p.remoteModelIds).slice(0, 128).filter(coldStartId)
    : undefined;
  return [{
    id: p.id,
    name: text(p.name) ?? p.id,
    source,
    agents: engines,
    connected: p.connected,
    suspended: p.suspended === true,
    hidden: p.hidden === true,
    removed: p.removed === true,
    ...(p.remoteInvocationEnabled === true ? { remoteInvocationEnabled: true } : {}),
    ...(remoteModelIds !== undefined ? { remoteModelIds } : {}),
    ...(isProviderLogoKind(p.logoKind) ? { logoKind: p.logoKind } : {}),
    models,
  }];
}
function providers(value: unknown, stored = false, allowMissingSource = false) {
  const raw = record(value);
  if (!Array.isArray(raw.providers)) return null;
  const rows = raw.providers.flatMap(p => providerRow(p, stored, allowMissingSource));
  const overrides: Record<string, boolean> = {};
  const visibility = record(raw.modelVisibilityOverrides);
  for (const row of rows) for (const agent of row.agents) for (const model of row.models[agent] ?? []) {
    const key = [agent, row.id, model.id].join(':');
    if (typeof visibility[key] === 'boolean') overrides[key] = visibility[key];
  }
  return { providers: rows, modelVisibilityOverrides: overrides };
}
const displayPayloads = new WeakMap<object, DeviceProvidersPayload>();
export function displayProviderPayload(value: NonNullable<ReturnType<typeof providers>>): DeviceProvidersPayload {
  const previous = displayPayloads.get(value);
  if (previous) return previous;
  const payload: DeviceProvidersPayload = { ...value, providers: value.providers.map(p => ({
    ...p, auth: { method: 'none' },
    routing: Object.fromEntries(p.agents.map(agent => [agent, { upstream: '', authStrategy: 'none' }])),
  })) };
  displayPayloads.set(value, payload);
  return payload;
}

function capabilities(value: unknown): MobileAgentCapabilities | null {
  const raw = record(value);
  if (!Array.isArray(raw.availableModels) || !Array.isArray(raw.effortLevels) || !Array.isArray(raw.permissionModes)) return null;
  return {
    availableModels: raw.availableModels.flatMap(item => {
      const m = record(item);
      if (!coldStartId(m.id)) return [];
      const levels = validEfforts(m.efforts);
      return [{ id: m.id, label: text(m.label) ?? m.id, efforts: levels,
        effortDisplayNames: effortNames(m.effortDisplayNames, levels),
        defaultEffort: validEfforts([m.defaultEffort])[0] ?? null, supportsFastMode: m.supportsFastMode === true,
        supportsUltrafastMode: m.supportsUltrafastMode === true, contextWindow: number(m.contextWindow),
        newSessionDefault: validAgents(m.newSessionDefault) }];
    }),
    effortLevels: choices(raw.effortLevels), permissionModes: choices(raw.permissionModes),
    hasFastMode: raw.hasFastMode === true, planModeSupported: raw.planModeSupported === true,
  };
}

function defaults(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = record(value);
  const byAgent: Partial<Record<NewSessionAgentKind, NewSessionRuntime | null>> & {
    selectedAgentKind?: NewSessionAgentKind;
    selectedModelGroup?: { type: 'route'; id: string } | null;
    permissionModeByAgent?: Partial<Record<NewSessionAgentKind, string>>;
  } = {};
  for (const agent of agents) {
    const v = raw[agent];
    if (v === null) byAgent[agent] = null;
    const r = record(v);
    if (r.agentKind === agent && coldStartId(r.model) && (r.providerId === null || coldStartId(r.providerId))) {
      byAgent[agent] = { agentKind: agent, model: r.model, providerId: r.providerId, effort: validEfforts([r.effort])[0] ?? '' };
    }
  }
  if (raw.selectedModelGroup === null) {
    byAgent.selectedModelGroup = null;
  } else if (raw.selectedModelGroup !== undefined) {
    const group = record(raw.selectedModelGroup);
    if (group.type === 'route' && safeKey(group.id, 128)) {
      byAgent.selectedModelGroup = { type: 'route', id: group.id };
    }
  }
  const rawPermissions = record(raw.permissionModeByAgent);
  const permissionModeByAgent: Partial<Record<NewSessionAgentKind, string>> = {};
  for (const agent of agents) {
    const mode = rawPermissions[agent];
    if (isSharedPermissionMode(mode) && mode !== 'plan') permissionModeByAgent[agent] = mode;
  }
  if (Object.keys(permissionModeByAgent).length > 0) byAgent.permissionModeByAgent = permissionModeByAgent;
  if (raw.selectedAgentKind === 'claude-code' || raw.selectedAgentKind === 'codex' || raw.selectedAgentKind === 'pi') {
    byAgent.selectedAgentKind = raw.selectedAgentKind;
  }
  return byAgent;
}

function favoriteSource(value: unknown): ProviderShareFavoriteSource | undefined {
  const src = record(value);
  const owner = record(src.owner);
  if (
    !safeKey(src.shareId, 128)
    || !safeKey(src.memberId, 128)
    || !safeKey(src.providerId, 256)
    || (owner.region !== 'cn' && owner.region !== 'global')
  ) {
    return undefined;
  }
  return {
    shareId: src.shareId,
    memberId: src.memberId,
    providerId: src.providerId,
    owner: { region: owner.region },
  };
}

function modelGroups(value: unknown): HostModelGroupsPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = record(value);
  if (!Array.isArray(raw.groups) || !Array.isArray(raw.sourceRoutes) || !Array.isArray(raw.expandedRoutes)) {
    return null;
  }
  const groups: CompanionModelGroup[] = raw.groups.slice(0, 32).flatMap((item) => {
    const g = record(item);
    const name = text(g.name, 40);
    if (!safeKey(g.id, 64) || !name) return [];
    const note = text(g.note, 300);
    const strategy = groupStrategies.find((s) => s === g.strategy);
    const effort = groupEfforts.find((e) => e === g.effort);
    const routeEffort = groupEfforts.find((e) => e === g.routeEffort);
    const candidateEfforts: CompanionModelGroupCandidateEffort[] = Array.isArray(g.candidateEfforts)
      ? g.candidateEfforts.slice(0, 16).flatMap((candItem) => {
          const c = record(candItem);
          const kind = c.agentKind === 'cc' || c.agentKind === 'codex' || c.agentKind === 'pi' || c.agentKind === 'acp'
            ? c.agentKind
            : null;
          const ce = groupEfforts.find((e) => e === c.effort);
          if (!kind || !safeKey(c.providerId, 256) || !safeKey(c.model, 256) || !ce) return [];
          return [{
            agentKind: kind,
            providerId: c.providerId,
            model: c.model,
            ...(coldStartDeviceId(c.agentDeviceId) ? { agentDeviceId: c.agentDeviceId } : {}),
            effort: ce,
            ...(safeKey(c.mergedId, 64) && safeKey(c.mergedModel, 256)
              ? { mergedId: c.mergedId, mergedModel: c.mergedModel }
              : {}),
          }];
        })
      : [];
    const rawFallback = record(g.fallback);
    const harness: 'claude' | 'codex' | 'pi' | null =
      rawFallback.harness === 'claude' || rawFallback.harness === 'codex' || rawFallback.harness === 'pi'
        ? rawFallback.harness
        : null;
    const fallback = harness && safeKey(rawFallback.model, 256) && safeKey(rawFallback.providerId, 256)
      ? {
          harness,
          model: rawFallback.model,
          providerId: rawFallback.providerId,
          ...(coldStartDeviceId(rawFallback.agentDeviceId) ? { agentDeviceId: rawFallback.agentDeviceId } : {}),
        }
      : undefined;
    return [{
      id: g.id,
      name,
      sources: Math.floor(number(g.sources)),
      ...(note ? { note } : {}),
      ...(strategy ? { strategy } : {}),
      ...(effort ? { effort } : {}),
      ...(g.mixedEffort === true ? { mixedEffort: true } : {}),
      ...(routeEffort ? { routeEffort } : {}),
      ...(candidateEfforts.length > 0 ? { candidateEfforts } : {}),
      ...(fallback ? { fallback } : {}),
    }];
  });
  const sourceRoutes: HostSourceRoute[] = raw.sourceRoutes.slice(0, 32).flatMap((item) => {
    const r = record(item);
    const name = text(r.name, 40);
    if (!safeKey(r.id, 64) || !name || !Array.isArray(r.sources)) return [];
    const sources: HostSourceRouteMember[] = r.sources.slice(0, 16).flatMap((sItem) => {
      const s = record(sItem);
      if (!safeKey(s.providerId, 256)) return [];
      return [{
        providerId: s.providerId,
        ...(coldStartDeviceId(s.agentDeviceId) ? { agentDeviceId: s.agentDeviceId } : {}),
        ...(safeKey(s.accountId, 128) ? { accountId: s.accountId } : {}),
        ...(s.off === true ? { off: true } : {}),
        ...(s.sameModelsOnly === true ? { sameModelsOnly: true } : {}),
      }];
    });
    if (sources.length === 0) return [];
    return [{
      id: r.id,
      name,
      ...(r.customName === true ? { customName: true } : {}),
      ...(r.hidden === true ? { hidden: true } : {}),
      sources,
    }];
  });
  const expandedRoutes: HostExpandedRoute[] = raw.expandedRoutes.slice(0, 512).flatMap((item) => {
    const r = record(item);
    const name = text(r.name, 80);
    const parent = record(r.parent);
    const parentName = text(parent.name, 40);
    if (!safeKey(r.id, 128) || !name || !safeKey(parent.id, 64) || !parentName || !Array.isArray(r.candidates)) {
      return [];
    }
    const candidates: HostExpandedCandidate[] = r.candidates.slice(0, 16).flatMap((cItem) => {
      const c = record(cItem);
      const kind = c.agentKind === 'cc' || c.agentKind === 'codex' || c.agentKind === 'pi' || c.agentKind === 'acp'
        ? c.agentKind
        : null;
      if (!kind || !safeKey(c.providerId, 256) || !safeKey(c.model, 256)) return [];
      return [{
        agentKind: kind,
        providerId: c.providerId,
        model: c.model,
        ...(coldStartDeviceId(c.agentDeviceId) ? { agentDeviceId: c.agentDeviceId } : {}),
        ...(safeKey(c.accountId, 128) ? { accountId: c.accountId } : {}),
        ...(c.off === true ? { off: true } : {}),
      }];
    });
    if (candidates.length === 0) return [];
    return [{
      id: r.id,
      name,
      ...(r.hidden === true ? { hidden: true } : {}),
      ...(r.shown === true ? { shown: true } : {}),
      parent: {
        id: parent.id,
        name: parentName,
        ...(safeKey(parent.model, 128) ? { model: parent.model } : {}),
      },
      candidates,
    }];
  });
  const userRoutes: HostUserRoute[] | undefined = Array.isArray(raw.userRoutes)
    ? raw.userRoutes.slice(0, 64).flatMap((item) => {
        const r = record(item);
        const name = text(r.name, 80);
        if (!safeKey(r.id, 64) || !name || !Array.isArray(r.candidates)) return [];
        const candidates: HostUserRouteCandidate[] = r.candidates.slice(0, 16).flatMap((cItem) => {
          const c = record(cItem);
          const kind = c.agentKind === 'cc' || c.agentKind === 'codex' || c.agentKind === 'pi' || c.agentKind === 'acp'
            ? c.agentKind
            : null;
          if (!kind || !safeKey(c.providerId, 256) || !safeKey(c.model, 256)) return [];
          return [{
            agentKind: kind,
            providerId: c.providerId,
            model: c.model,
            ...(coldStartDeviceId(c.agentDeviceId) ? { agentDeviceId: c.agentDeviceId } : {}),
            ...(safeKey(c.accountId, 128) ? { accountId: c.accountId } : {}),
            ...(c.off === true ? { off: true } : {}),
            ...(safeKey(c.mergedRouteId, 64) ? { mergedRouteId: c.mergedRouteId } : {}),
            ...(safeKey(c.mergedModel, 256) ? { mergedModel: c.mergedModel } : {}),
          }];
        });
        if (candidates.length === 0) return [];
        return [{ id: r.id, name, candidates }];
      })
    : undefined;
  return {
    groups,
    sourceRoutes,
    expandedRoutes,
    ...(userRoutes && userRoutes.length > 0 ? { userRoutes } : {}),
  };
}

function projectPluginEngineItem(input: unknown): MobilePluginEngine | null {
  const item = record(input);
  const name = text(item.name, 64);
  if (!safeKey(item.key, 256) || !safeKey(item.providerId, 256) || !name) return null;
  const avail = record(item.availability);
  const state = avail.state === 'available' || avail.state === 'unavailable' ? avail.state : 'unknown';
  const availMessage = text(avail.message, 160);
  const models: MobilePluginEngineModel[] = list(item.models).slice(0, 200).flatMap((mItem) => {
    const m = record(mItem);
    if (!safeKey(m.id, 256)) return [];
    const modelEfforts = list(m.efforts).filter((e): e is PluginEngineEffort => pluginEfforts.some((p) => p === e));
    const defaultEffort = pluginEfforts.find((p) => p === m.defaultEffort && modelEfforts.includes(p));
    return [{
      id: m.id,
      displayName: text(m.displayName, 200) ?? m.id,
      efforts: modelEfforts,
      ...(defaultEffort ? { defaultEffort } : {}),
    }];
  });
  const permissionModes = list(item.permissionModes).slice(0, 16).flatMap((pmItem) => {
    const pm = record(pmItem);
    if (!safeKey(pm.id, 64)) return [];
    return [{ id: pm.id, displayName: text(pm.displayName, 64) ?? pm.id }];
  });
  if (permissionModes.length === 0) return null;
  const defaultPermissionMode = safeKey(item.defaultPermissionMode, 64)
    && permissionModes.some((pm) => pm.id === item.defaultPermissionMode)
    ? item.defaultPermissionMode
    : permissionModes[0]!.id;
  const rawRemote = item.remoteUse && typeof item.remoteUse === 'object' && !Array.isArray(item.remoteUse)
    ? record(item.remoteUse)
    : null;
  const remoteUse = rawRemote
    ? {
        supported: rawRemote.supported === true,
        enabled: rawRemote.enabled === true,
        ...(typeof rawRemote.shareSupported === 'boolean' ? { shareSupported: rawRemote.shareSupported } : {}),
      }
    : undefined;
  const rawRouting = item.hostModelRouting && typeof item.hostModelRouting === 'object' && !Array.isArray(item.hostModelRouting)
    ? record(item.hostModelRouting)
    : null;
  const protocols = rawRouting
    ? list(rawRouting.protocols).filter((p): p is typeof hostRoutingProtocols[number] =>
        hostRoutingProtocols.some((h) => h === p))
    : [];
  const routingProviders = rawRouting && Array.isArray(rawRouting.providers)
    ? rawRouting.providers.slice(0, 32).filter((s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(s))
    : undefined;
  const hostModelRouting = protocols.length > 0
    ? { protocols, ...(routingProviders?.length ? { providers: routingProviders } : {}) }
    : undefined;
  const favSource = favoriteSource(item.favoriteSource);
  return {
    key: item.key,
    ...(item.reportsUsage === true ? { reportsUsage: true as const } : {}),
    providerId: item.providerId,
    ...(safeKey(item.ghostId, 128) ? { ghostId: item.ghostId } : {}),
    name,
    ...(item.harnessBrand === 'antigravity' ? { harnessBrand: 'antigravity' as const } : {}),
    availability: { state, ...(availMessage ? { message: availMessage } : {}) },
    ...(item.hidden === true ? { hidden: true as const } : {}),
    ...(item.defaultModelAllowed === false ? { defaultModelAllowed: false as const } : {}),
    ...(remoteUse ? { remoteUse } : {}),
    ...(coldStartDeviceId(item.deviceId) ? { deviceId: item.deviceId } : {}),
    ...(text(item.deviceName, 120) ? { deviceName: text(item.deviceName, 120) } : {}),
    ...(favSource ? { favoriteSource: favSource } : {}),
    ...(safeKey(item.accountProviderOf, 128) ? { accountProviderOf: item.accountProviderOf } : {}),
    ...(hostModelRouting ? { hostModelRouting } : {}),
    ...(item.hostModelRoutingDeclared === true ? { hostModelRoutingDeclared: true as const } : {}),
    ...(item.standaloneProvider === true ? { standaloneProvider: true as const } : {}),
    ...(item.hasAccounts === true ? { hasAccounts: true as const } : {}),
    models,
    permissionModes,
    defaultPermissionMode,
  };
}

function pluginEngines(value: unknown): { supported: boolean; engines: MobilePluginEngine[] } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = record(value);
  if (typeof raw.supported !== 'boolean' || !Array.isArray(raw.engines)) return null;
  const engines = raw.engines
    .slice(0, 32)
    .map(projectPluginEngineItem)
    .filter((entry): entry is MobilePluginEngine => entry !== null);
  return { supported: raw.supported, engines };
}

function controlledPluginLocations(value: unknown): ControlledPluginEngineLocation[] | null {
  if (!Array.isArray(value)) return null;
  const out: ControlledPluginEngineLocation[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 64)) {
    const loc = record(item);
    if (!coldStartDeviceId(loc.agentDeviceId) || seen.has(loc.agentDeviceId)) continue;
    seen.add(loc.agentDeviceId);
    const favSource = favoriteSource(loc.favoriteSource);
    out.push({
      agentDeviceId: loc.agentDeviceId,
      name: text(loc.name, 120) ?? loc.agentDeviceId,
      ...(favSource ? { favoriteSource: favSource } : {}),
    });
  }
  return out;
}

function validFavoriteProviderId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 512) return false;
  if (safeKey(value, 256)) return true;
  const agentDevice = parseAgentDeviceFavoriteSource(value);
  if (agentDevice) {
    return coldStartDeviceId(agentDevice.deviceId) && safeKey(agentDevice.providerId, 256);
  }
  const share = parseProviderShareFavoriteSource(value);
  if (share) {
    return safeKey(share.shareId, 128) && safeKey(share.memberId, 128) && safeKey(share.providerId, 256);
  }
  return false;
}

function favorites(value: unknown): RemoteModelFavorite[] | null {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 128).flatMap((item): RemoteModelFavorite[] => {
    const fav = record(item);
    const agent = fav.agent === 'cc' || fav.agent === 'codex' || fav.agent === 'pi' ? fav.agent : null;
    if (!safeKey(fav.uid, 256) || !validFavoriteProviderId(fav.providerId) || !safeKey(fav.modelId, 256) || !agent) {
      return [];
    }
    const effort = validEfforts([fav.effort])[0];
    const fast = fav.fast === 'ultrafast' ? 'ultrafast' as const : fav.fast === true ? true as const : undefined;
    return [{
      uid: fav.uid,
      providerId: fav.providerId,
      modelId: fav.modelId,
      agent,
      ...(effort ? { effort } : {}),
      ...(fast !== undefined ? { fast } : {}),
    }];
  });
}

type StoredProviderShareEntry = Omit<ProviderShareCatalogEntry, 'payload'> & {
  payload: NonNullable<ReturnType<typeof providers>> | null;
};

function providerShares(value: unknown, stored = false): StoredProviderShareEntry[] | null {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 32).flatMap((item): StoredProviderShareEntry[] => {
    const s = record(item);
    const status = s.status === 'active' || s.status === 'paused' ? s.status : null;
    const providerLabel = text(s.providerLabel, 120);
    const ownerName = text(s.ownerName, 120);
    if (
      !coldStartDeviceId(s.agentDeviceId)
      || !safeKey(s.shareId, 128)
      || !safeKey(s.providerId, 256)
      || !providerLabel
      || !ownerName
      || !status
      || typeof s.hostOnline !== 'boolean'
    ) {
      return [];
    }
    const favSource = favoriteSource(s.favoriteSource);
    const projectedPayload = status === 'active' && s.payload ? providers(s.payload, stored, true) : null;
    return [{
      agentDeviceId: s.agentDeviceId,
      shareId: s.shareId,
      providerId: s.providerId,
      providerLabel,
      ownerName,
      status,
      hostOnline: s.hostOnline,
      ...(favSource ? { favoriteSource: favSource } : {}),
      payload: projectedPayload,
    }];
  });
}

const displayShareEntries = new WeakMap<object, ProviderShareCatalogEntry[]>();
export function displayProviderShareEntries(value: StoredProviderShareEntry[]): ProviderShareCatalogEntry[] {
  const previous = displayShareEntries.get(value);
  if (previous) return previous;
  const entries: ProviderShareCatalogEntry[] = value.map((share) => ({
    ...share,
    payload: share.payload ? displayProviderPayload(share.payload) : null,
  }));
  displayShareEntries.set(value, entries);
  return entries;
}

function modelMeta(value: unknown): { pricing?: MobileModelPricingMap | null; apiKeyStatus?: DeviceApiKeyStatus } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = record(value);
  const out: { pricing?: MobileModelPricingMap | null; apiKeyStatus?: DeviceApiKeyStatus } = {};
  if (raw.pricing === null) {
    out.pricing = null;
  } else if (raw.pricing && typeof raw.pricing === 'object' && !Array.isArray(raw.pricing)) {
    const pricing: MobileModelPricingMap = {};
    let count = 0;
    for (const [modelId, quoteRaw] of Object.entries(raw.pricing as Record<string, unknown>)) {
      if (count >= 256) break;
      if (!safeKey(modelId, 256)) continue;
      const quote = record(quoteRaw);
      if (
        typeof quote.inputUsdPerMtok !== 'number'
        || !Number.isFinite(quote.inputUsdPerMtok)
        || quote.inputUsdPerMtok < 0
        || typeof quote.outputUsdPerMtok !== 'number'
        || !Number.isFinite(quote.outputUsdPerMtok)
        || quote.outputUsdPerMtok < 0
      ) {
        continue;
      }
      const discount = typeof quote.costDiscount === 'number' && Number.isFinite(quote.costDiscount) && quote.costDiscount >= 0
        ? quote.costDiscount
        : undefined;
      pricing[modelId] = {
        inputUsdPerMtok: quote.inputUsdPerMtok,
        outputUsdPerMtok: quote.outputUsdPerMtok,
        ...(discount !== undefined ? { costDiscount: discount } : {}),
      };
      count += 1;
    }
    if (count > 0) out.pricing = pricing;
  }
  if (raw.apiKeyStatus === 'present' || raw.apiKeyStatus === 'absent' || raw.apiKeyStatus === 'unknown') {
    out.apiKeyStatus = raw.apiKeyStatus;
  }
  return 'pricing' in out || 'apiKeyStatus' in out ? out : null;
}
export function safeWorkspaceDirectory(v: unknown): v is string {
  if (typeof v !== 'string' || !text(v, 1024)) return false;
  return /^(?:\/(?!\/)|[a-z]:[\\/])/i.test(v)
    || /^(?:\\\\|\/\/)[^\\/:@?#]+[\\/][^\\/:?]+(?:[\\/]|$)/.test(v);
}
function directories(value: unknown): RecentWorkspaceOption[] | null {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 6).flatMap(item => {
    const { workingDir, title, sessionCount, lastActivityAt } = record(item);
    if (!safeWorkspaceDirectory(workingDir) || !text(title) || typeof lastActivityAt !== 'string'
        || !Number.isFinite(Date.parse(lastActivityAt))) return [];
    return [{ workingDir, title: text(title)!, sessionCount: number(sessionCount), lastActivityAt: new Date(lastActivityAt).toISOString() }];
  });
}
function route(value: unknown) {
  const { accountKey, deviceId, sessionId, viewedAt } = record(value);
  if (!text(accountKey, 256) || !coldStartDeviceId(deviceId) || !coldStartId(sessionId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(sessionId) || !number(viewedAt)) return null;
  return { accountKey: accountKey as string, deviceId, sessionId, viewedAt: number(viewedAt) };
}
export const coldStartProjections = {
  providers,
  capabilities,
  defaults,
  directories,
  route,
  modelGroups,
  pluginEngines,
  controlledPluginLocations,
  controlledPluginEngines: pluginEngines,
  favorites,
  providerShares,
  modelMeta,
};
export type ColdStartKind = keyof typeof coldStartProjections;
export type ColdStartValues = { [K in ColdStartKind]: NonNullable<ReturnType<typeof coldStartProjections[K]>> };

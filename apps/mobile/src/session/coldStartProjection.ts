import { parseSharedTaskPeer } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { DeviceProvidersPayload } from '../device-link/deviceProvidersCache';
import type { MobileAgentCapabilities } from './agentCapabilities';
import type { NewSessionAgentKind, NewSessionRuntime, RecentWorkspaceOption } from './newSessionTypes';

const agents = ['claude-code', 'codex', 'pi'] as const;
const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
// Free-form server descriptions, endpoint/route objects, account identities and auth
// descriptors never enter this representation. Reject URLs and common pasted secrets even in labels.
function text(v: unknown, max = 160): string | undefined {
  if (typeof v !== 'string' || !v.trim() || v.length > max
    || /[\u0000-\u001f\u007f]|:\/\/|(?:https?|file|data|urn|mailto):|(?:^|\s)Bearer\s|-----BEGIN|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{8,}|eyJ[\w-]+\.[\w-]+\./i.test(v)) return undefined;
  return v;
}
export function coldStartId(v: unknown): v is string {
  return !!text(v) && /^[a-z\d][a-z\d._:/@+-]*$/i.test(v as string);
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

function providerRow(input: unknown, stored: boolean) {
  const p = record(input);
  if (!coldStartId(p.id) || !['builtin', 'user', 'organization'].includes(String(p.source))
    || typeof p.connected !== 'boolean' || !Array.isArray(p.agents) || !p.models) return [];
  // agents on disk are precisely the enabled host runtimes. A disabled or missing
  // live route must not become a selectable source when reconstructed.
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
  return [{ id: p.id, name: text(p.name) ?? p.id, source: p.source as ProviderView['source'],
    agents: engines, connected: p.connected, suspended: p.suspended === true, hidden: p.hidden === true,
    removed: p.removed === true, models }];
}
function providers(value: unknown, stored = false) {
  const raw = record(value);
  if (!Array.isArray(raw.providers)) return null;
  const rows = raw.providers.flatMap(p => providerRow(p, stored));
  const overrides: Record<string, boolean> = {};
  // Only persist visibility entries corresponding to a model actually being shown.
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
  // The shared picker checks for runtime presence. Give it a local presentation
  // descriptor for enabled agents, without copying any executable endpoint or headers.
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
  const byAgent: Partial<Record<NewSessionAgentKind, NewSessionRuntime | null>> = {};
  for (const agent of agents) {
    const v = record(value)[agent];
    if (v === null) byAgent[agent] = null;
    const r = record(v);
    if (r.agentKind === agent && coldStartId(r.model) && (r.providerId === null || coldStartId(r.providerId))) {
      byAgent[agent] = { agentKind: agent, model: r.model, providerId: r.providerId, effort: validEfforts([r.effort])[0] ?? '' };
    }
  }
  return byAgent;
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
export const coldStartProjections = { providers, capabilities, defaults, directories, route };
export type ColdStartKind = keyof typeof coldStartProjections;
export type ColdStartValues = { [K in ColdStartKind]: NonNullable<ReturnType<typeof coldStartProjections[K]>> };

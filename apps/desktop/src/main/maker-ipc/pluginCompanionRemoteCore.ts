import { COMPANION_LIVE_CHANNEL, COMPANION_LIVE_VERSION, REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import { resolveTeammateStatus, TEAMMATE_STATUS_ORDER, type TeammateStatus } from '@cindy/maker-shared/teammate-status';
import type {
  PluginCompanion, PluginCompanionHistory, PluginCompanionInteraction, PluginCompanionInteractionKind,
  PluginCompanionMessage, PluginCompanionReply,
} from '../../shared/pluginCompanions.js';
import type { BotReadIdentity } from '../../shared/botReadStateStorage.js';
import { companionHomes } from '../companion-cloud/homes.js';
import { interactionRef, PLUGIN_COMPANION_MESSAGE_MAX, PLUGIN_COMPANION_REPLY_MAX, type CompanionView } from './companionLiveLocalCore.js';

export const REMOTE_COMPANION_CACHE_MS = 800;
export const REMOTE_COMPANION_READ_TIMEOUT_MS = 4000;
const MAX_REMOTE_COMPANIONS = 200;
const MAX_TEXT = 200;
const RESOLVE_INTERACTION_CHANNEL = 'maker:resolve-interaction';
const PENDING_INTERACTIONS_CHANNEL = 'maker:get-pending-interactions';

const unavailable = (): never => { throw Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' }); };
const notReady = (): never => { throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' }); };
const companionErrorCode = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : error instanceof Error ? /^\[([A-Z_]+)\]/.exec(error.message)?.[1] ?? '' : '';
};
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max = MAX_TEXT) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : '';
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const STATUSES: ReadonlySet<string> = new Set(TEAMMATE_STATUS_ORDER);
const KINDS: ReadonlySet<string> = new Set<PluginCompanionInteractionKind>(['question', 'permission', 'plan', 'other']);

export interface PluginCompanionRemoteDeps {
  devices(): Promise<ReadonlyArray<{ deviceId: string; name: string; online: boolean; reachable: boolean }> | null>;
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
  write?(deviceId: string, channel: string, args: unknown[], guard: () => void): Promise<unknown>;
}

export interface PluginCompanionRemotePorts {
  remote?: PluginCompanionRemoteDeps;
  readPosition(identity: BotReadIdentity): Promise<number | undefined | null>;
  now?: () => number;
}

interface RemoteHomeView extends CompanionView {
  reachable: boolean;
  live: boolean;
}

export interface RemoteCompanionHome {
  deviceId: string;
  actors: Array<{ id: string; name: string }>;
  view: RemoteHomeView;
  deviceName: string | null;
}

export interface RemoteCompanionRequest {
  requestId: string;
  request: unknown;
  companion: string;
  device: { deviceId: string; name: string };
}

const offlineCompanion = (id: string, name: string, deviceName: string | null): PluginCompanion => ({
  id, name, description: '', home: { isSelf: false, online: false, deviceName }, status: 'offline',
  activity: { phase: 'unknown', workingPhase: null, summary: null, startedAt: null, lastActivityAt: null },
  interactions: [], lastReplyAt: null,
});

function parseRemoteCompanion(value: unknown, deviceName: string | null): PluginCompanion | null {
  const item = record(value);
  const activity = record(item.activity);
  const id = text(item.id, 256);
  const status = typeof item.status === 'string' && STATUSES.has(item.status) ? item.status as TeammateStatus : null;
  if (!id || !status) return null;
  const interactions = (Array.isArray(item.interactions) ? item.interactions : []).flatMap((raw): PluginCompanionInteraction[] => {
    const interaction = record(raw);
    const ref = text(interaction.ref, 64);
    const kind = KINDS.has(String(interaction.kind)) ? interaction.kind as PluginCompanionInteractionKind : 'other';
    return ref ? [{ ref, kind, title: typeof interaction.title === 'string' ? text(interaction.title, 400) : null }] : [];
  }).slice(0, 20);
  return {
    id,
    name: text(item.name),
    description: text(item.description, 400),
    home: { isSelf: false, online: true, deviceName },
    status,
    activity: {
      phase: text(activity.phase, 64) || 'unknown',
      workingPhase: typeof activity.workingPhase === 'string' ? text(activity.workingPhase, 64) : null,
      summary: typeof activity.summary === 'string' ? text(activity.summary, 400) : null,
      startedAt: time(activity.startedAt),
      lastActivityAt: time(activity.lastActivityAt),
    },
    interactions,
    lastReplyAt: time(item.lastReplyAt),
  };
}

const stringMap = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(record(value)).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== ''));

function parseTeammateList(value: unknown, deviceName: string | null): CompanionView {
  const response = record(value);
  const conversations: Record<string, string> = {};
  const companions = (Array.isArray(response.items) ? response.items : []).slice(0, MAX_REMOTE_COMPANIONS).flatMap((raw): PluginCompanion[] => {
    const item = record(raw);
    const ref = record(item.ref);
    const display = record(item.display);
    const id = text(ref.id, 256);
    if (ref.collectionId !== 'teammates' || !id) return [];
    const phase = text(record(display.teammateActivity).phase, 64) || 'idle';
    const generation = record(display.generation);
    const attention = Array.isArray(display.badges) && display.badges.length > 0;
    const link = (Array.isArray(item.links) ? item.links : []).map(record)
      .find(entry => entry.rel === 'conversation' && record(entry.target).kind === 'session');
    const sessionId = text(record(link?.target).sessionId, 256);
    if (sessionId) conversations[id] = sessionId;
    return [{
      id, name: text(display.title), description: text(display.subtitle, 400),
      home: { isSelf: false, online: true, deviceName },
      status: resolveTeammateStatus({ activities: [{ phase }], unread: attention || phase === 'completed' }),
      activity: {
        phase, workingPhase: phase === 'running' && typeof generation.phase === 'string' ? text(generation.phase, 64) : null,
        summary: null, startedAt: time(generation.startedAt), lastActivityAt: time(display.timestamp),
      },
      interactions: [], lastReplyAt: time(display.lastReplyAt) || null,
    }];
  });
  return { companions, sessions: {}, conversations };
}

export const matchingCompanionRequest = (sessionId: string, ref: string, entries: unknown[]) =>
  entries.map(entry => record(entry).request).find(request => {
    const requestId = text(record(request).requestId, 512);
    return !!requestId && interactionRef(sessionId, requestId) === ref;
  });

export function createPluginCompanionRemote(deps: PluginCompanionRemotePorts) {
  const now = deps.now ?? Date.now;

  const remoteActors = (exclude: ReadonlySet<string>) => {
    const view = companionHomes.snapshot();
    const byHome = new Map<string, Array<{ id: string; name: string }>>();
    if (!view.enabled) return byHome;
    for (const actor of view.actors) {
      if (!actor.homeDeviceId || actor.homeDeviceId === view.selfDeviceId || exclude.has(actor.externalId)) continue;
      byHome.set(actor.homeDeviceId, [...(byHome.get(actor.homeDeviceId) ?? []), { id: actor.externalId, name: actor.name }]);
    }
    return byHome;
  };

  const homeCache = new Map<string, { at: number; view: Promise<RemoteHomeView> }>();
  const unreachableHome = (): RemoteHomeView => ({ companions: [], sessions: {}, conversations: {}, reachable: false, live: false });

  const fetchHome = async (deviceId: string, deviceName: string): Promise<RemoteHomeView> => {
    const remote = deps.remote ?? notReady();
    try {
      const value = record(await remote.invoke(deviceId, COMPANION_LIVE_CHANNEL, [{ version: COMPANION_LIVE_VERSION, kind: 'list' }]));
      const companions = (Array.isArray(value.companions) ? value.companions : []).slice(0, MAX_REMOTE_COMPANIONS)
        .flatMap(item => parseRemoteCompanion(item, deviceName) ?? []);
      return { companions, sessions: stringMap(value.sessions), conversations: stringMap(value.conversations), reachable: true, live: true };
    } catch (error) {
      if (companionErrorCode(error) !== 'CHANNEL_NOT_ALLOWED') throw error;
    }
    const list = await remote.invoke(deviceId, REMOTE_RESOURCE_LIST_CHANNEL, [{
      client: { protocolVersion: 1, primitives: ['status', 'session-link'] }, collectionId: 'teammates', limit: MAX_REMOTE_COMPANIONS,
    }]);
    return { ...parseTeammateList(list, deviceName), reachable: true, live: false };
  };

  const readHome = (deviceId: string, deviceName: string, fresh = false): Promise<RemoteHomeView> => {
    const cached = homeCache.get(deviceId);
    if (!fresh && cached && now() - cached.at < REMOTE_COMPANION_CACHE_MS) return cached.view;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const view = Promise.race([
      fetchHome(deviceId, deviceName),
      new Promise<RemoteHomeView>(resolve => { timer = setTimeout(() => resolve(unreachableHome()), REMOTE_COMPANION_READ_TIMEOUT_MS); }),
    ]).catch(unreachableHome).finally(() => clearTimeout(timer));
    homeCache.set(deviceId, { at: now(), view });
    return view;
  };

  const homeDevices = async (guard: () => void) => {
    const devices = deps.remote ? await deps.remote.devices().catch(() => null) : null;
    guard();
    return new Map((devices ?? []).map(device => [device.deviceId, device]));
  };

  const remoteHome = async (companionId: string, guard: () => void) => {
    const [deviceId] = [...remoteActors(new Set())].find(([, actors]) => actors.some(actor => actor.id === companionId)) ?? unavailable();
    const device = (await homeDevices(guard)).get(deviceId);
    return device?.online && device.reachable ? device : unavailable();
  };

  return {
    actor(companionId: string) {
      const view = companionHomes.snapshot();
      return view.actors.find(item => item.externalId === companionId && item.homeDeviceId !== view.selfDeviceId) ?? null;
    },

    async homes(exclude: ReadonlySet<string>, guard: () => void): Promise<RemoteCompanionHome[]> {
      const byHome = remoteActors(exclude);
      const devices = byHome.size ? await homeDevices(guard) : null;
      return Promise.all([...byHome].map(async ([deviceId, actors]) => {
        const device = devices?.get(deviceId);
        const view = device?.online && device.reachable ? await readHome(deviceId, device.name) : unreachableHome();
        return { deviceId, actors, view, deviceName: device?.name ?? null };
      }));
    },

    async companions(homes: RemoteCompanionHome[]): Promise<PluginCompanion[]> {
      const remote = await Promise.all(homes.flatMap(({ deviceId, actors, view, deviceName }) => actors.map(async (actor) => {
        if (!view.reachable) return offlineCompanion(actor.id, actor.name, deviceName);
        const companion = view.companions.find(item => item.id === actor.id);
        if (!companion) return null;
        const readAt = await deps.readPosition({ kind: 'remote-bot', deviceId, botId: actor.id });
        return {
          ...companion, name: companion.name || actor.name,
          ...(readAt !== null && companion.lastReplyAt !== null ? {
            unread: readAt !== undefined && companion.lastReplyAt > readAt,
          } : {}),
        };
      })));
      return remote.filter(companion => companion !== null);
    },

    async reply(companionId: string, guard: () => void): Promise<PluginCompanionReply | null> {
      const device = await remoteHome(companionId, guard);
      try {
        const value = record(await (deps.remote ?? notReady()).invoke(device.deviceId, COMPANION_LIVE_CHANNEL,
          [{ version: COMPANION_LIVE_VERSION, kind: 'reply', companionId }]));
        guard();
        const reply = record(value.reply);
        const createdAt = time(reply.createdAt);
        if (typeof reply.text !== 'string' || createdAt === null) return null;
        const chars = Array.from(reply.text);
        return { text: chars.slice(0, PLUGIN_COMPANION_REPLY_MAX).join(''), createdAt, truncated: reply.truncated === true || chars.length > PLUGIN_COMPANION_REPLY_MAX };
      } catch (error) {
        if (companionErrorCode(error) === 'CHANNEL_NOT_ALLOWED') return null;
        throw companionErrorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
    },

    async history(companionId: string, limit: number, guard: () => void): Promise<PluginCompanionHistory | null> {
      const device = await remoteHome(companionId, guard);
      try {
        const value = record(await (deps.remote ?? notReady()).invoke(device.deviceId, COMPANION_LIVE_CHANNEL,
          [{ version: COMPANION_LIVE_VERSION, kind: 'history', companionId, limit }]));
        guard();
        const history = record(value.history);
        if (!Array.isArray(history.messages)) return null;
        const messages = history.messages.slice(-limit).flatMap((raw): PluginCompanionMessage[] => {
          const item = record(raw);
          const createdAt = time(item.createdAt);
          if ((item.role !== 'user' && item.role !== 'assistant') || typeof item.text !== 'string' || createdAt === null) return [];
          const chars = Array.from(item.text);
          return [{ role: item.role, text: chars.slice(0, PLUGIN_COMPANION_MESSAGE_MAX).join(''), createdAt, truncated: item.truncated === true || chars.length > PLUGIN_COMPANION_MESSAGE_MAX }];
        });
        return { messages, more: history.more === true || history.messages.length > limit };
      } catch (error) {
        if (['CHANNEL_NOT_ALLOWED', 'INVALID_PARAMS'].includes(companionErrorCode(error))) return null;
        throw companionErrorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
    },

    async openTarget(companionId: string, ref: string | undefined, guard: () => void) {
      const device = await remoteHome(companionId, guard);
      const view = await readHome(device.deviceId, device.name, true);
      guard();
      if (!view.reachable) return unavailable();
      if (ref !== undefined) {
        const owner = view.companions.find(item => item.id === companionId);
        const sessionId = view.sessions[ref];
        if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
        return { sessionId, deviceId: device.deviceId };
      }
      return { sessionId: view.conversations[companionId] ?? unavailable(), deviceId: device.deviceId };
    },

    async request(companionId: string, ref: string, guard: () => void): Promise<RemoteCompanionRequest> {
      const device = await remoteHome(companionId, guard);
      const view = await readHome(device.deviceId, device.name, true);
      guard();
      const owner = view.companions.find(item => item.id === companionId);
      const sessionId = view.sessions[ref];
      if (!view.reachable || !sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
      let pending: unknown;
      try {
        pending = await (deps.remote ?? notReady()).invoke(device.deviceId, PENDING_INTERACTIONS_CHANNEL, [sessionId]);
      } catch (error) {
        throw companionErrorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
      guard();
      const request = matchingCompanionRequest(sessionId, ref, Array.isArray(pending) ? pending : []) ?? unavailable();
      return { requestId: text(record(request).requestId, 512), request, companion: owner.name, device };
    },

    async resolve(found: RemoteCompanionRequest, decision: Record<string, unknown>, guard: () => void): Promise<void> {
      const write = deps.remote?.write ?? notReady();
      let result: unknown;
      try {
        result = await write(found.device.deviceId, RESOLVE_INTERACTION_CHANNEL, [found.requestId, decision], guard);
      } catch (error) {
        throw companionErrorCode(error) === 'PERMISSION_DENIED' ? error : Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' });
      }
      guard();
      if (record(result).accepted !== true) unavailable();
      homeCache.delete(found.device.deviceId);
    },
  };
}

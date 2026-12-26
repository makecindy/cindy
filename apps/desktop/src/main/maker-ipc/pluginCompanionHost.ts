import { readCompanionProjects } from '../../../../host/src/plugins/pluginCompanionProjectsCore.js';
import { createCompanionLiveReadCore } from './companionLiveReadCore.js';
import type { PluginCompanionAdapter } from '../cindy-brain/pluginCompanionSlot.js';
import type { BotReadIdentity } from '../../shared/botReadStateStorage.js';
import { isSingleBotAvatarGrapheme } from '../../shared/botAvatarValue.js';
import { listBotRemoteResourceSources, mergeHostReadPositions } from '../localDb/ipc/bots.js';
import { rosterBotActivityCandidates } from '../localDb/ipc/botRemoteResourceProvider.js';
import { companionAvatarThumbnail } from '../agent-island/companionIdentity.js';
import { createCompanionLiveLocalCore } from './companionLiveLocalCore.js';
import {
  companionInteractionDecision, companionInteractionDetail, needsCompanionOwnerConfirmation, type PluginCompanionAllowPrompt,
} from './pluginCompanionInteractionCore.js';
import {
  createPluginCompanionRemote, matchingCompanionRequest, type PluginCompanionRemoteDeps, type RemoteCompanionRequest,
} from './pluginCompanionRemoteCore.js';

export { PLUGIN_COMPANION_HISTORY_MAX } from './companionLiveReadCore.js';
export { companionInteractionKind, PLUGIN_COMPANION_MESSAGE_MAX, PLUGIN_COMPANION_REPLY_MAX } from './companionLiveLocalCore.js';
export {
  companionInteractionDecision, companionInteractionDetail, PLUGIN_COMPANION_CONFIRM_MAX, PLUGIN_COMPANION_PLAN_MAX, type PluginCompanionAllowPrompt,
} from './pluginCompanionInteractionCore.js';
export { REMOTE_COMPANION_CACHE_MS, REMOTE_COMPANION_READ_TIMEOUT_MS, type PluginCompanionRemoteDeps } from './pluginCompanionRemoteCore.js';

const unavailable = (): never => { throw Object.assign(new Error('TARGET_UNAVAILABLE'), { code: 'TARGET_UNAVAILABLE' }); };
const notReady = (): never => { throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' }); };
const invalid = (): never => { throw Object.assign(new Error('INVALID_PARAMS'), { code: 'INVALID_PARAMS' }); };
const busy = (): never => { throw Object.assign(new Error('TASK_BUSY'), { code: 'TASK_BUSY' }); };
const allowInCindy = (): never => { throw Object.assign(new Error('ALLOW_IN_CINDY'), { code: 'ALLOW_IN_CINDY' }); };
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max: number) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : '';

export interface PluginCompanionHostDeps {
  readPosition(identity: BotReadIdentity): Promise<number | undefined | null>;
  pending(sessionId: string): Array<{ request: unknown }>;
  openSession(sessionId: string, deviceId?: string): void;
  flushMessages(): Promise<void>;
  resolve?(requestId: string, decision: Record<string, unknown>): boolean;
  confirmAllow?(prompt: PluginCompanionAllowPrompt): Promise<boolean>;
  remote?: PluginCompanionRemoteDeps;
  now?: () => number;
}

export function createPluginCompanionHost(deps: PluginCompanionHostDeps) {
  const { localSources, localView, localReply, localHistory } = createCompanionLiveLocalCore({
    listSources: () => listBotRemoteResourceSources(),
    candidates: sources => rosterBotActivityCandidates(sources),
    pending: sessionId => deps.pending(sessionId),
    flushMessages: () => deps.flushMessages(),
  });
  const remote = createPluginCompanionRemote({
    ...(deps.remote ? { remote: deps.remote } : {}),
    readPosition: identity => deps.readPosition(identity),
    ...(deps.now ? { now: deps.now } : {}),
  });

  const isLocal = async (companionId: string, guard: () => void) =>
    (await localSources(guard)).some(source => source.id === companionId);

  interface FoundRequest { requestId: string; request: unknown; companion: string; device?: RemoteCompanionRequest['device'] }

  const localRequest = async (companionId: string, ref: string, guard: () => void): Promise<FoundRequest> => {
    const view = await localView(guard);
    const owner = view.companions.find(item => item.id === companionId);
    const sessionId = view.sessions[ref];
    if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
    const request = matchingCompanionRequest(sessionId, ref, deps.pending(sessionId)) ?? unavailable();
    return { requestId: text(record(request).requestId, 512), request, companion: owner.name };
  };

  const findRequest = async (companionId: string, ref: string, guard: () => void): Promise<FoundRequest> =>
    await isLocal(companionId, guard) ? localRequest(companionId, ref, guard) : remote.request(companionId, ref, guard);

  let confirming = false;

  const adapter: PluginCompanionAdapter = {
    async list(guard) {
      const local = await localView(guard);
      const homes = await remote.homes(new Set(local.companions.map(companion => companion.id)), guard);
      guard();
      const localPositions = await Promise.all(local.companions.map(({ id }) => deps.readPosition({ kind: 'bot', id })));
      guard();
      const localReadAt = mergeHostReadPositions(new Map(local.companions.flatMap(({ id }, index) => {
        const readAt = localPositions[index];
        return readAt == null ? [] : [[id, readAt] as const];
      })));
      const localCompanions = local.companions.map((companion, index) => {
        const readAt = localReadAt.get(companion.id);
        return localPositions[index] === null ? companion : {
          ...companion, unread: readAt !== undefined && (companion.lastReplyAt ?? 0) > readAt,
        };
      });
      const remoteCompanions = await remote.companions(homes);
      guard();
      return [...localCompanions, ...remoteCompanions];
    },

    projects(companionId, guard) {
      return readCompanionProjects(guard, () => isLocal(companionId, guard), async () => {
        const [{ botLinkedProjectAccess }, { inspectSidebarHiddenProjectKeys }] = await Promise.all([
          import('./botLinkedProjects.js'),
          import('../sidebarSettingsStoreCore.js'),
        ]);
        guard();
        const access = await botLinkedProjectAccess(companionId);
        guard();
        const options = await access.read();
        const hiddenKeys = inspectSidebarHiddenProjectKeys();
        if (!hiddenKeys) throw Object.assign(new Error('Sidebar settings are unavailable'), { code: 'PRECONDITION_FAILED' });
        return { options, hiddenKeys };
      });
    },
    async avatar(companionId, guard) {
      const local = (await localSources(guard)).find(source => source.id === companionId);
      const actor = local ? null : remote.actor(companionId);
      if (!local && !actor) return unavailable();
      const avatar = (local?.avatar ?? actor?.avatar ?? '').trim();
      const name = local?.name ?? actor?.name ?? '';
      const fallback = isSingleBotAvatarGrapheme(avatar) ? avatar : Array.from(name.trim())[0] ?? '?';
      const jpeg = avatar && !isSingleBotAvatarGrapheme(avatar) ? await companionAvatarThumbnail(avatar, actor?.homeDeviceId ?? null) : undefined;
      guard();
      return { src: jpeg ? `data:image/jpeg;base64,${jpeg}` : null, fallback };
    },

    async reply(companionId, guard) {
      if (await isLocal(companionId, guard)) return localReply(companionId, guard);
      return remote.reply(companionId, guard);
    },

    async open(companionId, ref, guard) {
      if (await isLocal(companionId, guard)) {
        const view = await localView(guard);
        if (ref !== undefined) {
          const sessionId = view.sessions[ref];
          const owner = view.companions.find(item => item.id === companionId);
          if (!sessionId || !owner?.interactions.some(item => item.ref === ref)) return unavailable();
          deps.openSession(sessionId);
          return;
        }
        deps.openSession(view.conversations[companionId] ?? unavailable());
        return;
      }
      const target = await remote.openTarget(companionId, ref, guard);
      deps.openSession(target.sessionId, target.deviceId);
    },

    async history(companionId, limit, guard) {
      if (await isLocal(companionId, guard)) return localHistory(companionId, limit, guard);
      return remote.history(companionId, limit, guard);
    },

    async interaction(companionId, ref, guard) {
      const found = await findRequest(companionId, ref, guard);
      return companionInteractionDetail(found.request, ref);
    },

    async answer(companionId, ref, answer, ctx) {
      const found = await findRequest(companionId, ref, ctx.guard);
      const decision = companionInteractionDecision(found.request, answer);
      if (needsCompanionOwnerConfirmation(answer)) {
        const confirmAllow = deps.confirmAllow ?? notReady();
        const detail = companionInteractionDetail(found.request, ref) as PluginCompanionAllowPrompt['detail'];
        if (!detail.allowHere) return allowInCindy();
        if (confirming) return busy();
        confirming = true;
        const shown = JSON.stringify(found.request);
        let allowed: boolean;
        try {
          allowed = await confirmAllow({ ghostId: ctx.ghostId, companion: found.companion, detail });
        } finally {
          confirming = false;
        }
        ctx.guard();
        if (!allowed) return { answered: false };
        const again = await findRequest(companionId, ref, ctx.guard);
        if (again.requestId !== found.requestId || JSON.stringify(again.request) !== shown) return unavailable();
      }
      if (!found.device) {
        if (!(deps.resolve ?? notReady())(found.requestId, decision)) return unavailable();
        return { answered: true };
      }
      await remote.resolve({ ...found, device: found.device }, decision, ctx.guard);
      return { answered: true };
    },
  };

  return {
    ...adapter,
    serveRemote: createCompanionLiveReadCore({ localView, localReply, localHistory, invalid }),
  };
}

export type PluginCompanionHost = ReturnType<typeof createPluginCompanionHost>;

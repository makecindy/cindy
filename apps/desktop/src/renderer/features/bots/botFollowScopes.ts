import { useMemo, useSyncExternalStore } from 'react';
import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import { isGroupChatSidebarSession } from '@cindy/maker-shared/session-list';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';

import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { createLogger } from '@/lib/logger';

import { isTeammateTaskSession } from '../../../shared/sessionSource';
import { isWorkbenchTaskSource } from '../../../shared/botWorkbench';
import { useRemoteBots, useRemoteCindyIds } from './useRemoteBots';
import { useCompanionCloud } from './companionCloudStore';
import { cloudRemoteBots, withoutShadowedBots } from './companionCloudPresentation';
import { taskCreatorFilterKey } from './cindyDeviceRoster';
import { taskBotKey, type RemoteBot } from './remoteBotRoster';
export { taskBotKey } from './remoteBotRoster';
import { ensureBotProfilesLoaded, hasLoadedBotProfiles, useBotProfiles, type BotProfile } from './botStore';
import { useBotGroupList } from './botGroupStore';
import { useRemoteGroupAssistantSessionKeys } from './remoteGroupAssistantSessions';

const log = createLogger('BotFollowScopes');

export interface BotFollowScope {
  botId: string;
  sessionIds?: readonly string[];
  delegatedSessionIds?: readonly string[];
  attachedSessionIds?: readonly string[];
}

const EMPTY: readonly BotFollowScope[] = [];

let scopes: readonly BotFollowScope[] = EMPTY;
let owner = getDataOwnerGeneration();
let requested = false;
let ready = false;
let loadSeq = 0;
let changeSubscribed = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function load(attempt = 0): void {
  const workbench = window.electronAPI?.localDb?.bots?.workbench;
  const api = workbench?.followScopesV2 ?? workbench?.followScopes;
  if (!api) {
    ready = true;
    emit();
    return;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  const seq = ++loadSeq;
  const loadOwner = getDataOwnerGeneration();
  if (ready) {
    ready = false;
    emit();
  }
  void api()
    .then(async (next) => {
      if (seq !== loadSeq || !isDataOwnerGenerationCurrent(loadOwner)) return;
      const loaded = Array.isArray(next) ? next : EMPTY;
      if (loaded.length > 0 && !hasLoadedBotProfiles()) {
        await ensureBotProfilesLoaded();
      }
      if (seq !== loadSeq || !isDataOwnerGenerationCurrent(loadOwner)) return;
      scopes = loaded;
      ready = true;
      emit();
    })
    .catch((error: unknown) => {
      if (seq !== loadSeq || !isDataOwnerGenerationCurrent(loadOwner)) return;
      ready = false;
      emit();
      log.warn('Bot follow scopes load failed', error);
      const delay = RETRY_DELAYS_MS[attempt];
      if (seq !== loadSeq || delay === undefined) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (seq === loadSeq && isDataOwnerGenerationCurrent(loadOwner)) load(attempt + 1);
      }, delay);
    });
}

function ensureOwner(): void {
  if (isDataOwnerGenerationCurrent(owner)) return;
  owner = getDataOwnerGeneration();
  scopes = EMPTY;
  ready = false;
  requested = false;
  loadSeq++;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!changeSubscribed) {
    const off = window.electronAPI?.maker?.onBotWorkbenchChanged?.(() => load());
    changeSubscribed = off !== undefined;
  }
  ensureOwner();
  if (!requested) {
    requested = true;
    load();
  }
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): readonly BotFollowScope[] {
  if (!isDataOwnerGenerationCurrent(owner)) {
    ensureOwner();
    queueMicrotask(() => {
      if (requested) return;
      requested = true;
      load();
    });
  }
  return scopes;
}

function isLocalPlainSession(session: Session): boolean {
  if (session.remoteHostId || session.deviceLinkDeviceId) return false;
  if (session.source === 'bot' || session.orcaRole === 'worker') return false;
  return isWorkbenchTaskSource(session.source);
}

function isFollowableSession(session: Session): boolean {
  return session.status === 'active' && isLocalPlainSession(session);
}

function isDelegatableSession(session: Session): boolean {
  return (session.status === 'active' || session.status === 'archived') && isLocalPlainSession(session);
}

export function useBotFollowScopes(): readonly BotFollowScope[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function getReadySnapshot(): boolean {
  getSnapshot();
  const workbench = window.electronAPI?.localDb?.bots?.workbench;
  return ready || !(workbench?.followScopesV2 ?? workbench?.followScopes);
}

export function useBotFollowScopesReady(): boolean {
  return useSyncExternalStore(subscribe, getReadySnapshot, getReadySnapshot);
}

export type TaskBotIdentity = Pick<BotProfile, 'id' | 'name' | 'avatar' | 'avatarColor'> & {
  deviceId?: string;
  deviceName?: string;
  taskRelation?: 'created' | 'owned';
  templateId?: string;
  filterKey?: string;
  filterMemberKeys?: readonly string[];
};

export function useTaskCreatorOptions(): TaskBotIdentity[] {
  const profiles = useBotProfiles();
  const remote = useRemoteBots();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  return useMemo(() => {
    const grouped = new Map<string, TaskBotIdentity>();
    for (const source of [...withoutShadowedBots(profiles, cloud).filter(bot => !bot.hiddenAt && bot.status !== 'deleting'), ...cloudRemoteBots(cloud, remote)]) {
      const bot = cindyIds.has(source.id) ? { ...source, templateId: 'cindy' } : source;
      const key = taskCreatorFilterKey(bot, cloud);
      const memberKeys = [taskBotKey(bot), ...(cloud.enabled && cloud.actors.some(actor => actor.externalId === bot.id)
        ? [JSON.stringify(['companion', bot.id])] : [])];
      const existing = grouped.get(key);
      if (existing) {
        existing.filterMemberKeys = [...new Set([...(existing.filterMemberKeys ?? []), ...memberKeys])];
      } else {
        grouped.set(key, { ...bot, filterKey: key, deviceName: key === taskBotKey(bot) && 'deviceName' in bot ? bot.deviceName : undefined,
          filterMemberKeys: memberKeys });
      }
    }
    for (const source of [...profiles, ...remote]) {
      const bot = cindyIds.has(source.id) ? { ...source, templateId: 'cindy' } : source;
      const option = grouped.get(taskCreatorFilterKey(bot, cloud));
      const member = taskBotKey(bot);
      if (option && !option.filterMemberKeys?.includes(member)) option.filterMemberKeys = [...(option.filterMemberKeys ?? []), member];
    }
    return [...grouped.values()].sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
  }, [profiles, remote, cloud, cindyIds]);
}

export function parseQualifiedSessionRef(
  rawId: string,
  defaultDeviceId?: string,
): { deviceId?: string; sessionId: string } {
  const sep = rawId.indexOf('::');
  if (sep > 0 && sep + 2 < rawId.length) {
    return {
      deviceId: rawId.slice(0, sep),
      sessionId: rawId.slice(sep + 2),
    };
  }
  return { deviceId: defaultDeviceId, sessionId: rawId };
}

export function useTaskCreatorIndex(): ReadonlyMap<string, ReadonlySet<string>> {
  const scopes = useBotFollowScopes();
  const profiles = useBotProfiles();
  const remote = useRemoteBots();
  const cloud = useCompanionCloud();
  const cindyIds = useRemoteCindyIds();
  const { groups } = useBotGroupList();
  const remoteGroupSessionKeys = useRemoteGroupAssistantSessionKeys();
  return useMemo(() => {
    const index = new Map<string, Set<string>>();
    const filterKey = (bot: Pick<TaskBotIdentity, 'id' | 'deviceId' | 'templateId'>) =>
      taskCreatorFilterKey(cindyIds.has(bot.id) ? { ...bot, templateId: 'cindy' } : bot, cloud);
    const add = (bot: Pick<TaskBotIdentity, 'id' | 'deviceId' | 'templateId'>, ids: readonly string[] | undefined) => {
      const fKey = filterKey(bot);
      for (const rawId of ids ?? []) {
        const parsed = parseQualifiedSessionRef(rawId, bot.deviceId);
        const key = taskCreatorSessionKey(parsed.sessionId, parsed.deviceId);
        const creators = index.get(key) ?? new Set<string>();
        creators.add(fKey);
        index.set(key, creators);
      }
    };
    const byBotId = new Map<string, Set<string>>();
    for (const bot of [...profiles, ...remote]) {
      const fKey = filterKey(bot);
      index.set(`creator:${taskBotKey(bot)}`, new Set([fKey]));
      index.set(taskCreatorProjectKey(teammateFolderName(bot.id), 'deviceId' in bot ? bot.deviceId : null), new Set([fKey]));
      const idSet = byBotId.get(bot.id) ?? new Set<string>();
      idSet.add(fKey);
      byBotId.set(bot.id, idSet);
    }
    for (const [id, keys] of byBotId) {
      if (keys.size === 1) {
        index.set(`creator-id:${id}`, keys);
      }
    }
    const localById = new Map(profiles.map(bot => [bot.id, bot]));
    for (const scope of scopes) {
      const bot = localById.get(scope.botId) ?? { id: scope.botId };
      add(bot, scope.delegatedSessionIds);
      add(bot, scope.attachedSessionIds);
    }
    for (const bot of remote) {
      add(bot, bot.delegatedSessionIds);
      add(bot, bot.followingSessionIds);
    }
    for (const group of groups) {
      for (const rawId of group.assistantSessionIds ?? []) {
        const parsed = parseQualifiedSessionRef(rawId);
        const key = groupAssistantSessionIndexKey(parsed.sessionId, parsed.deviceId);
        const owners = index.get(key) ?? new Set<string>();
        owners.add(group.id);
        index.set(key, owners);
      }
      const remoteKeys = remoteGroupSessionKeys.get(group.id);
      if (remoteKeys) {
        for (const rawKey of remoteKeys) {
          const sep = rawKey.indexOf(':');
          const deviceId = sep > 0 ? rawKey.slice(0, sep) : null;
          const sessionId = sep >= 0 ? rawKey.slice(sep + 1) : rawKey;
          const key = groupAssistantSessionIndexKey(sessionId, deviceId);
          const owners = index.get(key) ?? new Set<string>();
          owners.add(group.id);
          index.set(key, owners);
        }
      }
    }
    return index;
  }, [scopes, profiles, remote, cloud, cindyIds, groups, remoteGroupSessionKeys]);
}

function taskCreatorSessionKey(id: string, deviceId?: string): string {
  return JSON.stringify([deviceId ?? null, id]);
}

function taskCreatorProjectKey(folder: string, deviceId?: string | null): string {
  return JSON.stringify(['project', deviceId ?? null, folder]);
}

export function groupAssistantSessionIndexKey(id: string, deviceId?: string | null): string {
  return JSON.stringify(['group-assistant', deviceId ?? null, id]);
}

export function withGroupAssistantSessions(
  base: ReadonlyMap<string, ReadonlySet<string>>,
  sessionsByGroup: ReadonlyMap<string, readonly Pick<Session, 'id' | 'deviceLinkDeviceId'>[]>,
): ReadonlyMap<string, ReadonlySet<string>> {
  if (sessionsByGroup.size === 0) return base;
  const next = new Map<string, ReadonlySet<string>>(base);
  for (const [groupId, list] of sessionsByGroup) {
    for (const session of list) {
      const key = groupAssistantSessionIndexKey(session.id, session.deviceLinkDeviceId);
      const existing = next.get(key);
      if (existing) {
        if (!existing.has(groupId)) {
          const merged = new Set(existing);
          merged.add(groupId);
          next.set(key, merged);
        }
      } else {
        next.set(key, new Set([groupId]));
      }
    }
  }
  return next;
}

function isCompanionCollabLead(session: Session): boolean {
  return session.companion?.role === 'collab' && session.orcaRole !== 'worker';
}

export function isPartnerTaskSession(session: Session): boolean {
  return isTaskListSession(session) && (session.source !== 'bot' || isTeammateTaskSession(session));
}

export function resolveSessionCreatorKeys(
  session: Session,
  index: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlySet<string> | undefined {
  const folder = teammateFolderOfProjectPath(sessionProjectDirectory(session));
  const createdByBotId = session.createdBySession?.botId;
  const creatorKeys = (id: string, deviceId?: string) =>
    index.get(`creator:${taskBotKey({ id, deviceId })}`)
    ?? (deviceId ? undefined : index.get(`creator-id:${id}`));
  const createdByCreators = createdByBotId
    ? creatorKeys(createdByBotId, session.createdBySession?.deviceId ?? session.deviceLinkDeviceId)
    : undefined;
  if ((isTeammateTaskSession(session) || isCompanionCollabLead(session)) && session.companion) {
    return creatorKeys(session.companion.id, session.deviceLinkDeviceId);
  }
  if (folder !== null) {
    return index.get(taskCreatorProjectKey(folder, session.deviceLinkDeviceId));
  }
  const directCreators = index.get(taskCreatorSessionKey(session.id, session.deviceLinkDeviceId));
  if (directCreators && createdByCreators) {
    return new Set([...directCreators, ...createdByCreators]);
  }
  return directCreators ?? createdByCreators;
}

function hasPartnerOwnership(
  session: Session,
  index: ReadonlyMap<string, ReadonlySet<string>>,
  includeDefaultWorkspace: boolean,
): boolean {
  if (isTeammateTaskSession(session) || isCompanionCollabLead(session)) return true;
  if (session.createdBySession?.botId) return true;
  const folder = teammateFolderOfProjectPath(sessionProjectDirectory(session));
  if (folder !== null && (includeDefaultWorkspace || folder !== 'cindy-default')
    && index.has(taskCreatorProjectKey(folder, session.deviceLinkDeviceId))) return true;
  const direct = index.get(taskCreatorSessionKey(session.id, session.deviceLinkDeviceId));
  return Boolean(direct && direct.size > 0);
}

export function isSessionOwnedByExplicitPartner(
  session: Session,
  index: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  return hasPartnerOwnership(session, index, false);
}

export function isSessionOwnedByAnyPartner(
  session: Session,
  index: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (hasPartnerOwnership(session, index, true)) return true;
  if (session.createdBySession?.groupId) return true;
  const groupAssistant = index.get(groupAssistantSessionIndexKey(session.id, session.deviceLinkDeviceId));
  return Boolean(groupAssistant && groupAssistant.size > 0);
}

export function isGroupChatTaskSession(
  session: Session,
  index: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (isGroupChatSidebarSession(session)) return true;
  const groupAssistant = index.get(groupAssistantSessionIndexKey(session.id, session.deviceLinkDeviceId));
  return Boolean(groupAssistant && groupAssistant.size > 0);
}

export function matchesTaskCreators(
  session: Session,
  selected: 'all' | 'none' | readonly string[],
  index: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (selected === 'all') return true;
  if (selected === 'none') {
    return !isSessionOwnedByAnyPartner(session, index);
  }
  const creators = resolveSessionCreatorKeys(session, index);
  return selected.some(key => creators?.has(key));
}

function useScopedBots(
  session: Session,
  eligible: (session: Session) => boolean,
  ids: (scope: BotFollowScope) => readonly string[] | undefined,
  activeProfilesOnly = true,
): BotProfile[] {
  const followScopes = useBotFollowScopes();
  const profiles = useBotProfiles();
  const followable = eligible(session);
  const sessionId = session.id;
  return useMemo(() => {
    if (!followable || followScopes.length === 0) return [];
    const matching = new Set(
      followScopes
        .filter((scope) => { const list = ids(scope); return Array.isArray(list) && list.includes(sessionId); })
        .map((scope) => scope.botId),
    );
    if (matching.size === 0) return [];
    return profiles
      .filter((bot) => matching.has(bot.id) && !bot.hiddenAt && bot.status !== 'deleting'
        && (!activeProfilesOnly || (bot.enabled && (bot.status === undefined || bot.status === 'active'))))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [followable, followScopes, ids, profiles, sessionId, activeProfilesOnly]);
}

const responsibleIds = (scope: BotFollowScope) => scope.sessionIds;
const delegatedIds = (scope: BotFollowScope) => scope.delegatedSessionIds;
const attachedIds = (scope: BotFollowScope) => scope.attachedSessionIds;

export function useSessionFollowers(session: Session): TaskBotIdentity[] {
  const local = useScopedBots(session, isFollowableSession, responsibleIds);
  const localAttached = useScopedBots(session, isDelegatableSession, attachedIds, false);
  const localCreators = useScopedBots(session, isDelegatableSession, delegatedIds, false);
  const remote = useRemoteBots();
  const profiles = useBotProfiles();
  return useMemo(() => {
    const order = (a: TaskBotIdentity, b: TaskBotIdentity) =>
      Number(b.taskRelation === 'created') - Number(a.taskRelation === 'created') || a.name.localeCompare(b.name);
    if (isTeammateTaskSession(session) && session.companion && session.orcaRole !== 'worker'
      && (session.status === 'active' || session.status === 'archived')) {
      const owner = session.deviceLinkDeviceId
        ? remote.find(bot => bot.deviceId === session.deviceLinkDeviceId && bot.id === session.companion!.id)
        : profiles.find(bot => bot.id === session.companion!.id && !bot.hiddenAt && bot.status !== 'deleting');
      return owner ? [{ ...owner, taskRelation: 'owned' as const }] : [];
    }
    if (isCompanionCollabLead(session) && session.companion
      && (session.status === 'active' || session.status === 'archived')) {
      const owner = session.deviceLinkDeviceId
        ? remote.find(bot => bot.deviceId === session.deviceLinkDeviceId && bot.id === session.companion!.id)
        : profiles.find(bot => bot.id === session.companion!.id && !bot.hiddenAt && bot.status !== 'deleting');
      return owner ? [{ ...owner, taskRelation: 'created' as const }] : [];
    }
    const findBotById = (id: string, deviceId?: string): TaskBotIdentity | undefined => {
      if (deviceId) {
        return remote.find(bot => bot.deviceId === deviceId && bot.id === id);
      }
      return profiles.find(bot => bot.id === id && !bot.hiddenAt && bot.status !== 'deleting');
    };
    const findBotByFolder = (folder: string, deviceId?: string): TaskBotIdentity | undefined => {
      if (deviceId) {
        return remote.find(bot => bot.deviceId === deviceId && teammateFolderName(bot.id) === folder);
      }
      return profiles.find(bot => teammateFolderName(bot.id) === folder && !bot.hiddenAt && bot.status !== 'deleting');
    };
    const fallbackOriginBot = (): TaskBotIdentity | undefined => {
      if (session.status !== 'active' && session.status !== 'archived') return undefined;
      if (session.orcaRole === 'worker') return undefined;
      const createdByBotId = session.createdBySession?.botId;
      if (createdByBotId) {
        return findBotById(createdByBotId, session.createdBySession?.deviceId ?? session.deviceLinkDeviceId);
      }
      const folder = teammateFolderOfProjectPath(sessionProjectDirectory(session));
      if (folder !== null) {
        return findBotByFolder(folder, session.deviceLinkDeviceId);
      }
      return undefined;
    };
    if (!session.deviceLinkDeviceId) {
      const identities = new Map<string, TaskBotIdentity>(local.map(bot => [bot.id, bot]));
      for (const bot of localAttached) identities.set(bot.id, { ...bot, taskRelation: 'owned' });
      for (const bot of localCreators) identities.set(bot.id, { ...bot, taskRelation: 'created' });
      if (![...identities.values()].some(bot => bot.taskRelation === 'created' || bot.taskRelation === 'owned')) {
        const origin = fallbackOriginBot();
        if (origin) identities.set(origin.id, { ...origin, taskRelation: 'created' });
      }
      return [...identities.values()].sort(order);
    }
    if ((session.status !== 'active' && session.status !== 'archived') || session.source === 'bot' || session.orcaRole === 'worker'
      || !isWorkbenchTaskSource(session.source)) return [];
    const matchedRemote = remote.filter((bot: RemoteBot) => bot.deviceId === session.deviceLinkDeviceId
      && ((session.status === 'active' && bot.followingSessionIds?.includes(session.id)) || bot.delegatedSessionIds?.includes(session.id)))
      .map((bot): TaskBotIdentity => ({ ...bot, taskRelation: bot.delegatedSessionIds?.includes(session.id) ? 'created' : undefined }));
    if (!matchedRemote.some(bot => bot.taskRelation === 'created' || bot.taskRelation === 'owned')) {
      const origin = fallbackOriginBot();
      if (origin) {
        const existingIndex = matchedRemote.findIndex(bot => bot.id === origin.id && bot.deviceId === origin.deviceId);
        if (existingIndex >= 0) matchedRemote[existingIndex] = { ...matchedRemote[existingIndex]!, taskRelation: 'created' };
        else matchedRemote.push({ ...origin, taskRelation: 'created' });
      }
    }
    return matchedRemote.sort(order);
  }, [local, localAttached, localCreators, remote, profiles, session.companion, session.createdBySession, session.projectDir, session.workingDir, session.deviceLinkDeviceId, session.status, session.source, session.orcaRole, session.id]);
}

export function useSessionDelegatingBot(session: Session): BotProfile | null {
  return useScopedBots(session, isDelegatableSession, delegatedIds)[0] ?? null;
}

export function useSessionAttachedBot(session: Session): BotProfile | null {
  return useScopedBots(session, isDelegatableSession, attachedIds, false)[0] ?? null;
}

export const __testing = {
  reset(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    scopes = EMPTY;
    owner = getDataOwnerGeneration();
    requested = false;
    loadSeq = 0;
    changeSubscribed = false;
    listeners.clear();
  },
};

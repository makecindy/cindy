import type { BotProfile } from './botStore';
import { groupIdFromBotGroupSidebarSessionId } from './botGroupSidebarSession';
import type { RemoteBot } from './remoteBotRoster';

export function canonicalBotSession<T extends { role?: unknown }>(bot: { sessions: readonly T[] }): T | undefined {
  const matches = bot.sessions.filter((session) => session.role === 'canonical');
  return matches.length === 1 ? matches[0] : undefined;
}

export function findBotProfileForSession(
  profiles: readonly BotProfile[],
  sessionId: string,
): BotProfile | undefined {
  return profiles.find((profile) =>
    profile.sessions.some((session) => session.id === sessionId),
  );
}

export interface BotSessionEntryTarget {
  route: string;
  consumesAlert: boolean;
  gateConsumesAlert?: boolean;
  dmThread?: boolean;
}

export function botRouteForOwnedSession(
  profiles: readonly BotProfile[],
  sessionId: string,
): BotSessionEntryTarget | null {
  const groupId = groupIdFromBotGroupSidebarSessionId(sessionId);
  if (groupId) return { route: `/bots/groups/${encodeURIComponent(groupId)}`, consumesAlert: false };
  const bot = findBotProfileForSession(profiles, sessionId);
  if (!bot) return null;
  const botRoute = `/bots/${encodeURIComponent(bot.id)}`;
  const canonicalSessionId = canonicalBotSession(bot)?.id;
  const topic = bot.sessions.find(session => session.id === sessionId && session.role === 'thread'
    && session.status === 'active' && !session.threadLinkArchived);
  if (canonicalSessionId && topic?.threadRoot?.rootClientId && topic.threadRoot.rootSessionId === canonicalSessionId) {
    const query = new URLSearchParams({ thread: sessionId });
    return { route: `${botRoute}/session/${encodeURIComponent(canonicalSessionId)}?${query}`, consumesAlert: false, dmThread: true };
  }
  if (canonicalSessionId === sessionId) return { route: `${botRoute}/session/${encodeURIComponent(sessionId)}`, consumesAlert: false };
  return { route: `/cc-agent/${encodeURIComponent(sessionId)}`, consumesAlert: false };
}

type RemoteBotSessionCandidate = Pick<RemoteBot, 'id' | 'deviceId' | 'sessionId'>
  & Partial<Pick<RemoteBot, 'online' | 'connectionKnown' | 'lastReplyAt' | 'activityAt'>>;

function isBetterSessionCandidate(
  candidate: RemoteBotSessionCandidate,
  existing: RemoteBotSessionCandidate,
): boolean {
  const candidateOnline = candidate.online === true;
  const existingOnline = existing.online === true;
  if (candidateOnline !== existingOnline) return candidateOnline;
  const candidateKnown = candidate.connectionKnown !== false;
  const existingKnown = existing.connectionKnown !== false;
  if (candidateKnown !== existingKnown) return candidateKnown;
  const candidateFresh = Math.max(candidate.lastReplyAt ?? 0, candidate.activityAt ?? 0);
  const existingFresh = Math.max(existing.lastReplyAt ?? 0, existing.activityAt ?? 0);
  return candidateFresh > existingFresh;
}

export function pickRemoteBotForSession<T extends RemoteBotSessionCandidate>(
  remoteBots: readonly T[],
  sessionId: string,
  preferredDeviceId?: string | null,
): T | undefined {
  let best: T | undefined;
  for (const candidate of remoteBots) {
    if (candidate.sessionId !== sessionId) continue;
    if (preferredDeviceId && candidate.deviceId === preferredDeviceId) return candidate;
    if (!best || isBetterSessionCandidate(candidate, best)) best = candidate;
  }
  return best;
}

export const CANONICAL_COMPANION_ROUTE_PARAM = 'companionChat';

export function remoteBotRouteForSession(
  remoteBots: readonly RemoteBotSessionCandidate[],
  sessionId: string,
  canonicalEntry = false,
): BotSessionEntryTarget | null {
  const bot = pickRemoteBotForSession(remoteBots, sessionId);
  if (!bot) return null;
  const query = canonicalEntry ? `?${CANONICAL_COMPANION_ROUTE_PARAM}=1` : '';
  return {
    route: `/bots/remote/${encodeURIComponent(bot.deviceId)}/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(sessionId)}${query}`,
    consumesAlert: false,
  };
}

type LoadedBotProfilesReader = () => readonly BotProfile[] | null;
let loadedBotProfilesReader: LoadedBotProfilesReader | null = null;

export function registerLoadedBotProfilesReader(reader: LoadedBotProfilesReader | null): void {
  loadedBotProfilesReader = reader;
}

export function readLoadedBotProfiles(): readonly BotProfile[] | null {
  return loadedBotProfilesReader?.() ?? null;
}

export interface BotSessionEntryRouteDeps {
  readProfiles: () => readonly BotProfile[];
  loadProfiles: (refresh: boolean) => Promise<readonly BotProfile[]>;
}

export async function resolveBotRouteForSessionEntry(
  sessionId: string,
  deps: BotSessionEntryRouteDeps,
): Promise<BotSessionEntryTarget | null> {
  const current = deps.readProfiles();
  if (findBotProfileForSession(current, sessionId)) return botRouteForOwnedSession(current, sessionId);
  const profiles = await deps.loadProfiles(true).catch(() => []);
  return botRouteForOwnedSession(profiles, sessionId);
}

export async function resolveLocalDmThreadRoute(sessionId: string, active: () => boolean): Promise<string | null> {
  const { getBotProfiles, ensureBotProfilesLoaded } = await import('./botStore');
  if (!active()) return null;
  const entry = await resolveBotRouteForSessionEntry(sessionId, {
    readProfiles: getBotProfiles, loadProfiles: ensureBotProfilesLoaded,
  });
  return active() && entry?.dmThread ? entry.route : null;
}

export interface SessionEntryNavigatorDeps {
  isRemoteDevice?: (deviceId: string) => Promise<boolean>;
  readKnownBotRoute: (sessionId: string) => BotSessionEntryTarget | null;
  resolveBotRoute: (sessionId: string) => Promise<BotSessionEntryTarget | null>;
  openBotRoute: (route: string, islandEntryId?: string, messageClientId?: string, sessionId?: string) => void;
  captureOwner?: () => () => boolean;
  consumeAlert: (sessionId: string, islandEntryId: string) => void;
  openOrdinary: (sessionId: string, messageClientId: string | undefined, isLatest: () => boolean, deviceId?: string) => void;
  locateOrdinarySession?: (sessionId: string, deviceId?: string) => void;
}

export interface SessionEntryNavigator {
  (sessionId: string, messageClientId?: string, islandEntryId?: string, deviceId?: string): void;
  locationCommitted: (path: string) => void;
}

function decodeRouteSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function locateSessionIdForCommittedRoute(
  route: string,
  sessionId: string,
  expectedDeviceId?: string,
): string | null {
  if (route === `/cc-agent/${encodeURIComponent(sessionId)}`) return sessionId;
  let url: URL;
  try {
    url = new URL(route, 'https://cindy.invalid');
  } catch {
    return null;
  }
  const match = /^\/cc-agent\/(?:orca\/)?([^/]+)\/?$/.exec(url.pathname);
  if (!match?.[1]) return null;
  const ownerId = decodeRouteSegment(match[1]);
  if (!ownerId) return null;
  const rawDevice = url.searchParams.get('device');
  if ((rawDevice ?? undefined) !== expectedDeviceId) return null;
  const rawWorkerId = url.searchParams.get('worker');
  if (rawWorkerId === null) return ownerId === sessionId ? ownerId : null;
  return rawWorkerId === sessionId ? ownerId : null;
}

export function createSessionEntryNavigator(
  deps: SessionEntryNavigatorDeps,
): SessionEntryNavigator {
  let sequence = 0;
  let committedPath: string | null = null;
  let committedSinceOpen = new Set<string>();
  let pending: { entry: number; sessionId: string; islandEntryId: string; route: string } | null = null;
  let pendingOrdinaryLocate: { entry: number; sessionId: string; isLatest: () => boolean } | null = null;
  const openBotTarget = (entry: number, sessionId: string, target: BotSessionEntryTarget, disposalId: string | undefined, messageClientId?: string) => {
    if (target.consumesAlert && disposalId) {
      if (committedPath === target.route) {
        deps.consumeAlert(sessionId, disposalId);
      } else {
        pending = { entry, sessionId, islandEntryId: disposalId, route: target.route };
      }
    }
    try {
      deps.openBotRoute(target.route, target.gateConsumesAlert ? disposalId : undefined, messageClientId, sessionId);
    } catch (error) {
      if (pending?.entry === entry) pending = null;
      throw error;
    }
  };
  const locateOrdinary = (sessionId: string, deviceId?: string) => {
    if (deviceId === undefined) deps.locateOrdinarySession?.(sessionId);
    else deps.locateOrdinarySession?.(sessionId, deviceId);
  };
  const openOrdinaryLocated = (sessionId: string, messageClientId: string | undefined, isLatest: () => boolean, deviceId?: string) => {
    locateOrdinary(sessionId, deviceId);
    if (deviceId === undefined) deps.openOrdinary(sessionId, messageClientId, isLatest);
    else deps.openOrdinary(sessionId, messageClientId, isLatest, deviceId);
  };
  const open = (sessionId: string, messageClientId?: string, islandEntryId?: string, deviceId?: string) => {
    const entry = ++sequence;
    pending = null;
    pendingOrdinaryLocate = null;
    committedSinceOpen = new Set();
    const ownerCurrent = deps.captureOwner?.() ?? (() => true);
    const isLatest = () => sequence === entry && ownerCurrent();
    if (deviceId === 'local') {
      openOrdinaryLocated(sessionId, messageClientId, isLatest, deviceId);
      return;
    }
    if (deviceId && deps.isRemoteDevice) {
      void deps.isRemoteDevice(deviceId).then((remote) => {
        if (!isLatest() || committedSinceOpen.size > 0) return;
        if (remote) openOrdinaryLocated(sessionId, messageClientId, isLatest, deviceId);
        else openLocal();
      }).catch(() => undefined);
      return;
    }
    openLocal();
    function openLocal() {
      const known = deps.readKnownBotRoute(sessionId);
      if (known && !known.route.startsWith('/cc-agent/')) {
        openBotTarget(entry, sessionId, known, islandEntryId, messageClientId);
        return;
      }
      let movedToBotPage = false;
      const ordinaryIsLatest = () => isLatest() && !movedToBotPage && committedSinceOpen.size === 0;
      const locateSettledOrdinary = () => {
        if (!isLatest() || movedToBotPage) return;
        let targetSessionId: string | null = null;
        for (const path of committedSinceOpen) {
          const resolved = locateSessionIdForCommittedRoute(path, sessionId);
          if (!resolved || (targetSessionId !== null && targetSessionId !== resolved)) return;
          targetSessionId = resolved;
        }
        if (targetSessionId === null && committedPath !== null) {
          targetSessionId = locateSessionIdForCommittedRoute(committedPath, sessionId);
        }
        if (targetSessionId !== null) {
          locateOrdinary(targetSessionId);
          return;
        }
        pendingOrdinaryLocate = { entry, sessionId, isLatest };
      };
      if (known) {
        deps.openOrdinary(sessionId, messageClientId, ordinaryIsLatest);
        locateSettledOrdinary();
        return;
      }
      deps.openOrdinary(sessionId, messageClientId, ordinaryIsLatest);
      void deps.resolveBotRoute(sessionId).then((target) => {
        if (!isLatest()) return;
        if (!target || target.route.startsWith('/cc-agent/')) {
          locateSettledOrdinary();
          return;
        }
        for (const path of committedSinceOpen) {
          if (path !== `/cc-agent/${encodeURIComponent(sessionId)}` && path !== target.route) return;
        }
        movedToBotPage = true;
        openBotTarget(entry, sessionId, target, islandEntryId, messageClientId);
      }).catch(() => {
        locateSettledOrdinary();
      });
    }
  };
  return Object.assign(open, {
    locationCommitted: (path: string) => {
      committedPath = path;
      committedSinceOpen.add(path);
      const waiting = pending;
      if (waiting) {
        pending = null;
        if (waiting.entry === sequence && waiting.route === path) {
          deps.consumeAlert(waiting.sessionId, waiting.islandEntryId);
        }
      }
      const waitingLocate = pendingOrdinaryLocate;
      if (waitingLocate) {
        pendingOrdinaryLocate = null;
        if (waitingLocate.entry === sequence && waitingLocate.isLatest()) {
          const owner = locateSessionIdForCommittedRoute(path, waitingLocate.sessionId);
          if (owner !== null) locateOrdinary(owner);
        }
      }
    },
  });
}

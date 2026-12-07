import type { BotProfile } from './botStore';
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
}

export function botRouteForOwnedSession(
  profiles: readonly BotProfile[],
  sessionId: string,
): BotSessionEntryTarget | null {
  const bot = findBotProfileForSession(profiles, sessionId);
  if (!bot) return null;
  const botRoute = `/bots/${encodeURIComponent(bot.id)}`;
  const canonicalSessionId = canonicalBotSession(bot)?.id;
  if (canonicalSessionId === sessionId) return { route: `${botRoute}/session/${encodeURIComponent(sessionId)}`, consumesAlert: false };
  return { route: `/cc-agent/${encodeURIComponent(sessionId)}`, consumesAlert: false };
}

export function remoteBotRouteForSession(
  remoteBots: readonly Pick<RemoteBot, 'id' | 'deviceId' | 'sessionId'>[],
  sessionId: string,
): BotSessionEntryTarget | null {
  const bot = remoteBots.find((candidate) => candidate.sessionId === sessionId);
  if (!bot) return null;
  return {
    route: `/bots/remote/${encodeURIComponent(bot.deviceId)}/${encodeURIComponent(bot.id)}/session/${encodeURIComponent(sessionId)}`,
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

export interface SessionEntryNavigatorDeps {
  isRemoteDevice?: (deviceId: string) => Promise<boolean>;
  readKnownBotRoute: (sessionId: string) => BotSessionEntryTarget | null;
  resolveBotRoute: (sessionId: string) => Promise<BotSessionEntryTarget | null>;
  openBotRoute: (route: string, islandEntryId?: string, messageClientId?: string, sessionId?: string) => void;
  captureOwner?: () => () => boolean;
  consumeAlert: (sessionId: string, islandEntryId: string) => void;
  openOrdinary: (sessionId: string, messageClientId: string | undefined, isLatest: () => boolean, deviceId?: string) => void;
}

export interface SessionEntryNavigator {
  (sessionId: string, messageClientId?: string, islandEntryId?: string, deviceId?: string): void;
  locationCommitted: (path: string) => void;
}

export function createSessionEntryNavigator(
  deps: SessionEntryNavigatorDeps,
): SessionEntryNavigator {
  let sequence = 0;
  let committedPath: string | null = null;
  let committedSinceOpen = new Set<string>();
  let pending: { entry: number; sessionId: string; islandEntryId: string; route: string } | null = null;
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
  const open = (sessionId: string, messageClientId?: string, islandEntryId?: string, deviceId?: string) => {
    const entry = ++sequence;
    pending = null;
    committedSinceOpen = new Set();
    const ownerCurrent = deps.captureOwner?.() ?? (() => true);
    const isLatest = () => sequence === entry && ownerCurrent();
    if (deviceId === 'local') {
      deps.openOrdinary(sessionId, messageClientId, isLatest, deviceId);
      return;
    }
    if (deviceId && deps.isRemoteDevice) {
      void deps.isRemoteDevice(deviceId).then((remote) => {
        if (!isLatest() || committedSinceOpen.size > 0) return;
        if (remote) deps.openOrdinary(sessionId, messageClientId, isLatest, deviceId);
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
      deps.openOrdinary(sessionId, messageClientId, () => isLatest() && !movedToBotPage && committedSinceOpen.size === 0);
      if (known) return;
      const ordinaryRoute = `/cc-agent/${encodeURIComponent(sessionId)}`;
      void deps.resolveBotRoute(sessionId).then((target) => {
        if (!isLatest() || !target || target.route.startsWith('/cc-agent/')) return;
        for (const path of committedSinceOpen) {
          if (path !== ordinaryRoute && path !== target.route) return;
        }
        movedToBotPage = true;
        openBotTarget(entry, sessionId, target, islandEntryId, messageClientId);
      }).catch(() => undefined);
    }
  };
  return Object.assign(open, {
    locationCommitted: (path: string) => {
      committedPath = path;
      committedSinceOpen.add(path);
      const waiting = pending;
      if (!waiting) return;
      pending = null;
      if (waiting.entry === sequence && waiting.route === path) {
        deps.consumeAlert(waiting.sessionId, waiting.islandEntryId);
      }
    },
  });
}

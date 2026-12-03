/** Which computer runs each companion (cloud-companions.md §3), fed by chatServer register(). */
import {
  EMPTY_COMPANION_CLOUD_SNAPSHOT,
  type CompanionCloudActor,
  type CompanionCloudSnapshot,
} from '../../shared/companionCloud.js';
import { chatRejection, errorCode, type CompanionApi, type CompanionLog } from './types.js';

export type CompanionHomeListener = (snapshot: CompanionCloudSnapshot) => void;

export function createCompanionHomeRegistry() {
  let live = EMPTY_COMPANION_CLOUD_SNAPSHOT;
  let rosterConfirmed: readonly string[] = [];
  let publishedRosterConfirmed: readonly string[] = [];
  // Shadowed ids persisted per owner: demotion holds even before the first successful
  // /me + /actors, while the server is unreachable, or when the feature is off.
  let persisted: readonly string[] = [];
  let snapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT;
  const listeners = new Set<CompanionHomeListener>();
  // Owner scoping: reads after an account / data-owner switch never see the previous owner's
  // homes; the new owner's persisted shadows apply at once, before its Chat Server instance runs.
  let ownerBinding: { owner: () => string; loadPersisted: () => readonly string[] } | null = null;
  let boundOwner: string | null = null;
  const sync = () => {
    if (!ownerBinding) return;
    const owner = ownerBinding.owner();
    if (owner === boundOwner) return;
    boundOwner = owner;
    live = EMPTY_COMPANION_CLOUD_SNAPSHOT;
    rosterConfirmed = [];
    try { persisted = [...new Set(ownerBinding.loadPersisted())].sort(); } catch { persisted = []; }
    emit();
  };
  const current = () => { sync(); return snapshot; };
  const actorOf = (botId: string) => current().actors.find(actor => actor.externalId === botId);
  const emit = () => {
    const demotedBotIds = [...new Set([...live.demotedBotIds, ...persisted])].sort();
    const next = { ...live, actors: live.actors.map(actor => ({ ...actor })), demotedBotIds };
    if (rosterConfirmed.length === publishedRosterConfirmed.length
      && rosterConfirmed.every((id, index) => id === publishedRosterConfirmed[index])
      && JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    publishedRosterConfirmed = rosterConfirmed;
    for (const listener of listeners) {
      try { listener(snapshot); } catch { /* one listener never blocks the others */ }
    }
  };
  const registry = {
    /** Live state plus persisted shadows (demotedBotIds is their union). */
    snapshot: current,
    update(next: CompanionCloudSnapshot, confirmedActorIds: readonly string[] = []) {
      sync();
      live = next;
      rosterConfirmed = confirmedActorIds;
      emit();
    },
    rosterAbsenceCandidates(view = current()): Map<string, string> {
      return view === snapshot ? rosterAbsenceCandidates(view, publishedRosterConfirmed) : new Map();
    },
    /** Replace the persisted shadow set (loaded at owner start, rewritten when demotion changes). */
    setPersistedShadows(ids: readonly string[]) { sync(); persisted = [...new Set(ids)].sort(); emit(); },
    persistedShadows: () => { sync(); return persisted; },
    reset() { live = EMPTY_COMPANION_CLOUD_SNAPSHOT; rosterConfirmed = []; persisted = []; emit(); },
    /** Scope the registry to the active data owner (process-wide instance). */
    bindOwner(owner: () => string, loadPersisted: () => readonly string[]) {
      ownerBinding = { owner, loadPersisted };
      boundOwner = owner();
    },
    isEnabled: () => current().enabled,
    /** Home device of a registered companion; undefined when this account has no actor for it. */
    homeOf: (botId: string): string | null | undefined => actorOf(botId)?.homeDeviceId,
    /** True when the feature is off, the companion has no home yet, or this computer is its home. */
    isHomeHere(botId: string): boolean {
      const view = current();
      if (!view.enabled) return true;
      const home = actorOf(botId)?.homeDeviceId;
      return !home || home === view.selfDeviceId;
    },
    actorIdFor: (botId: string): string | null => actorOf(botId)?.id ?? null,
    /** The local copy of a companion that runs elsewhere (or in another install): hidden, never runs here. */
    isShadowed: (botId: string): boolean => current().demotedBotIds.includes(botId),
    onChange(listener: CompanionHomeListener): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return registry;
}

export type CompanionHomeRegistry = ReturnType<typeof createCompanionHomeRegistry>;

/** Process-wide registry; chatServer resets it when its account/endpoint instance ends. */
export const companionHomes = createCompanionHomeRegistry();

/** Actors this installation can evaluate for roster absence after reconciliation. */
function rosterAbsenceCandidates(view: CompanionCloudSnapshot, confirmedActorIds: readonly string[]): Map<string, string> {
  const candidates = new Map<string, string>();
  if (!view.enabled || !view.selfDeviceId || !confirmedActorIds.length) return candidates;
  const shadowed = new Set(view.demotedBotIds);
  const confirmed = new Set(confirmedActorIds);
  for (const actor of view.actors) {
    if (confirmed.has(actor.id) && actor.homeDeviceId === view.selfDeviceId && !shadowed.has(actor.externalId)
      && !actor.profileFailure && !actor.needsModelSetup) candidates.set(actor.id, actor.externalId);
  }
  return candidates;
}

/** True while this computer's copy of the companion is demoted (its home is elsewhere). */
export function isCompanionShadowed(botId: string): boolean {
  return companionHomes.isShadowed(botId);
}

/**
 * Copies already barred from running here do not occupy the local Cindy singleton. Absence
 * from the cloud alone proves nothing: a new local companion may not have registered yet.
 * A shadowed copy homed here (including a pending/failed take-over or another installation)
 * still reserves its identity. Keep this read-only; histories and profiles stay untouched.
 */
export function inactiveCompanionCopyIds(view: CompanionCloudSnapshot): string[] {
  if (!view.enabled || !view.selfDeviceId) return [];
  return view.demotedBotIds.filter(id => {
    const actor = view.actors.find(candidate => candidate.externalId === id);
    return !actor || (!!actor.homeDeviceId && actor.homeDeviceId !== view.selfDeviceId);
  });
}

interface HomeActor { id: string; kind: string; externalId: string; homeDeviceId?: string | null; disabled?: boolean }

/**
 * First registration only: claim companions whose home is still empty for this
 * computer (compare-and-set against null). A conflict means another computer won;
 * adopt its answer. Mutates `actors` with the resulting homes.
 */
export async function registerCompanionHomes(input: {
  api: CompanionApi;
  selfDeviceId: string;
  actors: HomeActor[];
  botIds: string[];
  isDemoted: (botId: string) => boolean;
  log?: CompanionLog;
}): Promise<void> {
  for (const botId of input.botIds) {
    const actor = input.actors.find(a => a.kind === 'bot' && a.externalId === botId);
    if (!actor || actor.disabled || actor.homeDeviceId != null || input.isDemoted(botId)) continue;
    try {
      const result = await input.api<{ homeDeviceId?: string | null }>(`/actors/${actor.id}`, 'PATCH',
        { homeDeviceId: input.selfDeviceId, expectedHomeDeviceId: null });
      actor.homeDeviceId = result?.homeDeviceId ?? input.selfDeviceId;
    } catch (error) {
      const conflict = chatRejection(error, 409, 'HOME_DEVICE_CONFLICT');
      if (conflict) actor.homeDeviceId = typeof conflict.homeDeviceId === 'string' ? conflict.homeDeviceId : null;
      else input.log?.warn('Companion home registration will retry', { actorId: actor.id, code: errorCode(error) });
    }
  }
}

export function companionSnapshot(input: {
  enabled: boolean;
  selfDeviceId: string | null;
  humanActorId: string | null;
  actors: Array<HomeActor & { name: string; avatar?: string | null }>;
  demotedBotIds?: string[];
  profileFailure?: (botId: string) => CompanionCloudActor['profileFailure'];
  needsModelSetup?: (botId: string) => boolean;
}): CompanionCloudSnapshot {
  // Retired actors (deleted on their home) are not companions any more.
  const actors: CompanionCloudActor[] = input.actors.filter(a => a.kind === 'bot' && !a.disabled).map(a => ({
    id: a.id, externalId: a.externalId, name: a.name, avatar: a.avatar ?? null, homeDeviceId: a.homeDeviceId ?? null,
    ...(input.profileFailure?.(a.externalId) ? { profileFailure: input.profileFailure(a.externalId) } : {}),
    ...(input.needsModelSetup?.(a.externalId) ? { needsModelSetup: true } : {}),
  }));
  return { enabled: input.enabled, selfDeviceId: input.selfDeviceId, humanActorId: input.humanActorId, actors,
    demotedBotIds: [...(input.demotedBotIds ?? [])].sort() };
}

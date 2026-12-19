import {
  companionCopyIsReadOnly,
  EMPTY_COMPANION_CLOUD_SNAPSHOT,
  type CompanionCloudActor,
  type CompanionCloudSnapshot,
  type CompanionLocalOnly,
} from '../../shared/companionCloud.js';
import { chatRejection, errorCode, type CompanionApi, type CompanionLog } from './types.js';

export type CompanionHomeListener = (snapshot: CompanionCloudSnapshot) => void;

export function createCompanionHomeRegistry() {
  let live = EMPTY_COMPANION_CLOUD_SNAPSHOT;
  let persisted: readonly string[] = [];
  let snapshot = EMPTY_COMPANION_CLOUD_SNAPSHOT;
  const listeners = new Set<CompanionHomeListener>();
  let ownerBinding: { owner: () => string; loadPersisted: () => readonly string[] } | null = null;
  let boundOwner: string | null = null;
  const sync = () => {
    if (!ownerBinding) return;
    const owner = ownerBinding.owner();
    if (owner === boundOwner) return;
    boundOwner = owner;
    live = EMPTY_COMPANION_CLOUD_SNAPSHOT;
    try { persisted = [...new Set(ownerBinding.loadPersisted())].sort(); } catch { persisted = []; }
    emit();
  };
  const current = () => { sync(); return snapshot; };
  const actorOf = (botId: string) => current().actors.find(actor => actor.externalId === botId);
  const emit = () => {
    const demotedBotIds = [...new Set([...live.demotedBotIds, ...persisted])].sort();
    const next = { ...live, actors: live.actors.map(actor => ({ ...actor })), demotedBotIds };
    if (JSON.stringify(next) === JSON.stringify(snapshot)) return;
    snapshot = next;
    for (const listener of listeners) {
      try { listener(snapshot); } catch { }
    }
  };
  const registry = {
    snapshot: current,
    update(next: CompanionCloudSnapshot) { sync(); live = next; emit(); },
    setPersistedShadows(ids: readonly string[]) { sync(); persisted = [...new Set(ids)].sort(); emit(); },
    persistedShadows: () => { sync(); return persisted; },
    reset() { live = EMPTY_COMPANION_CLOUD_SNAPSHOT; persisted = []; emit(); },
    bindOwner(owner: () => string, loadPersisted: () => readonly string[]) {
      ownerBinding = { owner, loadPersisted };
      boundOwner = owner();
    },
    isEnabled: () => current().enabled,
    homeOf: (botId: string): string | null | undefined => actorOf(botId)?.homeDeviceId,
    isHomeHere(botId: string): boolean {
      const view = current();
      if (!view.enabled) return true;
      const home = actorOf(botId)?.homeDeviceId;
      return !home || home === view.selfDeviceId;
    },
    actorIdFor: (botId: string): string | null => actorOf(botId)?.id ?? null,
    isShadowed: (botId: string): boolean => companionCopyIsReadOnly(current(), botId),
    onChange(listener: CompanionHomeListener): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return registry;
}

export type CompanionHomeRegistry = ReturnType<typeof createCompanionHomeRegistry>;

export const companionHomes = createCompanionHomeRegistry();

export function isCompanionShadowed(botId: string): boolean {
  return companionHomes.isShadowed(botId);
}

export function inactiveCompanionCopyIds(view: CompanionCloudSnapshot): string[] {
  if (!view.enabled || !view.selfDeviceId) return [];
  return view.demotedBotIds.filter(id => {
    const actor = view.actors.find(candidate => candidate.externalId === id);
    return !actor || (!!actor.homeDeviceId && actor.homeDeviceId !== view.selfDeviceId);
  });
}

interface HomeActor { id: string; kind: string; externalId: string; homeDeviceId?: string | null; disabled?: boolean }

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
  localPrunedBefore?: (botId: string) => number | undefined;
  localOnly?: CompanionLocalOnly[];
}): CompanionCloudSnapshot {
  const actors: CompanionCloudActor[] = input.actors.filter(a => a.kind === 'bot' && !a.disabled).map(a => {
    const prunedBefore = input.localPrunedBefore?.(a.externalId);
    return {
      id: a.id, externalId: a.externalId, name: a.name, avatar: a.avatar ?? null, homeDeviceId: a.homeDeviceId ?? null,
      ...(input.profileFailure?.(a.externalId) ? { profileFailure: input.profileFailure(a.externalId) } : {}),
      ...(input.needsModelSetup?.(a.externalId) ? { needsModelSetup: true } : {}),
      ...(prunedBefore !== undefined ? { localPrunedBefore: prunedBefore } : {}),
    };
  });
  const disabledRemoteHomes = input.enabled && input.selfDeviceId ? input.actors.flatMap(actor =>
    actor.kind === 'bot' && actor.disabled && actor.id && actor.externalId && actor.homeDeviceId && actor.homeDeviceId !== input.selfDeviceId
      ? [{ actorId: actor.id, botId: actor.externalId, deviceId: actor.homeDeviceId }] : []) : [];
  return { enabled: input.enabled, selfDeviceId: input.selfDeviceId, humanActorId: input.humanActorId, actors,
    demotedBotIds: [...(input.demotedBotIds ?? [])].sort(),
    ...(input.localOnly?.length ? { localOnly: [...input.localOnly].sort((a, b) => a.botId.localeCompare(b.botId)) } : {}),
    ...(disabledRemoteHomes.length ? { disabledRemoteHomes } : {}) };
}

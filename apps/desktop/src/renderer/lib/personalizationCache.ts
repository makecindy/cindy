import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import type { PersonalizationBridge, PersonalizationWire } from '../../shared/personalizationStore';

export type PromptSnapshot = { status: 'pending' | 'unavailable'; value: string; revision: null; legacyConflict?: string }
  | { status: 'ready'; value: string; revision: string; acceptsLegacy: boolean; legacyConflict?: string };

export function createPersonalizationCache(bridge: PersonalizationBridge, legacy: () => string | null, acknowledged: (value: string, owner: DataOwnerPushStamp) => boolean | Promise<boolean> = () => true, acknowledge: (value: string, owner: DataOwnerPushStamp) => void | Promise<void> = () => {}) {
  let owner: DataOwnerPushStamp | null = null;
  let epoch = 0;
  let sequence = 0;
  let state: PromptSnapshot = { status: 'pending', value: '', revision: null };
  let latestRefresh: Promise<void> | undefined;
  let refreshAgain = false;
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };
  const install = (wire: PersonalizationWire, legacyConflict?: string) => {
    if (!wire.initialized) throw new Error('PERSONALIZATION_NOT_INITIALIZED');
    state = { status: 'ready', value: wire.userPrompt, revision: wire.revision, acceptsLegacy: wire.acceptsLegacy === true, legacyConflict };
    emit();
  };
  function setOwner(next: DataOwnerPushStamp | null) {
    if (owner?.dataOwnerId === next?.dataOwnerId && owner?.ownerGeneration === next?.ownerGeneration) return;
    owner = next && { ...next };
    epoch++;
    sequence++;
    latestRefresh = undefined;
    refreshAgain = false;
    state = { status: 'pending', value: '', revision: null };
    emit();
  }
  async function refreshOnce() {
    const target = owner;
    if (!target) throw new Error('PERSONALIZATION_OWNER_UNAVAILABLE');
    const currentEpoch = epoch;
    const currentSequence = ++sequence;
    const current = () => currentEpoch === epoch && currentSequence === sequence;
    try {
      let value = await bridge.get(target);
      if (!current()) return;
      const previous = legacy();
      const shouldImport = previous !== null && !await acknowledged(previous, target);
      if (!current()) return;
      if (!value.initialized || shouldImport) value = await bridge.migrate(target, previous);
      if (current()) {
        const conflict = shouldImport && previous !== value.userPrompt ? previous : undefined;
        if (shouldImport && conflict === undefined && previous !== null) await acknowledge(previous, target);
        if (!current()) return;
        install(value, conflict);
      }
    } catch (error) {
      if (current()) { state = { status: 'unavailable', value: state.value, revision: null }; emit(); }
      throw error;
    }
  }
  function refresh() {
    if (latestRefresh) {
      refreshAgain = true;
      sequence++;
      return latestRefresh;
    }
    const currentEpoch = epoch;
    const pending = Promise.resolve().then(async () => {
      if (currentEpoch !== epoch) return;
      let failure: unknown;
      do {
        refreshAgain = false;
        try { await refreshOnce(); failure = undefined; }
        catch (error) { failure = error; }
      } while (currentEpoch === epoch && refreshAgain);
      if (failure !== undefined) throw failure;
    });
    latestRefresh = pending;
    void pending.finally(() => { if (latestRefresh === pending) latestRefresh = undefined; }).catch(() => {});
    return pending;
  }
  async function ready() {
    const currentEpoch = epoch;
    while (latestRefresh || (state as PromptSnapshot).status !== 'ready') {
      const pending = latestRefresh ?? refresh();
      try { await pending; }
      catch (error) {
        if (currentEpoch !== epoch) throw error;
        if (latestRefresh && latestRefresh !== pending) continue;
        if ((state as PromptSnapshot).status !== 'ready') throw error;
      }
      if (currentEpoch !== epoch) throw new Error('PERSONALIZATION_OWNER_CHANGED');
      if ((state as PromptSnapshot).status !== 'ready' && !latestRefresh) throw new Error('PERSONALIZATION_NOT_READY');
    }
  }
  async function save(value: string, revision: string) {
    const target = owner;
    if (!target) throw new Error('PERSONALIZATION_OWNER_UNAVAILABLE');
    const currentEpoch = epoch;
    try { await bridge.save(target, value, revision); }
    catch (error) {
      if (currentEpoch === epoch) await refresh().catch(() => {});
      throw error;
    }
    if (currentEpoch !== epoch) throw new Error('PERSONALIZATION_OWNER_CHANGED');
    await refresh().catch(() => {});
  }
  async function keepCurrent() {
    const target = owner;
    const conflict = state.legacyConflict;
    if (!target || conflict === undefined) return;
    const currentEpoch = epoch;
    await acknowledge(conflict, target);
    if (currentEpoch !== epoch) throw new Error('PERSONALIZATION_OWNER_CHANGED');
    await refresh();
  }
  return { setOwner, ready, refresh, save, keepCurrent, isReady: () => state.status === 'ready' && !latestRefresh, getSnapshot: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}

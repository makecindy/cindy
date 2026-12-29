import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { makerApiForDevice } from '@/lib/makerTransport';
import type { PermissionMode } from '@/lib/userPreferences.types';
import {
  confirmWorkerRuntimeWrite, readWorkerRuntime, readWorkerRuntimeFeatures, saveWorkerRuntime,
  sameWorkerModelLocation, sameWorkerRuntime, workerRuntimeSelection, WorkerRuntimeUnavailable,
  type WorkerRuntimeDecision, type WorkerRuntimeRead, type WorkerRuntimeSelection,
  type WorkerRuntimeTarget, type WorkerRuntimeTeam,
} from './existingWorkerRuntime';

export type ExistingMemberSave = {
  current(): boolean;
  release(): void;
};

export type WorkerRuntimeAccess = {
  beginSave?(workerId: string): ExistingMemberSave | undefined;
  key: string;
  memberKey?(workerId: string): string | undefined;
  run<T>(
    workerId: string, active: () => boolean, writing: boolean,
    operation: (target: WorkerRuntimeTarget, team: WorkerRuntimeTeam, current: () => void, check: () => Promise<Session>) => Promise<T>,
    save?: ExistingMemberSave,
  ): Promise<T>;
  observe(workerId: string, read: WorkerRuntimeRead, target: WorkerRuntimeTarget): void;
};

type WorkerRuntimeSection = 'runtime' | 'permission';
type Feedback = { result: WorkerRuntimeDecision | 'deferred-engine' } | { error: unknown };
type SectionResult = WorkerRuntimeDecision | 'failed' | 'stale' | 'skipped';
type SaveSectionsResult = {
  runtime?: SectionResult;
  permission?: Exclude<SectionResult, 'deferred'> | 'deferred-engine';
  ok: boolean;
};

function permissionTargetChanged(before: WorkerRuntimeSelection, after: WorkerRuntimeSelection) {
  return !sameWorkerModelLocation(before, after) || before.providerId !== after.providerId;
}

function assertSectionBaseline(section: WorkerRuntimeSection, previous: WorkerRuntimeRead, before: WorkerRuntimeRead) {
  if (section === 'runtime' && !before.intentKnown) throw new WorkerRuntimeUnavailable('loadFailed');
  const conflict = section === 'runtime'
    ? !sameWorkerRuntime(previous.pending ?? previous.effective, before.pending ?? before.effective)
    : permissionTargetChanged(previous.effective, before.effective) || before.session.permissionMode !== previous.session.permissionMode;
  if (conflict) throw new Error('[CONFLICT]');
}

type Loaded = { target: WorkerRuntimeTarget; read: WorkerRuntimeRead };
type EditorState = {
  scope: object;
  loaded?: Loaded;
  loadError?: unknown;
  runtime?: WorkerRuntimeSelection;
  permission?: PermissionMode;
  runtimeFeedback?: Feedback;
  permissionFeedback?: Feedback;
  saving?: WorkerRuntimeSection;
};

export function useExistingWorkerRuntime(access: WorkerRuntimeAccess | undefined, memberId: string | undefined) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const [reload, setReload] = useState(0);
  const scopeKey = JSON.stringify([access?.key, memberId, memberId && access?.memberKey?.(memberId), owner.generation]);
  const route = useRef({ key: scopeKey, scope: {}, access });
  if (route.current.key !== scopeKey) route.current = { key: scopeKey, scope: {}, access };
  route.current.access = access;
  const { scope } = route.current;
  const stateRef = useRef<EditorState>({ scope });
  const [state, setState] = useState(stateRef.current);
  const publish = (next: EditorState) => {
    stateRef.current = next;
    setState(next);
  };
  const visible: EditorState = state.scope === scope ? state : { scope };
  const request = useRef<{ scope: object } | null>(null);
  const loaded = visible.loaded;
  const baseline = loaded && (loaded.read.pending ?? loaded.read.effective);
  const runtime = visible.runtime ?? baseline;
  const permission = visible.permission ?? loaded?.read.session.permissionMode;
  const runtimeDirty = !!(runtime && baseline && (!sameWorkerRuntime(runtime, baseline)
    || (visible.runtime && visible.runtimeFeedback && 'error' in visible.runtimeFeedback)));
  const permissionDirty = !!(permission !== undefined && loaded && (permission !== loaded.read.session.permissionMode
    || visible.permissionFeedback && 'result' in visible.permissionFeedback && visible.permissionFeedback.result === 'deferred-engine'));

  useEffect(() => {
    const access = route.current.access;
    if (!access || !memberId) return;
    let disposed = false;
    const active = () => !disposed && route.current.scope === scope && isDataOwnerGenerationCurrent(owner);
    void access.run(memberId, active, false, async (target, team, current) => ({
      target,
      read: await readWorkerRuntime(target, team, current),
    })).then(value => {
      if (!active()) return;
      publish({ ...(stateRef.current.scope === scope ? stateRef.current : { scope }), loaded: value, loadError: undefined });
      access.observe(memberId, value.read, value.target);
    }).catch((loadError: unknown) => {
      if (active()) publish({ ...(stateRef.current.scope === scope ? stateRef.current : { scope }), loadError });
    });
    return () => { disposed = true; };
  }, [memberId, owner, reload, scope]);

  const update = (patch: Partial<EditorState>) => {
    if (route.current.scope !== scope) return;
    const latest = stateRef.current;
    if (latest.scope === scope) publish({ ...latest, ...patch });
  };
  const save = async (section: WorkerRuntimeSection, group?: ExistingMemberSave): Promise<SectionResult | 'deferred-engine'> => {
    const access = route.current.access;
    const latest = stateRef.current;
    if (route.current.scope !== scope || latest.scope !== scope || group?.current() === false) return 'stale';
    if (!access || !memberId || !latest.loaded || request.current?.scope === scope) return 'failed';
    const { loaded, runtime, permission } = latest;
    if (section === 'runtime' ? !runtime : !permission) return 'skipped';
    const token = { scope };
    request.current = token;
    const active = () => route.current.scope === scope && request.current === token && isDataOwnerGenerationCurrent(owner) && group?.current() !== false;
    const feedbackKey = section === 'runtime' ? 'runtimeFeedback' : 'permissionFeedback';
    update({ saving: section, [feedbackKey]: undefined });
    try {
      return await access.run<SectionResult | 'deferred-engine'>(memberId, active, true, async (target, team, current, check) => {
        const before = await readWorkerRuntime(target, team, current);
        const previous = loaded.read;
        let result: WorkerRuntimeDecision = 'effective';
        let runtimeWrite: Awaited<ReturnType<typeof saveWorkerRuntime>> | undefined;
        try {
          if (section === 'permission') {
            if (before.pending && !sameWorkerModelLocation(before.effective, before.pending)) {
              update({ loaded: { target, read: before }, permissionFeedback: { result: 'deferred-engine' } });
              return 'deferred-engine';
            }
            assertSectionBaseline(section, previous, before);
            const live = await check();
            const active = workerRuntimeSelection(live);
            if (permissionTargetChanged(before.effective, active)
              || live.permissionMode !== before.session.permissionMode) throw new Error('[CONFLICT]');
            const api = target.deviceId ? makerApiForDevice(target.deviceId) : window.electronAPI.maker;
            if (!permission) return 'skipped';
            if (live.permissionMode !== permission) await api.setPermissionMode(target.sessionId, permission);
          } else {
            assertSectionBaseline(section, previous, before);
            const features = await readWorkerRuntimeFeatures(target, before.effective.agentKind);
            current();
            if (!runtime) return 'skipped';
            runtimeWrite = await saveWorkerRuntime(target, before, runtime, features, async () => { await check(); });
          }
        } catch (error) {
          const latest = await check().then(() => readWorkerRuntime(target, team, current)).catch(() => null);
          current();
          if (latest) {
            update({ loaded: { target, read: latest } });
            access.observe(memberId, latest, target);
          }
          update({ [feedbackKey]: { error } });
          return 'failed';
        }
        await check();
        const value = await readWorkerRuntime(target, team, current);
        current();
        if (section === 'permission' && value.session.permissionMode !== permission) throw new Error('[CONFLICT]');
        if (runtimeWrite) {
          try {
            result = confirmWorkerRuntimeWrite(value, runtimeWrite);
          } catch (error) {
            update({ loaded: { target, read: value }, runtimeFeedback: { error } });
            access.observe(memberId, value, target);
            return 'failed';
          }
        }
        update({
          loaded: { target, read: value }, [section]: undefined, [feedbackKey]: { result },
        });
        access.observe(memberId, value, target);
        return result;
      }, group);
    } catch (error) {
      if (!active() || error instanceof WorkerRuntimeUnavailable && error.reason === 'scope') return 'stale';
      update({ [feedbackKey]: { error } });
      return 'failed';
    } finally {
      if (request.current === token) {
        update({ saving: undefined });
        request.current = null;
      }
    }
  };
  const validateSections = async (
    sections: { runtime: boolean; permission: boolean }, isCurrent: () => boolean,
  ): Promise<'ready' | WorkerRuntimeSection | 'stale'> => {
    if (route.current.scope !== scope || stateRef.current.scope !== scope) return 'stale';
    if (!sections.runtime && !sections.permission) return 'ready';
    const access = route.current.access;
    const loaded = stateRef.current.loaded;
    const active = () => route.current.scope === scope && isDataOwnerGenerationCurrent(owner) && isCurrent();
    if (!active()) return 'stale';
    let section: WorkerRuntimeSection = sections.runtime ? 'runtime' : 'permission';
    if (!access || !memberId || !loaded) return section;
    let observation: Loaded | undefined;
    try {
      observation = await access.run(memberId, active, false, async (target, team, current) => ({
        target, read: await readWorkerRuntime(target, team, current),
      }));
      const before = observation.read;
      if (!active()) return 'stale';
      if (sections.runtime) assertSectionBaseline('runtime', loaded.read, before);
      if (sections.permission) {
        section = 'permission';
        assertSectionBaseline('permission', loaded.read, before);
        const requested = stateRef.current.runtime;
        if (before.pending && !sameWorkerModelLocation(before.effective, before.pending)
          && (!sections.runtime || !requested || !sameWorkerModelLocation(before.effective, requested))) {
          update({ permissionFeedback: { result: 'deferred-engine' } });
          return 'permission';
        }
      }
      return 'ready';
    } catch (error) {
      if (!active() || error instanceof WorkerRuntimeUnavailable && error.reason === 'scope') return 'stale';
      if (observation) {
        update({ loaded: observation });
        access.observe(memberId, observation.read, observation.target);
      }
      update(section === 'runtime' ? { runtimeFeedback: { error } } : { permissionFeedback: { error } });
      return section;
    }
  };
  const saveSections = async (
    sections: { runtime: boolean; permission: boolean },
    group?: ExistingMemberSave,
  ): Promise<SaveSectionsResult> => {
    const latest = stateRef.current;
    if (route.current.scope !== scope || latest.scope !== scope) {
      return {
        ok: false,
        runtime: sections.runtime ? 'stale' : 'skipped',
        permission: sections.permission ? 'stale' : 'skipped',
      };
    }
    const baseline = latest.loaded?.read;
    const engineChange = !!(sections.runtime && baseline && latest.runtime
      && !sameWorkerModelLocation(baseline.pending ?? baseline.effective, latest.runtime));
    const appliedRuntime = sections.runtime ? await save('runtime', group) : 'skipped';
    const runtime = appliedRuntime === 'deferred-engine' ? 'failed' : appliedRuntime;
    if (runtime === 'failed' || runtime === 'stale' || sections.runtime && runtime === 'skipped') return { runtime, ok: false };
    if (!sections.permission) return { runtime, permission: 'skipped', ok: true };
    if (route.current.scope !== scope || group?.current() === false) return { runtime, permission: 'stale', ok: false };
    const confirmed = stateRef.current.loaded?.read;
    if (engineChange || sections.runtime && baseline && confirmed
      && !sameWorkerModelLocation(baseline.pending ?? baseline.effective, confirmed.pending ?? confirmed.effective)) {
      update({ permissionFeedback: { result: 'deferred-engine' } });
      return { runtime, permission: 'deferred-engine', ok: false };
    }
    if (sections.runtime && baseline && confirmed
      && (baseline.session.permissionMode !== confirmed.session.permissionMode
        || runtime === 'deferred' && permissionTargetChanged(baseline.effective, confirmed.effective))) {
      update({ permissionFeedback: { error: new Error('[CONFLICT]') } });
      return { runtime, permission: 'failed', ok: false };
    }
    const permission = await save('permission', group);
    if (permission === 'deferred') return { runtime, permission: 'failed', ok: false };
    return { runtime, permission, ok: permission === 'effective' };
  };
  return {
    scope, loaded, loading: !!access && !loaded && !visible.loadError, loadError: visible.loadError,
    runtime, permission, runtimeDirty, permissionDirty, saving: visible.saving,
    pending: () => request.current?.scope === scope,
    runtimeFeedback: visible.runtimeFeedback, permissionFeedback: visible.permissionFeedback,
    changeRuntime: (runtime: WorkerRuntimeSelection) => update({ runtime, runtimeFeedback: undefined }),
    changePermission: (permission: PermissionMode) => update({ permission, permissionFeedback: undefined }),
    discardRuntime: () => update({ runtime: undefined, runtimeFeedback: undefined }),
    discardPermission: () => update({ permission: undefined, permissionFeedback: undefined }),
    discard: () => update({ runtime: undefined, permission: undefined, runtimeFeedback: undefined, permissionFeedback: undefined }),
    retryLoad: () => setReload(num => num + 1),
    validateSections,
    saveSections,
  };
}

export type ExistingWorkerRuntimeState = ReturnType<typeof useExistingWorkerRuntime>;

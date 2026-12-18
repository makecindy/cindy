import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { requiresFullAccessConfirmation } from '@cindy/maker-shared/permission-mode';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { makerApiForDevice } from '@/lib/makerTransport';
import type { PermissionMode } from '@/lib/userPreferences.types';
import {
  confirmWorkerRuntimeWrite, readWorkerRuntime, readWorkerRuntimeFeatures, saveWorkerRuntime, sameWorkerRuntime, workerRuntimeSelection, WorkerRuntimeUnavailable,
  type WorkerRuntimeDecision, type WorkerRuntimeRead, type WorkerRuntimeSelection,
  type WorkerRuntimeTarget, type WorkerRuntimeTeam,
} from './existingWorkerRuntime';

export type WorkerRuntimeAccess = {
  key: string;
  memberKey?(workerId: string): string | undefined;
  run<T>(
    workerId: string, active: () => boolean, writing: boolean,
    operation: (target: WorkerRuntimeTarget, team: WorkerRuntimeTeam, current: () => void, check: () => Promise<Session>) => Promise<T>,
  ): Promise<T>;
  observe(workerId: string, read: WorkerRuntimeRead, target: WorkerRuntimeTarget): void;
};

type WorkerRuntimeSection = 'runtime' | 'permission';
type Feedback = { result: WorkerRuntimeDecision } | { error: unknown };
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
  const scopeKey = JSON.stringify([access?.key, memberId, memberId && access?.memberKey?.(memberId), owner.generation, reload]);
  const route = useRef({ key: scopeKey, scope: {}, access });
  if (route.current.key !== scopeKey) route.current = { key: scopeKey, scope: {}, access };
  route.current.access = access;
  const { scope } = route.current;
  const [state, setState] = useState<EditorState>({ scope });
  const visible: EditorState = state.scope === scope ? state : { scope };
  const request = useRef<{ scope: object } | null>(null);
  const loaded = visible.loaded;
  const baseline = loaded && (loaded.read.pending ?? loaded.read.effective);
  const runtime = visible.runtime ?? baseline;
  const permission = visible.permission ?? loaded?.read.session.permissionMode;
  const runtimeDirty = !!(runtime && baseline && (!sameWorkerRuntime(runtime, baseline)
    || (visible.runtime && visible.runtimeFeedback && 'error' in visible.runtimeFeedback)));
  const permissionDirty = !!(permission !== undefined && loaded && permission !== loaded.read.session.permissionMode);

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
      setState({ scope, loaded: value });
      access.observe(memberId, value.read, value.target);
    }).catch((loadError: unknown) => {
      if (active()) setState({ scope, loadError });
    });
    return () => { disposed = true; };
  }, [memberId, owner, scope]);

  const update = (patch: Partial<EditorState>) => setState(prev =>
    prev.scope === scope ? { ...prev, ...patch } : prev);
  const save = async (
    section: WorkerRuntimeSection,
    confirm?: () => Promise<boolean>,
  ) => {
    if (!access || !memberId || !loaded || !runtime || !permission || request.current?.scope === scope
      || (section === 'runtime' ? !runtimeDirty : !permissionDirty)) return;
    const token = { scope };
    request.current = token;
    const active = () => route.current.scope === scope && request.current === token && isDataOwnerGenerationCurrent(owner);
    const feedbackKey = section === 'runtime' ? 'runtimeFeedback' : 'permissionFeedback';
    update({ saving: section, [feedbackKey]: undefined });
    try {
      await access.run(memberId, active, true, async (target, team, current, check) => {
        const before = await readWorkerRuntime(target, team, current);
        const previous = loaded.read;
        let result: WorkerRuntimeDecision = 'effective';
        let runtimeWrite: Awaited<ReturnType<typeof saveWorkerRuntime>> | undefined;
        try {
          if (section === 'permission') {
            if (before.effective.agentKind !== previous.effective.agentKind
              || before.effective.providerId !== previous.effective.providerId
              || before.effective.agentDeviceId !== previous.effective.agentDeviceId
              || before.session.permissionMode !== previous.session.permissionMode) throw new Error('[CONFLICT]');
            if (requiresFullAccessConfirmation(before.session.permissionMode, permission)) {
              if (!confirm || !await confirm()) return;
              current();
            }
            const live = await check();
            const active = workerRuntimeSelection(live);
            if (active.agentKind !== before.effective.agentKind || active.providerId !== before.effective.providerId
              || active.agentDeviceId !== before.effective.agentDeviceId
              || live.permissionMode !== before.session.permissionMode) throw new Error('[CONFLICT]');
            const api = target.deviceId ? makerApiForDevice(target.deviceId) : window.electronAPI.maker;
            await api.setPermissionMode(target.sessionId, permission);
          } else {
            if (!before.intentKnown) throw new WorkerRuntimeUnavailable('loadFailed');
            if (!sameWorkerRuntime(previous.pending ?? previous.effective, before.pending ?? before.effective)) {
              throw new Error('[CONFLICT]');
            }
            const features = await readWorkerRuntimeFeatures(target, before.effective.agentKind);
            current();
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
          return;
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
            return;
          }
        }
        update({
          loaded: { target, read: value }, [section]: undefined, [feedbackKey]: { result },
        });
        access.observe(memberId, value, target);
      });
    } catch (error) {
      if (active()) update({ [feedbackKey]: { error } });
    } finally {
      if (request.current === token) {
        if (active()) update({ saving: undefined });
        request.current = null;
      }
    }
  };
  return {
    loaded, loading: !!access && !loaded && !visible.loadError, loadError: visible.loadError,
    runtime, permission, runtimeDirty, permissionDirty, saving: visible.saving,
    pending: () => request.current?.scope === scope,
    runtimeFeedback: visible.runtimeFeedback, permissionFeedback: visible.permissionFeedback,
    changeRuntime: (runtime: WorkerRuntimeSelection) => update({ runtime, runtimeFeedback: undefined }),
    changePermission: (permission: PermissionMode) => update({ permission, permissionFeedback: undefined }),
    discardRuntime: () => update({ runtime: undefined, runtimeFeedback: undefined }),
    discardPermission: () => update({ permission: undefined, permissionFeedback: undefined }),
    discard: () => update({ runtime: undefined, permission: undefined, runtimeFeedback: undefined, permissionFeedback: undefined }),
    retryLoad: () => setReload(num => num + 1),
    save,
  };
}

export type ExistingWorkerRuntimeState = ReturnType<typeof useExistingWorkerRuntime>;

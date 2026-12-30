import { extractIpcError } from '@/utils/ipcError';
import { sourceRouteEdits } from '@/features/model-groups/modelGroupsClient';
import {
  CLOUD_MODEL_GROUPS_CHANNEL,
  parseCloudModelGroupsState,
  type CloudModelGroupsRequest,
} from '../../../shared/cloudModelGroups';
import {
  MODEL_GROUPS_DEFAULTS,
  type ModelGroupsConfig,
  type ModelGroupSourceRowEdit,
} from '../../../shared/modelGroups';

export type RemoteModelGroupsStatus = 'loading' | 'ready' | 'unreadable' | 'unsupported' | 'unavailable';

export interface RemoteModelGroupsSnapshot {
  status: RemoteModelGroupsStatus;
  ownerGeneration: number | null;
  revision: string | null;
  config: ModelGroupsConfig;
  visible: ModelGroupsConfig;
}

export type RemoteModelGroupsInvoke = (request: CloudModelGroupsRequest) => Promise<unknown>;

const LOADING: RemoteModelGroupsSnapshot = Object.freeze({
  status: 'loading',
  ownerGeneration: null,
  revision: null,
  config: MODEL_GROUPS_DEFAULTS,
  visible: MODEL_GROUPS_DEFAULTS,
});

const unsupportedCodes = new Set(['DEVICE_LINK_CHANNEL_NOT_ALLOWED', 'PERMISSION_DENIED']);

export function deviceModelGroupsInvoke(deviceId: string): RemoteModelGroupsInvoke {
  return (request) => window.electronAPI.deviceLink.invoke(deviceId, CLOUD_MODEL_GROUPS_CHANNEL, [request]);
}

export function createRemoteModelGroupsStore(invoke: RemoteModelGroupsInvoke) {
  let snapshot = LOADING;
  const listeners = new Set<() => void>();
  let reading: Promise<void> | null = null;
  let readAgain = false;
  let saving: Promise<unknown> = Promise.resolve();
  let writes = 0;

  const publish = (next: RemoteModelGroupsSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const accept = (raw: unknown) => {
    const state = parseCloudModelGroupsState(raw);
    if (!state) throw new Error('[INVALID_RESPONSE] smart routing reply was not understood');
    if (state.status === 'unreadable') {
      publish({ ...LOADING, status: 'unreadable', ownerGeneration: state.ownerGeneration });
      return snapshot;
    }
    const hidden = state.config.routes.some((route) => route.hidden);
    publish({
      status: 'ready',
      ownerGeneration: state.ownerGeneration,
      revision: state.revision,
      config: state.config,
      visible: hidden ? { ...state.config, routes: state.config.routes.filter((route) => !route.hidden) } : state.config,
    });
    return snapshot;
  };

  const readOnce = async () => {
    const startedAfter = writes;
    try {
      const raw = await invoke({ op: 'read' });
      if (startedAfter === writes) accept(raw);
      else readAgain = true;
    } catch (error) {
      if (startedAfter !== writes) {
        readAgain = true;
        return;
      }
      const code = extractIpcError(error)?.code;
      if (code && unsupportedCodes.has(code)) publish({ ...LOADING, status: 'unsupported' });
      else if (snapshot.status === 'loading') publish({ ...LOADING, status: 'unavailable' });
    }
  };

  const load = (): Promise<void> => {
    if (reading) {
      readAgain = true;
      return reading;
    }
    if (snapshot.status === 'unavailable' || snapshot.status === 'unreadable') publish(LOADING);
    reading = (async () => {
      try {
        do {
          await saving;
          readAgain = false;
          await readOnce();
        } while (readAgain);
      } finally {
        reading = null;
      }
    })();
    return reading;
  };

  const commit = async (change: (latest: ModelGroupsConfig) => ModelGroupsConfig, rowEdit?: ModelGroupSourceRowEdit) => {
    for (let attempt = 0; ; attempt += 1) {
      const current = snapshot;
      if (current.status !== 'ready' || current.ownerGeneration === null || current.revision === null)
        throw new Error('[UNAVAILABLE] smart routing is not loaded from that computer');
      const next = change(current.config);
      if (next === current.config) return current.config;
      writes += 1;
      try {
        const saved = accept(await invoke({
          op: 'save',
          ownerGeneration: current.ownerGeneration,
          revision: current.revision,
          update: { ...next, sourceRouteEdits: sourceRouteEdits(current.config, next, rowEdit) },
        }));
        return saved.config;
      } catch (error) {
        if (attempt > 0 || extractIpcError(error)?.code !== 'REVISION_CONFLICT') throw error;
        await readOnce();
        if (snapshot.revision === current.revision || snapshot.ownerGeneration !== current.ownerGeneration) throw error;
      }
    }
  };

  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    load,
    save(change: (latest: ModelGroupsConfig) => ModelGroupsConfig, rowEdit?: ModelGroupSourceRowEdit): Promise<ModelGroupsConfig> {
      const ownerGeneration = snapshot.ownerGeneration;
      const run = saving.then(() => {
        if (snapshot.ownerGeneration !== ownerGeneration)
          throw new Error('[OWNER_CHANGED] the instance account changed');
        return commit(change, rowEdit);
      });
      saving = run.catch(() => undefined);
      return run;
    },
  };
}

export type RemoteModelGroupsStore = ReturnType<typeof createRemoteModelGroupsStore>;

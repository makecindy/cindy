import type { PluginModelPickerOptions, PluginModelPickerResult } from './pluginModelPicker';
import type { GhostContextUsageResult, GhostHostCapabilitiesResult, GhostPipeSessionStateRequest, GhostPipeSessionStateResult } from './ghost';
import { PLUGIN_UI_INTEREST_LIMIT, PLUGIN_UI_STATE_BATCH_LIMIT, type PluginUiControlState, type PluginUiInterest, type PluginUiTarget } from './pluginUi';
type HostMessageListener = (payload: unknown) => void;
export function createGhostPageBridge(ports: { ping: () => Promise<{ ok: true; id: string; nativeUiConsumers?: PluginUiInterest[] }>; send: (payload: unknown) => Promise<any>; supportsDownloadConfirm?: true }) {
  const listeners = new Set<HostMessageListener>();
  let consumerRevision = 0;
  const uiConsumers = new Map<string, Map<string, string | undefined>>();
  const targetKey = (target: PluginUiTarget) => JSON.stringify([target.sessionId ?? null, target.clientId ?? null, target.deviceId ?? null]);
  function replaceUiConsumers(consumers: PluginUiInterest[]) {
    consumerRevision++;
    uiConsumers.clear();
    for (const consumer of consumers) {
      let targets = uiConsumers.get(consumer.id);
      if (!targets) { targets = new Map(); uiConsumers.set(consumer.id, targets); }
      targets.set(targetKey(consumer), consumer.subscriptionId);
    }
  }
  const hasUiConsumers = (id: string, target?: PluginUiTarget) => {
    const targets = uiConsumers.get(id);
    if (!target) return !!targets?.size;
    if (target.deviceId && !target.subscriptionId) return false;
    const key = targetKey(target);
    return targets?.has(key) === true && target.subscriptionId === targets.get(key);
  };
  type UiUpdate = { id: string; target?: PluginUiTarget; build(): PluginUiControlState;
    pending: Promise<{ ok: true; observed: boolean }>;
    resolve(result: { ok: true; observed: boolean }): void; reject(error: unknown): void };
  let uiUpdates = new Map<string, UiUpdate>();
  let uiSending = false, uiScheduled = false;
  function scheduleUiUpdates() {
    if (uiSending || uiScheduled) return;
    uiScheduled = true;
    queueMicrotask(() => { uiScheduled = false; void flushUiUpdates(); });
  }
  async function flushUiUpdates() {
    if (uiSending || !uiUpdates.size) return;
    const pending = uiUpdates; uiUpdates = new Map();
    const active: UiUpdate[] = [];
    const lengths: number[] = [];
    const updates: Array<{ id: string; target?: PluginUiTarget; state: PluginUiControlState }> = [];
    for (const update of pending.values()) {
      if (!hasUiConsumers(update.id, update.target)) {
        update.resolve({ ok: true, observed: false });
        continue;
      }
      try {
        const state = update.build();
        if (state.items !== undefined && (!Array.isArray(state.items) || state.items.length > PLUGIN_UI_INTEREST_LIMIT))
          throw new Error('MCP_APP_INVALID_CONTROL_STATE');
        let length = 0;
        for (const item of state.items ?? []) {
          if (item.appendText === undefined) continue;
          if (typeof item.appendText !== 'string' || !item.appendText.length || item.appendText.length > 4096 ||
              (length += item.appendText.length) > 65536) throw new Error('MCP_APP_INVALID_CONTROL_STATE');
        }
        updates.push({ id: update.id, ...(update.target ? { target: update.target } : {}), state });
        lengths.push(length);
        active.push(update);
      }
      catch (error) { update.reject(error); }
    }
    if (!active.length) return;
    uiSending = true;
    try {
      for (let offset = 0; offset < updates.length; ) {
        let end = offset, size = 0;
        while (end < updates.length && end - offset < PLUGIN_UI_STATE_BATCH_LIMIT && size + lengths[end] <= 65536)
          size += lengths[end++];
        const batch = updates.slice(offset, end);
        const result = await ports.send({ type: 'ui-state-update', updates: batch });
        batch.forEach((_, index) => active[offset + index].resolve({ ok: true, observed: result?.observed?.[index] === true }));
        offset = end;
      }
    } catch (error) { active.forEach(update => update.reject(error)); }
    finally { uiSending = false; if (uiUpdates.size) scheduleUiUpdates(); }
  }
  type DownloadConfirmation = { ok: false; message: string; cancelled?: true }
    | { ok: true; start: () => Promise<unknown> };
  const confirmDownload = async (req: Record<string, unknown>): Promise<DownloadConfirmation> => {
    try {
      const { id, url, sha256, bytes, body, confirmText } = req;
      const artifact = { id, url, sha256, bytes };
      const reply = await ports.send({ ...artifact, body, confirmText, type: 'download-request', kind: 'confirm' });
      if (reply?.ok !== true || typeof reply.grant !== 'string') {
        return { ok: false, ...(reply?.cancelled === true ? { cancelled: true } : {}),
          message: typeof reply?.message === 'string' ? reply.message : 'Download confirmation unavailable' };
      }
      const grant: string = reply.grant;
      let used = false;
      return {
        ok: true,
        start: async () => {
          if (used) return { ok: false, message: 'Download confirmation has already been used' };
          used = true;
          try {
            return await ports.send({ ...artifact, type: 'download-request', kind: 'confirmed-start', grant });
          } catch {
            return { ok: false, message: 'Download confirmation is no longer available' };
          }
        },
      };
    } catch {
      return { ok: false, message: 'Download confirmation unavailable' };
    }
  };
  const api = {
  checks: {
    list: (): Promise<unknown> => ports.send({ type: 'change-checks-request', action: 'list' }),
    probe: (checks: unknown[]): Promise<unknown> => ports.send({ type: 'change-checks-request', action: 'probe', checks }),
  },
  ping: async (): Promise<{ ok: true; id: string }> => {
    const revision = consumerRevision;
    const result = await ports.ping();
    if (revision === consumerRevision) replaceUiConsumers(result.nativeUiConsumers ?? []);
    return result;
  },
  ui: {
    hasConsumers: hasUiConsumers,
    updateContribution: (id: string, build: () => PluginUiControlState, target?: PluginUiTarget): Promise<{ ok: true; observed: boolean }> => {
      if (!hasUiConsumers(id, target)) return Promise.resolve({ ok: true, observed: false });
      if (target?.deviceId) target = { ...target };
      const key = JSON.stringify([id, target ? targetKey(target) : null, target?.subscriptionId]);
      let update = uiUpdates.get(key);
      if (!update) {
        let resolve!: UiUpdate['resolve'], reject!: UiUpdate['reject'];
        const pending = new Promise<{ ok: true; observed: boolean }>((done, fail) => { resolve = done; reject = fail; });
        update = { id, target, build, pending, resolve, reject }; uiUpdates.set(key, update);
      }
      update.build = build;
      scheduleUiUpdates();
      return update.pending;
    },
  },
  onHostMessage: (cb: HostMessageListener): (() => void) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  },
  send: (payload: unknown): Promise<unknown> => {
    const request = payload as { type?: unknown; kind?: unknown } | null;
    if (request?.type === 'download-request' && (request.kind === 'confirm' || request.kind === 'confirmed-start'))
      return Promise.resolve({ ok: false, message: 'Use cindy.downloads.confirm' });
    return ports.send(payload);
  },
  host: {
    capabilities: (): Promise<GhostHostCapabilitiesResult> =>
      ports.send({ type: 'host-request', kind: 'capabilities' }),
    call: (server: string, tool: string, args: Record<string, unknown> = {}, options?: { callId?: string }): Promise<unknown> =>
      ports.send({
        type: 'host-tool-request', server, tool, args,
        ...(typeof options?.callId === 'string' && options.callId.length > 0 ? { callId: options.callId } : {}),
      }),
  },
  recommendations: (items: unknown[]): Promise<unknown> =>
    ports.send({ type: 'recommendations-update', items }),
  request: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'host-request' }),
  fetch: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'fetch-request' }),
  network: Object.fromEntries(['open', 'read', 'send', 'close'].map(op => [op,
    (req: Record<string, unknown>): Promise<unknown> => ports.send({ ...req, type: 'network-request', op }),
  ])),
  downloads: {
    ...(ports.supportsDownloadConfirm ? { confirm: confirmDownload } : {}),
    start: (req: Record<string, unknown>): Promise<unknown> => ports.send({ ...req, type: 'download-request', kind: 'start' }),
    cancel: (req: Record<string, unknown>): Promise<unknown> => ports.send({ ...req, type: 'download-request', kind: 'cancel' }),
  },
  fs: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'fs-request' }),
  deviceSync: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'device-sync-request' }),
  liveScreenView: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'live-screen-view-request' }),
  library: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'library-request' }),
  targets: Object.fromEntries(['capabilities', 'list', 'resolve', 'send', 'get', 'cancel'].map(kind => [kind,
    async (req: Record<string, unknown> = {}): Promise<unknown> => {
      const result = await ports.send({ ...req, type: 'targets-request', kind });
      if (result?.ok === true) return result.data;
      throw Object.assign(new Error(result?.error?.message ?? 'Target request failed'), { code: result?.error?.code ?? 'HOST_NOT_READY' });
    },
  ])),
  observe: Object.fromEntries([['projectTasks', 'project-tasks'], ['openTask', 'open-task'], ['openSession', 'open-session'], ['sessionStatus', 'session-status']].map(([name, kind]) => [name,
    async (req: Record<string, unknown> = {}): Promise<unknown> => {
      const result = await ports.send({ ...req, type: 'observe-request', kind });
      if (result?.ok === true) return result.data;
      throw Object.assign(new Error(result?.error?.message ?? 'Observe request failed'), { code: result?.error?.code ?? 'HOST_NOT_READY' });
    },
  ])),
  companions: Object.fromEntries(['capabilities', 'list', 'avatar', 'reply', 'history', 'open', 'interaction', 'answer', 'watch', 'unwatch'].map(kind => [kind,
    async (req: Record<string, unknown> = {}): Promise<unknown> => {
      const result = await ports.send({ ...req, type: 'companions-request', kind });
      if (result?.ok === true) return result.data;
      throw Object.assign(new Error(result?.error?.message ?? 'Companion request failed'), { code: result?.error?.code ?? 'HOST_NOT_READY' });
    },
  ])),
  tasks: Object.fromEntries(
    ['capabilities', 'models', 'imProjects', 'imProjectConfig', 'confirmImPermission', 'followImProject', 'listBindings', 'setPairingCandidates', 'reportStatus', 'ensureLane', 'listLanes', 'resetLane', 'archiveLane', 'setLaneModel', 'setModel', 'requestWriteAccess', 'startTeam', 'getTeam', 'setTeamPlan', 'releaseWorker', 'create', 'createPage', 'updatePage', 'list', 'get', 'send', 'getRun', 'listRuns', 'cancel', 'readMessages', 'setHidden', 'open', 'archive'].map(kind => [
      kind, async (req: Record<string, unknown> = {}): Promise<unknown> => {
        const result = await ports.send({ ...req, type: 'tasks-request', kind });
        if (result?.ok === true) return result.data;
        throw Object.assign(new Error(result?.error?.message ?? 'Task request failed'), { code: result?.error?.code ?? 'HOST_NOT_READY', retryable: result?.error?.retryable === true });
      },
    ]),
  ),
  agent: {
    run: (req: Record<string, unknown>): Promise<unknown> =>
      ports.send({ ...req, type: 'agent-request' }),
    errand: (req: Record<string, unknown>): Promise<unknown> =>
      ports.send({ ...req, type: 'agent-errand-request', kind: 'run' }),
    queryErrand: (req: Record<string, unknown>): Promise<unknown> =>
      ports.send({
        ...req,
        type: 'agent-errand-request',
        kind: 'query',
      }),
    requestSchedule: (req: Record<string, unknown>): Promise<unknown> =>
      ports.send({ ...req, type: 'schedule-request' }),
  },
  routines: {
    request: (req: Record<string, unknown>): Promise<unknown> =>
      ports.send({ ...req, type: 'routine-request' }),
  },
  node: {
    request: (req: Record<string, unknown>): Promise<unknown> =>
      ports.send({ ...req, type: 'node-request' }),
  },
  pick: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'pick-request' }),
  pickModel: (req: PluginModelPickerOptions = {}): Promise<PluginModelPickerResult> =>
    ports.send({ ...req, type: 'model-picker-request' }),
  preview: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'preview-request' }),
  taskView: (req: Record<string, unknown> = {}): Promise<unknown> =>
    ports.send({ ...req, type: 'task-view-request' }),
  contextUsage: ({ callId }: { callId: string }): Promise<GhostContextUsageResult> =>
    ports.send({ type: 'context-usage-request', callId }),
  sessionStates: (req: Omit<GhostPipeSessionStateRequest, 'type'>): Promise<GhostPipeSessionStateResult> =>
    ports.send({ ...req, type: 'session-state-request' } satisfies GhostPipeSessionStateRequest),
  workspace: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'workspace-request' }),
  confirm: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'confirm-request' }),
  form: (req: Record<string, unknown>): Promise<unknown> =>
    ports.send({ ...req, type: 'form-request' }),
};
  return { api, deliver(payload: unknown) {
    if (payload && typeof payload === 'object' && 'type' in payload && payload.type === 'ui-consumers' && 'consumers' in payload && Array.isArray(payload.consumers))
      replaceUiConsumers(payload.consumers);
    listeners.forEach(listener => listener(payload));
  } };
}

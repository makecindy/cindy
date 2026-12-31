import { callRecordsRequest } from '../../../desktop/src/main/cindy-brain/pluginCallStore.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { hostname } from 'node:os';
import type { PluginBackgroundTask } from '../../../desktop/src/shared/pluginTasks.js';
import type { PluginUsageSummary } from '../../../desktop/src/shared/pluginUsage.js';
import { readUsageHistory, readUsageHistorySummary, usageHistoryId, type PluginUsageHistoryItem } from '../../../desktop/src/main/plugin-usage/historyReadCore.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { HostIpcHandlerContext } from './index.js';
import type { GhostReadmeContent } from '@cindy/plugin-protocol';
import type {
  GhostControlPointCandidate,
  GhostControlPointInfo,
  GhostEventSourceCandidate,
  GhostPickerModel,
  GhostSetupStatus,
  GhostSetupStatusItem,
} from '../../../desktop/src/shared/ghost.js';
import type { GhostUiPromptSummary } from '../../../desktop/src/main/cindy-brain/ghostRuntimeQueriesCore.js';
import type { PluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostGhostsIpcService } from '../plugins/ghosts-ipc-service.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface GhostsIpcDeps {
  readonly localDbAdmission: HostTaskWriteAdmissionDeps;
  getGhostsIpcService(): HostGhostsIpcService | null;
}

const GHOST_CONTROL_POINT_CANDIDATE_FIELDS = {
  pluginId: 'required',
  name: 'required',
} as const satisfies ResultFields<GhostControlPointCandidate>;

const GHOST_CONTROL_POINT_INFO_FIELDS = {
  id: 'required',
  actions: 'required',
  timeoutMs: 'required',
  declared: 'required',
  active: 'required',
} as const satisfies ResultFields<GhostControlPointInfo>;

const GHOST_EVENT_SOURCE_EVENT_FIELDS = {
  type: 'required',
  name: 'required',
  fields: 'required',
} as const satisfies ResultFields<GhostEventSourceCandidate['events'][number]>;

const GHOST_EVENT_SOURCE_CANDIDATE_FIELDS = {
  plugin: 'required',
  name: 'required',
  state: 'required',
  events: 'required',
} as const satisfies ResultFields<GhostEventSourceCandidate>;

const GHOST_PICKER_MODEL_FIELDS = {
  pluginId: 'required',
  pluginName: 'required',
  pluginIcon: 'optional',
  id: 'required',
  name: 'required',
  description: 'optional',
} as const satisfies ResultFields<GhostPickerModel>;

const GHOST_README_CONTENT_FIELDS = {
  path: 'required',
  markdown: 'required',
  images: 'required',
} as const satisfies ResultFields<GhostReadmeContent>;

const GHOST_SETUP_STATUS_ITEM_FIELDS = {
  ref: 'required',
  label: 'required',
  kind: 'required',
} as const satisfies ResultFields<GhostSetupStatusItem>;

const GHOST_SETUP_STATUS_FIELDS = {
  ready: 'required',
  missingGroups: 'required',
  reauth: 'required',
} as const satisfies ResultFields<GhostSetupStatus>;

const GHOST_UI_PROMPT_FIELDS = {
  id: 'required',
  name: 'required',
  version: 'required',
} as const satisfies ResultFields<GhostUiPromptSummary>;

const PLUGIN_TASK_CONFIG_FIELDS = {
  agentKind: 'optional',
  model: 'optional',
  effort: 'optional',
  fastMode: 'optional',
  providerId: 'optional',
  agentDeviceId: 'optional',
  modelGroup: 'optional',
  permissionMode: 'optional',
  workingDir: 'optional',
} as const satisfies ResultFields<PluginTaskConfig>;

export const GHOSTS_RESULT_FIELDS: HostIpcResultFields = {
  'ghosts:activate-browser': {
    result: { ok: 'required' },
  },
  'ghosts:card:report-height': {
    result: { ok: 'required' },
  },
  'ghosts:clear-unread': {
    result: { ok: 'required' },
  },
  'ghosts:control-points:candidates': {
    'result[]': GHOST_CONTROL_POINT_CANDIDATE_FIELDS,
  },
  'ghosts:control-points:get': {
    'result[]': GHOST_CONTROL_POINT_INFO_FIELDS,
  },
  'ghosts:errand-prefs:set': {
    result: { config: 'required' },
    'result.config': PLUGIN_TASK_CONFIG_FIELDS,
  },
  'ghosts:event-sources': {
    'result[]': GHOST_EVENT_SOURCE_CANDIDATE_FIELDS,
    'result[].events[]': GHOST_EVENT_SOURCE_EVENT_FIELDS,
  },
  'ghosts:file-opener:get': {
    result: { declared: 'required', enabled: 'required' },
  },
  'ghosts:file-opener:set': {
    result: { declared: 'required', enabled: 'required' },
  },
  'ghosts:mark-used': {
    result: { ids: 'required' },
  },
  'ghosts:models:list': {
    'result[]': GHOST_PICKER_MODEL_FIELDS,
  },
  'ghosts:readme': {
    result: GHOST_README_CONTENT_FIELDS,
  },
  'ghosts:reload': {
    result: { state: 'required' },
  },
  'ghosts:reusable-accounts': {
    'result[]': { key: 'required', label: 'required', options: 'required', accounts: 'required' },
    'result[].options[]': { kind: 'optional', instanceKey: 'required', secretKey: 'required', accountId: 'required',
      pluginName: 'required', label: 'required', scopes: 'required' },
    'result[].accounts[]': { id: 'required', label: 'required', status: 'required' },
  },
  'ghosts:setup-status': {
    result: GHOST_SETUP_STATUS_FIELDS,
    'result.missingGroups[][]': GHOST_SETUP_STATUS_ITEM_FIELDS,
    'result.reauth[]': GHOST_SETUP_STATUS_ITEM_FIELDS,
  },
  'ghosts:background-tasks:list': {
    result: { items: 'required' },
    'result.items[]': { taskId: 'required', title: 'required', status: 'required', updatedAt: 'required', running: 'required' } satisfies ResultFields<PluginBackgroundTask>,
  },
  'ghosts:background-tasks:reveal': {
    result: { ok: 'required' },
  },
  'ghosts:call-records:stop': { result:{status:'required'} },
  'ghosts:call-records:list': { result:{records:'required',next:'required'},'result.records[]':{
callId:'required', sessionId:'required', ghostId:'required', logicalGhostId:'required', pluginName:'required', toolName:'required', toolUseId:'required', status:'required', executionId:'required', errorCode:'required', createdAt:'required', dispatchedAt:'required', acceptedAt:'required', cancelledAt:'required', settledAt:'required', updatedAt:'required'
  }},
  'ghosts:usage-history': {
    'result[]': { subjectId: 'required', ghostId: 'required', displayName: 'required', sourceKind: 'required' } satisfies ResultFields<PluginUsageHistoryItem>,
  },
  'ghosts:task-archive-status': { result: { status: 'required', optedOut: 'optional', hasUnmergedPr: 'optional', humanRevision: 'optional' } },
  'ghosts:usage-history-summary': {
    result: { subjectId: 'required', deviceName: 'required', until: 'required', recordingStartedAt: 'required',
      lastUsedAt: 'required', totalCalls: 'required', callsLast7Days: 'required', recentTasks: 'required' } satisfies ResultFields<PluginUsageSummary>,
    'result.recentTasks[]': { sessionId: 'required', title: 'required', lastUsedAt: 'required' } satisfies ResultFields<PluginUsageSummary['recentTasks'][number]>,
  },
  'ghosts:ui-prompts': {
    'result[]': GHOST_UI_PROMPT_FIELDS,
  },
  'ghosts:workdir-prefs': {
    result: { disabled: 'required', workdirKey: 'required' },
  },
  'ghosts:workdir-prefs:set': {
    result: { disabled: 'required' },
  },
};

function historyDb(ctx: HostIpcHandlerContext) {
  const snapshot = getCurrentDbClientSnapshot();
  if (!snapshot || snapshot.userId !== ctx.owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Plugin usage unavailable');
  ctx.registerReplyCheck?.(() => getCurrentDbClientSnapshot() === snapshot);
  return snapshot.client;
}

export function ghostsIpcBindings(deps: GhostsIpcDeps): Record<string, HostIpcBinding> {
  const service = () => {
    const instance = deps.getGhostsIpcService();
    if (!instance) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin runtime is not ready');
    }
    return instance;
  };

  return {
    'ghosts:call-records:list': ([input], caller) => callRecordsRequest(false, input, () => {
      assertHostTaskOwner(deps.localDbAdmission, caller.owner);
      caller.assertCallerAuthorized?.();
    }),
    'ghosts:call-records:stop': ([input], caller) => {
      const admit = captureHostTaskWriteAdmission(deps.localDbAdmission, caller);
      return callRecordsRequest(true, input, () => {
        assertHostTaskOwner(deps.localDbAdmission, caller.owner);
        caller.assertCallerAuthorized?.();
        admit();
      });
    },
    'ghosts:activate-browser': async ([id], ctx) =>
      service().activateBrowser(id as string, ctx.owner, ctx.signal),
    'ghosts:card:report-height': async ([callId, height], ctx) =>
      service().reportCardHeight(callId as string, height as number, ctx.owner, ctx.signal),
    'ghosts:clear-unread': async ([id, seenAt], ctx) =>
      service().clearUnread(id as string, seenAt as number | undefined, ctx.owner),
    'ghosts:control-points:candidates': async ([point], ctx) =>
      service().listControlPointCandidates(point as string, ctx.uiLocale),
    'ghosts:control-points:get': async ([id]) =>
      service().getControlPoints(id as string),
    'ghosts:errand-prefs:set': async ([ghostId, config], ctx) =>
      service().setErrandPrefs(ghostId as string, config as PluginTaskConfig | null, ctx.owner, ctx.signal),
    'ghosts:event-sources': async (_args, ctx) =>
      service().listEventSources(ctx.uiLocale),
    'ghosts:file-opener:get': async ([ghostId]) =>
      service().getFileOpener(ghostId as string),
    'ghosts:file-opener:set': async ([ghostId, enabled], ctx) =>
      service().setFileOpener(ghostId as string, enabled as boolean, ctx.owner, ctx.signal),
    'ghosts:mark-used': async ([id], ctx) =>
      service().markUsed(id as string, ctx.owner),
    'ghosts:models:list': async (_args, ctx) =>
      service().listPickerModels(ctx.uiLocale),
    'ghosts:handoff-folder': ([id, key, identity], ctx) => {
      if (!ctx.callerDocument) return null;
      return service().handoffFolder(id as string, key as string, identity as string, ctx.owner, ctx.registerReplyCheck);
    },
    'ghosts:readme': async ([id, locale]) =>
      service().readReadme(id as string, locale as string | null | undefined),
    'ghosts:reload': async ([id], ctx) =>
      service().reload(id as string, ctx.owner),
    'ghosts:session-focused': ([sessionId], ctx) =>
      service().noteSessionFocused(sessionId as string | null | undefined, ctx.owner, ctx.signal, ctx.callerDocument, ctx.focus),
    'ghosts:reusable-accounts': ([id], ctx) => {
      if (!ctx.registerReplyCheck) throwIpcError('PRECONDITION_FAILED', 'Reply validation unavailable');
      return service().reusableAccounts(id as string, ctx.uiLocale, ctx.registerReplyCheck);
    },
    'ghosts:setup-status': async ([id], ctx) =>
      service().getSetupStatus(id as string, ctx.uiLocale),
    'ghosts:background-tasks:list': ([id], ctx) => service().listBackgroundTasks(id, ctx),
    'ghosts:background-tasks:reveal': ([id, taskId], ctx) => service().revealBackgroundTask(id, taskId, ctx),
    'ghosts:usage-history': (_args, ctx) => readUsageHistory(historyDb(ctx)),
    'ghosts:usage-history-summary': ([id], ctx) => readUsageHistorySummary(historyDb(ctx), usageHistoryId(id), hostname(), Date.now()),
    'ghosts:ui-prompts': async (_args, ctx) =>
      service().listUiPrompts(ctx.uiLocale),
    'ghosts:workdir-prefs': async ([workdir]) =>
      service().getWorkdirPrefs(workdir as string),
    'ghosts:workdir-prefs:set': async ([workdir, ghostId, disabled], ctx) =>
      service().setWorkdirPrefs(workdir as string, ghostId as string, disabled as boolean, ctx.owner),
  };
}

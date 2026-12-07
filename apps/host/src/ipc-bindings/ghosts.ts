/**
 * Host IPC bindings for the `ghosts` registry family (19 channels):
 * - `ghosts:activate-browser`
 * - `ghosts:card:report-height`
 * - `ghosts:clear-unread`
 * - `ghosts:control-points:candidates`
 * - `ghosts:control-points:get`
 * - `ghosts:errand-prefs:set`
 * - `ghosts:event-sources`
 * - `ghosts:file-opener:get`
 * - `ghosts:file-opener:resolve-preview`
 * - `ghosts:file-opener:set`
 * - `ghosts:mark-used`
 * - `ghosts:models:list`
 * - `ghosts:readme`
 * - `ghosts:reload`
 * - `ghosts:session-focused`
 * - `ghosts:setup-status`
 * - `ghosts:ui-prompts`
 * - `ghosts:workdir-prefs`
 * - `ghosts:workdir-prefs:set`
 *
 * Delegates to `HostGhostsIpcService` (`apps/host/src/plugins/ghosts-ipc-service.ts`).
 */

import type { GhostReadmeContent } from '@cindy/plugin-protocol';
import type {
  GhostControlPointCandidate,
  GhostControlPointInfo,
  GhostEventSourceCandidate,
  GhostPickerModel,
  GhostSetupStatus,
  GhostSetupStatusItem,
  PluginFileOpenerPreviewCandidate,
  PluginFileOpenerPreviewResolution,
} from '../../../desktop/src/shared/ghost.js';
import type { GhostUiPromptSummary } from '../../../desktop/src/main/cindy-brain/ghostRuntimeQueriesCore.js';
import type { PluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostGhostsIpcService } from '../plugins/ghosts-ipc-service.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface GhostsIpcDeps {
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

const PLUGIN_FILE_OPENER_PREVIEW_CANDIDATE_FIELDS = {
  instanceId: 'required',
  viewId: 'required',
  scope: 'required',
  approvalToken: 'required',
} as const satisfies ResultFields<PluginFileOpenerPreviewCandidate>;

const PLUGIN_FILE_OPENER_PREVIEW_RESOLUTION_FIELDS = {
  filePath: 'required',
  ownerStamp: 'required',
  prefRevision: 'optional',
  candidates: 'required',
} as const satisfies ResultFields<PluginFileOpenerPreviewResolution>;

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
  'ghosts:file-opener:resolve-preview': {
    result: PLUGIN_FILE_OPENER_PREVIEW_RESOLUTION_FIELDS,
    'result.ownerStamp': { dataOwnerId: 'required', ownerGeneration: 'required' },
    'result.candidates[]': PLUGIN_FILE_OPENER_PREVIEW_CANDIDATE_FIELDS,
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
  'ghosts:setup-status': {
    result: GHOST_SETUP_STATUS_FIELDS,
    'result.missingGroups[][]': GHOST_SETUP_STATUS_ITEM_FIELDS,
    'result.reauth[]': GHOST_SETUP_STATUS_ITEM_FIELDS,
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

export function ghostsIpcBindings(deps: GhostsIpcDeps): Record<string, HostIpcBinding> {
  const service = () => {
    const instance = deps.getGhostsIpcService();
    if (!instance) {
      throwIpcError('PRECONDITION_FAILED', 'Plugin runtime is not ready');
    }
    return instance;
  };

  return {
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
    'ghosts:file-opener:resolve-preview': async ([filePathOrUrl, opts], ctx) =>
      service().resolveFileOpenerPreview(
        filePathOrUrl as string,
        opts as { hasSessionId?: boolean } | undefined,
        ctx.owner,
      ),
    'ghosts:file-opener:set': async ([ghostId, enabled], ctx) =>
      service().setFileOpener(ghostId as string, enabled as boolean, ctx.owner),
    'ghosts:mark-used': async ([id], ctx) =>
      service().markUsed(id as string, ctx.owner),
    'ghosts:models:list': async (_args, ctx) =>
      service().listPickerModels(ctx.uiLocale),
    'ghosts:readme': async ([id, locale]) =>
      service().readReadme(id as string, locale as string | null | undefined),
    'ghosts:reload': async ([id], ctx) =>
      service().reload(id as string, ctx.owner),
    'ghosts:session-focused': async ([sessionId], ctx) => {
      service().noteSessionFocused(sessionId as string | null | undefined, ctx.owner);
    },
    'ghosts:setup-status': async ([id]) =>
      service().getSetupStatus(id as string),
    'ghosts:ui-prompts': async (_args, ctx) =>
      service().listUiPrompts(ctx.uiLocale),
    'ghosts:workdir-prefs': async ([workdir]) =>
      service().getWorkdirPrefs(workdir as string),
    'ghosts:workdir-prefs:set': async ([workdir, ghostId, disabled], ctx) =>
      service().setWorkdirPrefs(workdir as string, ghostId as string, disabled as boolean, ctx.owner),
  };
}

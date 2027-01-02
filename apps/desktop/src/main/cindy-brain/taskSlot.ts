import { ghostDeclaresHiddenTasks, type InstalledGhost } from '../../shared/ghost.js';
import type { PluginTaskErrorDetails, PluginTaskPermissionMode, PluginTaskRequest, PluginTaskResult } from '../../shared/pluginTasks.js';
import { BOT_IM_PLUGIN_STATUSES, isPluginImExternalId, normalizePluginImPairingCandidates, PLUGIN_IM_GROUP_TOOLS_SUPPORTED } from '../../shared/botImConnection.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { isPluginTaskPermissionMode, isPluginTeamPlanWithinBudget, isPluginTeamWorkerPermissionMode, PLUGIN_IM_CONVERSATION_LABEL_MAX_CHARS, pluginTaskCreatePermissionModes, pluginTaskErrorDetails } from '../../shared/pluginTasks.js';
import { hasPluginTaskApproval, hasPluginTargetApproval } from './taskCapability.js';
import {
  PLUGIN_ATTACHMENT_KINDS,
  PLUGIN_ATTACHMENT_MAX_BYTES,
  PLUGIN_ATTACHMENT_MAX_COUNT,
  PLUGIN_ATTACHMENT_MAX_ITEM_BYTES,
  PLUGIN_CONTEXT_ATTACHMENT_MAX_COUNT,
  validPluginMessageAttachmentSet,
} from '../../shared/pluginAttachments.js';
import { validPluginMessageContext } from '../../shared/pluginMessage.js';
import { MESSAGE_SOURCE_RELAY_LIMITS } from '@cindy/maker-shared/message-source';
import { PLUGIN_PAGE_ACTIVITY_PHASES, PLUGIN_PAGE_LIST_TEXT_MAX_CHARS } from '@cindy/plugin-protocol';

export const PLUGIN_TASK_OPERATIONS = [
  'capabilities',
  'models',
  'imProjects',
  'imProjectConfig',
  'confirmImPermission',
  'followImProject',
  'reportStatus',
  'listBindings',
  'setPairingCandidates',
  'ensureLane',
  'listLanes',
  'resetLane',
  'archiveLane',
  'setLaneModel',
  'setModel',
  'requestWriteAccess',
  'startTeam',
  'getTeam',
  'setTeamPlan',
  'releaseWorker',
  'create',
  'createPage',
  'updatePage',
  'list',
  'get',
  'send',
  'getRun',
  'listRuns',
  'cancel',
  'readMessages',
  'setHidden',
  'open',
  'archive',
] as const;
export type PluginTaskHandler = (pluginId: string, request: PluginTaskRequest) => Promise<unknown>;
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const optionalPageText = (value: unknown) => value == null ||
  (text(value, PLUGIN_PAGE_LIST_TEXT_MAX_CHARS) && !(value as string).includes('\0'));
const hasControlChar = (v: string) => Array.from(v).some(ch => {
  const code = ch.charCodeAt(0);
  return code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029;
});
function validPluginTaskRelay(v: unknown): boolean {
  const limits = MESSAGE_SOURCE_RELAY_LIMITS;
  if (!object(v) || Object.keys(v).some(k => !['platform', 'chatType', 'chatName', 'sender'].includes(k))) return false;
  const platform = typeof v.platform === 'string' ? v.platform.trim() : '';
  if (!platform || platform.length > limits.platform || hasControlChar(platform)) return false;
  if (v.chatType !== 'group' && v.chatType !== 'direct') return false;
  if (v.chatName !== undefined && (typeof v.chatName !== 'string' || v.chatName.length > limits.chatName)) return false;
  const sender = v.sender;
  if (!object(sender) || Object.keys(sender).some(k => !['id', 'name', 'isOwner'].includes(k))) return false;
  return text(sender.id, limits.senderId) && text(sender.name, limits.senderName) && typeof sender.isOwner === 'boolean';
}
export function validPluginTaskRequest(value: unknown): value is PluginTaskRequest {
  if (!object(value) || value.type !== 'tasks-request') return false;
  const allowed: Record<string, string[]> = {
    capabilities: [],
    models: [],
    imProjects: [],
    imProjectConfig: ['imProject'],
    confirmImPermission: ['imProject', 'permissionMode', 'conversation'],
    followImProject: ['taskId', 'expectedRevision', 'imProject', 'imOverride'],
    reportStatus: ['botId', 'status', 'detail'],
    listBindings: [],
    setPairingCandidates: ['candidates'],
    ensureLane: ['botId', 'routeKey', 'senderId', 'chatType', 'title', 'target', 'routeOverride', 'permissionMode'],
    listLanes: ['botId'],
    resetLane: ['botId', 'routeKey', 'expectedRevision'],
    archiveLane: ['botId', 'routeKey', 'expectedRevision'],
    setLaneModel: ['botId', 'routeKey', 'expectedRevision', 'route'],
    setModel: ['taskId', 'expectedRevision', 'route'],
    create: ['requestKey', 'title', 'autoTitle', 'route', 'permissionMode', 'isolatedWorkspace', 'callId', 'hidden', 'imProject', 'imOverride'],
    createPage: ['requestKey', 'title', 'viewId'],
    updatePage: ['taskId', 'title', 'hoverText', 'preview', 'phase', 'unread'],
    list: ['after', 'limit'],
    get: ['taskId'],
    requestWriteAccess: ['taskId', 'mode'],
    startTeam: ['taskId', 'workerPermissionMode'],
    getTeam: ['taskId', 'includeArchived'],
    setTeamPlan: ['taskId', 'plan'],
    releaseWorker: ['taskId', 'workerId', 'completedAt'],
    send: ['taskId', 'requestKey', 'expectedRevision', 'text', 'context', 'attachments', 'contextAttachments', 'invocationId', 'relay', 'followUps', 'lane'],
    getRun: ['runId', 'lane'],
    listRuns: ['taskId', 'after', 'limit', 'lane'],
    readMessages: ['taskId', 'after', 'limit', 'progressForRun', 'lane'],
    cancel: ['runId', 'requestKey', 'lane'],
    setHidden: ['taskId', 'hidden'],
    open: ['taskId'],
    archive: ['taskId'],
  };
  if (typeof value.kind !== 'string' || !Object.hasOwn(allowed, value.kind)) return false;
  const kind = value.kind;
  if (value.mobilePageId !== undefined && (typeof value.mobilePageId !== 'string' || !/^[a-f0-9-]{36}$/.test(value.mobilePageId))) return false;
  if (Object.keys(value).some((key) => !['type', 'kind', 'mobilePageId', ...allowed[kind]].includes(key)))
    return false;
  if (kind === 'startTeam' && value.workerPermissionMode !== undefined && !isPluginTeamWorkerPermissionMode(value.workerPermissionMode)) return false;
  if (kind === 'getTeam' && value.includeArchived !== undefined && typeof value.includeArchived !== 'boolean') return false;
  if (kind === 'requestWriteAccess' && value.mode !== undefined && value.mode !== 'acceptEdits' && !isPluginTeamWorkerPermissionMode(value.mode)) return false;
  const requires = (key: string) => text(value[key], 128);
  if (allowed[kind].includes('botId') && !isPluginImExternalId(value.botId)) return false;
  if (allowed[kind].includes('routeKey') && !isPluginImExternalId(value.routeKey)) return false;
  if (value.senderId !== undefined && !isPluginImExternalId(value.senderId)) return false;
  if (kind === 'setPairingCandidates' && !normalizePluginImPairingCandidates(value.candidates)) return false;
  if (value.lane !== undefined && (!object(value.lane) || Object.keys(value.lane).some(key => key !== 'botId' && key !== 'routeKey')
    || !isPluginImExternalId(value.lane.botId) || !isPluginImExternalId(value.lane.routeKey))) return false;
  if (kind === 'reportStatus' && (!(BOT_IM_PLUGIN_STATUSES as readonly unknown[]).includes(value.status) ||
    (value.detail !== undefined && (typeof value.detail !== 'string' || value.detail.length > 1024)))) return false;
  if (kind === 'ensureLane' && ((value.chatType !== 'group' && value.chatType !== 'direct')
    || (value.title !== undefined && (!text(value.title, 100) || hasControlChar(value.title as string)))
    || (value.target !== undefined && value.target !== 'canonical' && value.target !== 'channel')
    || (value.target === 'canonical' && value.chatType !== 'direct'))) return false;
  if (['resetLane', 'archiveLane', 'setLaneModel'].includes(kind) &&
    (!Number.isSafeInteger(value.expectedRevision) || (value.expectedRevision as number) < 0)) return false;
  if (value.imProject !== undefined && (!text(value.imProject, 4096) || (value.imProject as string).includes('\0'))) return false;
  if (kind === 'create' && value.imProject !== undefined &&
    ['route', 'permissionMode', 'callId', 'isolatedWorkspace'].some(key => value[key] !== undefined)) return false;
  if (kind === 'followImProject' && (!requires('taskId') || !text(value.imProject, 4096) ||
    !Number.isSafeInteger(value.expectedRevision) || (value.expectedRevision as number) < 0)) return false;
  if ((kind === 'imProjectConfig' || kind === 'confirmImPermission') && !text(value.imProject, 4096)) return false;
  if (value.imOverride !== undefined || value.routeOverride !== undefined) {
    const o = kind === 'ensureLane' ? value.routeOverride : value.imOverride;
    if ((kind !== 'ensureLane' && value.imProject === undefined) || !object(o) ||
      Object.keys(o).some(k => !['route', 'permissionMode', 'permissionGrant'].includes(k))) return false;
    if (o.route !== undefined && (!object(o.route) ||
      !validPluginTaskRequest({ type: 'tasks-request', kind: 'create', requestKey: 'validate', title: 'validate', route: o.route }))) return false;
    if (o.permissionMode !== undefined && !isPluginTaskPermissionMode(o.permissionMode)) return false;
    if (o.permissionGrant !== undefined &&
      (typeof o.permissionGrant !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(o.permissionGrant))) return false;
  }
  if (kind === 'confirmImPermission') {
    const c = value.conversation;
    if (!isPluginTaskPermissionMode(value.permissionMode) || !object(c) ||
      Object.keys(c).some(k => !['label', 'kind'].includes(k)) || (c.kind !== 'group' && c.kind !== 'direct') ||
      !text(c.label, PLUGIN_IM_CONVERSATION_LABEL_MAX_CHARS) || hasControlChar(c.label as string)) return false;
  }
  if (['create', 'send', 'cancel'].includes(value.kind) && !requires('requestKey')) return false;
  if (['get', 'setModel', 'send', 'listRuns', 'readMessages', 'requestWriteAccess', 'startTeam', 'getTeam', 'setTeamPlan', 'releaseWorker', 'setHidden', 'open', 'archive'].includes(value.kind) && !requires('taskId'))
    return false;
  if (kind === 'createPage' && (!requires('requestKey') || !text(value.title, 100) ||
      typeof value.viewId !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(value.viewId))) return false;
  if (kind === 'updatePage' && (!requires('taskId') ||
      !['title', 'hoverText', 'preview', 'phase', 'unread'].some(key => value[key] !== undefined) ||
      (value.title !== undefined && !text(value.title, 100)) ||
      !optionalPageText(value.hoverText) || !optionalPageText(value.preview) ||
      (value.phase !== undefined && !(PLUGIN_PAGE_ACTIVITY_PHASES as readonly unknown[]).includes(value.phase)) ||
      (value.unread !== undefined && value.unread !== true))) return false;
  if (kind === 'setHidden' && typeof value.hidden !== 'boolean') return false;
  if (value.hidden !== undefined && typeof value.hidden !== 'boolean') return false;
  if (value.permissionMode !== undefined && !isPluginTaskPermissionMode(value.permissionMode)) return false;
  if (['getRun', 'cancel'].includes(value.kind) && !requires('runId')) return false;
  const pluginDefault = (kind === 'setModel' || kind === 'setLaneModel') && value.route === 'plugin-default';
  if (kind === 'setModel' && ((!pluginDefault && !object(value.route)) || !Number.isSafeInteger(value.expectedRevision) || (value.expectedRevision as number) < 0)) return false;
  if (kind === 'setLaneModel' && !pluginDefault && !object(value.route)) return false;
  if (value.callId !== undefined && !text(value.callId, 128)) return false;
  if (value.invocationId !== undefined && !text(value.invocationId, 128)) return false;
  if (value.isolatedWorkspace !== undefined && typeof value.isolatedWorkspace !== 'boolean') return false;
  if (value.kind === 'create' && (
    (value.autoTitle !== undefined && typeof value.autoTitle !== 'boolean') ||
    (value.autoTitle === true ? value.title !== undefined : !text(value.title, 100))
  )) return false;
  const attachmentOnly = value.text === '' && Array.isArray(value.attachments) && value.attachments.length > 0;
  if (
    value.kind === 'send' &&
    ((!text(value.text, 32768) && !attachmentOnly) || !validPluginMessageContext(value.text as string, value.context) ||
      !validPluginMessageAttachmentSet(value.attachments, value.contextAttachments) ||
      !Number.isSafeInteger(value.expectedRevision) ||
      (value.expectedRevision as number) < 0)
  )
    return false;
  if (value.relay !== undefined && !validPluginTaskRelay(value.relay)) return false;
  if (value.followUps !== undefined && value.followUps !== true) return false;
  if (value.progressForRun !== undefined && !requires('progressForRun')) return false;
  if (value.after !== undefined && !text(value.after, 1024)) return false;
  if (
    value.limit !== undefined &&
    (!Number.isInteger(value.limit) || (value.limit as number) < 1 || (value.limit as number) > 100)
  )
    return false;
  if (kind === 'releaseWorker' && (!requires('workerId') || !Number.isSafeInteger(value.completedAt) || (value.completedAt as number) <= 0)) return false;
  if (kind === 'setTeamPlan') {
    const p = value.plan;
    if (!isPluginTeamPlanWithinBudget(p)) return false;
    if (!object(p) || Object.keys(p).some(k => !['concurrency','items','task'].includes(k)) ||
        (p.concurrency !== null && (!Number.isSafeInteger(p.concurrency) || (p.concurrency as number) < 1)) ||
        !Array.isArray(p.items) || !p.items.length || p.items.length > 1000) return false;
    if (p.task !== undefined && !text(p.task, 8000)) return false;
    const labels = new Set<string>();
    for (const item of p.items) {
      if (!object(item) || Object.keys(item).some(k => !['label','workingDir','route','task'].includes(k)) ||
          !text(item.label,32) || !/^[a-z0-9][a-z0-9_-]*$/.test(String(item.label)) || labels.has(String(item.label)) || !text(item.workingDir,4096) ||
          !validPluginTaskRequest({type:'tasks-request',kind:'create',requestKey:'validate',title:'validate',route:item.route}) || !item.route) return false;
      if (item.task !== undefined && !text(item.task, 8000)) return false;
      labels.add(String(item.label));
    }
  }
  if (value.route !== undefined && !pluginDefault) {
    const r = value.route;
    if (
      !object(r) ||
      Object.keys(r).some(
        (k) => !['agentKind', 'providerId', 'model', 'effort', 'fastMode', 'agentDeviceId', 'modelGroup'].includes(k),
      )
    )
      return false;
    if (
      (r.agentDeviceId !== undefined && (typeof r.agentDeviceId !== 'string' ||
        !/^[A-Za-z0-9_.:-]{1,128}$/.test(r.agentDeviceId) || r.agentDeviceId === 'local')) ||
      (r.modelGroup !== undefined && !text(r.modelGroup, 128)) ||
      !['cc', 'codex', 'pi', 'acp'].includes(String(r.agentKind)) ||
      !text(r.providerId, 128) ||
      (r.agentKind === 'acp' && (!(r.providerId as string).startsWith('acp-plugin:') || r.fastMode !== false)) ||
      !text(r.model, 256) ||
      (typeof r.effort !== 'string' || r.effort.length > 32) ||
      (typeof r.fastMode !== 'boolean' && r.fastMode !== 'ultrafast')
    )
      return false;
  }
  return true;
}

export async function handlePluginTaskRequest(
  pluginId: string,
  value: unknown,
  deps: {
    getGhost(id: string): InstalledGhost | null;
    handler: PluginTaskHandler | null;
    isCurrent: () => boolean;
    ensureAuthorized?: () => Promise<boolean>;
    ensureTargetsAuthorized?: () => Promise<boolean>;
    createPermissionModes?: (pluginId: string) => readonly PluginTaskPermissionMode[];
  },
): Promise<PluginTaskResult> {
  const permitted = () =>
    deps.isCurrent() &&
    hasPluginTaskApproval(deps.getGhost(pluginId));
  const error = (code: string, message: string, retryable = false, details: PluginTaskErrorDetails = {}): PluginTaskResult => ({
    ok: false,
    error: { code, message, retryable, ...details },
  });
  if (!validPluginTaskRequest(value)) return error('INVALID_REQUEST', 'Invalid task request');
  if (!permitted() && deps.ensureAuthorized) {
    try { await deps.ensureAuthorized(); } catch { }
  }
  if (!permitted()) return error('PERMISSION_DENIED', 'Plugin task capability is unavailable');
  const needsTargets = value.kind === 'imProjects' || value.kind === 'followImProject' ||
    value.kind === 'imProjectConfig' || value.kind === 'confirmImPermission' ||
    (value.kind === 'create' && value.imProject !== undefined);
  if (needsTargets && !hasPluginTargetApproval(deps.getGhost(pluginId)) &&
    deps.getGhost(pluginId)?.manifest.agent?.targets === true && deps.ensureTargetsAuthorized) {
    try { await deps.ensureTargetsAuthorized(); } catch { }
  }
  if (needsTargets && (!permitted() || !hasPluginTargetApproval(deps.getGhost(pluginId))))
    return error('PERMISSION_DENIED', 'Shared IM projects require agent.targets approval');
  const declaresHiddenTasks = () => ghostDeclaresHiddenTasks(deps.getGhost(pluginId)?.manifest);
  if (((value.kind === 'create' && value.hidden === true) || value.kind === 'setHidden') && !declaresHiddenTasks())
    return error('PERMISSION_DENIED', 'Background tasks require agent.hiddenTasks in ghost.json');
  if (value.kind === 'capabilities')
    return {
      ok: true,
      data: {
        version: 1,
        experimental: true,
        operations: PLUGIN_TASK_OPERATIONS,
        targets: ['own-plugin-local-session'],
        maxPageSize: 100,
        exactRoute: true,
        remoteRoutes: true,
        pluginDefaultModel: true,
        sourceCallContext: true,
        invocationContext: true,
        messageContext: true,
        messageRelay: true,
        autoTitle: true,
        createPermissionMode: true,
        createPermissionModes: [...(deps.createPermissionModes?.(pluginId)
          ?? pluginTaskCreatePermissionModes(deps.getGhost(pluginId)?.manifest.showTaskPreferences, undefined))],
        teamWorkerPermissions: true,
        teamArchivedWorkers: true,
        fullAccessWriteRequest: true,
        runPreview: true,
        runProgress: true,
        followUps: true,
        imProjects: true,
        imProjectOverrides: true,
        imProjectRestore: true,
        companionImLanes: true,
        companionImGroupPluginTools: PLUGIN_IM_GROUP_TOOLS_SUPPORTED,
        messageAttachments: {
          kinds: PLUGIN_ATTACHMENT_KINDS, maxCount: PLUGIN_ATTACHMENT_MAX_COUNT, maxBytes: PLUGIN_ATTACHMENT_MAX_BYTES,
          maxItemBytes: PLUGIN_ATTACHMENT_MAX_ITEM_BYTES, attachmentOnly: true,
          contextMaxCount: PLUGIN_CONTEXT_ATTACHMENT_MAX_COUNT,
        },
        hiddenTasks: declaresHiddenTasks(),
      },
    };
  if (!deps.handler) return error('HOST_NOT_READY', 'Task service is not ready', true);
  try {
    const data = await deps.handler(pluginId, value);
    if (!permitted() || (needsTargets && !hasPluginTargetApproval(deps.getGhost(pluginId))))
      return error('PERMISSION_DENIED', 'Plugin task capability is unavailable');
    return { ok: true, data };
  } catch (err) {
    if (
      object(err) &&
      err.name === 'PluginTaskError' &&
      typeof err.code === 'string' &&
      typeof err.message === 'string'
    ) {
      return error(err.code, err.message, err.retryable === true, pluginTaskErrorDetails(err));
    }
    if ((['listBindings', 'setPairingCandidates', 'reportStatus', 'ensureLane', 'listLanes', 'resetLane', 'archiveLane', 'setLaneModel'].includes(value.kind) || 'lane' in value) && isIpcError(err)) {
      const code = err.code === 'NOT_FOUND' ? 'TASK_NOT_FOUND' : err.code === 'INVALID_PARAMS' ? 'INVALID_REQUEST' : err.code;
      return error(code, err.message);
    }
    return error(
      'HOST_NOT_READY',
      'Task operation could not be confirmed; reuse the same request key',
      true,
    );
  }
}

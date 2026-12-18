import { ghostCardSessionLinkId } from '@cindy/maker-shared/ghost-card-form';
import type { DecisionModelExecution } from './decisionModels.js';
export {
  GHOST_HOST_CAPABILITIES_PROTOCOL_VERSION,
  GHOST_SESSION_TASK_KINDS,
  buildGhostHostCapabilities,
  deriveGhostSessionContext,
  deriveGhostSessionTaskKind,
  toGhostSessionContextSnapshot,
  type BuildGhostHostCapabilitiesInput,
  type GhostHostCapabilitiesResult,
  type GhostHostCatalogServiceEntry,
  type GhostHostDeclaredToolService,
  type GhostHostFeatureFlags,
  type GhostHostKind,
  type GhostHostSurfaces,
  type GhostSessionContextInjected,
  type GhostSessionContextSnapshotInput,
  type GhostSessionRawSnapshot,
  type GhostSessionTaskKind,
} from '@cindy/plugin-protocol';
import { getGhostGithubReleaseRepository, declaredGhostHostToolGroups, isGhostCindyModelActionsDeclaration } from '@cindy/plugin-protocol';
import { isValidGhostNetworkHostPattern as isValidPluginNetworkHostPattern, ghostNetworkTargetMatches } from '@cindy/plugin-protocol';
export { ghostNetworkTargetMatches } from '@cindy/plugin-protocol';
import { isGhostNavIconPath, isSafeGhostRelativePath as isSafePluginUiPath, getPluginToolUi, validateWithStoredMcpApps, ghostMcpAppsValidationError, parseGhostMcpApps } from '@cindy/plugin-protocol';
import { type GhostUiBrowserFeature, pluginHasToolUi, pluginToolVisible, pluginUiDomains, pluginUiPermissionsExpand } from '@cindy/plugin-protocol';
import { composerPetApproval, getPluginHostUi, hostUiApprovalSubjects, HOST_UI_CAPABILITIES, isHostUiPosition, type GhostHostUi } from '@cindy/plugin-protocol';
import { GHOST_COMPOSER_STATE_EVENT, GHOST_COMPOSER_STATE_TOPIC, type GhostComposerState, type GhostSubscribeTopic } from '@cindy/plugin-protocol';
export { GHOST_SUBSCRIBE_TOPICS, type GhostSubscribeTopic } from '@cindy/plugin-protocol';
import { PLUGIN_APPEARANCE_FIELDS } from '@cindy/plugin-protocol/appearance';
import { parseGhostSecretCheck, type GhostSecretCheckDecl } from '@cindy/plugin-protocol';
import { parseGhostAgentSettings, type GhostAgentSetting } from '@cindy/plugin-protocol';
import { parseGhostRoutineEvents, type GhostRoutineEvents } from '@cindy/plugin-protocol';
import { parseGhostModelsNeeds, type GhostModelsNeeds } from '@cindy/plugin-protocol';
import { activeGhostHarnesses, parseGhostHarnesses, type GhostHarnessDecl } from '@cindy/plugin-protocol';
import { ghostFileOpenerWithinCap, parseGhostFileOpener, type GhostFileOpenerDecl } from '@cindy/plugin-protocol';
export type { GhostFileOpenerDecl } from '@cindy/plugin-protocol';
export type { GhostHarnessDecl } from '@cindy/plugin-protocol';
export type { GhostModelRoute } from '@cindy/plugin-protocol';
import type { GhostModelRoute } from '@cindy/plugin-protocol';
import { parseGhostSystemPromptFragments, type GhostSystemPromptFragment, type GhostContextBlock, type GhostMemoryEntry } from '@cindy/plugin-protocol';
import { parseMailReader } from '@cindy/maker-shared/mail-message';
import { isPluginModelSelection, parsePluginAuthorizationRequest, type PluginAuthorizationRequest, type PluginAuthorizationResult, type PluginModelSelection } from '@cindy/device-link';
import {
  type GhostRecommendation,
  GHOST_LOCALES,
  GHOST_MANIFEST_SUMMARY_MAX_CHARS,
  GHOST_OAUTH_SCOPES_MAX,
  GHOST_TOOLS_MAX,
  isValidCindyVersion,
  selectGhostReadmePath,
  validateGhostReadmeDeclaration,
  type GhostLocale,
  type GhostManifestLocales,
} from '@cindy/plugin-protocol';
import { PLUGIN_STORAGE_PART_RE } from './pluginStoragePartPattern.js';
import { PLUGIN_TASK_PERMISSION_MODES } from './pluginTasks.js';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, isClassicalLocale, modernLocaleOf, type SupportedLocale } from './locale';

export const GHOST_MANIFEST_FILE = 'ghost.json';
export const GHOST_MANIFEST_MAX_BYTES = 256 * 1024;

export const GHOST_INSTALL_MANIFEST_MAX_BYTES = 256 * 1024;

export { GHOST_MANIFEST_SUMMARY_MAX_CHARS };

export const CINDY_FILE_EXT = '.cindy';

export const GHOST_PANEL_KIND_PREFIX = 'ghost:';

export const GHOST_SCHEME = 'cindy-ghost';

export const GHOST_PARTITION_PREFIX = 'cindy-ghost-';

export function ghostPartition(id: string): string {
  return `${GHOST_PARTITION_PREFIX}${id}`;
}


export function parseGhostPartition(partition: unknown): string | null {
  if (typeof partition !== 'string' || !partition.startsWith(GHOST_PARTITION_PREFIX)) return null;
  const id = partition.slice(GHOST_PARTITION_PREFIX.length);
  return PLUGIN_STORAGE_PART_RE.test(id) ? id : null;
}

const GHOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

const LEGACY_GHOST_SLOTS = [
  'subscribe',
  'tool',
  'card',
  'panel',
  'main-view',
  'task-view',
  'cindy',
  'agent',
  'node',
  'network',
  'notify',
  'badge',
  'confirm',
  'form',
  'fs',
  'library',
  'device-sync',
  'session-context',
  'pick',
  'preview',
  'skill',
  'workspace',
  'ios-simulator',
  'live-screen',
] as const;
type LegacyGhostSlot = string;

const GHOST_SLOT_NAME_RE = /^[a-z][a-z0-9._:-]{0,127}$/;

export interface GhostCardNeeds {
  externalLinks?: boolean;
}

export interface GhostAgentNeeds {
  hostTools?: string[];
  background?: boolean;
  errand?: boolean;
  tasks?: boolean;
  targets?: boolean;
  delegation?: boolean;
  hiddenTasks?: boolean;
  schedule?: boolean;
  observe?: boolean;
  companions?: boolean;
  modelPreferences?: boolean;
  checks?: boolean;
  checkSources?: string[];
}

export const GHOST_NODE_PROTOCOLS = ['json-rpc-stdio', 'mcp-stdio'] as const;
export type GhostNodeProtocol = (typeof GHOST_NODE_PROTOCOLS)[number];

export const GHOST_NODE_LIFECYCLES = ['on-demand', 'resident'] as const;
export type GhostNodeLifecycle = (typeof GHOST_NODE_LIFECYCLES)[number];

export const GHOST_NODE_MAX_SECRET_BINDINGS = 4;
export const GHOST_NODE_MAX_SECRET_METHODS = 16;
const GHOST_NODE_MCP_RESERVED_METHODS = new Set(['initialize', 'notifications/initialized']);

export function isGhostNodeMcpReservedMethod(method: string): boolean {
  return GHOST_NODE_MCP_RESERVED_METHODS.has(method);
}

export interface GhostNodeSecretBinding {
  oauthSecret?: string;
  key: string;
  label: string;
  methods: string[];
  entry?: string;
  hint?: string;
  url?: string;
}

export interface GhostNodeNeeds {
  entry: string;
  protocol: GhostNodeProtocol;
  lifecycle?: GhostNodeLifecycle;
  idleTimeoutSeconds?: number;
  entries?: string[];
  childSpawn?: boolean;
  inheritEnv?: boolean;
  secretBindings?: GhostNodeSecretBinding[];
}

export const GHOST_NODE_MAX_EXTRA_ENTRIES = 4;

export const GHOST_NODE_MAX_CHILDREN_PER_GHOST = 4;
export const GHOST_NODE_CHILD_MAX_ARGS = 16;
export const GHOST_NODE_CHILD_ARG_MAX_CHARS = 2048;
export const GHOST_NODE_CHILD_CHUNK_MAX_B64_CHARS = 1024 * 1024;
export const GHOST_NODE_CHILD_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

export const GHOST_NODE_CHILD_MODE_FLAG = '__cindy-node-child__';

export const GHOST_NODE_STDIO_B64_MAX_CHARS = 2 * 1024 * 1024;

export type GhostNodeChildToHostMessage =
  | (Omit<GhostPipeHostToolRequest, 'callId'> & { reqId: string; rpcId?: string })
  | { type: 'network-request'; reqId: string; request: Record<string, unknown> }
  | { type: 'authenticated-fetch'; reqId: string; rpcId: string; authorization: string; request: Record<string, unknown> }
  | { type: 'plugin-authorize'; reqId: string; rpcId: string; request: PluginAuthorizationRequest }
  | { type: 'device-authorize'; reqId: string; rpcId: string; url: string }
  | { type: 'spawn-child'; reqId: string; entry: string; args?: string[]; rpcId?: string }
  | { type: 'child-stdin'; childId: string; b64: string }
  | { type: 'child-stdin-end'; childId: string }
  | { type: 'child-kill'; childId: string };

export type GhostNodeChildToWorkerMessage =
  | { type: 'node-host-result'; reqId: string; ok: boolean; result?: unknown }
  | { type: 'plugin-authorize-result'; reqId: string; ok: boolean; result?: PluginAuthorizationResult }
  | { type: 'device-authorize-result'; reqId: string; ok: boolean }
  | { type: 'spawn-child-result'; reqId: string; ok: true; childId: string; pid?: number }
  | { type: 'spawn-child-result'; reqId: string; ok: false; message: string }
  | { type: 'child-stdout'; childId: string; b64: string }
  | { type: 'child-stderr'; childId: string; b64: string }
  | { type: 'child-exit'; childId: string; code: number | null };

function isChildId(v: unknown): v is string {
  return typeof v === 'string' && GHOST_NODE_CHILD_ID_RE.test(v);
}

export function parseGhostNodeChildToHostMessage(raw: unknown): GhostNodeChildToHostMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m.type === 'network-request') {
    if (Object.keys(m).sort().join(',') !== 'reqId,request,type' || !isChildId(m.reqId) ||
        !m.request || typeof m.request !== 'object' || Array.isArray(m.request)) return null;
    if (!isGhostNodeNetworkRequestWithinLimit(m.request as Record<string, unknown>)) return null;
    return { type: m.type, reqId: m.reqId, request: m.request as Record<string, unknown> };
  }
  if (m.type === 'host-tool-request') {
    const keys = Object.keys(m).sort().join(',');
    const hasRpcId = keys === 'args,reqId,rpcId,server,tool,type';
    if ((!hasRpcId && keys !== 'args,reqId,server,tool,type') || !isChildId(m.reqId) ||
      (hasRpcId && (typeof m.rpcId !== 'string' || !/^\d{1,16}$/.test(m.rpcId))) ||
      typeof m.server !== 'string' || typeof m.tool !== 'string' || !m.args || typeof m.args !== 'object' || Array.isArray(m.args)) return null;
    try { JSON.stringify(m.args); } catch { return null; }
    return {
      type: m.type, reqId: m.reqId, server: m.server, tool: m.tool, args: m.args as Record<string, unknown>,
      ...(hasRpcId ? { rpcId: m.rpcId as string } : {}),
    };
  }
  if (m.type === 'authenticated-fetch') {
    if (!isChildId(m.reqId) || typeof m.rpcId !== 'string' || !/^\d{1,16}$/.test(m.rpcId)) return null;
    if (Object.keys(m).sort().join(',') !== 'authorization,reqId,request,rpcId,type'
      || typeof m.authorization !== 'string' || !/^Bearer [A-Za-z0-9._~+\/=-]{1,8192}$/.test(m.authorization)
      || !m.request || typeof m.request !== 'object' || Array.isArray(m.request)
      || JSON.stringify(m.request).length > 65536) return null;
    return { type: m.type, reqId: m.reqId, rpcId: m.rpcId, authorization: m.authorization,
      request: m.request as Record<string, unknown> };
  }
  if (m.type === 'plugin-authorize') {
    if (Object.keys(m).sort().join(',') !== 'reqId,request,rpcId,type'
      || !isChildId(m.reqId) || typeof m.rpcId !== 'string' || !/^\d{1,16}$/.test(m.rpcId)) return null;
    try { return { type: m.type, reqId: m.reqId, rpcId: m.rpcId, request: parsePluginAuthorizationRequest(m.request) }; }
    catch { return null; }
  }
  if (m.type === 'device-authorize') {
    if (
      Object.keys(m).sort().join(',') !== 'reqId,rpcId,type,url' ||
      !isChildId(m.reqId) ||
      typeof m.rpcId !== 'string' ||
      !/^\d{1,16}$/.test(m.rpcId) ||
      typeof m.url !== 'string' ||
      m.url.length > 8192
    )
      return null;
    return { type: 'device-authorize', reqId: m.reqId, rpcId: m.rpcId, url: m.url };
  }
  if (m.type === 'spawn-child') {
    if (!isChildId(m.reqId) || typeof m.entry !== 'string') return null;
    if (m.rpcId !== undefined && (typeof m.rpcId !== 'string' || !/^\d{1,16}$/.test(m.rpcId))) return null;
    if (m.args !== undefined) {
      if (!Array.isArray(m.args) || m.args.length > GHOST_NODE_CHILD_MAX_ARGS) return null;
      for (const arg of m.args) {
        if (typeof arg !== 'string' || arg.length > GHOST_NODE_CHILD_ARG_MAX_CHARS) return null;
      }
    }
    return {
      type: 'spawn-child',
      reqId: m.reqId,
      entry: m.entry,
      ...(typeof m.rpcId === 'string' ? { rpcId: m.rpcId } : {}),
      ...(m.args !== undefined ? { args: m.args as string[] } : {}),
    };
  }
  if (m.type === 'child-stdin') {
    if (!isChildId(m.childId)) return null;
    if (typeof m.b64 !== 'string' || m.b64.length > GHOST_NODE_CHILD_CHUNK_MAX_B64_CHARS) {
      return null;
    }
    return { type: 'child-stdin', childId: m.childId, b64: m.b64 };
  }
  if (m.type === 'child-stdin-end' || m.type === 'child-kill') {
    if (!isChildId(m.childId)) return null;
    return { type: m.type, childId: m.childId };
  }
  return null;
}

export const GHOST_LAUNCH_MODES = ['on-demand', 'resident'] as const;
export type GhostLaunchMode = (typeof GHOST_LAUNCH_MODES)[number];

export const GHOST_PANEL_POSITIONS = ['left', 'right', 'top', 'bottom', 'tab'] as const;
export type GhostPanelPosition = (typeof GHOST_PANEL_POSITIONS)[number];

export interface GhostPanelDecl {
  title?: string;
  position?: GhostPanelPosition;
  html: string;
  minWidth?: number;
  defaultFraction?: number;
  systemButtons?: { maximize?: boolean; detach?: boolean; minimize?: boolean };
}

export const GHOST_MAIN_VIEW_ICONS = [
  'puzzle',
  'globe',
  'code',
  'folder',
  'database',
  'chart-column',
  'image',
  'message-circle',
  'calendar-days',
] as const;
export type GhostMainViewIcon = (typeof GHOST_MAIN_VIEW_ICONS)[number];

export const GHOST_MAIN_VIEW_OPEN_MODES = ['page', 'sidebar', 'window'] as const;
export type GhostMainViewOpenMode = (typeof GHOST_MAIN_VIEW_OPEN_MODES)[number];
export const GHOST_TAB_SIDES = ['left', 'right', 'top', 'bottom'] as const;
export type GhostTabSide = (typeof GHOST_TAB_SIDES)[number];

export interface GhostMainViewDecl {
  title?: string;
  icon?: GhostMainViewIcon;
  preferredIcon?: string;
  navIcon?: string;
  html: string;
  open?: GhostMainViewOpenMode;
  side?: GhostTabSide;
  multiple?: true;
}

export interface GhostTaskViewDecl {
  title?: string;
  html: string;
  remote?: true;
}

export interface GhostToolDecl {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
  exposure?: 'startup';
  approval?: 'auto' | 'each-call';
}

export const GHOST_MODEL_IMAGE_ACTIONS = ['generate', 'edit'] as const;
export type GhostModelImageAction = (typeof GHOST_MODEL_IMAGE_ACTIONS)[number];

export const GHOST_MODEL_VIDEO_ACTIONS = ['generate', 'edit'] as const;
export type GhostModelVideoAction = (typeof GHOST_MODEL_VIDEO_ACTIONS)[number];

export const GHOST_CINDY_MEDIA_ACTIONS = ['deposit'] as const;
export type GhostCindyMediaAction = (typeof GHOST_CINDY_MEDIA_ACTIONS)[number];

export const GHOST_CINDY_TEXT_ACTIONS = ['oneshot'] as const;
export type GhostCindyTextAction = (typeof GHOST_CINDY_TEXT_ACTIONS)[number];

export const GHOST_CINDY_MODELS_ACTIONS = ['decisions', 'rerank', 'media_request'] as const;
export type GhostCindyModelsAction = (typeof GHOST_CINDY_MODELS_ACTIONS)[number];

export function declaredGhostCindyModelActions(manifest: GhostManifest): GhostCindyModelsAction[] {
  const actions = manifest.cindy?.models;
  return isGhostCindyModelActionsDeclaration(actions) ? GHOST_CINDY_MODELS_ACTIONS.filter(action => actions.includes(action)) : [];
}

export function ghostCindyModelActionApproved(ghost: InstalledGhost | null | undefined, action: GhostCindyModelsAction): boolean {
  return ghost?.enabled === true && ghost.approval?.state === 'approved' &&
    ghost.approvedCindyModelActions?.includes(action) === true && declaredGhostCindyModelActions(ghost.manifest).includes(action);
}

export const GHOST_CINDY_EMBED_ACTIONS = ['text'] as const;
export type GhostCindyEmbedAction = (typeof GHOST_CINDY_EMBED_ACTIONS)[number];

export const GHOST_CINDY_SEARCH_ACTIONS = ['web'] as const;
export type GhostCindySearchAction = (typeof GHOST_CINDY_SEARCH_ACTIONS)[number];

export interface GhostCindyNeeds {
  image?: GhostModelImageAction[];
  video?: GhostModelVideoAction[];
  media?: GhostCindyMediaAction[];
  text?: GhostCindyTextAction[];
  embed?: GhostCindyEmbedAction[];
  models?: GhostCindyModelsAction[];
  search?: GhostCindySearchAction[];
  oneshotModel?: string;
}

export const GHOST_TASK_EVENT_TOPICS = ['message', 'task-state', 'tool-execution', 'native-recovery', GHOST_COMPOSER_STATE_TOPIC] as const;
export type GhostTaskEventTopic = (typeof GHOST_TASK_EVENT_TOPICS)[number];
export function declaredGhostTaskEventTopics(manifest: Pick<GhostManifest, 'subscribe'>): GhostTaskEventTopic[] {
  return GHOST_TASK_EVENT_TOPICS.filter(topic => manifest.subscribe?.topics?.includes(topic));
}
export function ghostTaskEventApproved(ghost: InstalledGhost, topic: GhostSubscribeTopic): boolean {
  return !GHOST_TASK_EVENT_TOPICS.includes(topic as GhostTaskEventTopic) ||
    (ghost.enabled === true && ghost.approval?.state === 'approved' &&
      ghost.manifest.subscribe?.topics?.includes(topic) === true &&
      (topic !== GHOST_COMPOSER_STATE_TOPIC || ghostDeclaresComposerState(ghost.manifest)));
}

function ghostDeclaresComposerState(manifest: GhostManifest): boolean {
  const capabilities = getPluginHostUi(manifest)?.capabilities;
  return capabilities?.includes('draft') === true && capabilities.includes('context');
}

export const GHOST_MESSAGE_HOOKS = ['will-user-message', 'will-assistant-message'] as const;
export type GhostMessageHook = (typeof GHOST_MESSAGE_HOOKS)[number];

export const GHOST_CONTROL_POINT_FAILURE_ACTIONS = ['allow', 'skip', 'block'] as const;
export const GHOST_OPTIMIZING_FAILURE_ACTIONS = ['allow', 'skip-optimization', 'block'] as const;

export const GHOST_FAILURE_ACTIONS = [
  ...GHOST_CONTROL_POINT_FAILURE_ACTIONS,
  ...GHOST_OPTIMIZING_FAILURE_ACTIONS,
] as const;
export type GhostControlPointFailureAction = (typeof GHOST_FAILURE_ACTIONS)[number];
export type GhostOptimizingFailureAction = (typeof GHOST_OPTIMIZING_FAILURE_ACTIONS)[number];

export type GhostControlPointAction = 'allow' | 'skip' | 'block' | 'route' | 'transform' | 'context' | 'memories' | 'tool';

export interface GhostControlPointSpec {
  actions: readonly GhostControlPointAction[];
  failureActions: readonly GhostControlPointFailureAction[];
  defaultOnFailure: GhostControlPointFailureAction;
  timeoutMs: number;
  permissionKey: string;
  labelKey: string;
  detailKey: string;
}

export const GHOST_CONTROL_POINTS = {
  'will-schedule-run': {
    actions: ['allow', 'skip', 'block'],
    failureActions: ['allow', 'skip', 'block'],
    defaultOnFailure: 'block',
    timeoutMs: 30_000,
    permissionKey: 'subscribe:hooks:schedule-run',
    labelKey: 'subscribeScheduleRun',
    detailKey: 'subscribeScheduleRunDetail',
  },
  'will-routine-run': {
    actions: ['allow', 'skip', 'block'],
    failureActions: ['allow', 'skip', 'block'],
    defaultOnFailure: 'block',
    timeoutMs: 30_000,
    permissionKey: 'subscribe:hooks:routine-run',
    labelKey: 'subscribeRoutineRun',
    detailKey: 'subscribeRoutineRunDetail',
  },
  'will-start-task': {
    actions: ['allow', 'route'],
    failureActions: ['allow'],
    defaultOnFailure: 'allow',
    timeoutMs: 8_000,
    permissionKey: 'subscribe:hooks:start-task',
    labelKey: 'subscribeStartTask',
    detailKey: 'subscribeStartTaskDetail',
  },
  'will-start-turn': {
    actions: ['allow', 'route', 'skip', 'block'],
    failureActions: ['allow', 'skip', 'block'],
    defaultOnFailure: 'block',
    timeoutMs: 1_000,
    permissionKey: 'subscribe:hooks:start-turn',
    labelKey: 'subscribeStartTurn',
    detailKey: 'subscribeStartTurnDetail',
  },
  'will-model-request': {
    actions: ['allow', 'route', 'transform', 'skip', 'block'],
    failureActions: ['allow', 'skip', 'block', 'skip-optimization'],
    defaultOnFailure: 'block',
    timeoutMs: 1_000,
    permissionKey: 'subscribe:hooks:model-request',
    labelKey: 'subscribeModelRequest',
    detailKey: 'subscribeModelRequestDetail',
  },
  'will-compose-context': {
    actions: ['allow', 'context', 'skip', 'block'], failureActions: ['allow', 'skip', 'block'],
    defaultOnFailure: 'block', timeoutMs: 2_000, permissionKey: 'subscribe:hooks:compose-context',
    labelKey: 'subscribeComposeContext', detailKey: 'subscribeComposeContextDetail',
  },
  'will-search-memory': {
    actions: ['allow', 'memories'], failureActions: ['allow'],
    defaultOnFailure: 'allow', timeoutMs: 1_500, permissionKey: 'subscribe:hooks:search-memory',
    labelKey: 'subscribeSearchMemory', detailKey: 'subscribeSearchMemoryDetail',
  },
  'system-prompt': {
    actions: ['allow'], failureActions: ['allow', 'skip', 'block'], defaultOnFailure: 'block', timeoutMs: 8_000,
    permissionKey: 'system-prompt', labelKey: 'systemPrompt', detailKey: 'systemPromptDetail',
  },
  'will-tool-call': {
    actions: ['allow', 'block', 'tool'], failureActions: ['allow', 'block'],
    defaultOnFailure: 'block', timeoutMs: 1_000, permissionKey: 'subscribe:hooks:tool-call',
    labelKey: 'subscribeToolCall', detailKey: 'subscribeToolCallDetail',
  },
  'did-tool-result': {
    actions: ['allow', 'block', 'tool'],
    failureActions: GHOST_OPTIMIZING_FAILURE_ACTIONS,
    defaultOnFailure: 'block', timeoutMs: 1_000, permissionKey: 'subscribe:hooks:tool-result',
    labelKey: 'subscribeToolResult', detailKey: 'subscribeToolResultDetail',
  },
} as const satisfies Record<string, GhostControlPointSpec>;
export type GhostControlPointId = keyof typeof GHOST_CONTROL_POINTS;
export const GHOST_CONTROL_POINT_IDS = Object.keys(GHOST_CONTROL_POINTS) as GhostControlPointId[];

export function isGhostControlPointId(value: unknown): value is GhostControlPointId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(GHOST_CONTROL_POINTS, value);
}

export function declaredAutoApproveTools(manifest: Pick<GhostManifest, 'tools'>): string[] {
  return (manifest.tools ?? []).filter((tool) => tool.approval === 'auto').map((tool) => tool.name);
}

export function declaredGhostControlPoints(manifest: Pick<GhostManifest, 'subscribe' | 'systemPrompt'>): GhostControlPointId[] {
  const points = (manifest.subscribe?.hooks ?? []).filter((point): point is Exclude<GhostControlPointId, 'system-prompt'> => isGhostControlPointId(point) && point !== 'system-prompt');
  return manifest.systemPrompt?.length ? [...points, 'system-prompt'] : points;
}

export function isGhostRuntimeControlPoint(point: string): boolean {
  return point === 'will-start-turn' || point === 'will-model-request' || point === 'will-compose-context'
    || point === 'will-search-memory' || point === 'system-prompt'
    || point === 'will-tool-call' || point === 'did-tool-result';
}

export function ghostControlPointActive(
  ghost: Pick<InstalledGhost, 'enabled' | 'manifest' | 'approval' | 'approvedControlPoints'>,
  point: GhostControlPointId,
): boolean {
  return ghost.enabled && declaredGhostControlPoints(ghost.manifest).includes(point) &&
    (isGhostRuntimeControlPoint(point) ? ghost.approval?.state === 'approved'
      : ghost.approvedControlPoints?.includes(point) === true);
}

export const GHOST_SUBSCRIBE_HOOKS = [...GHOST_MESSAGE_HOOKS, ...GHOST_CONTROL_POINT_IDS] as const;
export type GhostSubscribeHook = GhostMessageHook | GhostControlPointId;

export interface GhostSubscribeNeeds {
  topics?: GhostSubscribeTopic[];
  hooks?: GhostSubscribeHook[];
  defaultOn?: true;
  remote?: GhostRemotePluginPoint[];
}

export const GHOST_REMOTE_PLUGIN_POINTS = ['usage', 'tool-approval'] as const;
export type GhostRemotePluginPoint = (typeof GHOST_REMOTE_PLUGIN_POINTS)[number];

export function declaredGhostRemotePoints(manifest: Pick<GhostManifest, 'subscribe'>): GhostRemotePluginPoint[] {
  const subscribe = manifest.subscribe;
  return GHOST_REMOTE_PLUGIN_POINTS.filter((point) => subscribe?.remote?.includes(point) === true &&
    (point === 'usage' ? subscribe.topics?.includes('turn') : subscribe.hooks?.includes('will-tool-call')) === true);
}

export function ghostRemotePointActive(
  ghost: Pick<InstalledGhost, 'enabled' | 'manifest' | 'approval' | 'approvedRemotePoints'>,
  point: GhostRemotePluginPoint,
): boolean {
  return ghost.enabled === true && ghost.approval?.state === 'approved' &&
    declaredGhostRemotePoints(ghost.manifest).includes(point) && ghost.approvedRemotePoints?.includes(point) === true;
}

export const GHOST_RUNTIME_DEFAULT_ON_HOOKS: readonly GhostSubscribeHook[] = ['will-model-request', 'did-tool-result'];

export const GHOST_NETWORK_MAX_HOSTS = 8;
export const GHOST_NETWORK_MAX_SECRETS = 6;
export const GHOST_NETWORK_MAX_CONNECTION_DECLS = 2;
export const GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL = 8;

export function isValidGhostNetworkHostPattern(p: unknown): p is string {
  return isValidPluginNetworkHostPattern(p);
}

export function ghostNetworkHostMatches(pattern: string, hostname: string): boolean {
  if (pattern.startsWith('*.'))
    return hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1;
  return hostname === pattern;
}

export function ghostNetworkHostPatternWithinCap(actual: string, reviewed: string): boolean {
  if (actual.includes('://')) return ghostNetworkTargetMatches(reviewed, new URL(actual));
  if (reviewed.includes('://')) return false;
  if (!actual.startsWith('*.')) return ghostNetworkHostMatches(reviewed, actual);
  if (!reviewed.startsWith('*.')) return false;
  return ghostNetworkHostMatches(reviewed, `cap-probe.${actual.slice(2)}`);
}

export interface GhostSecretInjectDecl {
  hosts?: string[];
  header: string;
  format: string;
}

export const GHOST_SECRET_EXCHANGE_CONTENT_TYPES = [
  'application/json',
  'application/x-www-form-urlencoded',
] as const;
export type GhostSecretExchangeContentType = (typeof GHOST_SECRET_EXCHANGE_CONTENT_TYPES)[number];

export const GHOST_SECRET_EXCHANGE_BODY_MAX_CHARS = 2048;
export const GHOST_SECRET_EXCHANGE_TTL_DEFAULT_S = 3600;
export const GHOST_SECRET_EXCHANGE_TTL_MIN_S = 60;
export const GHOST_SECRET_EXCHANGE_TTL_MAX_S = 30 * 24 * 3600;
export const GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

export const GHOST_OAUTH_IDENTITY_TEMPLATE_PLACEHOLDER_RE = /\{([^{}]*)\}/g;
export const GHOST_OAUTH_IDENTITY_TEMPLATE_MAX_CHARS = 200;

export interface GhostSecretExchangeDecl {
  url: string;
  bodyFormat: string;
  contentType?: GhostSecretExchangeContentType;
  tokenPath: string;
  ttlSeconds?: number;
}

export { GHOST_OAUTH_SCOPES_MAX };
export const GHOST_OAUTH_CLIENT_ID_ALTERNATIVES_MAX = 8;
export const GHOST_OAUTH_EXTRA_PARAMS_MAX = 8;
export const GHOST_OAUTH_RESERVED_AUTHORIZE_PARAMS: readonly string[] = [
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'scope',
  'code_challenge',
  'code_challenge_method',
];

export const GHOST_OAUTH_SCOPE_PARAMS = ['scope', 'user_scope'] as const;
export type GhostOauthScopeParam = (typeof GHOST_OAUTH_SCOPE_PARAMS)[number];

export interface GhostSecretOauthDecl {
  authorizeUrl: string;
  tokenUrl: string;
  deviceAuthorizationUrl?: string;
  clientId?: string;
  clientIdAlternatives?: string[];
  clientSecret?: string;
  scopes?: string[];
  scopeDelimiter?: ',';
  scopeParam?: GhostOauthScopeParam;
  pkce?: boolean;
  extraAuthorizeParams?: Record<string, string>;
  identity?: { url: string; labelPath: string; displayTemplate?: string; avatarPath?: string };
  redirectPort?: number;
  tokenBroker?: string;
  brokerBounce?: { path: string; callbackPath: string };
}

export const GHOST_OAUTH_TOKEN_BROKER_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export const GHOST_OAUTH_BOUNCE_PATH_RE = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

export const GHOST_SECRET_SOURCES = [
  'user',
  'login-email',
  'oauth',
  'gh-cli',
  'oidc-token',
] as const;
export type GhostSecretSource = (typeof GHOST_SECRET_SOURCES)[number];

export interface GhostSecretDecl {
  key: string;
  label: string;
  source?: GhostSecretSource;
  hint?: string;
  url?: string;
  inject: GhostSecretInjectDecl;
  exchange?: GhostSecretExchangeDecl;
  check?: GhostSecretCheckDecl;
  oauth?: GhostSecretOauthDecl;
  input?: 'ghost';
}

export const GHOST_CONNECTION_SOURCES = ['user', 'glab-cli'] as const;
export type GhostConnectionSource = (typeof GHOST_CONNECTION_SOURCES)[number];

export interface GhostConnectionDecl {
  key: string;
  label: string;
  source?: GhostConnectionSource;
  hint?: string;
  inject: { header: string; format: string };
  maxConnections?: number;
}

export interface GhostNetworkNeeds {
  hosts: string[];
  secrets?: GhostSecretDecl[];
  connections?: GhostConnectionDecl[];
}

export const GHOST_PREVIEW_MAX_HOSTS = 4;
export const GHOST_PREVIEW_URL_MAX_CHARS = 2048;
export const GHOST_PREVIEW_OPEN_MIN_INTERVAL_MS = 5000;

export const GHOST_SCHEDULE_DRAFT_MIN_INTERVAL_MS = 15_000;
export const GHOST_SCHEDULE_DRAFT_NAME_MAX_CHARS = 60;
export const GHOST_SCHEDULE_DRAFT_PROMPT_MAX_CHARS = 2000;
export const GHOST_SCHEDULE_DRAFT_MIN_INTERVAL_SUGGESTION_MS = 30 * 60_000;

export interface GhostPreviewNeeds {
  hosts: string[];
}

export const GHOST_PREVIEW_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
]);

export const GHOST_BROWSER_EXTENSION_PROTOCOL = 'cindy-browser-extension/3';
export const GHOST_BROWSER_EXTENSION_MAX_IDS = 8;
export const GHOST_BROWSER_EXTENSION_ID_RE = /^[a-p]{32}$/;
export const GHOST_BROWSER_EXTENSION_NATIVE_HOST_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;

export interface GhostBrowserExtensionNeeds {
  protocol: typeof GHOST_BROWSER_EXTENSION_PROTOCOL;
  extensionIds: string[];
  nativeHost?: { name: string; binary: string };
  pageControl?: true;
  pageControlReplaces?: { tools: string[]; manual?: string[] };
}

export const GHOST_SKILL_MAX_ITEMS = 4;
export const GHOST_SKILL_MD_MAX_BYTES = 64 * 1024;
export const GHOST_SKILL_NAME_MAX_CHARS = 64;
export const GHOST_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const GHOST_MANUAL_MAX_ITEMS = 8;
export const GHOST_MANUAL_ENTRY_FILE = 'MANUAL.md';
export const GHOST_MANUAL_MD_MAX_BYTES = 64 * 1024;
export const GHOST_MANUAL_DESCRIPTION_MAX_CHARS = GHOST_MANIFEST_SUMMARY_MAX_CHARS;

export interface GhostSkillItem {
  dir: string;
  name: string;
  description: string;
}

export interface GhostSkillNeeds {
  items: GhostSkillItem[];
}

export interface GhostManualItem {
  dir: string;
  name: string;
  description: string;
}

export interface GhostManualNeeds {
  items: GhostManualItem[];
}

export function ghostPreviewUrlAllowed(manifest: GhostManifest, rawUrl: string): boolean {
  if (
    typeof rawUrl !== 'string' ||
    rawUrl.length === 0 ||
    rawUrl.length > GHOST_PREVIEW_URL_MAX_CHARS
  ) {
    return false;
  }
  const hosts = manifest.preview?.hosts ?? [];
  if (hosts.length === 0) return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.username !== '' || url.password !== '') return false;
  const hostname = url.hostname.toLowerCase();
  const isLoopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) return false;
  return hosts.some((pattern) => ghostNetworkHostMatches(pattern, hostname));
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function ghostLoopbackOrigin(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > GHOST_PREVIEW_URL_MAX_CHARS) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol !== 'http:' && url.protocol !== 'ws:') return null;
  const hostname = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(hostname)) return null;
  return `${hostname}:${url.port || '80'}`;
}

export function ghostPanelLoopbackEmbedAllowed(manifest: GhostManifest): boolean {
  if (!(manifest.panel || manifest.mainView || manifest.taskView) || !manifest.node) return false;
  return (manifest.preview?.hosts ?? []).some((host) => host === 'localhost' || host === '127.0.0.1');
}

export function ghostExternalLinkUrls(manifest: GhostManifest): string[] {
  return [...(manifest.network?.secrets ?? []), ...(manifest.node?.secretBindings ?? [])]
    .map((s) => s.url)
    .filter((url): url is string => typeof url === 'string' && url.length > 0);
}

export const GHOST_NETWORK_FORBIDDEN_INJECT_HEADERS: readonly string[] = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'cookie',
  'origin',
  'referer',
  'content-type',
];

export const GHOST_SETUP_MAX_GROUPS = 8;
export const GHOST_SETUP_MAX_HOST_GROUPS = 2;
export const GHOST_SETUP_MAX_ITEMS_PER_GROUP = 8;
export const GHOST_SETUP_MAX_STEPS =
  (GHOST_SETUP_MAX_GROUPS + GHOST_SETUP_MAX_HOST_GROUPS) * GHOST_SETUP_MAX_ITEMS_PER_GROUP;
export const GHOST_SETUP_MAX_HOST_STEPS = 8;
export const GHOST_SETUP_MAX_INTERACTION_STEPS = GHOST_SETUP_MAX_STEPS + GHOST_SETUP_MAX_HOST_STEPS;
export const GHOST_SETUP_KV_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export type GhostSetupRequirement =
  | { kind: 'secret'; key: string }
  | { kind: 'connection'; key: string }
  | { kind: 'kv'; key: string; label: string };

export interface GhostSetupGroup {
  anyOf: GhostSetupRequirement[];
}

export interface GhostSetupDecl {
  requires: GhostSetupGroup[];
}

export interface GhostSetupStatusItem {
  ref: string;
  label: string;
  kind: 'key' | 'oauth' | 'connection' | 'kv';
}

export interface GhostSetupStatus {
  ready: boolean;
  missingGroups: GhostSetupStatusItem[][];
  reauth: GhostSetupStatusItem[];
}

export type GhostSetupRequirementKind =
  'oauth' | 'secret' | 'connection' | 'plugin_config' | 'client_config';

export type GhostSetupRequirementState = 'missing' | 'expired' | 'satisfied';

export type GhostSetupActionKind =
  | 'oauth_connect'
  | 'open_plugin_settings'
  | 'manage_connection'
  | 'open_client_settings'
  | 'inline_form';

export const GHOST_SECRET_VALUE_MAX_CHARS = 4096;

export interface GhostSetupInlineSecretField {
  id: 'value';
  type: 'secret';
  label: string;
  description?: string;
  placeholder?: string;
  externalLink?: {
    url: string;
  };
  required: true;
  maxLength: number;
}

export type GhostSetupAllowedAction =
  | {
      id: string;
      kind: Exclude<GhostSetupActionKind, 'inline_form'>;
    }
  | {
      id: string;
      kind: 'inline_form';
      form: {
        fields: [GhostSetupInlineSecretField];
      };
    };

export interface GhostSetupAssessmentItem {
  ref: string;
  kind: GhostSetupRequirementKind;
  label: string;
  description?: string;
  state: GhostSetupRequirementState;
  actions: GhostSetupAllowedAction[];
}

export interface GhostSetupAssessmentGroup {
  id: string;
  mode: 'any_of';
  items: GhostSetupAssessmentItem[];
}

export interface GhostSetupReauthSuggest {
  ghostId: string;
  secretKey: string;
  missingScopes: string[];
  missingScopeCount: number;
  requirement: {
    ref: string;
    kind: 'oauth';
    label: string;
    action: {
      id: string;
      kind: 'oauth_connect';
    };
  };
}

export interface GhostSetupAssessment {
  state: 'ready' | 'required';
  revision: number;
  groups: GhostSetupAssessmentGroup[];
  reauthSuggest?: GhostSetupReauthSuggest;
}

export interface GhostSetupPlan {
  assessmentRevision: number;
  intro?: string;
  steps: Array<{
    id: string;
    requirementRefs: string[];
    title: string;
    description: string;
    actionId: string;
  }>;
}

export type GhostSetupStepPhase =
  | 'pending'
  | 'action_running'
  | 'waiting_external'
  | 'verifying'
  | 'satisfied'
  | 'failed'
  | 'cancelled';

export const GHOST_SETUP_ERROR_CODES = [
  'ACTION_FAILED',
  'ACTION_STALE',
  'AUTH_CANCELLED',
  'AUTH_FAILED',
  'AUTH_NETWORK',
  'AUTH_SERVICE_UNAVAILABLE',
  'INLINE_INVALID',
  'INLINE_UNAVAILABLE',
  'SAVE_FAILED',
  'WINDOW_CLOSED',
  'TARGET_UNAVAILABLE',
  'ASSESSMENT_FAILED',
  'TIMEOUT',
] as const;

export type GhostSetupErrorCode = (typeof GHOST_SETUP_ERROR_CODES)[number];

export function isGhostSetupErrorCode(value: unknown): value is GhostSetupErrorCode {
  return (
    typeof value === 'string' && (GHOST_SETUP_ERROR_CODES as readonly string[]).includes(value)
  );
}

export interface GhostManifest {
  systemPrompt?: GhostSystemPromptFragment[];
  mcpApps?: unknown;
  recommendations?: unknown;
  schemaVersion: 2 | 3;
  id: string;
  name: string;
  version: string;
  releaseNotes?: string;
  minCindyVersion?: string;
  author?: string;
  locales?: GhostManifestLocales;
  resolvedLocale?: SupportedLocale;
  description?: string;
  whenToUse?: string;
  readme?: GhostManifestLocales;
  icon?: string;
  kind: 'chip';
  entry: string;
  launch?: GhostLaunchMode;
  agent?: GhostAgentNeeds;
  node?: GhostNodeNeeds;
  settingsHtml?: string;
  mobile?: { channels: string[]; panel?: string; mainView?: string; settings?: string };
  settingsHeight?: number;
  showTaskPreferences?: boolean;
  imEntrance?: boolean;
  imEntranceMetadata?: { name: string };
  githubRelease?: unknown;
  card?: GhostCardNeeds;
  mail?: true;
  mailReader?: import('@cindy/maker-shared/mail-message').MailReaderDeclaration;
  tools?: GhostToolDecl[];
  agentSettings?: GhostAgentSetting[];
  cindy?: GhostCindyNeeds;
  subscribe?: GhostSubscribeNeeds;
  routineEvents?: GhostRoutineEvents;
  models?: GhostModelsNeeds;
  harnesses?: GhostHarnessDecl[];
  fileOpener?: GhostFileOpenerDecl;
  network?: GhostNetworkNeeds;
  preview?: GhostPreviewNeeds;
  browserExtension?: GhostBrowserExtensionNeeds;
  skill?: GhostSkillNeeds;
  manual?: GhostManualNeeds;
  setup?: GhostSetupDecl;
  command?: string;
  keywords?: string[];
  panel?: GhostPanelDecl;
  mainView?: GhostMainViewDecl;
  taskView?: GhostTaskViewDecl;
  notify?: true;
  badge?: true;
  confirm?: true;
  form?: true;
  fs?: true;
  library?: true;
  deviceSync?: true;
  sessionContext?: true;
  pick?: true;
  workspace?: true;
  iosSimulator?: true;
  liveScreen?: true;
  [key: string]: unknown;
}

export interface GhostManifestLocaleResource {
  name?: string;
  description?: string;
  whenToUse?: string;
  tools?: Record<
    string,
    {
      description: string;
      parameters?: Record<string, { title?: string; description?: string }>;
    }
  >;
  panel?: { title: string };
  mainView?: { title: string };
  taskView?: { title: string };
  network?: {
    secrets?: Record<string, { label: string; hint?: string }>;
    connections?: Record<string, { label: string; hint?: string }>;
  };
  node?: {
    secretBindings?: Record<string, { label: string; hint?: string }>;
  };
  setup?: {
    kv?: Record<string, { label: string }>;
  };
}

export const GHOST_LOCALE_MAX_BYTES = 64 * 1024;

export type GhostInstallApproval =
  { state: 'approved'; revision: string } | { state: 'legacy-unapproved' } | { state: 'invalid'; fingerprint?: string };

export function ghostInstallApprovalToken(approval: GhostInstallApproval | undefined): string {
  if (approval?.state === 'approved') return `approved:${approval.revision}`;
  return approval?.state ?? 'legacy-unapproved';
}

export function isGhostInstallApprovalToken(value: unknown): value is string {
  return (
    value === 'legacy-unapproved' ||
    value === 'invalid' ||
    (typeof value === 'string' &&
      /^approved:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value))
  );
}

export interface ConfirmedGhostUninstall {
  owner: import('./dataOwnerPush').DataOwnerPushStamp;
  physicalId: string;
  approval: string;
  fingerprint?: string;
  version: string;
}

export function ghostFallbackDisplayAuthor(ghost: Pick<InstalledGhost, 'manifest' | 'publishingSource'>): string | null {
  return ghost.publishingSource?.kind === 'public-market' ? null : ghost.manifest.author ?? null;
}

export interface InstalledGhost {
  navIconDataUrl?: string;
  navIconStaticDataUrl?: string;
  navIconPlaybackDurationMs?: number;
  byokManagedBy?: string[];
  byokBindingRequired?: true;
  defaultSidebarPlacement?: 'top';
  organizationAdopted?: true;
  installationSource?: import('@cindy/maker-shared/mcp-apps').PluginInstallationSource;
  publishingSource?:
    | { kind: 'local'; source: 'manual' | 'agent-forge' }
    | { kind: 'public-market'; pluginId: string }
    | { kind: 'unavailable' };
  retirement?: import('./featureRetirements').InstalledFeatureRetirement;
  taskCapabilityApproved?: true;
  targetCapabilityApproved?: true;
  uiCapabilityApproved?: true;
  uiPromptSuppressed?: true;
  delegationCapabilityApproved?: true;
  approvedControlPoints?: GhostControlPointId[];
  approvedAutoTools?: string[];
  observeCapabilityApproved?: true;
  companionsCapabilityApproved?: true;
  approvedCindyModelActions?: GhostCindyModelsAction[];
  approvedHarnesses?: string[];
  approvedByokModelRelay?: string[];
  deferredDownloadHosts?: string[];
  approvedRuntimeDefaultOn?: boolean;
  approvedRemotePoints?: GhostRemotePluginPoint[];
  approvedComposerPet?: string;
  approvedFileOpenerExtensions?: string[];
  checksCapabilityApproved?: true;
  manifest: GhostManifest;
  dir: string;
  namespace?: string | null;
  namespaceState?: 'confirmed' | 'unconfirmed' | 'pending';
  instanceKey?: string;
  enabled: boolean;
  approval: GhostInstallApproval;
  installedPackageSha256?: string;
  approvedSkillRoot?: string;
  trust?: GhostTrustInfo;
  iconDataUrl?: string;
  builtin?: boolean;
  installedAt?: number;
  updatedAt?: number;
  oauthScopeStale?: {
    secretKey: string;
    missingScopeCount: number;
  };
  oauthAuthorizationExpired?: {
    expiredAccountCount: number;
  };
}

export type GhostTrustLevel = 'cindy-official' | 'reviewed' | 'verified-publisher' | 'unverified';

export interface GhostTrustInfo {
  level: GhostTrustLevel;
  publisherSigned: boolean;
  publisherVerified: boolean;
  reviewed: boolean;
  publisherName?: string;
  publisherKeyId?: string;
  reviewerName?: string;
  unknownReviewer?: boolean;
}

export function ghostTrustLabelKey(trust: GhostTrustInfo | undefined):
  'official' | 'reviewed' | 'verifiedPublisher' | 'signedUnverified' | 'unsigned' {
  return trust?.level === 'cindy-official' ? 'official'
    : trust?.level === 'reviewed' ? 'reviewed'
    : trust?.level === 'verified-publisher' ? 'verifiedPublisher'
    : trust?.publisherSigned ? 'signedUnverified' : 'unsigned';
}

export function ghostPanelKind(id: string): `ghost:${string}` {
  return `${GHOST_PANEL_KIND_PREFIX}${id}`;
}

export function ghostContentKeys(manifest: GhostManifest): string[] {
  const keys: string[] = [];
  if (manifest.mainView) keys.push('mainView');
  if (manifest.taskView) keys.push('taskView');
  if (manifest.panel) keys.push('panel');
  if (manifest.settingsHtml) keys.push('settingsUi');
  keys.push('code');
  if (manifest.cindy) keys.push('slotCindy');
  if (manifest.agent) keys.push('slotAgent');
  if (manifest.node) keys.push('slotNode');
  if (manifest.tools) keys.push('slotTool');
  if (manifest.subscribe) keys.push('slotSubscribe');
  if (manifest.card) keys.push('slotCard');
  if (manifest.network) keys.push('slotNetwork');
  if (manifest.notify === true) keys.push('slotNotify');
  if (manifest.badge === true) keys.push('slotBadge');
  if (manifest.confirm === true) keys.push('slotConfirm');
  if (manifest.form === true) keys.push('slotForm');
  if (manifest.fs === true) keys.push('slotFs');
  if (manifest.library === true) keys.push('slotLibrary');
  if (manifest.skill) keys.push('slotSkill');
  if (manifest.workspace === true) keys.push('slotWorkspace');
  return keys;
}

export function isValidGhostId(id: unknown): id is string {
  return typeof id === 'string' && GHOST_ID_RE.test(id);
}

const NEW_GHOST_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
export function isValidNewGhostId(id: unknown): id is string {
  return typeof id === 'string' && NEW_GHOST_ID_RE.test(id);
}

export const GHOST_OFFICIAL_ID_PREFIX = 'cindy-';

export const GHOST_OFFICIAL_ID_PREFIXES: readonly string[] = [
  GHOST_OFFICIAL_ID_PREFIX,
  'filo-',
  'xd-',
];

export function isOfficialGhostId(id: string): boolean {
  return GHOST_OFFICIAL_ID_PREFIXES.some((prefix) => id.startsWith(prefix));
}

export function ghostRequiresCindyAccount(manifest: Pick<GhostManifest, 'network' | 'cindy'>): boolean {
  return (manifest.network?.secrets ?? []).some(secret =>
    secret.source === 'login-email' || secret.source === 'oidc-token' || secret.oauth?.tokenBroker !== undefined) ||
    Boolean(manifest.cindy?.image?.length || manifest.cindy?.video?.length);
}

export interface GhostPermissionItem {
  key: string;
  kind:
    | 'cindy'
    | 'agent'
    | 'node'
    | 'tool'
    | 'command'
    | 'panel'
    | 'main-view'
    | 'task-view'
    | 'code'
    | 'subscribe'
    | 'card'
    | 'network'
    | 'notify'
    | 'confirm'
    | 'fs'
    | 'library'
    | 'deviceSync'
    | 'session-context'
    | 'pick'
    | 'preview'
    | 'browser-extension'
    | 'skill'
    | 'workspace'
    | 'live-screen'
    | 'file-opener';
  labelKey: string;
  labelArgs?: Record<string, string>;
  detail?: string;
  detailKey?: string;
  detailArgs?: Record<string, string>;
  pageBrowserFeatures?: { uri: string; features: GhostUiBrowserFeature[] }[];
}

const GHOST_CINDY_PERM_LABEL: Record<string, string> = {
  'image.generate': 'cindyImageGenerate',
  'image.edit': 'cindyImageEdit',
  'video.generate': 'cindyVideoGenerate',
  'video.edit': 'cindyVideoEdit',
  'media.deposit': 'cindyMediaDeposit',
  'text.oneshot': 'cindyTextOneshot',
  'embed.text': 'cindyEmbedText',
  'models.decisions': 'cindyModelsDecisions',
  'models.rerank': 'cindyModelsRerank',
  'models.media_request': 'cindyModelsMediaRequest',
  'search.web': 'cindySearchWeb',
};

const GHOST_CINDY_PERM_DETAIL: Record<string, string> = {
  'media.deposit': 'cindyMediaDepositDetail',
  'text.oneshot': 'cindyTextOneshotDetail',
  'embed.text': 'cindyEmbedTextDetail',
  'search.web': 'cindySearchWebDetail',
};

function formatGhostQuotaSize(bytes: number): string {
  const mb = Math.floor(bytes / (1024 * 1024));
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024} GB`;
  return `${mb} MB`;
}

function ghostPermissionProjectionTuple(item: GhostPermissionItem): unknown[] {
  const sortRecord = (record: Record<string, string> | undefined): [string, string][] =>
    Object.entries(record ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return [
    item.key,
    item.kind,
    permissionLabelKeyForFingerprint(item),
    sortRecord(item.labelArgs),
    item.detail ?? null,
    permissionDetailKeyForFingerprint(item) || null,
    sortRecord(item.detailArgs),
  ];
}

export function ghostPermissionProjectionKey(item: GhostPermissionItem): string {
  return JSON.stringify(ghostPermissionProjectionTuple(item));
}

export function ghostHostUiPermissionItems(manifest: GhostManifest): GhostPermissionItem[] {
  const host = getPluginHostUi(manifest);
  return host ? hostUiApprovalSubjects(host).map(subject => ({
    key: `ui:host:${subject.key}`, kind: 'panel', labelKey: 'uiHost', detailKey: 'uiHostAccess',
    detailArgs: { subject: subject.key, access: subject.detail },
  })) : [];
}

export function getApprovedGhostHostUi(ghost: InstalledGhost): GhostHostUi | undefined {
  if (!ghost.enabled || ghost.approval.state !== 'approved') return;
  const host = getPluginHostUi(ghost.manifest);
  if (!host) return;
  const projected = { ...host,
    ...(composerPetApproval(host) !== ghost.approvedComposerPet ? { composerPet: undefined } : {}),
    ...(host.contributions ? { contributions: host.contributions.filter(item => isHostUiPosition(item.position)) } : {}),
    ...(host.capabilities ? { capabilities: host.capabilities.filter(capability => HOST_UI_CAPABILITIES.some(known => known === capability)) } : {}),
    ...(host.appearance ? { appearance: { ...host.appearance,
      ...(host.appearance.fields ? { fields: host.appearance.fields.filter(field => PLUGIN_APPEARANCE_FIELDS.some(known => known === field)) } : {}),
    } } : {}),
  };
  return [projected.views, projected.contributions, projected.commands, projected.capabilities, projected.settings,
    projected.appearance?.fields, projected.appearance?.resources].some(items => items?.length) ? projected : undefined;
}

export function ghostPermissionProjectionFingerprint(manifest: GhostManifest): string {
  return JSON.stringify(
    ghostPermissionItems(manifest)
      .map(ghostPermissionProjectionTuple)
      .sort((a, b) => {
        const ka = JSON.stringify(a);
        const kb = JSON.stringify(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      }),
  );
}

export function ghostDeclaresHiddenTasks(manifest: Pick<GhostManifest, 'agent'> | null | undefined): boolean {
  return manifest?.agent?.tasks === true && manifest.agent.hiddenTasks === true;
}

export function ghostDeclaresModelPreferences(manifest: Pick<GhostManifest, 'agent'> | null | undefined): boolean {
  return manifest?.agent?.modelPreferences === true;
}

export function declaredGhostHarnesses(manifest: Pick<GhostManifest, 'harnesses' | 'node'>): GhostHarnessDecl[] {
  return activeGhostHarnesses(manifest);
}

export function isByokAcpBridgeManifest(manifest: Pick<GhostManifest, 'schemaVersion' | 'models' | 'harnesses' | 'node'>): boolean {
  return manifest.schemaVersion === 3 && manifest.models === undefined && !!manifest.node
    && !!manifest.harnesses?.length && manifest.harnesses.every(harness => {
      const protocols = harness.hostModelRouting?.protocols;
      return harness.protocol === 'acp' && harness.byokModelRelay?.protocol === 'anthropic-messages'
        && harness.standaloneProvider !== true && harness.accounts == null
        && !(Array.isArray(harness.models) && harness.models.length > 0)
        && !(Array.isArray(harness.disabledModels) && harness.disabledModels.length > 0)
        && !harness.hostModelRouting?.providers?.some(provider => provider !== 'byok')
        && (harness.hostModelRouting === undefined
          || (!!protocols?.length && protocols.every(protocol => protocol === 'anthropic-messages')));
    });
}

export function approvedGhostHarnesses(
  ghost: Pick<InstalledGhost, 'enabled' | 'manifest' | 'approval' | 'approvedHarnesses'>,
): GhostHarnessDecl[] {
  if (!ghost.enabled || ghost.approval.state !== 'approved') return [];
  const approved = new Set(ghost.approvedHarnesses ?? []);
  return declaredGhostHarnesses(ghost.manifest).filter((harness) => approved.has(harness.id));
}

export function ghostRuntimeDefaultOn(
  ghost: Pick<InstalledGhost, 'enabled' | 'manifest' | 'approval' | 'approvedRuntimeDefaultOn'>,
): boolean {
  return ghost.enabled && ghost.approval.state === 'approved' &&
    ghost.manifest.subscribe?.defaultOn === true && ghost.approvedRuntimeDefaultOn === true;
}

export function isGhostRuntimeDefaultOnHook(hook: string): boolean {
  return (GHOST_RUNTIME_DEFAULT_ON_HOOKS as readonly string[]).includes(hook);
}

export interface GhostRuntimeDefaultTarget {
  pluginId: string;
  points: string[];
}

export function runtimePluginDefaultTargets(
  ghosts: readonly InstalledGhost[],
  identity: (ghost: InstalledGhost) => string,
): GhostRuntimeDefaultTarget[] {
  return ghosts.filter(ghostRuntimeDefaultOn).map((ghost) => ({
    pluginId: identity(ghost),
    points: (ghost.manifest.subscribe?.hooks ?? []).filter((hook) =>
      isGhostRuntimeDefaultOnHook(hook) && ghostControlPointActive(ghost, hook as GhostControlPointId)),
  })).filter((target) => target.points.length > 0);
}

export function normalizedOidcTokenHosts(hosts: readonly string[] | undefined): string[] {
  return [...new Set((hosts ?? []).map((host) => host.trim().toLowerCase()).filter(Boolean))].sort();
}

export function ghostPermissionItems(manifest: GhostManifest): GhostPermissionItem[] {
  const items: GhostPermissionItem[] = [];
  items.push(...ghostHostUiPermissionItems(manifest));
  if (manifest.systemPrompt?.length) items.push({ key: 'system-prompt', kind: 'subscribe',
    labelKey: 'systemPrompt', detailKey: 'systemPromptDetail', detail: JSON.stringify(manifest.systemPrompt, null, 2) });
  const ui = getPluginToolUi(manifest);
  if (ui) {
    const pageBrowserFeatures = ui.resources.flatMap(({ uri, browserFeatures }) =>
      browserFeatures?.length ? [{ uri, features: browserFeatures }] : []);
    items.push({ key: 'ui:pages', kind: 'panel', labelKey: 'mcpUi',
      detailKey: 'uiPageAccess', detailArgs: {
        pages: ui.resources.map(resource => resource.uri).sort().join(', ') || '—',
        domains: pluginUiDomains(manifest).join(', ') || '—',
        tools: (manifest.tools ?? []).filter(tool => pluginToolVisible(manifest, tool.name, 'app')).map(tool => tool.name).sort().join(', ') || '—',
      },
      ...(pageBrowserFeatures.length ? { pageBrowserFeatures } : {}),
    });
  }

  for (const [category, actions] of Object.entries(manifest.cindy ?? {})) {
    if (category === 'oneshotModel') continue;
    if (category === 'models' && !isGhostCindyModelActionsDeclaration(actions)) continue;
    if (!Array.isArray(actions)) continue;
    for (const action of actions) {
      if (typeof action !== 'string') continue;
      const cap = `${category}.${action}`;
      const labelKey = GHOST_CINDY_PERM_LABEL[cap];
      const declaredOneshotModel =
        cap === 'text.oneshot' ? manifest.cindy?.oneshotModel : undefined;
      const detailKey = declaredOneshotModel
        ? 'cindyTextOneshotModelDetail'
        : GHOST_CINDY_PERM_DETAIL[cap];
      if (labelKey) {
        items.push({
          key: `cindy:${cap}`,
          kind: 'cindy',
          labelKey,
          ...(detailKey ? { detailKey } : {}),
          ...(cap === 'media.deposit'
            ? { detailArgs: { quota: formatGhostQuotaSize(GHOST_CINDY_DEPOSIT_QUOTA_BYTES) } }
            : cap === 'embed.text'
              ? { detailArgs: { max: String(GHOST_CINDY_EMBED_MAX_TEXTS) } }
              : declaredOneshotModel
                ? { detailArgs: { model: declaredOneshotModel } }
                : {}),
        });
      }
    }
  }
  for (const host of manifest.network?.hosts ?? []) {
    items.push({
      key: `network:host:${host}`,
      kind: 'network',
      labelKey: 'networkHost',
      labelArgs: { host },
    });
  }
  if (manifest.agent) {
    items.push({
      key: 'agent:user-action',
      kind: 'agent',
      labelKey: 'agentUserAction',
      detailKey: 'agentUserActionDetail',
    });
    if (manifest.agent?.background === true) {
      items.unshift({
        key: 'agent:background',
        kind: 'agent',
        labelKey: 'agentBackground',
        detailKey: 'agentBackgroundDetail',
      });
    }
    if (manifest.agent?.errand === true) {
      items.unshift({
        key: 'agent:errand',
        kind: 'agent',
        labelKey: 'agentErrand',
        detailKey: 'agentErrandDetail',
      });
    }
    if (manifest.agent?.tasks === true) {
      items.unshift({ key: 'agent:tasks', kind: 'agent', labelKey: 'agentTasks', detailKey: 'agentTasksDetail' });
    }
    if (manifest.agent?.tasks === true && manifest.agent.targets === true && manifest.agent.delegation === true) {
      items.unshift({ key: 'agent:delegation', kind: 'agent', labelKey: 'agentDelegation', detailKey: 'agentDelegationDetail' });
    }
    if (manifest.agent?.tasks === true && manifest.agent.targets === true) {
      items.unshift({ key: 'agent:targets', kind: 'agent', labelKey: 'agentTargets', detailKey: 'agentTargetsDetail' });
    }
    if (manifest.agent?.observe === true) {
      items.unshift({ key: 'agent:observe', kind: 'agent', labelKey: 'agentObserve', detailKey: 'agentObserveDetail' });
    }
    if (manifest.agent?.checks === true) {
      items.unshift({ key: 'agent:checks', kind: 'agent', labelKey: 'agentChecks', detailKey: 'agentChecksDetail' });
    }
    if (manifest.agent?.companions === true) {
      items.unshift({ key: 'agent:companions', kind: 'agent', labelKey: 'agentCompanions', detailKey: 'agentCompanionsDetail' });
    }
    for (const group of declaredGhostHostToolGroups(manifest)) {
      items.push({ key: `agent:host-tools:${group}`, kind: 'agent', labelKey: `hostTools_${group}`, detailKey: `hostTools_${group}Detail` });
    }
    if (ghostDeclaresHiddenTasks(manifest)) {
      const tasksIndex = items.findIndex((item) => item.key === 'agent:tasks');
      items.splice(tasksIndex + 1, 0, {
        key: 'agent:hidden-tasks',
        kind: 'agent',
        labelKey: 'agentHiddenTasks',
        detailKey: 'agentHiddenTasksDetail',
      });
    }
    if (ghostDeclaresModelPreferences(manifest)) {
      items.push({
        key: 'agent:model-preferences',
        kind: 'agent',
        labelKey: 'agentModelPreferences',
        detailKey: 'agentModelPreferencesDetail',
      });
    }
    if (manifest.agent?.schedule === true) {
      items.push({
        key: 'agent:schedule',
        kind: 'agent',
        labelKey: 'agentSchedule',
        detailKey: 'agentScheduleDetail',
      });
    }
  }
  if (manifest.node) {
    items.unshift({
      key: 'node:execute',
      kind: 'node',
      labelKey: manifest.node ? (manifest.node.protocol === 'mcp-stdio' ? 'nodeMcp' : 'nodeRuntime') : 'nodeMcp',
      detailKey: 'nodeRuntimeDetail',
    });
  }
  if (manifest.node) {
    if (manifest.node.inheritEnv === true) {
      items.unshift({
        key: 'node:inherit-env',
        kind: 'node',
        labelKey: 'nodeInheritEnv',
        detailKey: 'nodeInheritEnvDetail',
      });
    }
    for (const binding of manifest.node.secretBindings ?? []) {
      const targetEntry = binding.entry ?? manifest.node.entry;
      const stableMethods = [...binding.methods].sort();
      items.unshift({
        key: `node:secret:${binding.key}:${targetEntry}:${stableMethods.join(',')}${binding.oauthSecret ? `:oauth:${binding.oauthSecret}` : ''}`,
        kind: 'node',
        labelKey: 'nodeSecret',
        labelArgs: { name: binding.label },
        detailKey: 'nodeSecretDetail',
        detail: [binding.oauthSecret ? `OAuth: ${binding.oauthSecret}` : '', ...binding.methods].filter(Boolean).join('\n'),
      });
    }
    if (manifest.node.lifecycle === 'resident') {
      items.unshift({
        key: 'node:resident',
        kind: 'node',
        labelKey: 'nodeResident',
        detailKey: 'nodeResidentDetail',
      });
    }
    if (manifest.node.childSpawn === true) {
      items.unshift({
        key: 'node:child-spawn',
        kind: 'node',
        labelKey: 'nodeChildSpawn',
        detailKey: 'nodeChildSpawnDetail',
      });
    }
  }
  const harnesses = declaredGhostHarnesses(manifest);
  if (manifest.subscribe?.defaultOn) items.push({ key: 'runtime-default-on', kind: 'subscribe',
    labelKey: 'runtimeDefaultOn', detailKey: 'runtimeDefaultOnDetail' });
  for (const point of declaredGhostRemotePoints(manifest)) {
    const labelKey = point === 'usage' ? 'subscribeRemoteUsage' : 'subscribeRemoteToolApproval';
    items.push({ key: `subscribe:remote:${point}`, kind: 'subscribe', labelKey, detailKey: `${labelKey}Detail` });
  }
  if (harnesses.length > 0) {
    items.unshift({
      key: 'harnesses',
      kind: 'agent',
      labelKey: 'harnesses',
      labelArgs: {
        names: harnesses.map((harness) => harness.name).join(', '),
        ids: harnesses.map((harness) => harness.id).join(','),
      },
      detailKey: 'harnessesDetail',
    });
  }
  const byokRelayHarnesses = harnesses.filter(harness => harness.byokModelRelay);
  if (byokRelayHarnesses.length) {
    items.unshift({
      key: 'harnesses:byok-model-relay',
      kind: 'agent',
      labelKey: 'byokModelRelay',
      labelArgs: {
        names: byokRelayHarnesses.map(harness => harness.name).join(', '),
        ids: byokRelayHarnesses.map(harness => harness.id).join(','),
      },
      detailKey: 'byokModelRelayDetail',
    });
  }
  for (const skillItem of [...(manifest.skill?.items ?? [])].reverse()) {
    items.unshift({
      key: `skill:${skillItem.name}`,
      kind: 'skill',
      labelKey: 'skill',
      labelArgs: { name: skillItem.name },
      detailKey: 'skillDetail',
      detail: skillItem.description,
    });
  }
  for (const conn of manifest.network?.connections ?? []) {
    if (conn.source === 'glab-cli') {
      items.push({
        key: `connections:${conn.key}:glab-cli`,
        kind: 'network',
        labelKey: 'networkConnectionsGlabCli',
        labelArgs: { label: conn.label },
        detailKey: 'networkConnectionsGlabCliDetail',
      });
      continue;
    }
    items.push({
      key: `connections:${conn.key}`,
      kind: 'network',
      labelKey: 'networkConnections',
      labelArgs: { label: conn.label },
      detailKey: 'networkConnectionsDetail',
    });
  }
  for (const secret of manifest.network?.secrets ?? []) {
    if (secret.source === 'oauth' && secret.oauth) {
      const authorizeEndpoint = secret.oauth.deviceAuthorizationUrl ?? secret.oauth.authorizeUrl;
      let authorizeHost = authorizeEndpoint;
      try {
        authorizeHost = new URL(authorizeEndpoint).hostname;
      } catch {
      }
      items.push({
        key: `network:secret:${secret.key}`,
        kind: 'network',
        labelKey: 'networkSecretOauth',
        labelArgs: { name: secret.label, host: authorizeHost },
        detailKey: 'networkSecretOauthDetail',
        ...(secret.oauth.scopes && secret.oauth.scopes.length > 0
          ? { detail: secret.oauth.scopes.join('\n') }
          : {}),
      });
      continue;
    }
    if (secret.source === 'oidc-token') {
      items.push({
        key: `network:secret:${secret.key}:oidc-token`,
        kind: 'network',
        labelKey: 'networkSecretOrganizationIdentity',
        labelArgs: { name: secret.label },
        detailKey: 'networkSecretOrganizationIdentityDetail',
      });
      continue;
    }
    if (secret.source === 'gh-cli') {
      items.push({
        key: `network:secret:${secret.key}`,
        kind: 'network',
        labelKey: 'networkSecretGhCli',
        labelArgs: { name: secret.label },
        detailKey: 'networkSecretGhCliDetail',
      });
      continue;
    }
    const identity = secret.source === 'login-email';
    items.push({
      key: `network:secret:${secret.key}`,
      kind: 'network',
      labelKey: identity ? 'networkSecretIdentity' : 'networkSecret',
      labelArgs: { name: secret.label },
      detailKey: identity ? 'networkSecretIdentityDetail' : 'networkSecretGhostInputDetail',
    });
  }
  if (manifest.fs === true) {
    items.push({ key: 'fs', kind: 'fs', labelKey: 'fsWrite', detailKey: 'fsWriteDetail' });
  }
  if (manifest.deviceSync === true) {
    items.push({ key: 'deviceSync', kind: 'deviceSync', labelKey: 'deviceSync', detailKey: 'deviceSyncDetail' });
  }
  if (manifest.library === true) {
    items.push({
      key: 'library',
      kind: 'library',
      labelKey: 'libraryPersist',
      detailKey: 'libraryPersistDetail',
    });
  }
  if (manifest.pick === true) {
    items.push({ key: 'pick', kind: 'pick', labelKey: 'pick', detailKey: 'pickDetail' });
  }
  if (manifest.workspace === true) {
    items.push({
      key: 'workspace',
      kind: 'workspace',
      labelKey: 'workspace',
      detailKey: 'workspaceDetail',
    });
  }
  if (manifest.liveScreen === true && manifest.node) {
    items.push({
      key: 'live-screen',
      kind: 'live-screen',
      labelKey: 'liveScreen',
      detailKey: 'liveScreenDetail',
    });
  }
  if (manifest.sessionContext === true) {
    items.push({
      key: 'session-context',
      kind: 'session-context',
      labelKey: 'sessionContext',
      detailKey: 'sessionContextDetail',
    });
  }
  if (manifest.preview) {
    items.push({
      key: 'preview',
      kind: 'preview',
      labelKey: 'preview',
      detailKey: 'previewDetail',
      detail: manifest.preview.hosts.join('\n'),
    });
  }
  if (manifest.fileOpener) {
    items.push({
      key: 'file-opener',
      kind: 'file-opener',
      labelKey: 'fileOpener',
      detailKey: 'fileOpenerDetail',
      detail: manifest.fileOpener.extensions.join(' '),
    });
  }
  if (manifest.browserExtension) {
    items.push({
      key: 'browser-extension',
      kind: 'browser-extension',
      labelKey: 'browserExtension',
      detailKey: manifest.browserExtension.pageControl === true
        ? 'browserExtensionPageControlDetail'
        : 'browserExtensionDetail',
      detail: manifest.browserExtension.extensionIds.join('\n'),
    });
    if (manifest.browserExtension.nativeHost) items.push({
      key: `browser-native-host:${manifest.browserExtension.nativeHost.name}`,
      kind: 'browser-extension', labelKey: 'browserNativeHost',
      labelArgs: { name: manifest.browserExtension.nativeHost.name }, detailKey: 'browserNativeHostDetail',
    });
  }
  for (const tool of manifest.tools ?? []) {
    items.push({
      key: `tool:${tool.name}`,
      kind: 'tool',
      labelKey: 'tool',
      labelArgs: { name: tool.name },
      detail: tool.description,
    });
  }
  for (const name of declaredAutoApproveTools(manifest)) {
    items.push({
      key: `tool-auto:${name}`,
      kind: 'agent',
      labelKey: 'toolAutoApprove',
      labelArgs: { name },
      detailKey: 'toolAutoApproveDetail',
    });
  }
  if (manifest.command) {
    items.push({
      key: `command:${manifest.command}`,
      kind: 'command',
      labelKey: 'command',
      labelArgs: { command: manifest.command },
    });
  }
  if (manifest.panel) {
    const position = manifest.panel.position ?? 'left';
    items.push({
      key: `panel:${position}`,
      kind: 'panel',
      labelKey: position === 'tab' ? 'panelTab' : 'panelLeft',
      labelArgs: { title: manifest.panel.title ?? manifest.name },
    });
  }
  if (manifest.mainView) {
    items.push({
      key: 'main-view',
      kind: 'main-view',
      labelKey: 'mainView',
      labelArgs: { title: manifest.mainView.title ?? manifest.name },
      detailKey: 'mainViewDetail',
    });
  }
  if (manifest.taskView) {
    items.push({
      key: 'task-view',
      kind: 'task-view',
      labelKey: 'taskView',
      labelArgs: { title: manifest.taskView.title ?? manifest.name },
      detailKey: 'taskViewDetail',
    });
  }
  if (manifest.routineEvents) {
    items.push({ key: 'routine-events', kind: 'subscribe', labelKey: 'routineEvents', detail: manifest.routineEvents.events.map((event) => `${event.name} (${event.type}: ${event.fields.join(", ")})`).join(', ') });
  }
  if (manifest.subscribe) {
      const topics = manifest.subscribe?.topics;
      if (topics?.length) {
        const labels = {
          message: 'subscribeMessage', 'task-state': 'subscribeTaskState', 'tool-execution': 'subscribeToolExecution',
          'native-recovery': 'subscribeNativeRecovery', [GHOST_COMPOSER_STATE_TOPIC]: 'subscribeComposerState',
        } as const;
        for (const topic of declaredGhostTaskEventTopics(manifest)) {
          if (topic === GHOST_COMPOSER_STATE_TOPIC && !ghostDeclaresComposerState(manifest)) continue;
          const labelKey = labels[topic];
          items.push({ key: `subscribe:topics:${topic}`, kind: 'subscribe', labelKey, detailKey: `${labelKey}Detail` });
        }
        if (topics.includes('turn') || topics.includes('session')) {
          items.push({ key: 'subscribe:topics', kind: 'subscribe', labelKey: 'subscribeTopics' });
        }
        if (topics.includes('activity')) {
          items.push({
            key: 'subscribe:topics:activity',
            kind: 'subscribe',
            labelKey: 'subscribeActivity',
            detailKey: 'subscribeActivityDetail',
          });
        }
      }
      if (manifest.subscribe?.hooks?.length) {
        const hookItems: GhostPermissionItem[] = [];
        if (manifest.subscribe.hooks.includes('will-user-message')) {
          hookItems.push({
            key: 'subscribe:hooks',
            kind: 'subscribe',
            labelKey: 'subscribeHooks',
            detailKey: 'subscribeHooksDetail',
          });
        }
        if (manifest.subscribe.hooks.includes('will-assistant-message')) {
          hookItems.push({
            key: 'subscribe:hooks:assistant',
            kind: 'subscribe',
            labelKey: 'subscribeAssistantReply',
            detailKey: 'subscribeAssistantReplyDetail',
          });
        }
        for (const point of declaredGhostControlPoints(manifest)) {
          if (point === 'system-prompt') continue;
          const spec = GHOST_CONTROL_POINTS[point];
          hookItems.push({
            key: spec.permissionKey,
            kind: 'subscribe',
            labelKey: spec.labelKey,
            detailKey: spec.detailKey,
          });
        }
        items.unshift(...hookItems);
      }
  }
  if (manifest.card) {
    items.push({ key: 'card', kind: 'card', labelKey: 'card' });
    if (manifest.card.externalLinks) {
      items.push({
        key: 'card:external-link',
        kind: 'card',
        labelKey: 'cardExternalLink',
        detailKey: 'cardExternalLinkDetail',
      });
    }
  }
  if (manifest.mail === true) {
    items.push({ key: 'mail', kind: 'card', labelKey: 'mail', detailKey: 'mailDetail' });
    const reader = parseMailReader(manifest.mailReader);
    if (reader) {
      items.push({ key: `mail-reader:${reader.tool}`, kind: 'card', labelKey: 'mailReader' });
      for (const host of reader.hosts) {
        items.push({ key: `mail-reader:host:${host}`, kind: 'preview',
          labelKey: 'mailReaderHost', labelArgs: { host } });
      }
      if (reader.markRead === true) {
        items.push({ key: 'mail-reader:mark-read', kind: 'card', labelKey: 'mailMarkRead' });
      }
    }
  }
  if (manifest.notify === true) {
    items.push({ key: 'notify', kind: 'notify', labelKey: 'notify', detailKey: 'notifyDetail' });
  }
  if (manifest.badge === true) {
    items.push({ key: 'badge', kind: 'notify', labelKey: 'badge', detailKey: 'badgeDetail' });
  }
  if (manifest.confirm === true) {
    items.push({
      key: 'confirm',
      kind: 'confirm',
      labelKey: 'confirm',
      detailKey: 'confirmDetail',
    });
  }
  if (manifest.form === true) {
    items.push({
      key: 'form',
      kind: 'confirm',
      labelKey: 'form',
      detailKey: 'formDetail',
    });
  }
  if (manifest.launch === 'resident') {
    items.push({
      key: 'resident',
      kind: 'code',
      labelKey: 'resident',
      detailKey: 'residentDetail',
    });
  }
  let codeDetailKey: string;
  if (manifest.node) codeDetailKey = 'codeDetailWithNode';
  else if (declaredGhostHostToolGroups(manifest).includes('terminal')) codeDetailKey = 'codeDetailTerminal';
  else if (declaredGhostHostToolGroups(manifest).includes('files')) codeDetailKey = 'codeDetailFiles';
  else if (declaredGhostHostToolGroups(manifest).includes('storage')) codeDetailKey = 'codeDetailStorage';
  else if (declaredGhostHostToolGroups(manifest).some(group => ['browser', 'computer', 'ssh', 'docs'].includes(group))) codeDetailKey = 'codeDetailHostServices';
  else if (manifest.network) codeDetailKey = 'codeDetailNetwork';
  else codeDetailKey = 'codeDetail';
  items.push({
    key: 'code',
    kind: 'code',
    labelKey: 'code',
    detailKey: codeDetailKey,
  });
  return items;
}

export interface GhostPermissionDiff {
  added: GhostPermissionItem[];
  removed: GhostPermissionItem[];
  unchanged: GhostPermissionItem[];
  builtinOauthClientChanged: boolean;
}

export function changedBuiltinOauthClientSecretKeys(
  previousManifest: GhostManifest,
  currentManifest: GhostManifest,
): string[] {
  if (previousManifest.id !== currentManifest.id) return [];
  const previousSecrets = new Map(
    (previousManifest.network?.secrets ?? []).map((secret) => [secret.key, secret]),
  );
  const changed: string[] = [];
  for (const current of currentManifest.network?.secrets ?? []) {
    if (current.source !== 'oauth' || !current.oauth) continue;
    const previous = previousSecrets.get(current.key);
    if (previous?.source !== 'oauth' || !previous.oauth) continue;
    if (current.oauth.tokenBroker || previous.oauth.tokenBroker) continue;
    const previousClientId = previous.oauth.clientId?.trim() || null;
    const currentClientId = current.oauth.clientId?.trim() || null;
    if (previousClientId !== null && previousClientId !== currentClientId) {
      changed.push(current.key);
    }
  }
  return changed;
}

function isGithubCredentialCompatibilityItem(item: GhostPermissionItem): boolean {
  return (
    item.key === 'network:secret:github_pat' &&
    (item.detailKey === 'networkSecretGhostInputDetail' ||
      item.detailKey === 'networkSecretGhCliDetail')
  );
}

function permissionLabelKeyForFingerprint(item: GhostPermissionItem): string {
  if (
    isGithubCredentialCompatibilityItem(item) &&
    (item.labelKey === 'networkSecret' || item.labelKey === 'networkSecretGhCli')
  ) {
    return 'networkSecretGithubCredential';
  }
  return item.labelKey;
}

function permissionDetailKeyForFingerprint(item: GhostPermissionItem): string {
  if (isGithubCredentialCompatibilityItem(item)) {
    return 'networkSecretGithubCredentialDetail';
  }
  return item.detailKey ?? '';
}

export function ghostPermissionBaselineKey(manifest: GhostManifest): string {
  return ghostPermissionProjectionFingerprint(manifest);
}

export function diffGhostPermissionItems(
  prev: GhostManifest,
  next: GhostManifest,
): GhostPermissionDiff {
  return compareGhostPermissionItems(prev, next, ghostPermissionItems(prev));
}

function compareGhostPermissionItems(
  prev: GhostManifest,
  next: GhostManifest,
  prevItems: GhostPermissionItem[],
): GhostPermissionDiff {
  const nextItems = ghostPermissionItems(next);
  const prevKeys = new Set(prevItems.map((i) => i.key));
  const nextKeys = new Set(nextItems.map((i) => i.key));
  const prevProjectionByKey = new Map(
    prevItems.map((item) => [item.key, ghostPermissionProjectionKey(item)]),
  );
  const nextProjectionByKey = new Map(
    nextItems.map((item) => [item.key, ghostPermissionProjectionKey(item)]),
  );
  const added: GhostPermissionItem[] = [];
  const removed: GhostPermissionItem[] = [];
  const unchanged: GhostPermissionItem[] = [];
  for (const item of nextItems) {
    if (item.key === 'ui:pages' && pluginHasToolUi(next)) {
      if (pluginUiPermissionsExpand(prev, next)) {
        added.push(item);
      } else unchanged.push(item);
      continue;
    }
    if (item.key === 'file-opener' && ghostFileOpenerWithinCap(next.fileOpener, prev.fileOpener)) {
      unchanged.push(item);
      continue;
    }
    if (!prevKeys.has(item.key)) {
      added.push(item);
    } else if (ghostPermissionProjectionKey(item) !== prevProjectionByKey.get(item.key)) {
      added.push(item);
    } else {
      unchanged.push(item);
    }
  }
  for (const item of prevItems) {
    if (item.key === 'ui:pages' && pluginHasToolUi(next)) {
      if (!nextKeys.has(item.key) || added.some(nextItem => nextItem.key === item.key)) removed.push(item);
      continue;
    }
    if (item.key === 'file-opener' && next.fileOpener &&
        ghostFileOpenerWithinCap(next.fileOpener, prev.fileOpener)) continue;
    if (!nextKeys.has(item.key)) {
      removed.push(item);
    } else if (ghostPermissionProjectionKey(item) !== nextProjectionByKey.get(item.key)) {
      removed.push(item);
    }
  }
  return {
    added,
    removed,
    unchanged,
    builtinOauthClientChanged: changedBuiltinOauthClientSecretKeys(prev, next).length > 0,
  };
}

function withoutUnapprovedControlPoints(installed: InstalledGhost): GhostManifest['subscribe'] {
  const subscribe = installed.manifest.subscribe;
  if (!subscribe?.hooks) return subscribe;
  const hooks = subscribe.hooks.filter((hook) =>
    !isGhostControlPointId(hook) || isGhostRuntimeControlPoint(hook) || installed.approvedControlPoints?.includes(hook) === true);
  return { ...subscribe, hooks: hooks.length ? hooks : undefined };
}

function withoutUnapprovedDefaultOn(subscribe: GhostManifest['subscribe'], installed: InstalledGhost): GhostManifest['subscribe'] {
  if (!subscribe?.defaultOn || installed.approvedRuntimeDefaultOn === true) return subscribe;
  const rest: GhostManifest['subscribe'] = { hooks: subscribe.hooks, topics: subscribe.topics, remote: subscribe.remote };
  return rest.hooks || rest.topics ? rest : undefined;
}

function withoutUnapprovedRemotePoints(subscribe: GhostManifest['subscribe'], installed: InstalledGhost): GhostManifest['subscribe'] {
  return subscribe?.remote
    ? { ...subscribe, remote: subscribe.remote.filter((point) => installed.approvedRemotePoints?.includes(point) === true) }
    : subscribe;
}

function withoutUnapprovedHarnesses(installed: InstalledGhost): GhostManifest['harnesses'] {
  const harnesses = installed.manifest.harnesses?.filter((harness) =>
    installed.approvedHarnesses?.includes(harness.id) === true).map(harness => {
      if (!harness.byokModelRelay || installed.approvedByokModelRelay?.includes(harness.id)) {
        return harness;
      }
      const { byokModelRelay: _unapproved, ...ordinary } = harness;
      return ordinary;
    });
  return harnesses?.length ? harnesses : undefined;
}

function withoutUnapprovedAutoTools(installed: InstalledGhost): GhostManifest['tools'] {
  const tools = installed.manifest.tools;
  if (!tools) return tools;
  return tools.map((tool) => {
    if (tool.approval !== 'auto' || installed.approvedAutoTools?.includes(tool.name) === true) return tool;
    const { approval: _unapproved, ...rest } = tool;
    return rest;
  });
}

export function diffInstalledGhostPermissionItems(
  installed: InstalledGhost,
  next: GhostManifest,
): GhostPermissionDiff {
  if (installed.approval.state === 'approved') {
    const previous = {
      ...installed.manifest,
      mcpApps: installed.manifest.mcpApps && typeof installed.manifest.mcpApps === 'object'
        ? { ...installed.manifest.mcpApps as object,
          ui: installed.uiCapabilityApproved === true ? getPluginToolUi(installed.manifest) : undefined,
          host: undefined }
        : undefined,
      cindy: installed.manifest.cindy ? { ...installed.manifest.cindy,
        models: declaredGhostCindyModelActions(installed.manifest).filter(action => installed.approvedCindyModelActions?.includes(action)),
      } : undefined,
      subscribe: withoutUnapprovedRemotePoints(withoutUnapprovedDefaultOn(withoutUnapprovedControlPoints(installed), installed), installed),
      tools: withoutUnapprovedAutoTools(installed),
      harnesses: withoutUnapprovedHarnesses(installed),
      fileOpener: installed.approvedFileOpenerExtensions?.length
        ? { extensions: installed.approvedFileOpenerExtensions } : undefined,
      agent: installed.checksCapabilityApproved === true ? installed.manifest.agent
        : installed.manifest.agent ? { ...installed.manifest.agent, checks: undefined, checkSources: undefined } : undefined,
    };
    const hostItems = ghostHostUiPermissionItems(installed.manifest).filter(item =>
      item.key !== 'ui:host:composerPet' || item.detailArgs?.access === installed.approvedComposerPet);
    const previousItems = [...hostItems, ...ghostPermissionItems(previous)];
    const diff = compareGhostPermissionItems(previous, next, previousItems);
    const legacyGithub = installed.manifest.id === 'cindy-github' && installed.namespace == null &&
      installed.trust?.level === 'cindy-official';
    if (!legacyGithub) {
      for (const secret of next.network?.secrets ?? []) {
        if (secret.source !== 'gh-cli' || previous.network?.secrets?.some(old =>
          old.key === secret.key && old.source === 'gh-cli')) continue;
        const key = `network:secret:${secret.key}`;
        const permission = ghostPermissionItems(next).find(item => item.key === key);
        if (permission && !diff.added.some(item => item.key === key)) {
          diff.added.push(permission);
          diff.unchanged = diff.unchanged.filter(item => item.key !== key);
        }
      }
    }
    return diff;
  }
  return {
    added: ghostPermissionItems(next),
    removed: [],
    unchanged: [],
    builtinOauthClientChanged: false,
  };
}

function ghostOauthAuthorizationWithinCap(
  reviewed: GhostSecretOauthDecl,
  actual: GhostSecretOauthDecl,
): boolean {
  const { scopes: reviewedScopes, ...reviewedBase } = reviewed;
  const { scopes: actualScopes, ...actualBase } = actual;
  return (
    JSON.stringify(actualBase) === JSON.stringify(reviewedBase) &&
    (actualScopes ?? []).every((scope) => (reviewedScopes ?? []).includes(scope))
  );
}

function ghostOauthPermissionWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
  item: GhostPermissionItem,
): boolean {
  const actualSecret = actual.network?.secrets?.find(
    (secret) => `network:secret:${secret.key}` === item.key,
  );
  if (actualSecret?.source !== 'oauth' || !actualSecret.oauth) return false;
  const reviewedSecret = reviewed.network?.secrets?.find(
    (secret) => secret.key === actualSecret.key,
  );
  return (
    reviewedSecret?.source === 'oauth' &&
    reviewedSecret.oauth !== undefined &&
    actualSecret.label === reviewedSecret.label &&
    ghostOauthAuthorizationWithinCap(reviewedSecret.oauth, actualSecret.oauth)
  );
}

export function ghostToolParametersWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
): boolean {
  const reviewedTools = new Map((reviewed.tools ?? []).map((tool) => [tool.name, tool]));
  return (actual.tools ?? []).every((tool) => {
    const cap = reviewedTools.get(tool.name);
    return (
      cap !== undefined &&
      canonicalGhostExtensionValue(tool.parameters) ===
        canonicalGhostExtensionValue(cap.parameters)
    );
  });
}

export function unreviewedGhostPermissionItems(
  reviewed: GhostManifest,
  previouslyInstalled: GhostManifest | undefined,
  actual: GhostManifest,
): GhostPermissionItem[] {
  const reviewedItems = ghostPermissionItems(reviewed);
  const previousItems = ghostPermissionItems(previouslyInstalled ?? reviewed);
  const approved = new Set(reviewedItems.map(ghostPermissionProjectionKey));
  const approvedKeys = new Set(reviewedItems.map((item) => item.key));
  for (const item of previousItems) {
    approved.add(ghostPermissionProjectionKey(item));
    approvedKeys.add(item.key);
  }
  const previewWithinCap = (cap: GhostManifest): boolean => {
    if (actual.preview === undefined) return true;
    if (cap.preview === undefined) return false;
    const reviewedHosts = cap.preview.hosts;
    return actual.preview.hosts.every((actualPattern) =>
      reviewedHosts.some((reviewedPattern) =>
        ghostNetworkHostPatternWithinCap(actualPattern, reviewedPattern),
      ),
    );
  };
  const previewApproved =
    previewWithinCap(reviewed) ||
    (previouslyInstalled !== undefined && previewWithinCap(previouslyInstalled));
  const fileOpenerApproved =
    ghostFileOpenerWithinCap(actual.fileOpener, reviewed.fileOpener) ||
    (previouslyInstalled !== undefined &&
      ghostFileOpenerWithinCap(actual.fileOpener, previouslyInstalled.fileOpener));
  const browserExtensionApproved =
    ghostBrowserExtensionWithinCap(reviewed, actual) ||
    (previouslyInstalled !== undefined && ghostBrowserExtensionWithinCap(previouslyInstalled, actual));
  const nodeSecretsApproved =
    ghostNodeSecretAuthorizationWithinCap(reviewed, actual) ||
    (previouslyInstalled !== undefined &&
      ghostNodeSecretAuthorizationWithinCap(previouslyInstalled, actual));
  const networkHostApproved = (item: GhostPermissionItem): boolean => {
    if (!item.key.startsWith('network:host:')) return false;
    const actualPattern = item.key.slice('network:host:'.length);
    return [reviewed, previouslyInstalled].some((cap) =>
      cap?.network?.hosts.some((reviewedPattern) =>
        ghostNetworkHostPatternWithinCap(actualPattern, reviewedPattern),
      ),
    );
  };
  const oauthPermissionApproved = (item: GhostPermissionItem): boolean =>
    ghostOauthPermissionWithinCap(reviewed, actual, item) ||
    (previouslyInstalled !== undefined &&
      ghostOauthPermissionWithinCap(previouslyInstalled, actual, item));
  return ghostPermissionItems(actual).filter(
    (item) =>
      !approved.has(ghostPermissionProjectionKey(item)) &&
      !(item.key === 'code' && approvedKeys.has(item.key)) &&
      !(item.key === 'preview' && previewApproved) &&
      !(item.key === 'file-opener' && fileOpenerApproved) &&
      !(item.key === 'browser-extension' && browserExtensionApproved) &&
      !networkHostApproved(item) &&
      !(item.key.startsWith('node:secret:') && nodeSecretsApproved) &&
      !oauthPermissionApproved(item),
  );
}

export function ghostBrowserExtensionWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
): boolean {
  const actualNeeds = actual.browserExtension;
  if (actualNeeds === undefined) return true;
  const cap = reviewed.browserExtension;
  if (cap === undefined) return false;
  if (!actualNeeds.extensionIds.every((id) => cap.extensionIds.includes(id))) return false;
  if (actualNeeds.pageControl === true && cap.pageControl !== true) return false;
  if (actualNeeds.nativeHost !== undefined && cap.nativeHost?.name !== actualNeeds.nativeHost.name) {
    return false;
  }
  const unknownWithinCap = (actualObject: object, capObject: object, known: readonly string[]): boolean => {
    for (const [key, value] of Object.entries(actualObject)) {
      if (known.includes(key)) continue;
      if (
        !Object.prototype.hasOwnProperty.call(capObject, key) ||
        canonicalGhostExtensionValue(value) !==
          canonicalGhostExtensionValue((capObject as Record<string, unknown>)[key])
      ) {
        return false;
      }
    }
    return true;
  };
  if (
    actualNeeds.nativeHost !== undefined &&
    cap.nativeHost !== undefined &&
    !unknownWithinCap(actualNeeds.nativeHost, cap.nativeHost, ['name', 'binary'])
  ) {
    return false;
  }
  return unknownWithinCap(actualNeeds, cap, [
    'protocol',
    'extensionIds',
    'nativeHost',
    'pageControl',
    'pageControlReplaces',
  ]);
}

export function ghostNodeSecretAuthorizationWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
): boolean {
  const actualBindings = actual.node?.secretBindings ?? [];
  if (actualBindings.length === 0) return true;
  const reviewedNode = reviewed.node;
  if (!reviewedNode) return false;
  const reviewedBindings = reviewedNode.secretBindings ?? [];
  for (const binding of actualBindings) {
    const targetEntry = binding.entry ?? actual.node?.entry;
    const cap = reviewedBindings.find(
      (candidate) =>
        candidate.key === binding.key &&
        (candidate.entry ?? reviewedNode.entry) === targetEntry,
    );
    if (
      !cap ||
      binding.oauthSecret !== cap.oauthSecret ||
      binding.label !== cap.label ||
      !binding.methods.every((method) => cap.methods.includes(method))
    ) {
      return false;
    }
    if (binding.url !== undefined && binding.url !== cap.url) return false;
    if (binding.hint !== undefined && binding.hint !== cap.hint) return false;
  }
  return true;
}

export function ghostSettingsUiWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
): boolean {
  if (actual.settingsHtml === undefined) return true;
  if (reviewed.settingsHtml === undefined) return false;
  if (actual.settingsHeight === undefined) return reviewed.settingsHeight === undefined;
  if (reviewed.settingsHeight === undefined) return true;
  return actual.settingsHeight <= reviewed.settingsHeight;
}

export function ghostNetworkAuthorizationWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
): boolean {
  const actualNetwork = actual.network;
  if (!actualNetwork) return true;
  const reviewedNetwork = reviewed.network;
  if (!reviewedNetwork) return false;

  const isHostPatternSubset = (values: readonly string[], cap: readonly string[]): boolean =>
    values.every((value) =>
      cap.some((reviewedPattern) => ghostNetworkHostPatternWithinCap(value, reviewedPattern)),
    );
  if (!isHostPatternSubset(actualNetwork.hosts, reviewedNetwork.hosts)) return false;

  const reviewedSecrets = new Map(
    (reviewedNetwork.secrets ?? []).map((secret) => [secret.key, secret] as const),
  );
  for (const secret of actualNetwork.secrets ?? []) {
    const cap = reviewedSecrets.get(secret.key);
    if (!cap || (secret.source ?? 'user') !== (cap.source ?? 'user')) return false;
    if (secret.inject.header !== cap.inject.header || secret.inject.format !== cap.inject.format) {
      return false;
    }
    const actualHosts = secret.inject.hosts ?? actualNetwork.hosts.filter(pattern => !pattern.includes('://'));
    const reviewedHosts = cap.inject.hosts ?? reviewedNetwork.hosts.filter(pattern => !pattern.includes('://'));
    if (!isHostPatternSubset(actualHosts, reviewedHosts)) return false;
    if (secret.url !== undefined && secret.url !== cap.url) return false;
    if (secret.hint !== undefined && secret.hint !== cap.hint) return false;
    if (
      secret.exchange !== undefined &&
      JSON.stringify(secret.exchange) !== JSON.stringify(cap.exchange)
    ) {
      return false;
    }
    if (secret.check !== undefined && JSON.stringify(secret.check) !== JSON.stringify(cap.check)) return false;
    if (secret.oauth !== undefined) {
      if (!cap.oauth || !ghostOauthAuthorizationWithinCap(cap.oauth, secret.oauth)) return false;
    }
  }

  const reviewedConnections = new Map(
    (reviewedNetwork.connections ?? []).map((connection) => [connection.key, connection] as const),
  );
  for (const connection of actualNetwork.connections ?? []) {
    const cap = reviewedConnections.get(connection.key);
    if (!cap) return false;
    if (
      connection.inject.header !== cap.inject.header ||
      connection.inject.format !== cap.inject.format ||
      (connection.maxConnections ?? GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL) >
        (cap.maxConnections ?? GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL)
    ) {
      return false;
    }
  }
  return true;
}

export function ghostSubscribeAuthorizationWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
): boolean {
  const actualSubscribe = actual.subscribe;
  if (!actualSubscribe) return true;
  const reviewedSubscribe = reviewed.subscribe;
  if (!reviewedSubscribe) return false;
  return (
    (actualSubscribe.topics ?? []).every((topic) =>
      (reviewedSubscribe.topics ?? []).includes(topic),
    ) &&
    (actualSubscribe.hooks ?? []).every((hook) =>
      (reviewedSubscribe.hooks ?? []).includes(hook),
    )
  );
}

function ghostSetupGroupCapKey(group: GhostSetupGroup): string {
  return group.anyOf
    .map((requirement) =>
      requirement.kind === 'kv'
        ? `kv:${requirement.key}:${JSON.stringify(requirement.label)}`
        : `${requirement.kind}:${requirement.key}`,
    )
    .sort()
    .join('\0');
}

export function ghostSetupAuthorizationWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
): boolean {
  if (reviewed.setup === undefined && actual.setup === undefined) return true;
  if (reviewed.setup === undefined) return actual.setup?.requires.length === 0;
  if (actual.setup === undefined) return false;

  const reviewedGroups = reviewed.setup.requires;
  const actualGroups = actual.setup.requires;
  const remainingReviewed = reviewedGroups.map(ghostSetupGroupCapKey);
  for (const group of actualGroups) {
    const key = ghostSetupGroupCapKey(group);
    const index = remainingReviewed.indexOf(key);
    if (index < 0) return false;
    remainingReviewed.splice(index, 1);
  }
  return true;
}

function canonicalGhostExtensionValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalGhostExtensionValue).join(',')}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalGhostExtensionValue(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function ghostUnknownV3FieldsWithinCap(
  reviewed: GhostManifest,
  actual: GhostManifest,
): boolean {
  if (actual.schemaVersion !== 3) return true;
  return Object.entries(actual)
    .filter(
      ([key]) => key === 'model' || !GHOST_MANIFEST_KNOWN_TOP_LEVEL_FIELDS.has(key),
    )
    .every(
      ([key, value]) =>
        Object.prototype.hasOwnProperty.call(reviewed, key) &&
        canonicalGhostExtensionValue(value) ===
          canonicalGhostExtensionValue((reviewed as Record<string, unknown>)[key]),
    );
}

const GHOST_ICON_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export const GHOST_ICON_MAX_BYTES = 512 * 1024;

export const GHOST_ICON_PORTABLE_MAX_BYTES = 180 * 1024;

export const GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS = 256_000;

export const GHOST_ICON_MAX_DATA_URL_BYTES = 768 * 1024;

export function ghostIconMimeType(p: string): string | null {
  const dot = p.lastIndexOf('.');
  if (dot < 0) return null;
  return GHOST_ICON_MIME_BY_EXT[p.slice(dot).toLowerCase()] ?? null;
}

const GHOST_PATH_SEGMENT_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/;
export function isSafeGhostRelativePath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 256) return false;
  if (p.includes('\\')) return false;
  const segments = p.split('/');
  return segments.every((seg) => GHOST_PATH_SEGMENT_RE.test(seg) && seg !== '.' && seg !== '..');
}

const WINDOWS_RESERVED_GHOST_PATH_SEGMENT_RE =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isPortableGhostRelativePath(p: unknown): p is string {
  return (
    isSafeGhostRelativePath(p) &&
    p.split('/').every((segment) => !WINDOWS_RESERVED_GHOST_PATH_SEGMENT_RE.test(segment))
  );
}

export function ghostWebviewEntryPaths(manifest: GhostManifest): string[] {
  const paths: string[] = [];
  if (manifest.panel?.html) paths.push(`/${manifest.panel.html}`);
  if (manifest.mainView?.html) {
    const p = `/${manifest.mainView.html}`;
    if (!paths.includes(p)) paths.push(p);
  }
  if (manifest.taskView?.html) {
    const p = `/${manifest.taskView.html}`;
    if (!paths.includes(p)) paths.push(p);
  }
  if (manifest.settingsHtml) {
    const p = `/${manifest.settingsHtml}`;
    if (!paths.includes(p)) paths.push(p);
  }
  return paths;
}

export type ManifestValidation =
  | { ok: true; manifest: GhostManifest; unsupportedLegacySlots: string[] }
  | { ok: false; reason: string };

const GHOST_MANIFEST_RESERVED_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isGhostManifestReservedRecordKey(value: string): boolean {
  return GHOST_MANIFEST_RESERVED_RECORD_KEYS.has(value);
}

function unknownDeclarationFields(raw: Record<string, unknown>, known: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !known.includes(key)));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const GHOST_MANIFEST_KNOWN_TOP_LEVEL_FIELDS = new Set([
  'mcpApps',
  'routineEvents',
  'models',
  'harnesses',
  'fileOpener',
  'systemPrompt',
  'schemaVersion',
  'id',
  'name',
  'version',
  'releaseNotes',
  'minCindyVersion',
  'author',
  'locales',
  'resolvedLocale',
  'description',
  'whenToUse',
  'readme',
  'icon',
  'kind',
  'entry',
  'launch',
  'agent',
  'node',
  'settingsHtml',
  'settingsHeight',
  'showTaskPreferences',
  'imEntrance',
  'imEntranceMetadata',
  'githubRelease',
  'slots',
  'card',
  'mail',
  'mailReader',
  'tools',
  'cindy',
  'model',
  'subscribe',
  'network',
  'preview',
  'skill',
  'setup',
  'command',
  'keywords',
  'panel',
  'mainView',
  'taskView',
  'notify',
  'badge',
  'confirm',
  'form',
  'fs',
  'library',
  'deviceSync',
  'sessionContext',
  'pick',
  'workspace',
  'iosSimulator',
  'liveScreen',
  'browserExtension',
]);

const V3_BOOLEAN_CAPABILITY_FIELDS = [
  'notify',
  'badge',
  'confirm',
  'form',
  'fs',
  'library',
  'deviceSync',
  'sessionContext',
  'pick',
  'workspace',
  'iosSimulator',
  'liveScreen',
] as const;

const V3_DECLARATION_TO_LEGACY_SLOT = [
  ['tools', 'tool'],
  ['card', 'card'],
  ['panel', 'panel'],
  ['mainView', 'main-view'],
  ['taskView', 'task-view'],
  ['subscribe', 'subscribe'],
  ['skill', 'skill'],
  ['cindy', 'cindy'],
  ['agent', 'agent'],
  ['node', 'node'],
  ['network', 'network'],
  ['preview', 'preview'],
] as const;

const V3_BOOLEAN_TO_LEGACY_SLOT: Record<(typeof V3_BOOLEAN_CAPABILITY_FIELDS)[number], string> = {
  notify: 'notify',
  badge: 'badge',
  confirm: 'confirm',
  form: 'form',
  fs: 'fs',
  library: 'library',
  deviceSync: 'device-sync',
  sessionContext: 'session-context',
  pick: 'pick',
  workspace: 'workspace',
  iosSimulator: 'ios-simulator',
  liveScreen: 'live-screen',
};

type PreparedGhostManifest = {
  raw: Record<string, unknown>;
  schemaVersion: 2 | 3;
  unsupportedLegacySlots: string[];
  v3BaseCard: boolean;
  v3BaseAgent: boolean;
  unknownV3Fields: Record<string, unknown>;
};

function prepareGhostManifestForValidation(
  value: unknown,
): { ok: true; prepared: PreparedGhostManifest } | { ok: false; reason: string } {
  if (!isPlainObject(value)) return { ok: false, reason: '清单不是对象' };
  if (value.schemaVersion !== 2 && value.schemaVersion !== 3) {
    return {
      ok: false,
      reason: `schemaVersion 必须是 2 或 3,得到 ${JSON.stringify(value.schemaVersion)}(v1 声明型已于 2026-07-12 移除)`,
    };
  }

  if (value.schemaVersion === 2) {
    const sourceSlots = Array.isArray(value.slots) ? value.slots : [];
    const unsupportedLegacySlots = sourceSlots.flatMap((slot) => {
      const normalized = slot === 'model' ? 'cindy' : slot;
      return typeof normalized === 'string'
        && !(LEGACY_GHOST_SLOTS as readonly string[]).includes(normalized)
        ? [normalized]
        : [];
    });
    return {
      ok: true,
      prepared: {
        raw: Array.isArray(value.slots)
          ? { ...value, slots: dropEmptyLegacyCapabilitySlots(value, sourceSlots) }
          : value,
        schemaVersion: 2,
        unsupportedLegacySlots,
        v3BaseCard: false,
        v3BaseAgent: false,
        unknownV3Fields: {},
      },
    };
  }

  if (value.slots !== undefined) {
    return { ok: false, reason: 'schemaVersion 3 不再支持 slots；请直接声明对应能力字段' };
  }
  if (value.minCindyVersion === undefined) {
    return { ok: false, reason: 'schemaVersion 3 必须声明 minCindyVersion' };
  }
  for (const field of V3_BOOLEAN_CAPABILITY_FIELDS) {
    if (value[field] !== undefined && value[field] !== true) {
      return { ok: false, reason: `${field} 出现时必须是 true；不需要时请省略` };
    }
  }

  const syntheticSlots: string[] = [];
  for (const [field, slot] of V3_DECLARATION_TO_LEGACY_SLOT) {
    if (value[field] !== undefined) syntheticSlots.push(slot);
  }
  for (const field of V3_BOOLEAN_CAPABILITY_FIELDS) {
    if (value[field] === true) syntheticSlots.push(V3_BOOLEAN_TO_LEGACY_SLOT[field]);
  }
  const v3BaseCard = isPlainObject(value.card) && Object.keys(value.card).length === 0;
  const v3BaseAgent = isPlainObject(value.agent) && Object.keys(value.agent).length === 0;
  const raw: Record<string, unknown> = {
    ...value,
    slots: syntheticSlots,
    ...(v3BaseCard ? { card: undefined } : {}),
    ...(v3BaseAgent ? { agent: undefined } : {}),
  };
  const unknownV3Fields = Object.fromEntries(
    Object.entries(value).filter(
      ([key]) => key === 'model' || !GHOST_MANIFEST_KNOWN_TOP_LEVEL_FIELDS.has(key),
    ),
  );
  return {
    ok: true,
    prepared: {
      raw,
      schemaVersion: 3,
      unsupportedLegacySlots: [],
      v3BaseCard,
      v3BaseAgent,
      unknownV3Fields,
    },
  };
}

function dropEmptyLegacyCapabilitySlots(
  value: Record<string, unknown>,
  slots: unknown[],
): unknown[] {
  return slots.filter((slot) => {
    const normalized = slot === 'model' ? 'cindy' : slot;
    if (normalized === 'tool') return value.tools !== undefined;
    if (normalized === 'panel') return value.panel !== undefined;
    if (normalized === 'cindy') return value.cindy !== undefined || value.model !== undefined;
    if (normalized === 'subscribe') return value.subscribe !== undefined;
    if (normalized === 'node') return value.node !== undefined;
    if (normalized === 'network') return value.network !== undefined;
    if (normalized === 'preview') return value.preview !== undefined;
    if (normalized === 'skill') return value.skill !== undefined;
    return true;
  });
}

export function ghostLocalePathFor(
  manifest: GhostManifest,
  locale: string | undefined | null,
): string | null {
  if (!manifest.locales) return null;
  const resourceLocale = isClassicalLocale(locale) ? modernLocaleOf(locale) : locale;
  const manifestLocale = (GHOST_LOCALES as readonly string[]).includes(resourceLocale ?? '')
    ? resourceLocale as GhostLocale
    : null;
  return (
    (manifestLocale ? manifest.locales[manifestLocale] : undefined) ?? manifest.locales.en ?? null
  );
}

export function ghostReadmeLocale(locale: string | undefined | null): GhostLocale {
  const resourceLocale = isClassicalLocale(locale) ? modernLocaleOf(locale) : locale;
  return (GHOST_LOCALES as readonly string[]).includes(resourceLocale ?? '')
    ? (resourceLocale as GhostLocale)
    : 'en';
}

export function ghostReadmePathFor(
  manifest: GhostManifest,
  locale: string | undefined | null,
): string | null {
  return selectGhostReadmePath(manifest.readme, ghostReadmeLocale(locale));
}

const GHOST_APP_CONTEXT_LOCALES = ['zh-CN', 'en', 'ja', 'ko'] as const;
export function ghostAppContextLocale(locale: string | undefined | null): (typeof GHOST_APP_CONTEXT_LOCALES)[number] {
  return (GHOST_APP_CONTEXT_LOCALES as readonly string[]).includes(locale ?? '')
    ? (locale as (typeof GHOST_APP_CONTEXT_LOCALES)[number])
    : 'en';
}

export function ghostAppContextLanguages(locale: SupportedLocale) {
  return { locale: ghostAppContextLocale(locale), uiLocale: modernLocaleOf(locale) };
}

export interface GhostAppContextOrganization {
  id: string;
}

const GHOST_APP_CONTEXT_ORGANIZATION_ID_MAX_LENGTH = 128;

export function ghostAppContextOrganization(
  user: { membershipKind?: string | null; orgId?: string | null } | null | undefined,
): { organization?: GhostAppContextOrganization } {
  if (!user || user.membershipKind !== 'org' || typeof user.orgId !== 'string') return {};
  const id = user.orgId.trim();
  if (id.length === 0 || id.length > GHOST_APP_CONTEXT_ORGANIZATION_ID_MAX_LENGTH) return {};
  return { organization: { id } };
}

export function ghostAppContextSessionUser<T extends { id: string }>(input: {
  user: T | null | undefined;
  boundaryPending: boolean;
  session: { mode: string; dataOwnerId: string | null };
}): T | null {
  if (input.boundaryPending || !input.user) return null;
  return input.session.mode === 'cloud' && input.session.dataOwnerId === input.user.id ? input.user : null;
}

export function withGhostResolvedLocale(
  manifest: GhostManifest,
  locale: string | undefined | null,
): GhostManifest {
  const resolvedLocale = (SUPPORTED_LOCALES as readonly string[]).includes(locale ?? '')
    ? (locale as SupportedLocale)
    : DEFAULT_LOCALE;
  return { ...manifest, resolvedLocale };
}

type GhostSchemaLocaleText = { title?: string; description?: string };
type GhostSchemaLocaleShape = { title: boolean; description: boolean };

const GHOST_SCHEMA_MAP_KEYWORDS = [
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
] as const;
const GHOST_SCHEMA_SINGLE_KEYWORDS = [
  'additionalProperties',
  'unevaluatedProperties',
  'propertyNames',
  'items',
  'contains',
  'not',
  'if',
  'then',
  'else',
] as const;
const GHOST_SCHEMA_ARRAY_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'] as const;

function ghostJsonPointerChild(pointer: string, segment: string | number): string {
  if (typeof segment === 'number') return `${pointer}/${segment}`;
  const hasTilde = segment.includes('~');
  const hasSlash = segment.includes('/');
  if (!hasTilde && !hasSlash) return `${pointer}/${segment}`;
  const escaped =
    hasTilde && hasSlash
      ? segment.replace(/~/g, '~0').replace(/\//g, '~1')
      : hasTilde
        ? segment.replace(/~/g, '~0')
        : segment.replace(/\//g, '~1');
  return `${pointer}/${escaped}`;
}

function collectGhostSchemaLocaleShape(
  schema: unknown,
  pointer = '',
  result: Record<string, GhostSchemaLocaleShape> = Object.create(null) as Record<
    string,
    GhostSchemaLocaleShape
  >,
): Record<string, GhostSchemaLocaleShape> {
  if (!isPlainObject(schema)) return result;
  const title = typeof schema.title === 'string';
  const description = typeof schema.description === 'string';
  if (title || description) result[pointer] = { title, description };
  for (const keyword of GHOST_SCHEMA_MAP_KEYWORDS) {
    const children = schema[keyword];
    if (!isPlainObject(children)) continue;
    const keys = Object.keys(children);
    if (keys.length === 0) continue;
    const keywordPointer = ghostJsonPointerChild(pointer, keyword);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      const child = children[key];
      if (!isPlainObject(child)) continue;
      collectGhostSchemaLocaleShape(child, ghostJsonPointerChild(keywordPointer, key), result);
    }
  }
  for (const keyword of GHOST_SCHEMA_SINGLE_KEYWORDS) {
    const child = schema[keyword];
    if (!isPlainObject(child)) continue;
    collectGhostSchemaLocaleShape(child, ghostJsonPointerChild(pointer, keyword), result);
  }
  for (const keyword of GHOST_SCHEMA_ARRAY_KEYWORDS) {
    const children = schema[keyword];
    if (!Array.isArray(children) || children.length === 0) continue;
    const keywordPointer = ghostJsonPointerChild(pointer, keyword);
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      if (!isPlainObject(child)) continue;
      collectGhostSchemaLocaleShape(child, ghostJsonPointerChild(keywordPointer, index), result);
    }
  }
  return result;
}

function resolveGhostSchemaLocale(
  schema: Record<string, unknown>,
  localized: Record<string, GhostSchemaLocaleText>,
  pointer = '',
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...schema };
  const text = localized[pointer];
  if (text?.title !== undefined) result.title = text.title;
  if (text?.description !== undefined) result.description = text.description;
  for (const keyword of GHOST_SCHEMA_MAP_KEYWORDS) {
    const children = schema[keyword];
    if (!isPlainObject(children)) continue;
    const keys = Object.keys(children);
    if (keys.length === 0) {
      result[keyword] = {};
      continue;
    }
    const keywordPointer = ghostJsonPointerChild(pointer, keyword);
    const nextChildren: Record<string, unknown> = {};
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      const child = children[key];
      const nextChild = isPlainObject(child)
        ? resolveGhostSchemaLocale(child, localized, ghostJsonPointerChild(keywordPointer, key))
        : child;
      if (key === '__proto__') {
        Object.defineProperty(nextChildren, key, {
          value: nextChild,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        nextChildren[key] = nextChild;
      }
    }
    result[keyword] = nextChildren;
  }
  for (const keyword of GHOST_SCHEMA_SINGLE_KEYWORDS) {
    const child = schema[keyword];
    if (!isPlainObject(child)) continue;
    result[keyword] = resolveGhostSchemaLocale(
      child,
      localized,
      ghostJsonPointerChild(pointer, keyword),
    );
  }
  for (const keyword of GHOST_SCHEMA_ARRAY_KEYWORDS) {
    const children = schema[keyword];
    if (!Array.isArray(children)) continue;
    if (children.length === 0) {
      result[keyword] = [];
      continue;
    }
    const keywordPointer = ghostJsonPointerChild(pointer, keyword);
    result[keyword] = children.map((child, index) =>
      isPlainObject(child)
        ? resolveGhostSchemaLocale(child, localized, ghostJsonPointerChild(keywordPointer, index))
        : child,
    );
  }
  return result;
}

const GHOST_LOCALE_ALLOWED_TOP_LEVEL_FIELDS = new Set([
  'name',
  'description',
  'whenToUse',
  'tools',
  'panel',
  'mainView',
  'taskView',
  'network',
  'node',
  'setup',
]);

export function validateGhostManifestLocaleResource(
  raw: unknown,
  manifest: GhostManifest,
): { ok: true; resource: GhostManifestLocaleResource } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'locale 文件必须是对象' };
  const unknownTopLevelField = Object.keys(raw).find(
    (field) => !GHOST_LOCALE_ALLOWED_TOP_LEVEL_FIELDS.has(field),
  );
  if (unknownTopLevelField) {
    return { ok: false, reason: `locale 含未知字段 ${JSON.stringify(unknownTopLevelField)}` };
  }
  if (
    raw.name !== undefined &&
    (typeof raw.name !== 'string' || raw.name.trim().length === 0 || raw.name.length > 64)
  ) {
    return { ok: false, reason: 'locale.name 必须是 1–64 字符的非空字符串' };
  }
  const optionalText = (
    field: 'description' | 'whenToUse',
    max: number,
  ): string | undefined | { error: string } => {
    const value = raw[field];
    if (value === undefined) return undefined;
    if (manifest[field] === undefined) {
      return { error: `locale.${field} 不应存在：原 manifest 未声明该字段` };
    }
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
      return { error: `locale.${field} 必须是 1–${max} 字符的非空字符串` };
    }
    return value;
  };
  const description = optionalText('description', GHOST_MANIFEST_SUMMARY_MAX_CHARS);
  if (isPlainObject(description) && typeof description.error === 'string') {
    return { ok: false, reason: description.error };
  }
  const whenToUse = optionalText('whenToUse', GHOST_MANIFEST_SUMMARY_MAX_CHARS);
  if (isPlainObject(whenToUse) && typeof whenToUse.error === 'string') {
    return { ok: false, reason: whenToUse.error };
  }

  let tools: GhostManifestLocaleResource['tools'];
  if (raw.tools !== undefined) {
    if (manifest.tools === undefined) {
      return { ok: false, reason: 'locale.tools 不应存在：原 manifest 未声明工具' };
    }
    if (!isPlainObject(raw.tools)) {
      return { ok: false, reason: 'locale.tools 必须按 tool name 提供对象' };
    }
    const expectedNames = new Set(manifest.tools.map((tool) => tool.name));
    const actualNames = Object.keys(raw.tools);
    const unknown = actualNames.find((name) => !expectedNames.has(name));
    if (unknown) return { ok: false, reason: `locale.tools 含未知工具 ${JSON.stringify(unknown)}` };
    tools = Object.create(null) as NonNullable<GhostManifestLocaleResource['tools']>;
    for (const tool of manifest.tools) {
      const localized = raw.tools[tool.name];
      if (localized === undefined) continue;
      if (!isPlainObject(localized)) {
        return { ok: false, reason: `locale.tools[${JSON.stringify(tool.name)}] 必须是对象` };
      }
      const unknownToolField = Object.keys(localized).find(
        (field) => field !== 'description' && field !== 'parameters',
      );
      if (unknownToolField) {
        return {
          ok: false,
          reason: `locale.tools[${JSON.stringify(tool.name)}] 含未知字段 ${JSON.stringify(unknownToolField)}`,
        };
      }
      if (
        typeof localized.description !== 'string' ||
        localized.description.trim().length === 0 ||
        localized.description.length > 1024
      ) {
        return {
          ok: false,
          reason: `locale.tools[${JSON.stringify(tool.name)}].description 必须是 1–1024 字符的非空字符串`,
        };
      }
      let parameters: Record<string, GhostSchemaLocaleText> | undefined;
      if (localized.parameters !== undefined) {
        const parameterShape = collectGhostSchemaLocaleShape(tool.parameters);
        const parameterPointers = Object.keys(parameterShape);
        if (parameterPointers.length === 0) {
          return {
            ok: false,
            reason: `locale.tools[${JSON.stringify(tool.name)}].parameters 不应存在：原参数 schema 没有 title / description`,
          };
        }
        if (!isPlainObject(localized.parameters)) {
          return {
            ok: false,
            reason: `locale.tools[${JSON.stringify(tool.name)}].parameters 必须按 JSON Pointer 提供参数文案`,
          };
        }
        const unknownPointer = Object.keys(localized.parameters).find(
          (pointer) => parameterShape[pointer] === undefined,
        );
        if (unknownPointer) {
          return {
            ok: false,
            reason: `locale.tools[${JSON.stringify(tool.name)}].parameters 含未知路径 ${JSON.stringify(unknownPointer)}`,
          };
        }
        parameters = Object.create(null) as Record<string, GhostSchemaLocaleText>;
        for (const pointer of parameterPointers) {
          const shape = parameterShape[pointer];
          const localizedText = localized.parameters[pointer];
          if (localizedText === undefined) continue;
          if (!isPlainObject(localizedText)) {
            return {
              ok: false,
              reason: `locale.tools[${JSON.stringify(tool.name)}].parameters[${JSON.stringify(pointer)}] 必须是对象`,
            };
          }
          const unknownField = Object.keys(localizedText).find(
            (field) =>
              !(
                (field === 'title' && shape.title) ||
                (field === 'description' && shape.description)
              ),
          );
          if (unknownField) {
            return {
              ok: false,
              reason: `locale.tools[${JSON.stringify(tool.name)}].parameters[${JSON.stringify(pointer)}] 含未知字段 ${JSON.stringify(unknownField)}`,
            };
          }
          if (
            localizedText.title !== undefined &&
            (typeof localizedText.title !== 'string' ||
              localizedText.title.trim().length === 0 ||
              localizedText.title.length > 256)
          ) {
            return {
              ok: false,
              reason: `locale.tools[${JSON.stringify(tool.name)}].parameters[${JSON.stringify(pointer)}].title 必须是 1–256 字符的非空字符串`,
            };
          }
          if (
            localizedText.description !== undefined &&
            (typeof localizedText.description !== 'string' ||
              localizedText.description.trim().length === 0 ||
              localizedText.description.length > 1024)
          ) {
            return {
              ok: false,
              reason: `locale.tools[${JSON.stringify(tool.name)}].parameters[${JSON.stringify(pointer)}].description 必须是 1–1024 字符的非空字符串`,
            };
          }
          parameters[pointer] = {
            ...(typeof localizedText.title === 'string' ? { title: localizedText.title } : {}),
            ...(typeof localizedText.description === 'string'
              ? { description: localizedText.description }
              : {}),
          };
        }
      }
      tools[tool.name] = {
        description: localized.description,
        ...(parameters !== undefined ? { parameters } : {}),
      };
    }
  }

  let panel: GhostManifestLocaleResource['panel'];
  if (raw.panel !== undefined) {
    if (manifest.panel?.title === undefined) {
      return { ok: false, reason: 'locale.panel 不应存在：原 manifest 未声明 panel.title' };
    }
    if (!isPlainObject(raw.panel)) {
      return { ok: false, reason: 'locale.panel 必须是含 title 的对象' };
    }
    const unknownPanelField = Object.keys(raw.panel).find((field) => field !== 'title');
    if (unknownPanelField) {
      return { ok: false, reason: `locale.panel 含未知字段 ${JSON.stringify(unknownPanelField)}` };
    }
    if (
      typeof raw.panel.title !== 'string' ||
      raw.panel.title.trim().length === 0 ||
      raw.panel.title.length > 64
    ) {
      return { ok: false, reason: 'locale.panel.title 必须是 1–64 字符的非空字符串' };
    }
    panel = { title: raw.panel.title };
  }

  let mainView: GhostManifestLocaleResource['mainView'];
  if (raw.mainView !== undefined) {
    if (manifest.mainView?.title === undefined) {
      return {
        ok: false,
        reason: 'locale.mainView 不应存在：原 manifest 未声明 mainView.title',
      };
    }
    if (!isPlainObject(raw.mainView)) {
      return { ok: false, reason: 'locale.mainView 必须是含 title 的对象' };
    }
    const unknownMainViewField = Object.keys(raw.mainView).find((field) => field !== 'title');
    if (unknownMainViewField) {
      return {
        ok: false,
        reason: `locale.mainView 含未知字段 ${JSON.stringify(unknownMainViewField)}`,
      };
    }
    if (
      typeof raw.mainView.title !== 'string' ||
      raw.mainView.title.trim().length === 0 ||
      raw.mainView.title.length > 64
    ) {
      return {
        ok: false,
        reason: 'locale.mainView.title 必须是 1–64 字符的非空字符串',
      };
    }
    mainView = { title: raw.mainView.title };
  }

  let taskView: GhostManifestLocaleResource['taskView'];
  if (raw.taskView !== undefined) {
    if (manifest.taskView?.title === undefined) {
      return {
        ok: false,
        reason: 'locale.taskView 不应存在：原 manifest 未声明 taskView.title',
      };
    }
    if (!isPlainObject(raw.taskView)) {
      return { ok: false, reason: 'locale.taskView 必须是含 title 的对象' };
    }
    const unknownTaskViewField = Object.keys(raw.taskView).find((field) => field !== 'title');
    if (unknownTaskViewField) {
      return {
        ok: false,
        reason: `locale.taskView 含未知字段 ${JSON.stringify(unknownTaskViewField)}`,
      };
    }
    if (
      typeof raw.taskView.title !== 'string' ||
      raw.taskView.title.trim().length === 0 ||
      raw.taskView.title.length > 64
    ) {
      return {
        ok: false,
        reason: 'locale.taskView.title 必须是 1–64 字符的非空字符串',
      };
    }
    taskView = { title: raw.taskView.title };
  }

  const validateLocalizedLabels = (
    rawValue: unknown,
    fieldPath: string,
    declarations: ReadonlyArray<{ key: string; hint?: string }>,
  ):
    | { ok: true; labels?: Record<string, { label: string; hint?: string }> }
    | { ok: false; reason: string } => {
    if (rawValue === undefined) return { ok: true };
    if (declarations.length === 0) {
      return { ok: false, reason: `${fieldPath} 不应存在：原 manifest 未声明对应项目` };
    }
    if (!isPlainObject(rawValue)) {
      return { ok: false, reason: `${fieldPath} 必须按稳定 key 提供对象` };
    }
    const expectedKeys = new Set(declarations.map((declaration) => declaration.key));
    const unknownKey = Object.keys(rawValue).find((key) => !expectedKeys.has(key));
    if (unknownKey) {
      return { ok: false, reason: `${fieldPath} 含未知 key ${JSON.stringify(unknownKey)}` };
    }
    const labels = Object.create(null) as Record<string, { label: string; hint?: string }>;
    for (const declaration of declarations) {
      const localized = rawValue[declaration.key];
      if (localized === undefined) continue;
      if (!isPlainObject(localized)) {
        return { ok: false, reason: `${fieldPath}[${JSON.stringify(declaration.key)}] 必须是对象` };
      }
      const allowHint = declaration.hint !== undefined;
      const unknownField = Object.keys(localized).find(
        (field) => field !== 'label' && !(allowHint && field === 'hint'),
      );
      if (unknownField) {
        return {
          ok: false,
          reason: `${fieldPath}[${JSON.stringify(declaration.key)}] 含未知字段 ${JSON.stringify(unknownField)}`,
        };
      }
      if (
        typeof localized.label !== 'string' ||
        localized.label.trim().length === 0 ||
        localized.label.length > 64
      ) {
        return {
          ok: false,
          reason: `${fieldPath}[${JSON.stringify(declaration.key)}].label 必须是 1–64 字符的非空字符串`,
        };
      }
      if (
        localized.hint !== undefined &&
        (typeof localized.hint !== 'string' ||
          localized.hint.trim().length === 0 ||
          localized.hint.length > 200)
      ) {
        return {
          ok: false,
          reason: `${fieldPath}[${JSON.stringify(declaration.key)}].hint 必须是 1–200 字符的非空字符串`,
        };
      }
      labels[declaration.key] = {
        label: localized.label,
        ...(typeof localized.hint === 'string' ? { hint: localized.hint } : {}),
      };
    }
    return { ok: true, labels };
  };

  const secretDecls = manifest.network?.secrets ?? [];
  const connectionDecls = manifest.network?.connections ?? [];
  let network: GhostManifestLocaleResource['network'];
  if (raw.network !== undefined) {
    if (secretDecls.length === 0 && connectionDecls.length === 0) {
      return { ok: false, reason: 'locale.network 不应存在：原 manifest 未声明凭证或连接' };
    }
    if (!isPlainObject(raw.network)) {
      return { ok: false, reason: 'locale.network 必须是含 secrets / connections 的对象' };
    }
    const unknownNetworkField = Object.keys(raw.network).find(
      (field) => field !== 'secrets' && field !== 'connections',
    );
    if (unknownNetworkField) {
      return {
        ok: false,
        reason: `locale.network 含未知字段 ${JSON.stringify(unknownNetworkField)}`,
      };
    }
    const secrets = validateLocalizedLabels(
      raw.network.secrets,
      'locale.network.secrets',
      secretDecls,
    );
    if (!secrets.ok) return secrets;
    const connections = validateLocalizedLabels(
      raw.network.connections,
      'locale.network.connections',
      connectionDecls,
    );
    if (!connections.ok) return connections;
    network = {
      ...(secrets.labels !== undefined ? { secrets: secrets.labels } : {}),
      ...(connections.labels !== undefined ? { connections: connections.labels } : {}),
    };
  }

  const nodeSecretDecls = manifest.node?.secretBindings ?? [];
  let node: GhostManifestLocaleResource['node'];
  if (raw.node !== undefined) {
    if (nodeSecretDecls.length === 0) {
      return { ok: false, reason: 'locale.node 不应存在：原 manifest 未声明 node.secretBindings' };
    }
    if (!isPlainObject(raw.node)) {
      return { ok: false, reason: 'locale.node 必须是含 secretBindings 的对象' };
    }
    const unknownNodeField = Object.keys(raw.node).find((field) => field !== 'secretBindings');
    if (unknownNodeField) {
      return { ok: false, reason: `locale.node 含未知字段 ${JSON.stringify(unknownNodeField)}` };
    }
    const secretBindings = validateLocalizedLabels(
      raw.node.secretBindings,
      'locale.node.secretBindings',
      nodeSecretDecls,
    );
    if (!secretBindings.ok) return secretBindings;
    node = secretBindings.labels !== undefined ? { secretBindings: secretBindings.labels } : {};
  }

  let setup: GhostManifestLocaleResource['setup'];
  if (raw.setup !== undefined) {
    const setupKvDecls = new Map<string, { key: string }>();
    for (const group of manifest.setup?.requires ?? []) {
      for (const requirement of group.anyOf) {
        if (requirement.kind === 'kv') setupKvDecls.set(requirement.key, { key: requirement.key });
      }
    }
    if (setupKvDecls.size === 0) {
      return { ok: false, reason: 'locale.setup 不应存在：原 manifest 未声明 setup kv 项' };
    }
    if (!isPlainObject(raw.setup)) {
      return { ok: false, reason: 'locale.setup 必须是含 kv 的对象' };
    }
    const unknownSetupField = Object.keys(raw.setup).find((field) => field !== 'kv');
    if (unknownSetupField) {
      return { ok: false, reason: `locale.setup 含未知字段 ${JSON.stringify(unknownSetupField)}` };
    }
    const kv = validateLocalizedLabels(raw.setup.kv, 'locale.setup.kv', [...setupKvDecls.values()]);
    if (!kv.ok) return kv;
    if (kv.labels !== undefined) {
      const localizedKv = Object.create(null) as Record<string, { label: string }>;
      for (const [key, localized] of Object.entries(kv.labels)) {
        localizedKv[key] = { label: localized.label };
      }
      setup = { kv: localizedKv };
    } else {
      setup = {};
    }
  }

  return {
    ok: true,
    resource: {
      ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
      ...(typeof description === 'string' ? { description } : {}),
      ...(typeof whenToUse === 'string' ? { whenToUse } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(raw.mail === true ? { mail: true as const } : {}),
      ...(panel !== undefined ? { panel } : {}),
      ...(mainView !== undefined ? { mainView } : {}),
      ...(taskView !== undefined ? { taskView } : {}),
      ...(network !== undefined ? { network } : {}),
      ...(node !== undefined ? { node } : {}),
      ...(setup !== undefined ? { setup } : {}),
    },
  };
}

export function resolveGhostManifestLocale(
  manifest: GhostManifest,
  resource: GhostManifestLocaleResource,
): GhostManifest {
  return {
    ...manifest,
    ...(resource.name !== undefined ? { name: resource.name } : {}),
    ...(resource.description !== undefined ? { description: resource.description } : {}),
    ...(resource.whenToUse !== undefined ? { whenToUse: resource.whenToUse } : {}),
    ...(manifest.tools !== undefined && resource.tools !== undefined
      ? {
          tools: manifest.tools.map((tool) => {
            const localized = resource.tools![tool.name];
            if (localized === undefined) return tool;
            return {
              ...tool,
              description: localized.description,
              ...(tool.parameters !== undefined && localized.parameters !== undefined
                ? { parameters: resolveGhostSchemaLocale(tool.parameters, localized.parameters) }
                : {}),
            };
          }),
        }
      : {}),
    ...(manifest.panel !== undefined && resource.panel !== undefined
      ? { panel: { ...manifest.panel, title: resource.panel.title } }
      : {}),
    ...(manifest.mainView !== undefined && resource.mainView !== undefined
      ? { mainView: { ...manifest.mainView, title: resource.mainView.title } }
      : {}),
    ...(manifest.taskView !== undefined && resource.taskView !== undefined
      ? { taskView: { ...manifest.taskView, title: resource.taskView.title } }
      : {}),
    ...(manifest.network !== undefined && resource.network !== undefined
      ? {
          network: {
            ...manifest.network,
            ...(manifest.network.secrets !== undefined && resource.network.secrets !== undefined
              ? {
                  secrets: manifest.network.secrets.map((secret) => ({
                    ...secret,
                    ...(resource.network!.secrets![secret.key] ?? {}),
                  })),
                }
              : {}),
            ...(manifest.network.connections !== undefined &&
            resource.network.connections !== undefined
              ? {
                  connections: manifest.network.connections.map((connection) => ({
                    ...connection,
                    ...(resource.network!.connections![connection.key] ?? {}),
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(manifest.node !== undefined && resource.node?.secretBindings !== undefined
      ? {
          node: {
            ...manifest.node,
            secretBindings: manifest.node.secretBindings?.map((binding) => ({
              ...binding,
              ...(resource.node!.secretBindings![binding.key] ?? {}),
            })),
          },
        }
      : {}),
    ...(manifest.setup !== undefined && resource.setup?.kv !== undefined
      ? {
          setup: {
            requires: manifest.setup.requires.map((group) => ({
              anyOf: group.anyOf.map((requirement) =>
                requirement.kind === 'kv' && resource.setup!.kv![requirement.key] !== undefined
                  ? { ...requirement, label: resource.setup!.kv![requirement.key].label }
                  : requirement,
              ),
            })),
          },
        }
      : {}),
  };
}

export function validateGhostManifest(value: unknown): ManifestValidation {
  return validateGhostManifestInput(value, false, false);
}

export function validateStoredGhostManifest(value: unknown): ManifestValidation {
  return validateWithStoredMcpApps(value, raw => validateGhostManifestInput(raw, false, true));
}

export function validateInstalledGhostManifest(value: unknown): ManifestValidation {
  return validateWithStoredMcpApps(value, raw => validateGhostManifestInput(raw, true, true));
}

function validateGhostManifestInput(
  value: unknown,
  preserveHistoricalTasks: boolean,
  preserveHistoricalParameterSize: boolean,
): ManifestValidation {
  const preparation = prepareGhostManifestForValidation(value);
  if (!preparation.ok) return preparation;
  const prepared = preparation.prepared;
  const raw = prepared.raw;
  if (raw.mail !== undefined && raw.mail !== true) return { ok: false, reason: 'mail 出现时必须是 true' };
  const mailReader = raw.mailReader === undefined ? undefined : parseMailReader(raw.mailReader);
  if (raw.mailReader !== undefined && !mailReader) {
    return { ok: false, reason: 'mailReader 必须声明合法的 tool 与 hosts' };
  }
  if (mailReader && (raw.mail !== true || !Array.isArray(raw.tools) ||
      !raw.tools.some(tool => isPlainObject(tool) && tool.name === mailReader.tool))) {
    return { ok: false, reason: 'mailReader 必须同时声明 mail: true 与对应的 tools 工具' };
  }
  if (!isValidGhostId(raw.id)) {
    return { ok: false, reason: 'id 必须是 1–32 位小写字母/数字/连字符(不能以连字符开头)' };
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || raw.name.length > 64) {
    return { ok: false, reason: 'name 必须是 1–64 字符的非空字符串' };
  }
  if (
    typeof raw.version !== 'string' ||
    raw.version.trim().length === 0 ||
    raw.version.length > 32
  ) {
    return { ok: false, reason: 'version 必须是 1–32 字符的非空字符串' };
  }
  if (raw.releaseNotes !== undefined && typeof raw.releaseNotes !== 'string') {
    return { ok: false, reason: 'releaseNotes 必须是纯文本字符串' };
  }
  if (raw.minCindyVersion !== undefined && !isValidCindyVersion(raw.minCindyVersion)) {
    return { ok: false, reason: 'minCindyVersion 必须是合法的 SemVer 字符串' };
  }
  if (raw.kind !== undefined && raw.kind !== 'chip') {
    return {
      ok: false,
      reason: `kind 必须是 "chip" 或省略(缺省即 chip),得到 ${JSON.stringify(raw.kind)}(意识只有芯片一种形态,declaration 已移除)`,
    };
  }
  if (
    raw.author !== undefined &&
    (typeof raw.author !== 'string' || raw.author.trim().length === 0 || raw.author.length > 64)
  ) {
    return { ok: false, reason: 'author 必须是 1–64 字符的非空字符串' };
  }
  const declaredFilePathFolds = [
    GHOST_MANIFEST_FILE,
    raw.entry,
    raw.icon,
    raw.settingsHtml,
    isPlainObject(raw.panel) ? raw.panel.html : undefined,
    isPlainObject(raw.mainView) ? raw.mainView.html : undefined,
    isPlainObject(raw.taskView) ? raw.taskView.html : undefined,
    isPlainObject(raw.node) ? raw.node.entry : undefined,
    ...(isPlainObject(raw.node) && Array.isArray(raw.node.entries) ? raw.node.entries : []),
  ]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase());
  const isSameOrDescendant = (path: string, ancestor: string): boolean =>
    path === ancestor || path.startsWith(`${ancestor}/`);
  const pathsConflict = (left: string, right: string): boolean =>
    isSameOrDescendant(left, right) || isSameOrDescendant(right, left);
  let locales: GhostManifest['locales'];
  if (raw.locales !== undefined) {
    if (!isPlainObject(raw.locales)) {
      return { ok: false, reason: 'locales 必须是语言到 locale JSON 路径的对象' };
    }
    const unknownLocale = Object.keys(raw.locales).find(
      (locale) => !(GHOST_LOCALES as readonly string[]).includes(locale),
    );
    if (unknownLocale) {
      return {
        ok: false,
        reason: `locales 含宿主不支持的语言 ${JSON.stringify(unknownLocale)}(可用:${GHOST_LOCALES.join(' / ')})`,
      };
    }
    if (raw.locales.en === undefined) {
      return { ok: false, reason: 'locales 必须提供 en，作为所有不支持语言的固定回退' };
    }
    const normalized: Partial<Record<GhostLocale, string>> = {};
    const seenPaths = new Set<string>();
    const manualDirFolds = (
      isPlainObject(raw.manual) && Array.isArray(raw.manual.items) ? raw.manual.items : []
    )
      .map((item) => (isPlainObject(item) ? item.dir : undefined))
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.toLowerCase());
    for (const locale of GHOST_LOCALES) {
      const localePath = raw.locales[locale];
      if (localePath === undefined) continue;
      if (
        typeof localePath !== 'string' ||
        !isSafeGhostRelativePath(localePath) ||
        !localePath.toLowerCase().endsWith('.json')
      ) {
        return {
          ok: false,
          reason: `locales.${locale} 必须是安装目录内以 .json 结尾的安全相对路径`,
        };
      }
      const normalizedLocalePath = localePath.toLowerCase();
      const conflictsWithFile = declaredFilePathFolds.includes(normalizedLocalePath);
      const conflictsWithManualDir = manualDirFolds.some((dir) =>
        pathsConflict(dir, normalizedLocalePath),
      );
      if (conflictsWithFile || conflictsWithManualDir) {
        return {
          ok: false,
          reason: `locales.${locale} 路径 ${JSON.stringify(localePath)} 与插件其他声明文件大小写折叠后冲突`,
        };
      }
      if (seenPaths.has(normalizedLocalePath)) {
        return { ok: false, reason: `locales 含重复路径 ${JSON.stringify(localePath)}` };
      }
      seenPaths.add(normalizedLocalePath);
      normalized[locale] = localePath;
    }
    locales = normalized as GhostManifestLocales;
  }
  let readme: GhostManifest['readme'];
  if (raw.readme !== undefined) {
    const localeFolds = Object.values(locales ?? {}).map((path) => path.toLowerCase());
    const contentDirFolds = [raw.skill, raw.manual]
      .flatMap((decl) => (isPlainObject(decl) && Array.isArray(decl.items) ? decl.items : []))
      .map((item) => (isPlainObject(item) ? item.dir : undefined))
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.toLowerCase());
    const result = validateGhostReadmeDeclaration(
      raw.readme,
      (fold) =>
        [...declaredFilePathFolds, ...localeFolds].some((path) => pathsConflict(path, fold)) ||
        contentDirFolds.some((dir) => pathsConflict(dir, fold)),
    );
    if (!result.ok) return result;
    readme = result.readme;
  }
  if (
    raw.description !== undefined &&
    (typeof raw.description !== 'string' ||
      raw.description.trim().length === 0 ||
      raw.description.length > GHOST_MANIFEST_SUMMARY_MAX_CHARS)
  ) {
    return {
      ok: false,
      reason: `description 必须是 1–${GHOST_MANIFEST_SUMMARY_MAX_CHARS} 字符的非空字符串`,
    };
  }
  if (
    raw.whenToUse !== undefined &&
    (typeof raw.whenToUse !== 'string' ||
      raw.whenToUse.trim().length === 0 ||
      raw.whenToUse.length > GHOST_MANIFEST_SUMMARY_MAX_CHARS)
  ) {
    return {
      ok: false,
      reason: `whenToUse 必须是 1–${GHOST_MANIFEST_SUMMARY_MAX_CHARS} 字符的非空字符串`,
    };
  }
  if (raw.icon !== undefined) {
    if (!isSafeGhostRelativePath(raw.icon)) {
      return { ok: false, reason: 'icon 必须是安装目录内的安全相对路径' };
    }
    if (ghostIconMimeType(raw.icon) === null) {
      return {
        ok: false,
        reason: `icon 扩展名不受支持(可用:${Object.keys(GHOST_ICON_MIME_BY_EXT).join(' / ')})`,
      };
    }
  }
  let panel: GhostPanelDecl | undefined;
  if (raw.panel !== undefined) {
    const p = raw.panel;
    if (!isPlainObject(p)) return { ok: false, reason: 'panel 必须是对象' };
    if (
      p.title !== undefined &&
      (typeof p.title !== 'string' || p.title.length === 0 || p.title.length > 64)
    ) {
      return { ok: false, reason: 'panel.title 必须是 1–64 字符的字符串' };
    }
    if (!isSafeGhostRelativePath(p.html)) {
      return { ok: false, reason: 'panel.html 必填,且必须是安装目录内的安全相对路径' };
    }
    if (
      p.minWidth !== undefined &&
      (typeof p.minWidth !== 'number' ||
        !Number.isFinite(p.minWidth) ||
        p.minWidth < 120 ||
        p.minWidth > 1200)
    ) {
      return { ok: false, reason: 'panel.minWidth 必须是 120–1200 之间的数字' };
    }
    if (
      p.defaultFraction !== undefined &&
      (typeof p.defaultFraction !== 'number' ||
        !Number.isFinite(p.defaultFraction) ||
        p.defaultFraction < 0.05 ||
        p.defaultFraction > 0.8)
    ) {
      return { ok: false, reason: 'panel.defaultFraction 必须是 0.05–0.8 之间的数字' };
    }
    let systemButtons: GhostPanelDecl['systemButtons'];
    if (p.systemButtons !== undefined) {
      const sb = p.systemButtons;
      if (!isPlainObject(sb)) {
        return { ok: false, reason: 'panel.systemButtons 必须是对象(如 { "maximize": false })' };
      }
      const knownButtons = ['maximize', 'detach', 'minimize'];
      for (const key of Object.keys(sb)) {
        if (!knownButtons.includes(key)) {
          continue;
        }
        if (typeof (sb as Record<string, unknown>)[key] !== 'boolean') {
          return { ok: false, reason: `panel.systemButtons.${key} 必须是布尔值` };
        }
      }
      const maximize = (sb as Record<string, unknown>).maximize;
      const detach = (sb as Record<string, unknown>).detach;
      const minimize = (sb as Record<string, unknown>).minimize;
      systemButtons = {
        ...unknownDeclarationFields(sb, knownButtons),
        ...(typeof maximize === 'boolean' ? { maximize } : {}),
        ...(typeof detach === 'boolean' ? { detach } : {}),
        ...(typeof minimize === 'boolean' ? { minimize } : {}),
      };
    }
    let position: GhostPanelPosition | undefined;
    if (p.position !== undefined) {
      if (!(GHOST_PANEL_POSITIONS as readonly string[]).includes(p.position as string)) {
        return {
          ok: false,
          reason: `panel.position 必须是 ${GHOST_PANEL_POSITIONS.join(' / ')}`,
        };
      }
      position = p.position as GhostPanelPosition;
      if (
        position === 'tab' &&
        (p.minWidth !== undefined ||
          p.defaultFraction !== undefined ||
          p.systemButtons !== undefined)
      ) {
        return {
          ok: false,
          reason:
            "panel.minWidth / panel.defaultFraction / panel.systemButtons 仅停靠形态(left)有效,position:'tab' 时请移除",
        };
      }
    }
    panel = {
      ...unknownDeclarationFields(p, ['title', 'position', 'html', 'minWidth', 'defaultFraction', 'systemButtons']),
      ...(p.title !== undefined ? { title: p.title as string } : {}),
      ...(position !== undefined ? { position } : {}),
      html: p.html as string,
      ...(p.minWidth !== undefined ? { minWidth: p.minWidth as number } : {}),
      ...(p.defaultFraction !== undefined ? { defaultFraction: p.defaultFraction as number } : {}),
      ...(systemButtons !== undefined ? { systemButtons } : {}),
    };
  }

  let mainView: GhostMainViewDecl | undefined;
  if (raw.mainView !== undefined) {
    if (!isPlainObject(raw.mainView)) {
      return { ok: false, reason: 'mainView 必须是对象' };
    }
    if (
      raw.mainView.title !== undefined &&
      (typeof raw.mainView.title !== 'string' ||
        raw.mainView.title.trim().length === 0 ||
        raw.mainView.title.length > 64)
    ) {
      return { ok: false, reason: 'mainView.title 必须是 1–64 字符的非空字符串' };
    }
    if (
      raw.mainView.icon !== undefined &&
      !(GHOST_MAIN_VIEW_ICONS as readonly unknown[]).includes(raw.mainView.icon)
    ) {
      return {
        ok: false,
        reason: `mainView.icon 必须是以下系统图标之一:${GHOST_MAIN_VIEW_ICONS.join(' / ')}`,
      };
    }
    if (!isPortableGhostRelativePath(raw.mainView.html)) {
      return {
        ok: false,
        reason: 'mainView.html 必填，且必须是安装目录内的安全相对路径',
      };
    }
    if (
      raw.mainView.open !== undefined &&
      !(GHOST_MAIN_VIEW_OPEN_MODES as readonly unknown[]).includes(raw.mainView.open)
    ) {
      return {
        ok: false,
        reason: `mainView.open 必须是 ${GHOST_MAIN_VIEW_OPEN_MODES.join(' / ')}`,
      };
    }
    if (raw.mainView.multiple !== undefined && raw.mainView.multiple !== true) {
      return { ok: false, reason: 'mainView.multiple 只接受字面量 true(不需要时省略)' };
    }
    if (raw.mainView.side !== undefined) {
      if (raw.mainView.open !== 'sidebar') {
        return { ok: false, reason: "mainView.side 只在 open:'sidebar' 时有效,其它打开方式请移除" };
      }
      if (!(GHOST_TAB_SIDES as readonly unknown[]).includes(raw.mainView.side)) {
        return { ok: false, reason: `mainView.side 必须是 ${GHOST_TAB_SIDES.join(' / ')}` };
      }
    }
    mainView = {
      ...unknownDeclarationFields(raw.mainView, ['html', 'title', 'icon', 'preferredIcon', 'navIcon', 'open', 'side', 'multiple']),
      ...(isGhostNavIconPath(raw.mainView.navIcon) ? { navIcon: raw.mainView.navIcon } : {}),
      ...(typeof raw.mainView.preferredIcon === 'string' ? { preferredIcon: raw.mainView.preferredIcon } : {}),
      ...(raw.mainView.title !== undefined ? { title: raw.mainView.title } : {}),
      ...(raw.mainView.icon !== undefined ? { icon: raw.mainView.icon as GhostMainViewIcon } : {}),
      ...(raw.mainView.open !== undefined
        ? { open: raw.mainView.open as GhostMainViewOpenMode }
        : {}),
      ...(raw.mainView.side !== undefined ? { side: raw.mainView.side as GhostTabSide } : {}),
      ...(raw.mainView.multiple === true ? { multiple: true as const } : {}),
      html: raw.mainView.html,
    };
  }

  let taskView: GhostTaskViewDecl | undefined;
  if (raw.taskView !== undefined) {
    if (!isPlainObject(raw.taskView)) {
      return { ok: false, reason: 'taskView 必须是对象' };
    }
    if (
      raw.taskView.title !== undefined &&
      (typeof raw.taskView.title !== 'string' ||
        raw.taskView.title.trim().length === 0 ||
        raw.taskView.title.length > 64)
    ) {
      return { ok: false, reason: 'taskView.title 必须是 1–64 字符的非空字符串' };
    }
    if (!isPortableGhostRelativePath(raw.taskView.html)) {
      return { ok: false, reason: 'taskView.html 必填，且必须是安装目录内的安全相对路径' };
    }
    if (raw.taskView.remote !== undefined && raw.taskView.remote !== true) {
      return { ok: false, reason: 'taskView.remote 只接受 true' };
    }
    taskView = {
      ...unknownDeclarationFields(raw.taskView, ['html', 'title', 'remote']),
      ...(raw.taskView.title !== undefined ? { title: raw.taskView.title } : {}),
      html: raw.taskView.html,
      ...(raw.taskView.remote === true ? { remote: true as const } : {}),
    };
  }

  if (!isSafeGhostRelativePath(raw.entry)) {
    return { ok: false, reason: '必须提供 entry(安装目录内的安全相对路径,电子脑逻辑入口)' };
  }
  if (
    raw.launch !== undefined &&
    !(GHOST_LAUNCH_MODES as readonly string[]).includes(raw.launch as string)
  ) {
    return { ok: false, reason: `launch 必须是 ${GHOST_LAUNCH_MODES.join(' / ')}` };
  }
  if (raw.settingsHtml !== undefined && !isSafeGhostRelativePath(raw.settingsHtml)) {
    return { ok: false, reason: 'settingsHtml 必须是安装目录内的安全相对路径' };
  }
  if (raw.showTaskPreferences !== undefined && typeof raw.showTaskPreferences !== 'boolean') {
    return { ok: false, reason: 'showTaskPreferences 必须是布尔值' };
  }
  if (raw.githubRelease !== undefined && !preserveHistoricalParameterSize && !getGhostGithubReleaseRepository(raw)) {
    return { ok: false, reason: 'githubRelease requires settingsHtml and a GitHub owner/repository' };
  }
  if (raw.imEntrance !== undefined && !preserveHistoricalParameterSize) {
    if (typeof raw.imEntrance !== 'boolean') return { ok: false, reason: 'imEntrance 必须是布尔值' };
    const imAgent = raw.agent as Record<string, unknown> | undefined;
    if (raw.imEntrance && (imAgent?.tasks !== true || imAgent?.targets !== true)) {
      return { ok: false, reason: 'imEntrance: true 需要同时声明 agent.tasks 与 agent.targets' };
    }
  }
  const rawImEntranceMetadata = raw.imEntranceMetadata;
  const imEntranceName = raw.imEntrance === true
    && rawImEntranceMetadata && typeof rawImEntranceMetadata === 'object' && !Array.isArray(rawImEntranceMetadata)
    && Object.keys(rawImEntranceMetadata).length === 1
    && 'name' in rawImEntranceMetadata && typeof rawImEntranceMetadata.name === 'string'
    && !/[\u0000-\u001f\u007f]/u.test(rawImEntranceMetadata.name)
    ? rawImEntranceMetadata.name.trim() : '';
  const imEntranceMetadata = imEntranceName && imEntranceName.length <= 80 ? { name: imEntranceName } : undefined;
  if (rawImEntranceMetadata !== undefined && !imEntranceMetadata && !preserveHistoricalParameterSize) {
    return { ok: false, reason: 'imEntranceMetadata 需要 imEntrance: true 和 1–80 字符的平台名称' };
  }

  if (raw.settingsHeight !== undefined) {
    if (raw.settingsHtml === undefined) {
      return {
        ok: false,
        reason: '声明了 settingsHeight 但没有 settingsHtml——没有界面就没有高度可言',
      };
    }
    if (
      typeof raw.settingsHeight !== 'number' ||
      !Number.isFinite(raw.settingsHeight) ||
      raw.settingsHeight < 160 ||
      raw.settingsHeight > 800
    ) {
      return { ok: false, reason: 'settingsHeight 必须是 160–800 之间的数字' };
    }
  }
  if (!Array.isArray(raw.slots)) {
    return { ok: false, reason: 'schemaVersion 2 的 slots 必须是数组' };
  }
  const slots: LegacyGhostSlot[] = [];
  for (const s of raw.slots) {
    const name = s === 'model' ? 'cindy' : s;
    if (typeof name !== 'string' || !GHOST_SLOT_NAME_RE.test(name)) {
      return {
        ok: false,
        reason: `slots 含格式非法的卡槽名称 ${JSON.stringify(s)}`,
      };
    }
    if (slots.includes(name)) {
      return { ok: false, reason: `slots 含重复卡槽 ${JSON.stringify(s)}` };
    }
    slots.push(name);
  }
  if (panel !== undefined && !slots.includes('panel')) {
    return { ok: false, reason: '声明了 panel 但 slots 未包含 "panel"' };
  }
  if (slots.includes('panel') && panel === undefined) {
    return { ok: false, reason: 'slots 声明了 "panel" 但缺少 panel(面板由意识自绘,html 必填)' };
  }
  if (mainView !== undefined && !slots.includes('main-view')) {
    return { ok: false, reason: '声明了 mainView 但 slots 未包含 "main-view"' };
  }
  if (slots.includes('main-view') && mainView === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "main-view" 但缺少 mainView(html 必填)',
    };
  }
  if (taskView !== undefined && !slots.includes('task-view')) {
    return { ok: false, reason: '声明了 taskView 但 slots 未包含 "task-view"' };
  }
  if (slots.includes('task-view') && taskView === undefined) {
    return { ok: false, reason: 'slots 声明了 "task-view" 但缺少 taskView(html 必填)' };
  }
  if (taskView?.remote === true && !slots.includes('live-screen')) {
    return { ok: false, reason: 'taskView.remote 需要同时声明 liveScreen: true' };
  }

  let card: GhostCardNeeds | undefined;
  if (raw.card !== undefined) {
    if (!isPlainObject(raw.card)) {
      return { ok: false, reason: 'card 能力详单必须是对象(如 { "externalLinks": true })' };
    }
    if (!slots.includes('card')) {
      return { ok: false, reason: '声明了 card 能力详单但 slots 未包含 "card"' };
    }
    const cardRaw = raw.card as Record<string, unknown>;
    if (cardRaw.externalLinks !== undefined && typeof cardRaw.externalLinks !== 'boolean') {
      return { ok: false, reason: 'card.externalLinks 必须是布尔值' };
    }
    const cardExtensions = unknownDeclarationFields(cardRaw, ['externalLinks']);
    if (cardRaw.externalLinks === true || Object.keys(cardExtensions).length > 0) {
      card = { ...cardExtensions, ...(cardRaw.externalLinks === true ? { externalLinks: true } : {}) };
    }
  }

  if (slots.includes('badge') && panel === undefined) {
    return {
      ok: false,
      reason:
        'slots 声明了 "badge" 但缺少 panel——未读点承诺「点开能看到内容」,没有面板的意识点亮了也无处可点',
    };
  }

  let tools: GhostToolDecl[] | undefined;
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools) || raw.tools.length === 0 || raw.tools.length > GHOST_TOOLS_MAX) {
      return { ok: false, reason: `tools 必须是 1–${GHOST_TOOLS_MAX} 项的数组` };
    }
    tools = [];
    const seenNames = new Set<string>();
    for (const t of raw.tools) {
      if (!isPlainObject(t)) return { ok: false, reason: 'tools 每项必须是对象' };
      if (typeof t.name === 'string' && isGhostManifestReservedRecordKey(t.name)) {
        return {
          ok: false,
          reason: `tools[].name 不允许使用对象保留键名 ${JSON.stringify(t.name)}`,
        };
      }
      if (typeof t.name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(t.name)) {
        return {
          ok: false,
          reason: 'tools[].name 必须是小写字母开头的 1–64 位小写/数字/下划线/连字符',
        };
      }
      if (seenNames.has(t.name))
        return { ok: false, reason: `tools 含重名工具 ${JSON.stringify(t.name)}` };
      seenNames.add(t.name);
      if (
        typeof t.description !== 'string' ||
        t.description.trim().length === 0 ||
        t.description.length > 1024
      ) {
        return { ok: false, reason: 'tools[].description 必须是 1–1024 字符的非空字符串' };
      }
      if (t.parameters !== undefined) {
        if (!isPlainObject(t.parameters))
          return { ok: false, reason: 'tools[].parameters 必须是对象(JSON Schema)' };
        try {
          const serialized = JSON.stringify(t.parameters);
          const size = preserveHistoricalParameterSize
            ? serialized.length
            : new TextEncoder().encode(serialized).length;
          if (size > 16_384) {
            return { ok: false, reason: 'tools[].parameters 过大(上限 16KB)' };
          }
        } catch {
          return { ok: false, reason: 'tools[].parameters 必须可序列化' };
        }
      }
      if (t.approval !== undefined && t.approval !== 'auto' && t.approval !== 'each-call') {
        return { ok: false, reason: 'tools[].approval 只能是 "auto" 或 "each-call"' };
      }
      tools.push({
        name: t.name,
        description: t.description,
        ...(prepared.schemaVersion === 3 && t.exposure === 'startup' ? { exposure: 'startup' as const } : {}),
        ...(t.parameters !== undefined
          ? { parameters: t.parameters as Record<string, unknown> }
          : {}),
        ...(t.approval !== undefined ? { approval: t.approval } : {}),
      });
    }
  }
  if (tools !== undefined && !slots.includes('tool')) {
    return { ok: false, reason: '声明了 tools 但 slots 未包含 "tool"' };
  }
  if (slots.includes('tool') && tools === undefined) {
    return { ok: false, reason: 'slots 声明了 "tool" 但缺少 tools(注册什么工具要写清楚)' };
  }

  const cindyRaw =
    raw.cindy !== undefined ? raw.cindy : prepared.schemaVersion === 2 ? raw.model : undefined;
  let cindy: GhostCindyNeeds | undefined;
  if (cindyRaw !== undefined) {
    if (!isPlainObject(cindyRaw)) {
      return { ok: false, reason: 'cindy 能力详单必须是对象(如 { "image": ["generate"] })' };
    }
    if (!slots.includes('cindy')) {
      return { ok: false, reason: '声明了 cindy 能力详单但 slots 未包含 "cindy"' };
    }
    cindy = unknownDeclarationFields(cindyRaw, ['image', 'video', 'media', 'text', 'embed', 'models', 'search', 'oneshotModel']);
    const oneshotModelRaw = cindyRaw.oneshotModel;
    if (
      oneshotModelRaw !== undefined &&
      (typeof oneshotModelRaw !== 'string' ||
        oneshotModelRaw.trim().length === 0 ||
        oneshotModelRaw.length > 128)
    ) {
      return {
        ok: false,
        reason: 'cindy.oneshotModel 必须是 1–128 字符的目录模型 id(如 "codex/gpt-5.5")',
      };
    }
    const actionTable: Record<string, readonly string[]> = {
      image: GHOST_MODEL_IMAGE_ACTIONS,
      video: GHOST_MODEL_VIDEO_ACTIONS,
      media: GHOST_CINDY_MEDIA_ACTIONS,
      text: GHOST_CINDY_TEXT_ACTIONS,
      embed: GHOST_CINDY_EMBED_ACTIONS,
      models: GHOST_CINDY_MODELS_ACTIONS,
      search: GHOST_CINDY_SEARCH_ACTIONS,
    };
    for (const [category, actionsRaw] of Object.entries(cindyRaw)) {
      if (category === 'oneshotModel') continue;
      if (!Object.hasOwn(actionTable, category)) continue;
      if (category === 'models' && preserveHistoricalParameterSize && !isGhostCindyModelActionsDeclaration(actionsRaw)) {
        Object.assign(cindy, { models: actionsRaw });
        continue;
      }

      if (!Array.isArray(actionsRaw) || actionsRaw.length === 0) {
        return { ok: false, reason: `cindy.${category} 必须是非空数组` };
      }
      const actions: string[] = [];
      for (const a of actionsRaw) {
        if (typeof a !== 'string' || !GHOST_SLOT_NAME_RE.test(a)) {
          return {
            ok: false,
            reason: `cindy.${category} 动作必须是合法的能力标识: ${JSON.stringify(a)}`,
          };
        }
        if (actions.includes(a)) {
          return { ok: false, reason: `cindy.${category} 含重复动作 ${JSON.stringify(a)}` };
        }
        actions.push(a);
      }
      if (category === 'image') cindy.image = actions as GhostModelImageAction[];
      else if (category === 'video') cindy.video = actions as GhostModelVideoAction[];
      else if (category === 'media') cindy.media = actions as GhostCindyMediaAction[];
      else if (category === 'text') cindy.text = actions as GhostCindyTextAction[];
      else if (category === 'embed') cindy.embed = actions as GhostCindyEmbedAction[];
      else if (category === 'models') cindy.models = actions as GhostCindyModelsAction[];
      else if (category === 'search') cindy.search = actions as GhostCindySearchAction[];
      else
        return {
          ok: false,
          reason: `cindy 能力类目 ${JSON.stringify(category)} 尚未接线(主机缺陷)`,
        };
    }
    if (oneshotModelRaw !== undefined) {
      if (!cindy.text?.includes('oneshot')) {
        return {
          ok: false,
          reason: 'cindy.oneshotModel 必须与 text 含 "oneshot" 成对声明(它是快问快答的偏好模型)',
        };
      }
      cindy.oneshotModel = (oneshotModelRaw as string).trim();
    }
    if (Object.keys(cindy).filter((key) => key !== 'oneshotModel').length === 0) {
      return { ok: false, reason: 'cindy 能力详单不能是空对象' };
    }
    if (cindy.search?.includes('web') && (!slots.includes('tool') || tools === undefined)) {
      return {
        ok: false,
        reason: 'cindy.search.web 只允许由真实 tool-call 触发，必须同时声明 "tool" 槽和 tools',
      };
    }
  }

  let agent: GhostAgentNeeds | undefined;
  if (raw.agent !== undefined) {
    if (!isPlainObject(raw.agent)) {
      return { ok: false, reason: 'agent 能力详单必须是对象(如 { "background": true })' };
    }
    if (!slots.includes('agent')) {
      return { ok: false, reason: '声明了 agent 能力详单但 slots 未包含 "agent"' };
    }
    const agentRaw = raw.agent as Record<string, unknown>;
    if (!preserveHistoricalTasks && agentRaw.hostTools !== undefined && (!Array.isArray(agentRaw.hostTools) || agentRaw.hostTools.some(group => typeof group !== 'string'))) {
      return { ok: false, reason: 'agent.hostTools must be a string array' };
    }
    if (agentRaw.background !== undefined && typeof agentRaw.background !== 'boolean') {
      return { ok: false, reason: 'agent.background 必须是布尔值' };
    }
    if (agentRaw.errand !== undefined && typeof agentRaw.errand !== 'boolean') {
      return { ok: false, reason: 'agent.errand 必须是布尔值' };
    }
    if (!preserveHistoricalTasks && agentRaw.tasks !== undefined && typeof agentRaw.tasks !== 'boolean') {
      return { ok: false, reason: 'agent.tasks must be boolean' };
    }
    if (!preserveHistoricalTasks && agentRaw.hiddenTasks !== undefined) {
      if (typeof agentRaw.hiddenTasks !== 'boolean') {
        return { ok: false, reason: 'agent.hiddenTasks must be boolean' };
      }
      if (agentRaw.hiddenTasks === true && agentRaw.tasks !== true) {
        return { ok: false, reason: 'agent.hiddenTasks: true 需要同时声明 agent.tasks: true' };
      }
    }
    if (!preserveHistoricalTasks && agentRaw.targets !== undefined) {
      if (typeof agentRaw.targets !== 'boolean') return { ok: false, reason: 'agent.targets must be boolean' };
      if (agentRaw.targets === true && agentRaw.tasks !== true) {
        return { ok: false, reason: 'agent.targets: true 需要同时声明 agent.tasks: true' };
      }
    }
    if (!preserveHistoricalTasks && agentRaw.delegation !== undefined) {
      if (typeof agentRaw.delegation !== 'boolean') return { ok: false, reason: 'agent.delegation must be boolean' };
      if (agentRaw.delegation === true && (agentRaw.tasks !== true || agentRaw.targets !== true)) {
        return { ok: false, reason: 'agent.delegation requires agent.tasks and agent.targets' };
      }
    }
    if (agentRaw.schedule !== undefined && typeof agentRaw.schedule !== 'boolean') {
      return { ok: false, reason: 'agent.schedule 必须是布尔值' };
    }
    if (!preserveHistoricalTasks && agentRaw.observe !== undefined && typeof agentRaw.observe !== 'boolean') {
      return { ok: false, reason: 'agent.observe must be boolean' };
    }
    if (!preserveHistoricalTasks && agentRaw.companions !== undefined && typeof agentRaw.companions !== 'boolean') return { ok: false, reason: 'agent.companions must be boolean' };
    if (!preserveHistoricalTasks && agentRaw.modelPreferences !== undefined && typeof agentRaw.modelPreferences !== 'boolean') return { ok: false, reason: 'agent.modelPreferences must be boolean' };
    if (!preserveHistoricalTasks && agentRaw.checks !== undefined && typeof agentRaw.checks !== 'boolean') return { ok: false, reason: 'agent.checks must be boolean' };
    if (!preserveHistoricalTasks && agentRaw.checkSources !== undefined &&
        (agentRaw.checks !== true || !Array.isArray(agentRaw.checkSources) || agentRaw.checkSources.length < 1 || agentRaw.checkSources.length > 16 ||
         !agentRaw.checkSources.every((v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(v)) ||
         new Set(agentRaw.checkSources).size !== agentRaw.checkSources.length))
      return { ok: false, reason: 'agent.checkSources requires checks and 1–16 unique source names' };
    if (agentRaw.background !== true && agentRaw.errand !== true && agentRaw.schedule !== true && agentRaw.tasks !== true && agentRaw.observe !== true && agentRaw.companions !== true && agentRaw.modelPreferences !== true && agentRaw.checks !== true && Object.keys(unknownDeclarationFields(agentRaw, preserveHistoricalTasks ? ['background', 'errand', 'schedule'] : ['background', 'errand', 'schedule', 'tasks', 'hiddenTasks', 'targets', 'delegation', 'observe', 'companions', 'modelPreferences', 'checks', 'checkSources'])).length === 0) {
      return {
        ok: false,
        reason:
          'agent 能力详单只有 background: true / errand: true / schedule: true / tasks: true / observe: true / companions: true / modelPreferences: true / checks: true 八项加档；仅需用户点击触发时请省略 agent 字段',
      };
    }
    agent = {
      ...unknownDeclarationFields(agentRaw, preserveHistoricalTasks ? ['background', 'errand', 'schedule'] : ['background', 'errand', 'schedule', 'tasks', 'hiddenTasks', 'targets', 'delegation', 'observe', 'companions', 'modelPreferences', 'checks', 'checkSources']),
      ...(agentRaw.background === true ? { background: true } : {}),
      ...(agentRaw.errand === true ? { errand: true } : {}),
      ...(agentRaw.tasks === true ? { tasks: true } : {}),
      ...(agentRaw.tasks === true && agentRaw.targets === true ? { targets: true } : {}),
      ...(agentRaw.tasks === true && agentRaw.targets === true && agentRaw.delegation === true ? { delegation: true } : {}),
      ...(agentRaw.tasks === true && agentRaw.hiddenTasks === true ? { hiddenTasks: true } : {}),
      ...(agentRaw.schedule === true ? { schedule: true } : {}),
      ...(agentRaw.observe === true ? { observe: true } : {}),
      ...(agentRaw.companions === true ? { companions: true } : {}),
      ...(agentRaw.modelPreferences === true ? { modelPreferences: true } : {}),
      ...(agentRaw.checks === true ? { checks: true } : {}),
      ...(agentRaw.checks === true && Array.isArray(agentRaw.checkSources) ? { checkSources: agentRaw.checkSources as string[] } : {}),
    };
  }

  let node: GhostNodeNeeds | undefined;
  if (raw.node !== undefined) {
    if (!isPlainObject(raw.node)) {
      return { ok: false, reason: 'node 能力详单必须是对象' };
    }
    if (!slots.includes('node')) {
      return { ok: false, reason: '声明了 node 能力详单但 slots 未包含 "node"' };
    }
    const nodeRaw = raw.node as Record<string, unknown>;
    if (!isSafeGhostRelativePath(nodeRaw.entry)) {
      return { ok: false, reason: 'node.entry 必须是安装目录内的安全相对路径' };
    }
    if (!/\.(?:c?js)$/.test(nodeRaw.entry)) {
      return { ok: false, reason: 'node.entry 必须是 CommonJS .js / .cjs 文件' };
    }
    if (nodeRaw.entry === raw.entry) {
      return { ok: false, reason: 'node.entry 不能与浏览器沙箱 entry 使用同一个文件' };
    }
    if (
      typeof nodeRaw.protocol !== 'string' ||
      !(GHOST_NODE_PROTOCOLS as readonly string[]).includes(nodeRaw.protocol)
    ) {
      return { ok: false, reason: `node.protocol 必须是 ${GHOST_NODE_PROTOCOLS.join(' / ')}` };
    }
    if (
      nodeRaw.lifecycle !== undefined &&
      (typeof nodeRaw.lifecycle !== 'string' ||
        !(GHOST_NODE_LIFECYCLES as readonly string[]).includes(nodeRaw.lifecycle))
    ) {
      return { ok: false, reason: `node.lifecycle 必须是 ${GHOST_NODE_LIFECYCLES.join(' / ')}` };
    }
    if (
      nodeRaw.idleTimeoutSeconds !== undefined &&
      (typeof nodeRaw.idleTimeoutSeconds !== 'number' ||
        !Number.isInteger(nodeRaw.idleTimeoutSeconds) ||
        nodeRaw.idleTimeoutSeconds < 30 ||
        nodeRaw.idleTimeoutSeconds > 3600)
    ) {
      return { ok: false, reason: 'node.idleTimeoutSeconds 必须是 30–3600 的整数' };
    }
    if (nodeRaw.lifecycle === 'resident' && nodeRaw.idleTimeoutSeconds !== undefined) {
      return { ok: false, reason: 'node.lifecycle 为 resident 时不能再声明 idleTimeoutSeconds' };
    }
    let nodeEntries: string[] | undefined;
    if (nodeRaw.entries !== undefined) {
      if (!Array.isArray(nodeRaw.entries) || nodeRaw.entries.length === 0) {
        return { ok: false, reason: 'node.entries 必须是非空数组(额外工作进程入口清单)' };
      }
      if (nodeRaw.entries.length > GHOST_NODE_MAX_EXTRA_ENTRIES) {
        return { ok: false, reason: `node.entries 最多 ${GHOST_NODE_MAX_EXTRA_ENTRIES} 条` };
      }
      const seen = new Set<string>();
      for (const extra of nodeRaw.entries) {
        if (!isSafeGhostRelativePath(extra)) {
          return { ok: false, reason: 'node.entries 每项必须是安装目录内的安全相对路径' };
        }
        if (!/\.(?:c?js)$/.test(extra)) {
          return { ok: false, reason: 'node.entries 每项必须是 CommonJS .js / .cjs 文件' };
        }
        if (extra === raw.entry) {
          return { ok: false, reason: 'node.entries 不能包含浏览器沙箱 entry' };
        }
        if (extra === nodeRaw.entry) {
          return { ok: false, reason: 'node.entries 不能重复主入口 node.entry' };
        }
        if (seen.has(extra)) {
          return { ok: false, reason: `node.entries 含重复入口 ${JSON.stringify(extra)}` };
        }
        seen.add(extra);
      }
      nodeEntries = nodeRaw.entries as string[];
    }
    if (nodeRaw.childSpawn !== undefined && typeof nodeRaw.childSpawn !== 'boolean') {
      return { ok: false, reason: 'node.childSpawn 必须是布尔值' };
    }
    if (nodeRaw.inheritEnv !== undefined && typeof nodeRaw.inheritEnv !== 'boolean') {
      return { ok: false, reason: 'node.inheritEnv 必须是布尔值' };
    }
    let nodeSecretBindings: GhostNodeSecretBinding[] | undefined;
    if (nodeRaw.secretBindings !== undefined) {
      if (
        !Array.isArray(nodeRaw.secretBindings) ||
        nodeRaw.secretBindings.length === 0 ||
        nodeRaw.secretBindings.length > GHOST_NODE_MAX_SECRET_BINDINGS
      ) {
        return {
          ok: false,
          reason: `node.secretBindings 必须是 1–${GHOST_NODE_MAX_SECRET_BINDINGS} 条的数组`,
        };
      }
      if (raw.settingsHtml === undefined) {
        return {
          ok: false,
          reason: 'node.secretBindings 需要 settingsHtml 收集凭证',
        };
      }
      nodeSecretBindings = [];
      const seenSecretKeys = new Set<string>();
      for (const bindingRaw of nodeRaw.secretBindings) {
        if (!isPlainObject(bindingRaw)) {
          return { ok: false, reason: 'node.secretBindings 每项必须是对象' };
        }
        const binding = bindingRaw as Record<string, unknown>;
        if (typeof binding.key === 'string' && isGhostManifestReservedRecordKey(binding.key)) {
          return {
            ok: false,
            reason: `node.secretBindings[].key 不允许使用对象保留键名 ${JSON.stringify(binding.key)}`,
          };
        }
        if (typeof binding.key !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(binding.key)) {
          return {
            ok: false,
            reason: 'node.secretBindings[].key 必须是小写字母开头的 1–32 位小写/数字/下划线',
          };
        }
        if (seenSecretKeys.has(binding.key)) {
          return {
            ok: false,
            reason: `node.secretBindings 含重复 key ${JSON.stringify(binding.key)}`,
          };
        }
        seenSecretKeys.add(binding.key);
        if (
          typeof binding.label !== 'string' ||
          binding.label.trim().length === 0 ||
          binding.label.length > 64
        ) {
          return {
            ok: false,
            reason: 'node.secretBindings[].label 必须是 1–64 字符的非空字符串',
          };
        }
        if (
          !Array.isArray(binding.methods) ||
          binding.methods.length === 0 ||
          binding.methods.length > GHOST_NODE_MAX_SECRET_METHODS
        ) {
          return {
            ok: false,
            reason: `node.secretBindings[].methods 必须是 1–${GHOST_NODE_MAX_SECRET_METHODS} 条的数组`,
          };
        }
        const methods: string[] = [];
        for (const method of binding.methods) {
          if (typeof method !== 'string' || !/^[A-Za-z0-9_./:-]{1,128}$/.test(method)) {
            return {
              ok: false,
              reason: 'node.secretBindings[].methods 每项必须是 1–128 位安全方法名',
            };
          }
          if (nodeRaw.protocol === 'mcp-stdio' && isGhostNodeMcpReservedMethod(method)) {
            return {
              ok: false,
              reason: `node.secretBindings[].methods 不能绑定宿主保留的 MCP 方法 ${JSON.stringify(method)}`,
            };
          }
          if (methods.includes(method)) {
            return {
              ok: false,
              reason: `node.secretBindings[].methods 含重复方法 ${JSON.stringify(method)}`,
            };
          }
          methods.push(method);
        }
        let bindingEntry: string | undefined;
        if (binding.entry !== undefined) {
          if (
            typeof binding.entry !== 'string' ||
            (binding.entry !== nodeRaw.entry && !(nodeEntries ?? []).includes(binding.entry))
          ) {
            return {
              ok: false,
              reason: 'node.secretBindings[].entry 必须逐字命中 node.entry 或 node.entries',
            };
          }
          bindingEntry = binding.entry;
        }
        if (
          binding.hint !== undefined &&
          (typeof binding.hint !== 'string' ||
            binding.hint.trim().length === 0 ||
            binding.hint.length > 200)
        ) {
          return {
            ok: false,
            reason: 'node.secretBindings[].hint 必须是 1–200 字符的非空字符串',
          };
        }
        if (binding.url !== undefined) {
          if (
            typeof binding.url !== 'string' ||
            binding.url.length === 0 ||
            binding.url.length > 200
          ) {
            return {
              ok: false,
              reason: 'node.secretBindings[].url 必须是 1–200 字符的字符串',
            };
          }
          let parsed: URL;
          try {
            parsed = new URL(binding.url);
          } catch {
            return { ok: false, reason: 'node.secretBindings[].url 不是合法的绝对地址' };
          }
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
            return {
              ok: false,
              reason: 'node.secretBindings[].url 仅支持 https 且不允许内嵌用户名/密码',
            };
          }
        }
        if (binding.oauthSecret !== undefined &&
          (typeof binding.oauthSecret !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(binding.oauthSecret))) {
          return { ok: false, reason: 'node.secretBindings[].oauthSecret 必须是本插件 OAuth 凭证键' };
        }
        nodeSecretBindings.push({
          ...unknownDeclarationFields(binding, ['key', 'label', 'methods', 'entry', 'hint', 'url', 'oauthSecret']),
          ...(binding.oauthSecret !== undefined ? { oauthSecret: binding.oauthSecret as string } : {}),
          key: binding.key,
          label: binding.label,
          methods,
          ...(bindingEntry !== undefined ? { entry: bindingEntry } : {}),
          ...(binding.hint !== undefined ? { hint: binding.hint as string } : {}),
          ...(binding.url !== undefined ? { url: binding.url as string } : {}),
        });
      }
    }
    node = {
      ...unknownDeclarationFields(nodeRaw, ['entry', 'protocol', 'lifecycle', 'idleTimeoutSeconds', 'entries', 'childSpawn', 'inheritEnv', 'secretBindings']),
      entry: nodeRaw.entry,
      protocol: nodeRaw.protocol as GhostNodeProtocol,
      ...(nodeRaw.lifecycle !== undefined
        ? { lifecycle: nodeRaw.lifecycle as GhostNodeLifecycle }
        : {}),
      ...(nodeRaw.idleTimeoutSeconds !== undefined
        ? { idleTimeoutSeconds: nodeRaw.idleTimeoutSeconds }
        : {}),
      ...(nodeEntries !== undefined ? { entries: nodeEntries } : {}),
      ...(nodeRaw.childSpawn !== undefined ? { childSpawn: nodeRaw.childSpawn } : {}),
      ...(nodeRaw.inheritEnv !== undefined ? { inheritEnv: nodeRaw.inheritEnv } : {}),
      ...(nodeSecretBindings !== undefined ? { secretBindings: nodeSecretBindings } : {}),
    };
  }
  if (slots.includes('node') && node === undefined) {
    return { ok: false, reason: 'slots 声明了 "node" 但缺少 node 工作进程详单' };
  }
  if (slots.includes('live-screen') && node === undefined) {
    return { ok: false, reason: 'liveScreen: true 需要同时声明 node 工作进程' };
  }
  let harnesses: GhostHarnessDecl[] | undefined;
  if (prepared.schemaVersion === 3 && raw.harnesses !== undefined) {
    const parsed = parseGhostHarnesses(raw.harnesses, node, preserveHistoricalParameterSize);
    if (parsed.ok) harnesses = parsed.harnesses;
    else if (!preserveHistoricalParameterSize) return { ok: false, reason: parsed.reason };
  }
  let fileOpener: GhostFileOpenerDecl | undefined;
  if (prepared.schemaVersion === 3 && raw.fileOpener !== undefined) {
    const parsed = parseGhostFileOpener(raw.fileOpener, node);
    if (parsed.ok) fileOpener = parsed.fileOpener;
    else if (!preserveHistoricalParameterSize) return { ok: false, reason: parsed.reason };
  }

  let preview: GhostPreviewNeeds | undefined;
  if (raw.preview !== undefined) {
    if (!isPlainObject(raw.preview)) {
      return { ok: false, reason: 'preview 详单必须是对象(如 { "hosts": ["*.example.com"] })' };
    }
    if (!slots.includes('preview')) {
      return { ok: false, reason: '声明了 preview 详单但 slots 未包含 "preview"' };
    }
    const previewRaw = raw.preview as Record<string, unknown>;
    if (!Array.isArray(previewRaw.hosts) || previewRaw.hosts.length === 0) {
      return { ok: false, reason: 'preview.hosts 必须是非空数组(可打开预览的域名白名单)' };
    }
    if (previewRaw.hosts.length > GHOST_PREVIEW_MAX_HOSTS) {
      return { ok: false, reason: `preview.hosts 最多 ${GHOST_PREVIEW_MAX_HOSTS} 条` };
    }
    const seenPreviewHosts = new Set<string>();
    for (const host of previewRaw.hosts) {
      if (
        (!isValidGhostNetworkHostPattern(host) || (typeof host === 'string' && host.includes('://'))) &&
        !(typeof host === 'string' && GHOST_PREVIEW_LOOPBACK_HOSTS.has(host))
      ) {
        return { ok: false, reason: `preview.hosts 含不合法域名模式 ${JSON.stringify(host)}` };
      }
      if (seenPreviewHosts.has(host)) {
        return { ok: false, reason: `preview.hosts 含重复域名 ${JSON.stringify(host)}` };
      }
      seenPreviewHosts.add(host);
    }
    preview = { ...unknownDeclarationFields(previewRaw, ['hosts']), hosts: previewRaw.hosts as string[] };
  }
  if (slots.includes('preview') && preview === undefined) {
    return {
      ok: false,
      reason: 'slots 声明了 "preview" 但缺少 preview 详单(hosts 域名白名单必填)',
    };
  }

  let browserExtension: GhostBrowserExtensionNeeds | undefined;
  if (raw.browserExtension !== undefined) {
    if (!isPlainObject(raw.browserExtension)) {
      return { ok: false, reason: 'browserExtension 详单必须是对象(如 { "protocol": "cindy-browser-extension/3", "extensionIds": [...] })' };
    }
    const needsRaw = raw.browserExtension as Record<string, unknown>;
    if (needsRaw.protocol !== GHOST_BROWSER_EXTENSION_PROTOCOL) {
      return { ok: false, reason: `browserExtension.protocol 必须是 ${JSON.stringify(GHOST_BROWSER_EXTENSION_PROTOCOL)}` };
    }
    if (!Array.isArray(needsRaw.extensionIds) || needsRaw.extensionIds.length === 0) {
      return { ok: false, reason: 'browserExtension.extensionIds 必须是非空数组(允许连接的扩展 id)' };
    }
    if (needsRaw.extensionIds.length > GHOST_BROWSER_EXTENSION_MAX_IDS) {
      return { ok: false, reason: `browserExtension.extensionIds 最多 ${GHOST_BROWSER_EXTENSION_MAX_IDS} 条` };
    }
    const seenExtensionIds = new Set<string>();
    for (const id of needsRaw.extensionIds) {
      if (typeof id !== 'string' || !GHOST_BROWSER_EXTENSION_ID_RE.test(id)) {
        return { ok: false, reason: `browserExtension.extensionIds 含不合法扩展 id ${JSON.stringify(id)}` };
      }
      if (seenExtensionIds.has(id)) {
        return { ok: false, reason: `browserExtension.extensionIds 含重复扩展 id ${JSON.stringify(id)}` };
      }
      seenExtensionIds.add(id);
    }
    let nativeHost: GhostBrowserExtensionNeeds['nativeHost'];
    if (needsRaw.nativeHost !== undefined) {
      if (!isPlainObject(needsRaw.nativeHost)) {
        return { ok: false, reason: 'browserExtension.nativeHost 必须是对象(如 { "name": "com.example.browser", "binary": "native-host/bin" })' };
      }
      const nativeRaw = needsRaw.nativeHost as Record<string, unknown>;
      if (
        typeof nativeRaw.name !== 'string' ||
        nativeRaw.name.length > 128 ||
        !GHOST_BROWSER_EXTENSION_NATIVE_HOST_RE.test(nativeRaw.name)
      ) {
        return { ok: false, reason: 'browserExtension.nativeHost.name 必须是点分小写字母、数字、下划线的 Native Messaging host 名' };
      }
      if (!isPortableGhostRelativePath(nativeRaw.binary)) {
        return { ok: false, reason: 'browserExtension.nativeHost.binary 必须是包内相对路径(平台二进制目录)' };
      }
      nativeHost = {
        ...unknownDeclarationFields(nativeRaw, ['name', 'binary']),
        name: nativeRaw.name,
        binary: nativeRaw.binary,
      };
    }
    if (needsRaw.pageControl !== undefined && needsRaw.pageControl !== true) {
      return { ok: false, reason: 'browserExtension.pageControl 只能省略或为字面量 true' };
    }
    let pageControlReplaces: { tools: string[]; manual?: string[] } | undefined;
    if (needsRaw.pageControlReplaces !== undefined) {
      const raw = needsRaw.pageControlReplaces as Record<string, unknown> | null;
      const names = (value: unknown) =>
        Array.isArray(value) &&
        value.length <= 32 &&
        value.every((name) => typeof name === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(name));
      if (
        needsRaw.pageControl !== true ||
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        !names(raw.tools) ||
        (raw.manual !== undefined && !names(raw.manual))
      ) {
        return {
          ok: false,
          reason: 'browserExtension.pageControlReplaces 须与 pageControl 同时声明,形如 {tools:[名称…], manual?:[名称…]}',
        };
      }
      pageControlReplaces = {
        tools: [...(raw.tools as string[])],
        ...(raw.manual !== undefined ? { manual: [...(raw.manual as string[])] } : {}),
      };
    }
    browserExtension = {
      ...unknownDeclarationFields(needsRaw, ['protocol', 'extensionIds', 'nativeHost', 'pageControl', 'pageControlReplaces']),
      protocol: GHOST_BROWSER_EXTENSION_PROTOCOL,
      extensionIds: needsRaw.extensionIds as string[],
      ...(nativeHost !== undefined ? { nativeHost } : {}),
      ...(needsRaw.pageControl === true ? { pageControl: true as const } : {}),
      ...(pageControlReplaces !== undefined ? { pageControlReplaces } : {}),
    };
  }

  let skill: GhostSkillNeeds | undefined;
  if (raw.skill !== undefined) {
    if (!isPlainObject(raw.skill)) {
      return {
        ok: false,
        reason:
          'skill 详单必须是对象(如 { "items": [{ "dir": "skills/foo", "name": "foo", "description": "..." }] })',
      };
    }
    if (!slots.includes('skill')) {
      return { ok: false, reason: '声明了 skill 详单但 slots 未包含 "skill"' };
    }
    const skillRaw = raw.skill as Record<string, unknown>;
    if (!Array.isArray(skillRaw.items) || skillRaw.items.length === 0) {
      return { ok: false, reason: 'skill.items 必须是非空数组(随包捆绑的技能清单)' };
    }
    if (skillRaw.items.length > GHOST_SKILL_MAX_ITEMS) {
      return { ok: false, reason: `skill.items 最多 ${GHOST_SKILL_MAX_ITEMS} 条` };
    }
    const skillItems: GhostSkillItem[] = [];
    const seenSkillNames = new Set<string>();
    const seenSkillDirs = new Set<string>();
    for (const item of skillRaw.items) {
      if (!isPlainObject(item)) {
        return { ok: false, reason: 'skill.items 每项必须是对象({ dir, name, description })' };
      }
      const itemRaw = item as Record<string, unknown>;
      if (!isSafeGhostRelativePath(itemRaw.dir)) {
        return {
          ok: false,
          reason: `skill.items[].dir 必须是包内安全相对路径(如 "skills/foo"),得到 ${JSON.stringify(itemRaw.dir)}`,
        };
      }
      if (
        typeof itemRaw.name !== 'string' ||
        itemRaw.name.length > GHOST_SKILL_NAME_MAX_CHARS ||
        !GHOST_SKILL_NAME_RE.test(itemRaw.name)
      ) {
        return {
          ok: false,
          reason: `skill.items[].name 必须是小写字母/数字加单连字符分段(禁首尾/连续连字符)、长度 1–${GHOST_SKILL_NAME_MAX_CHARS},得到 ${JSON.stringify(itemRaw.name)}`,
        };
      }
      if (
        typeof itemRaw.description !== 'string' ||
        itemRaw.description.trim().length === 0 ||
        itemRaw.description.length > 1024
      ) {
        return { ok: false, reason: 'skill.items[].description 必须是 1–1024 字符的非空字符串' };
      }
      const nameFold = itemRaw.name.toLowerCase();
      if (seenSkillNames.has(nameFold)) {
        return { ok: false, reason: `skill.items 含重复 name ${JSON.stringify(itemRaw.name)}` };
      }
      seenSkillNames.add(nameFold);
      const dirFold = itemRaw.dir.toLowerCase();
      if (seenSkillDirs.has(dirFold)) {
        return { ok: false, reason: `skill.items 含重复 dir ${JSON.stringify(itemRaw.dir)}` };
      }
      seenSkillDirs.add(dirFold);
      skillItems.push({ ...unknownDeclarationFields(itemRaw, ['dir', 'name', 'description']), dir: itemRaw.dir, name: itemRaw.name, description: itemRaw.description });
    }
    skill = { ...unknownDeclarationFields(skillRaw, ['items']), items: skillItems };
  }
  if (slots.includes('skill') && skill === undefined) {
    return { ok: false, reason: 'slots 声明了 "skill" 但缺少 skill 详单(items 技能清单必填)' };
  }

  let manual: GhostManualNeeds | undefined;
  if (raw.manual !== undefined) {
    if (!isPlainObject(raw.manual)) {
      return {
        ok: false,
        reason:
          'manual 必须是对象(如 { "items": [{ "dir": "manual/getting-started", "name": "getting-started", "description": "..." }] })',
      };
    }
    const manualRaw = raw.manual as Record<string, unknown>;
    if (!Array.isArray(manualRaw.items) || manualRaw.items.length === 0) {
      return { ok: false, reason: 'manual.items 必须是非空数组(随包手册索引)' };
    }
    if (manualRaw.items.length > GHOST_MANUAL_MAX_ITEMS) {
      return { ok: false, reason: `manual.items 最多 ${GHOST_MANUAL_MAX_ITEMS} 条` };
    }
    const manualItems: GhostManualItem[] = [];
    const seenManualNames = new Set<string>();
    const seenManualDirs = new Set<string>();
    for (const item of manualRaw.items) {
      if (!isPlainObject(item)) {
        return { ok: false, reason: 'manual.items 每项必须是对象({ dir, name, description })' };
      }
      const itemRaw = item as Record<string, unknown>;
      if (!isSafeGhostRelativePath(itemRaw.dir)) {
        return {
          ok: false,
          reason: `manual.items[].dir 必须是包内安全相对路径(如 "manual/getting-started"),得到 ${JSON.stringify(itemRaw.dir)}`,
        };
      }
      const dirFold = itemRaw.dir.toLowerCase();
      if (declaredFilePathFolds.some((path) => pathsConflict(dirFold, path))) {
        return {
          ok: false,
          reason: `manual.items[].dir ${JSON.stringify(itemRaw.dir)} 与插件声明文件路径大小写折叠后冲突`,
        };
      }
      if (
        typeof itemRaw.name !== 'string' ||
        itemRaw.name.length > GHOST_SKILL_NAME_MAX_CHARS ||
        !GHOST_SKILL_NAME_RE.test(itemRaw.name)
      ) {
        return {
          ok: false,
          reason: `manual.items[].name 必须是小写字母/数字加单连字符分段(禁首尾/连续连字符)、长度 1–${GHOST_SKILL_NAME_MAX_CHARS},得到 ${JSON.stringify(itemRaw.name)}`,
        };
      }
      if (
        typeof itemRaw.description !== 'string' ||
        itemRaw.description.trim().length === 0 ||
        itemRaw.description.length > GHOST_MANUAL_DESCRIPTION_MAX_CHARS
      ) {
        return {
          ok: false,
          reason: `manual.items[].description 必须是 1–${GHOST_MANUAL_DESCRIPTION_MAX_CHARS} 字符的非空字符串`,
        };
      }
      const nameFold = itemRaw.name.toLowerCase();
      if (seenManualNames.has(nameFold)) {
        return { ok: false, reason: `manual.items 含重复 name ${JSON.stringify(itemRaw.name)}` };
      }
      seenManualNames.add(nameFold);
      if (seenManualDirs.has(dirFold)) {
        return { ok: false, reason: `manual.items 含重复 dir ${JSON.stringify(itemRaw.dir)}` };
      }
      seenManualDirs.add(dirFold);
      manualItems.push({ ...unknownDeclarationFields(itemRaw, ['dir', 'name', 'description']),
        dir: itemRaw.dir,
        name: itemRaw.name,
        description: itemRaw.description,
      });
    }
    manual = { ...unknownDeclarationFields(manualRaw, ['items']), items: manualItems };
  }

  if (raw.routineEvents !== undefined && prepared.schemaVersion !== 3) {
    return { ok: false, reason: 'routineEvents requires schemaVersion 3' };
  }
  const routineEvents = raw.routineEvents === undefined ? undefined : parseGhostRoutineEvents(raw.routineEvents);
  if (routineEvents === null) return { ok: false, reason: 'Invalid routineEvents declaration' };
  const models = raw.models === undefined ? undefined : parseGhostModelsNeeds(raw.models);
  if (models === null) return { ok: false, reason: 'models must be { "types": [...] } with unique type names' };
  const systemPrompt = prepared.schemaVersion === 3 && raw.systemPrompt !== undefined
    ? parseGhostSystemPromptFragments(raw.systemPrompt) : undefined;
  if (raw.systemPrompt !== undefined && !systemPrompt && !preserveHistoricalParameterSize) {
    return { ok: false, reason: 'systemPrompt 必须是 v3 静态片段数组，含唯一 id、text、整数 order、scope: selected-task' };
  }
  let subscribe: GhostSubscribeNeeds | undefined;
  if (raw.subscribe !== undefined) {
    if (!isPlainObject(raw.subscribe)) {
      return { ok: false, reason: 'subscribe 订阅详单必须是对象(如 { "topics": ["turn"] })' };
    }
    if (!slots.includes('subscribe')) {
      return { ok: false, reason: '声明了 subscribe 订阅详单但 slots 未包含 "subscribe"' };
    }
    const subRaw = raw.subscribe as Record<string, unknown>;
    subscribe = unknownDeclarationFields(subRaw, ['topics', 'hooks', 'defaultOn', 'remote']);
    for (const field of ['topics', 'hooks'] as const) {
      const listRaw = subRaw[field];
      if (listRaw === undefined) continue;
      if (!Array.isArray(listRaw) || listRaw.length === 0) {
        return { ok: false, reason: `subscribe.${field} 必须是非空数组` };
      }
      const list: string[] = [];
      for (const item of listRaw) {
        if (typeof item !== 'string' || !GHOST_SLOT_NAME_RE.test(item)) {
          return {
            ok: false,
            reason: `subscribe.${field} 必须包含合法的事件标识: ${JSON.stringify(item)}`,
          };
        }
        if (list.includes(item)) {
          return { ok: false, reason: `subscribe.${field} 含重复项 ${JSON.stringify(item)}` };
        }
        list.push(item);
      }
      if (field === 'topics') subscribe.topics = list as GhostSubscribeTopic[];
      else subscribe.hooks = list as GhostSubscribeHook[];
    }
    if (subRaw.defaultOn !== undefined) {
      const validDefaultOn = subRaw.defaultOn === true && !!subscribe.hooks?.length &&
        subscribe.hooks.every((hook) => (GHOST_RUNTIME_DEFAULT_ON_HOOKS as readonly string[]).includes(hook));
      if (validDefaultOn) {
        subscribe.defaultOn = true;
      } else if (!preserveHistoricalTasks && !preserveHistoricalParameterSize) {
        return {
          ok: false,
          reason: 'subscribe.defaultOn 只能是 true，且 hooks 只能声明优化节点(will-model-request、did-tool-result)',
        };
      }
    }
    if (subRaw.remote !== undefined) {
      const remote: unknown = subRaw.remote;
      const validRemote = Array.isArray(remote) && remote.length > 0 && new Set(remote).size === remote.length &&
        remote.every((item) => typeof item === 'string' && GHOST_SLOT_NAME_RE.test(item)) &&
        (!remote.includes('usage') || subscribe.topics?.includes('turn') === true) &&
        (!remote.includes('tool-approval') || subscribe.hooks?.includes('will-tool-call') === true);
      if (validRemote) {
        subscribe.remote = [...remote] as GhostRemotePluginPoint[];
      } else if (!preserveHistoricalTasks && !preserveHistoricalParameterSize) {
        return {
          ok: false,
          reason: 'subscribe.remote 必须是不重复的非空标识数组；usage 需要同时订阅 topics 的 turn，tool-approval 需要同时声明 hooks 的 will-tool-call',
        };
      }
    }
    if (Object.keys(subscribe).length === 0) {
      if (subRaw.defaultOn === undefined && subRaw.remote === undefined) return { ok: false, reason: 'subscribe 订阅详单不能是空对象' };
      subscribe = undefined;
    }
    if (subscribe?.hooks?.some((hook) => (GHOST_MESSAGE_HOOKS as readonly string[]).includes(hook)) && raw.launch !== 'resident') {
      return {
        ok: false,
        reason:
          '声明了 subscribe.hooks(拦截钩子)必须同时声明 launch: "resident"——拦截要求常驻在场,否则每条消息都要等冷启动',
      };
    }
  }

  if (models?.types.includes('route') && !(subscribe?.hooks as readonly string[] | undefined)?.includes('will-start-task')) {
    return { ok: false, reason: 'A route model needs subscribe.hooks to include will-start-task' };
  }

  let network: GhostNetworkNeeds | undefined;
  if (raw.network !== undefined) {
    if (!isPlainObject(raw.network)) {
      return { ok: false, reason: 'network 详单必须是对象(如 { "hosts": ["api.example.com"] })' };
    }
    if (!slots.includes('network')) {
      return { ok: false, reason: '声明了 network 详单但 slots 未包含 "network"' };
    }
    const n = raw.network as Record<string, unknown>;
    const hasConnectionDecls = Array.isArray(n.connections) && n.connections.length > 0;
    if (n.hosts === undefined && !hasConnectionDecls) {
      return {
        ok: false,
        reason: `network.hosts 必须是 1–${GHOST_NETWORK_MAX_HOSTS} 条的数组(仅声明了 network.connections 时才可缺省)`,
      };
    }
    if (
      n.hosts !== undefined &&
      (!Array.isArray(n.hosts) || n.hosts.length > GHOST_NETWORK_MAX_HOSTS)
    ) {
      return { ok: false, reason: `network.hosts 必须是 1–${GHOST_NETWORK_MAX_HOSTS} 条的数组` };
    }
    if (Array.isArray(n.hosts) && n.hosts.length === 0 && !hasConnectionDecls) {
      return {
        ok: false,
        reason: `network.hosts 必须是 1–${GHOST_NETWORK_MAX_HOSTS} 条的数组(仅声明了 network.connections 时才允许为空)`,
      };
    }
    const bridge = !preserveHistoricalTasks && isByokAcpBridgeManifest({ schemaVersion: prepared.schemaVersion, node, harnesses, models });
    const hosts: string[] = [];
    for (const h of Array.isArray(n.hosts) ? n.hosts : []) {
      if (bridge && typeof h === 'string' && /[\u0080-\uffff]/.test(h)) {
        return { ok: false, reason: 'BYOK bridge network.hosts must use ASCII DNS names or ASCII Punycode' };
      }
      if (typeof h !== 'string' || !isValidGhostNetworkHostPattern(h.trim().toLowerCase())) {
        return {
          ok: false,
          reason: `network.hosts 含非法条目 ${JSON.stringify(h)}(填写域名模式或精确 HTTP(S)/WS(S) origin，不含路径、查询或内嵌凭证)`,
        };
      }
      const host = h.trim().toLowerCase();
      if (hosts.includes(host)) {
        return { ok: false, reason: `network.hosts 含重复条目 ${JSON.stringify(h)}` };
      }
      hosts.push(host);
    }
    let secrets: GhostSecretDecl[] | undefined;
    if (n.secrets !== undefined) {
      if (
        !Array.isArray(n.secrets) ||
        n.secrets.length === 0 ||
        n.secrets.length > GHOST_NETWORK_MAX_SECRETS
      ) {
        return {
          ok: false,
          reason: `network.secrets 必须是 1–${GHOST_NETWORK_MAX_SECRETS} 条的数组`,
        };
      }
      secrets = [];
      const seenKeys = new Set<string>();
      for (const s of n.secrets) {
        if (!isPlainObject(s)) return { ok: false, reason: 'network.secrets 每项必须是对象' };
        if (typeof s.key === 'string' && isGhostManifestReservedRecordKey(s.key)) {
          return {
            ok: false,
            reason: `network.secrets[].key 不允许使用对象保留键名 ${JSON.stringify(s.key)}`,
          };
        }
        if (typeof s.key !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(s.key)) {
          return {
            ok: false,
            reason: 'network.secrets[].key 必须是小写字母开头的 1–32 位小写/数字/下划线',
          };
        }
        if (seenKeys.has(s.key)) {
          return { ok: false, reason: `network.secrets 含重复 key ${JSON.stringify(s.key)}` };
        }
        if (node?.secretBindings?.some((binding) => binding.key === s.key)) {
          return {
            ok: false,
            reason: `network.secrets 的 key ${JSON.stringify(s.key)} 与 node.secretBindings 撞名`,
          };
        }
        seenKeys.add(s.key);
        if (typeof s.label !== 'string' || s.label.trim().length === 0 || s.label.length > 64) {
          return { ok: false, reason: 'network.secrets[].label 必须是 1–64 字符的非空字符串' };
        }
        let source: GhostSecretSource | undefined;
        if (s.source !== undefined) {
          if (
            typeof s.source !== 'string' ||
            !(GHOST_SECRET_SOURCES as readonly string[]).includes(s.source)
          ) {
            return {
              ok: false,
              reason: `network.secrets[].source 仅支持 ${GHOST_SECRET_SOURCES.join(' / ')}(缺省 user)`,
            };
          }
          if (s.source === 'login-email') source = 'login-email';
          if (s.source === 'oauth') source = 'oauth';
          if (s.source === 'gh-cli') source = 'gh-cli';
          if (s.source === 'oidc-token') source = 'oidc-token';
        }
        if (s.input !== undefined && s.input !== 'ghost') {
          return {
            ok: false,
            reason:
              'network.secrets[].input 已退役:Setup 表单直接从 Secret 声明生成,详情页由 settingsHtml 管理(删掉 input 字段即可;唯一可接受的遗留值是 "ghost")',
          };
        }
        const hostDerived = source === 'login-email' || source === 'oidc-token';
        if (s.input === 'ghost' && hostDerived) {
          return {
            ok: false,
            reason: `source: ${source} 的凭证不允许标注 input: ghost(派生凭证没有输入,谈不上谁收单)`,
          };
        }
        if (!hostDerived && raw.settingsHtml === undefined) {
          return {
            ok: false,
            reason:
              'network.secrets 声明了用户填写的凭证时必须同时声明 settingsHtml(调用前可由 Host Setup 卡收单,settingsHtml 仍是长期管理/替换/清除入口)',
          };
        }
        if (hostDerived && s.url !== undefined) {
          return {
            ok: false,
            reason: `network.secrets[].source 为 ${source} 时不允许声明 url(值取自主机登录态,没有"前往控制台"可去)`,
          };
        }
        if (hostDerived && s.exchange !== undefined) {
          return {
            ok: false,
            reason: `network.secrets[].source 为 ${source} 时不允许声明 exchange(登录态凭证不外送交换端点)`,
          };
        }
        if (source === 'gh-cli' && s.exchange !== undefined) {
          return {
            ok: false,
            reason:
              'network.secrets[].source 为 gh-cli 时不允许声明 exchange(GitHub token 只能直接注入 GitHub API)',
          };
        }
        if (
          s.hint !== undefined &&
          (typeof s.hint !== 'string' || s.hint.trim().length === 0 || s.hint.length > 200)
        ) {
          return { ok: false, reason: 'network.secrets[].hint 必须是 1–200 字符的非空字符串' };
        }
        if (s.url !== undefined) {
          if (typeof s.url !== 'string' || s.url.length === 0 || s.url.length > 200) {
            return { ok: false, reason: 'network.secrets[].url 必须是 1–200 字符的字符串' };
          }
          let parsed: URL;
          try {
            parsed = new URL(s.url);
          } catch {
            return { ok: false, reason: 'network.secrets[].url 不是合法的绝对地址' };
          }
          if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
            return {
              ok: false,
              reason: 'network.secrets[].url 仅支持 https 且不允许内嵌用户名/密码',
            };
          }
        }
        if (!isPlainObject(s.inject)) {
          return {
            ok: false,
            reason: `network.secrets[${JSON.stringify(s.key)}].inject 必填(凭证要声明注入到哪个请求头)`,
          };
        }
        const inj = s.inject as Record<string, unknown>;
        if (typeof inj.header !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(inj.header)) {
          return {
            ok: false,
            reason: 'network.secrets[].inject.header 必须是 1–64 位字母/数字/连字符的头名',
          };
        }
        if (GHOST_NETWORK_FORBIDDEN_INJECT_HEADERS.includes(inj.header.toLowerCase())) {
          return {
            ok: false,
            reason: `network.secrets[].inject.header 不允许使用协议关键头 ${JSON.stringify(inj.header)}`,
          };
        }
        if (
          typeof inj.format !== 'string' ||
          inj.format.length === 0 ||
          inj.format.length > 200 ||
          inj.format.split('{value}').length !== 2
        ) {
          return {
            ok: false,
            reason:
              'network.secrets[].inject.format 必须是 ≤200 字符且恰含一个 {value} 占位的字符串(如 "Bearer {value}")',
          };
        }
        let injectHosts: string[] | undefined;
        if (inj.hosts !== undefined) {
          if (!Array.isArray(inj.hosts) || inj.hosts.length === 0) {
            return {
              ok: false,
              reason: 'network.secrets[].inject.hosts 必须是非空数组(或省略 = 全部白名单域名)',
            };
          }
          injectHosts = [];
          for (const ih of inj.hosts) {
            if (typeof ih !== 'string' || !hosts.includes(ih.trim().toLowerCase())) {
              return {
                ok: false,
                reason: `network.secrets[].inject.hosts 含 ${JSON.stringify(ih)}——必须逐字取自 network.hosts 声明条目`,
              };
            }
            const ihNorm = ih.trim().toLowerCase();
            if (injectHosts.includes(ihNorm)) {
              return {
                ok: false,
                reason: `network.secrets[].inject.hosts 含重复条目 ${JSON.stringify(ih)}`,
              };
            }
            injectHosts.push(ihNorm);
          }
        }
        if (source === 'oidc-token') {
          if (inj.header !== 'Authorization' || inj.format !== 'Bearer {value}') {
            return {
              ok: false,
              reason:
                'network.secrets[].source 为 oidc-token 时 inject 必须是 Authorization: Bearer {value}',
            };
          }
          if (injectHosts === undefined) {
            return {
              ok: false,
              reason:
                'network.secrets[].source 为 oidc-token 时必须显式声明非空 inject.hosts，限制企业身份令牌的流向',
            };
          }
          if (injectHosts.some((host) => host.startsWith('*.') || host.includes('://'))) {
            return {
              ok: false,
              reason:
                'network.secrets[].source 为 oidc-token 时 inject.hosts 只允许精确域名，不允许通配',
            };
          }
        }
        if (source === 'gh-cli') {
          if (
            inj.header !== 'Authorization' ||
            inj.format !== 'Bearer {value}' ||
            injectHosts?.length !== 1 ||
            injectHosts[0] !== 'api.github.com'
          ) {
            return {
              ok: false,
              reason:
                'network.secrets[].source 为 gh-cli 时 inject 必须固定为 api.github.com 的 Authorization: Bearer {value}',
            };
          }
        }
        let oauth: GhostSecretOauthDecl | undefined;
        if (source === 'oauth' && s.oauth === undefined) {
          return {
            ok: false,
            reason: `network.secrets[${JSON.stringify(s.key)}].oauth 必填(source: oauth 的凭证要声明去哪授权)`,
          };
        }
        if (source !== 'oauth' && s.oauth !== undefined) {
          return {
            ok: false,
            reason: 'network.secrets[].oauth 仅允许在 source: oauth 的凭证上声明',
          };
        }
        if (source === 'oauth' && s.exchange !== undefined) {
          return {
            ok: false,
            reason:
              'network.secrets[].source 为 oauth 时不允许声明 exchange(access token 直接注入,无二段交换)',
          };
        }
        if (s.oauth !== undefined) {
          if (!isPlainObject(s.oauth)) {
            return {
              ok: false,
              reason: `network.secrets[${JSON.stringify(s.key)}].oauth 必须是对象`,
            };
          }
          const oa = s.oauth as Record<string, unknown>;
          const parseHostBoundUrl = (
            raw2: unknown,
            field: string,
          ): { ok: true; url: string } | { ok: false; reason: string } => {
            if (typeof raw2 !== 'string' || raw2.length === 0 || raw2.length > 2048) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.${field} 必须是 1–2048 字符的字符串`,
              };
            }
            let parsed2: URL;
            try {
              parsed2 = new URL(raw2);
            } catch {
              return { ok: false, reason: `network.secrets[].oauth.${field} 不是合法的绝对地址` };
            }
            if (
              parsed2.protocol !== 'https:' ||
              parsed2.port !== '' ||
              parsed2.username ||
              parsed2.password
            ) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.${field} 仅支持 https 默认端口且不允许内嵌用户名/密码`,
              };
            }
            if (!hosts.some((pattern) => ghostNetworkHostMatches(pattern, parsed2.hostname))) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.${field} 的域名 ${JSON.stringify(parsed2.hostname)} 必须命中 network.hosts 白名单`,
              };
            }
            return { ok: true, url: raw2 };
          };
          const authorizeParsed = parseHostBoundUrl(oa.authorizeUrl, 'authorizeUrl');
          if (!authorizeParsed.ok) return authorizeParsed;
          const tokenParsed = parseHostBoundUrl(oa.tokenUrl, 'tokenUrl');
          if (!tokenParsed.ok) return tokenParsed;
          let deviceAuthorizationUrl: string | undefined;
          if (oa.deviceAuthorizationUrl !== undefined) {
            const deviceParsed = parseHostBoundUrl(oa.deviceAuthorizationUrl, 'deviceAuthorizationUrl');
            if (!deviceParsed.ok) return deviceParsed;
            if (oa.tokenBroker !== undefined || oa.brokerBounce !== undefined) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.deviceAuthorizationUrl 与 tokenBroker / brokerBounce 互斥(broker 只承接授权码交换)',
              };
            }
            deviceAuthorizationUrl = deviceParsed.url;
          }
          if (oa.clientId !== undefined) {
            if (
              typeof oa.clientId !== 'string' ||
              oa.clientId.trim().length === 0 ||
              oa.clientId.length > 200 ||
              /\s/.test(oa.clientId)
            ) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.clientId 必须是 1–200 字符、不含空白的字符串',
              };
            }
          }
          let oaClientIdAlternatives: string[] | undefined;
          if (oa.clientIdAlternatives !== undefined) {
            if (oa.clientId === undefined) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.clientIdAlternatives 必须与默认 clientId 一起声明',
              };
            }
            if (
              !Array.isArray(oa.clientIdAlternatives) ||
              oa.clientIdAlternatives.length === 0 ||
              oa.clientIdAlternatives.length > GHOST_OAUTH_CLIENT_ID_ALTERNATIVES_MAX
            ) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.clientIdAlternatives 必须是 1–${GHOST_OAUTH_CLIENT_ID_ALTERNATIVES_MAX} 条的数组`,
              };
            }
            oaClientIdAlternatives = [];
            for (const clientId of oa.clientIdAlternatives) {
              if (
                typeof clientId !== 'string' ||
                clientId.trim().length === 0 ||
                clientId.length > 200 ||
                /\s/.test(clientId)
              ) {
                return {
                  ok: false,
                  reason:
                    'network.secrets[].oauth.clientIdAlternatives 含非法条目(须为 1–200 字符、不含空白的字符串)',
                };
              }
              if (clientId === oa.clientId || oaClientIdAlternatives.includes(clientId)) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.clientIdAlternatives 含重复条目 ${JSON.stringify(clientId)}`,
                };
              }
              oaClientIdAlternatives.push(clientId);
            }
          }
          if (oa.clientSecret !== undefined) {
            if (oa.clientId === undefined) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.clientSecret 必须与 clientId 成对声明',
              };
            }
            if (
              typeof oa.clientSecret !== 'string' ||
              oa.clientSecret.trim().length === 0 ||
              oa.clientSecret.length > 200 ||
              /\s/.test(oa.clientSecret)
            ) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.clientSecret 必须是 1–200 字符、不含空白的字符串',
              };
            }
          }
          let oaScopes: string[] | undefined;
          if (oa.scopes !== undefined) {
            if (!Array.isArray(oa.scopes) || oa.scopes.length > GHOST_OAUTH_SCOPES_MAX) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.scopes 必须是 ≤${GHOST_OAUTH_SCOPES_MAX} 条的数组`,
              };
            }
            oaScopes = [];
            for (const sc of oa.scopes) {
              if (
                typeof sc !== 'string' ||
                sc.trim().length === 0 ||
                sc.length > 200 ||
                /\s/.test(sc)
              ) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.scopes 含非法条目 ${JSON.stringify(sc)}(1–200 字符、不含空白)`,
                };
              }
              if (oaScopes.includes(sc)) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.scopes 含重复条目 ${JSON.stringify(sc)}`,
                };
              }
              oaScopes.push(sc);
            }
          }
          if (oa.pkce !== undefined && typeof oa.pkce !== 'boolean') {
            return { ok: false, reason: 'network.secrets[].oauth.pkce 必须是布尔值(缺省 true)' };
          }
          if (oa.scopeDelimiter !== undefined && oa.scopeDelimiter !== ',') {
            return {
              ok: false,
              reason: 'network.secrets[].oauth.scopeDelimiter 目前只支持 ","(缺省 = 空格拼接)',
            };
          }
          if (
            oa.scopeParam !== undefined &&
            !GHOST_OAUTH_SCOPE_PARAMS.includes(oa.scopeParam as GhostOauthScopeParam)
          ) {
            return {
              ok: false,
              reason:
                'network.secrets[].oauth.scopeParam 目前只支持 "scope" | "user_scope"(缺省 = "scope")',
            };
          }
          const resolvedScopeParam: GhostOauthScopeParam =
            (oa.scopeParam as GhostOauthScopeParam | undefined) ?? 'scope';
          let oaExtra: Record<string, string> | undefined;
          if (oa.extraAuthorizeParams !== undefined) {
            if (!isPlainObject(oa.extraAuthorizeParams)) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.extraAuthorizeParams 必须是对象',
              };
            }
            const entries = Object.entries(oa.extraAuthorizeParams as Record<string, unknown>);
            if (entries.length === 0 || entries.length > GHOST_OAUTH_EXTRA_PARAMS_MAX) {
              return {
                ok: false,
                reason: `network.secrets[].oauth.extraAuthorizeParams 必须是 1–${GHOST_OAUTH_EXTRA_PARAMS_MAX} 条(或省略)`,
              };
            }
            oaExtra = {};
            for (const [pk, pv] of entries) {
              if (!/^[a-z][a-z0-9_]{0,31}$/.test(pk)) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.extraAuthorizeParams 键 ${JSON.stringify(pk)} 必须是小写字母开头的 1–32 位小写/数字/下划线`,
                };
              }
              if (GHOST_OAUTH_RESERVED_AUTHORIZE_PARAMS.includes(pk) || pk === resolvedScopeParam) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.extraAuthorizeParams 不允许声明协议保留参数 ${JSON.stringify(pk)}`,
                };
              }
              if (typeof pv !== 'string' || pv.length === 0 || pv.length > 200) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.extraAuthorizeParams[${JSON.stringify(pk)}] 必须是 1–200 字符的字符串`,
                };
              }
              oaExtra[pk] = pv;
            }
          }
          if (oa.redirectPort !== undefined) {
            if (
              typeof oa.redirectPort !== 'number' ||
              !Number.isInteger(oa.redirectPort) ||
              oa.redirectPort < 1024 ||
              oa.redirectPort > 65535
            ) {
              return {
                ok: false,
                reason: 'network.secrets[].oauth.redirectPort 必须是 1024–65535 的整数',
              };
            }
          }
          if (oa.tokenBroker !== undefined) {
            if (
              typeof oa.tokenBroker !== 'string' ||
              !GHOST_OAUTH_TOKEN_BROKER_RE.test(oa.tokenBroker)
            ) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.tokenBroker 必须是小写字母开头的 1–32 位小写/数字/下划线/连字符',
              };
            }
            if (oa.clientSecret !== undefined) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.tokenBroker 与 clientSecret 互斥(broker 模式下 secret 由服务端持有,不随包分发)',
              };
            }
          }
          if (oaClientIdAlternatives !== undefined && oa.tokenBroker === undefined) {
            return {
              ok: false,
              reason: 'network.secrets[].oauth.clientIdAlternatives 仅允许与 tokenBroker 一起声明',
            };
          }
          let oaBounce: { path: string; callbackPath: string } | undefined;
          if (oa.brokerBounce !== undefined) {
            if (oa.tokenBroker === undefined || oa.redirectPort === undefined) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.brokerBounce 必须与 tokenBroker、redirectPort 同时声明',
              };
            }
            if (!isPlainObject(oa.brokerBounce)) {
              return { ok: false, reason: 'network.secrets[].oauth.brokerBounce 必须是对象' };
            }
            const bb = oa.brokerBounce as Record<string, unknown>;
            for (const field of ['path', 'callbackPath'] as const) {
              const v = bb[field];
              if (typeof v !== 'string' || v.length > 128 || !GHOST_OAUTH_BOUNCE_PATH_RE.test(v)) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.brokerBounce.${field} 必须是 / 开头的站内绝对路径(段字符限字母/数字/_/-,≤128 字符)`,
                };
              }
            }
            oaBounce = { path: bb.path as string, callbackPath: bb.callbackPath as string };
          }
          let oaIdentity:
            | { url: string; labelPath: string; displayTemplate?: string; avatarPath?: string }
            | undefined;
          if (oa.identity !== undefined) {
            if (!isPlainObject(oa.identity)) {
              return { ok: false, reason: 'network.secrets[].oauth.identity 必须是对象' };
            }
            const idn = oa.identity as Record<string, unknown>;
            const idnUrl = parseHostBoundUrl(idn.url, 'identity.url');
            if (!idnUrl.ok) return idnUrl;
            if (
              typeof idn.labelPath !== 'string' ||
              idn.labelPath.length > 128 ||
              !GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE.test(idn.labelPath)
            ) {
              return {
                ok: false,
                reason:
                  'network.secrets[].oauth.identity.labelPath 必须是 ≤128 字符的点分路径(段名限字母/数字/_/-,如 "email" / "user.name")',
              };
            }
            let idnTemplate: string | undefined;
            if (idn.displayTemplate !== undefined) {
              if (
                typeof idn.displayTemplate !== 'string' ||
                idn.displayTemplate.length === 0 ||
                idn.displayTemplate.length > GHOST_OAUTH_IDENTITY_TEMPLATE_MAX_CHARS
              ) {
                return {
                  ok: false,
                  reason: `network.secrets[].oauth.identity.displayTemplate 必须是 1–${GHOST_OAUTH_IDENTITY_TEMPLATE_MAX_CHARS} 字符的字符串`,
                };
              }
              const placeholders = [
                ...idn.displayTemplate.matchAll(GHOST_OAUTH_IDENTITY_TEMPLATE_PLACEHOLDER_RE),
              ];
              if (placeholders.length === 0) {
                return {
                  ok: false,
                  reason:
                    'network.secrets[].oauth.identity.displayTemplate 必须含至少一个 {点分路径} 占位符(如 "{team} · {user}")',
                };
              }
              for (const m of placeholders) {
                const p = m[1] ?? '';
                if (p.length > 128 || !GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE.test(p)) {
                  return {
                    ok: false,
                    reason: `network.secrets[].oauth.identity.displayTemplate 占位符 {${p}} 不是合法点分路径(段名限字母/数字/_/-)`,
                  };
                }
              }
              idnTemplate = idn.displayTemplate;
            }
            let idnAvatarPath: string | undefined;
            if (idn.avatarPath !== undefined) {
              if (
                typeof idn.avatarPath !== 'string' ||
                idn.avatarPath.length > 128 ||
                !GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE.test(idn.avatarPath)
              ) {
                return {
                  ok: false,
                  reason:
                    'network.secrets[].oauth.identity.avatarPath 必须是 ≤128 字符的点分路径(段名限字母/数字/_/-,如 "data.avatar_thumb")',
                };
              }
              idnAvatarPath = idn.avatarPath;
            }
            oaIdentity = {
              url: idnUrl.url,
              labelPath: idn.labelPath,
              ...(idnTemplate !== undefined ? { displayTemplate: idnTemplate } : {}),
              ...(idnAvatarPath !== undefined ? { avatarPath: idnAvatarPath } : {}),
            };
          }
          oauth = {
            authorizeUrl: authorizeParsed.url,
            tokenUrl: tokenParsed.url,
            ...(deviceAuthorizationUrl !== undefined ? { deviceAuthorizationUrl } : {}),
            ...(oa.clientId !== undefined ? { clientId: oa.clientId as string } : {}),
            ...(oaClientIdAlternatives !== undefined
              ? { clientIdAlternatives: oaClientIdAlternatives }
              : {}),
            ...(oa.clientSecret !== undefined ? { clientSecret: oa.clientSecret as string } : {}),
            ...(oaScopes !== undefined ? { scopes: oaScopes } : {}),
            ...(oa.scopeDelimiter !== undefined
              ? { scopeDelimiter: oa.scopeDelimiter as ',' }
              : {}),
            ...(oa.scopeParam !== undefined
              ? { scopeParam: oa.scopeParam as GhostOauthScopeParam }
              : {}),
            ...(oa.pkce !== undefined ? { pkce: oa.pkce as boolean } : {}),
            ...(oaExtra !== undefined ? { extraAuthorizeParams: oaExtra } : {}),
            ...(oaIdentity !== undefined ? { identity: oaIdentity } : {}),
            ...(oa.redirectPort !== undefined ? { redirectPort: oa.redirectPort as number } : {}),
            ...(oa.tokenBroker !== undefined ? { tokenBroker: oa.tokenBroker as string } : {}),
            ...(oaBounce !== undefined ? { brokerBounce: oaBounce } : {}),
          };
        }
        let exchange: GhostSecretExchangeDecl | undefined;
        if (s.exchange !== undefined) {
          if (!isPlainObject(s.exchange)) {
            return {
              ok: false,
              reason: `network.secrets[${JSON.stringify(s.key)}].exchange 必须是对象`,
            };
          }
          const ex = s.exchange as Record<string, unknown>;
          if (typeof ex.url !== 'string' || ex.url.length === 0 || ex.url.length > 2048) {
            return {
              ok: false,
              reason: 'network.secrets[].exchange.url 必须是 1–2048 字符的字符串',
            };
          }
          let exUrl: URL;
          try {
            exUrl = new URL(ex.url);
          } catch {
            return { ok: false, reason: 'network.secrets[].exchange.url 不是合法的绝对地址' };
          }
          if (
            exUrl.protocol !== 'https:' ||
            exUrl.port !== '' ||
            exUrl.username ||
            exUrl.password
          ) {
            return {
              ok: false,
              reason: 'network.secrets[].exchange.url 仅支持 https 默认端口且不允许内嵌用户名/密码',
            };
          }
          if (!hosts.some((pattern) => ghostNetworkHostMatches(pattern, exUrl.hostname))) {
            return {
              ok: false,
              reason: `network.secrets[].exchange.url 的域名 ${JSON.stringify(exUrl.hostname)} 必须命中 network.hosts 白名单`,
            };
          }
          if (
            typeof ex.bodyFormat !== 'string' ||
            ex.bodyFormat.length === 0 ||
            ex.bodyFormat.length > GHOST_SECRET_EXCHANGE_BODY_MAX_CHARS ||
            ex.bodyFormat.split('{value}').length !== 2
          ) {
            return {
              ok: false,
              reason: `network.secrets[].exchange.bodyFormat 必须是 ≤${GHOST_SECRET_EXCHANGE_BODY_MAX_CHARS} 字符且恰含一个 {value} 占位的字符串`,
            };
          }
          let exContentType: GhostSecretExchangeContentType | undefined;
          if (ex.contentType !== undefined) {
            if (
              typeof ex.contentType !== 'string' ||
              !(GHOST_SECRET_EXCHANGE_CONTENT_TYPES as readonly string[]).includes(ex.contentType)
            ) {
              return {
                ok: false,
                reason: `network.secrets[].exchange.contentType 仅支持 ${GHOST_SECRET_EXCHANGE_CONTENT_TYPES.join(' / ')}`,
              };
            }
            exContentType = ex.contentType as GhostSecretExchangeContentType;
          }
          if (
            typeof ex.tokenPath !== 'string' ||
            ex.tokenPath.length > 128 ||
            !GHOST_SECRET_EXCHANGE_TOKEN_PATH_RE.test(ex.tokenPath)
          ) {
            return {
              ok: false,
              reason:
                'network.secrets[].exchange.tokenPath 必须是 ≤128 字符的点分路径(段名限字母/数字/_/-,如 "session" / "data.token")',
            };
          }
          let exTtl: number | undefined;
          if (ex.ttlSeconds !== undefined) {
            if (
              typeof ex.ttlSeconds !== 'number' ||
              !Number.isInteger(ex.ttlSeconds) ||
              ex.ttlSeconds < GHOST_SECRET_EXCHANGE_TTL_MIN_S ||
              ex.ttlSeconds > GHOST_SECRET_EXCHANGE_TTL_MAX_S
            ) {
              return {
                ok: false,
                reason: `network.secrets[].exchange.ttlSeconds 必须是 ${GHOST_SECRET_EXCHANGE_TTL_MIN_S}–${GHOST_SECRET_EXCHANGE_TTL_MAX_S} 的整数(秒)`,
              };
            }
            exTtl = ex.ttlSeconds;
          }
          exchange = {
            url: ex.url,
            bodyFormat: ex.bodyFormat,
            ...(exContentType !== undefined ? { contentType: exContentType } : {}),
            tokenPath: ex.tokenPath,
            ...(exTtl !== undefined ? { ttlSeconds: exTtl } : {}),
          };
        }
        const check = s.check === undefined ? undefined : parseGhostSecretCheck(s.check,
          (host) => hosts.some((pattern) => ghostNetworkHostMatches(pattern, host))
            && (injectHosts ?? hosts).some((pattern) => ghostNetworkHostMatches(pattern, host)));
        if (s.check !== undefined && (!check || (source !== undefined && source !== 'user'))) {
          return { ok: false, reason: 'network.secrets[].check requires a user secret, a declared injection host, and a bounded response mapping' };
        }
        secrets.push({
          key: s.key,
          label: s.label,
          ...(source !== undefined ? { source } : {}),
          ...(s.hint !== undefined ? { hint: s.hint as string } : {}),
          ...(s.url !== undefined ? { url: s.url as string } : {}),
          inject: {
            header: inj.header,
            format: inj.format,
            ...(injectHosts !== undefined ? { hosts: injectHosts } : {}),
          },
          ...(exchange !== undefined ? { exchange } : {}),
          ...(check ? { check } : {}),
          ...(oauth !== undefined ? { oauth } : {}),
        });
      }
    }
    let connections: GhostConnectionDecl[] | undefined;
    if (n.connections !== undefined) {
      if (
        !Array.isArray(n.connections) ||
        n.connections.length === 0 ||
        n.connections.length > GHOST_NETWORK_MAX_CONNECTION_DECLS
      ) {
        return {
          ok: false,
          reason: `network.connections 必须是 1–${GHOST_NETWORK_MAX_CONNECTION_DECLS} 条的数组`,
        };
      }
      if (raw.settingsHtml === undefined) {
        return {
          ok: false,
          reason:
            '声明了 network.connections 必须同时声明 settingsHtml(连接地址与凭证由意识设置界面收单,没有界面就没人收单)',
        };
      }
      connections = [];
      const seenConnKeys = new Set<string>();
      const secretKeySet = new Set((secrets ?? []).map((s) => s.key));
      const nodeSecretKeySet = new Set((node?.secretBindings ?? []).map((s) => s.key));
      for (const c of n.connections) {
        if (!isPlainObject(c)) return { ok: false, reason: 'network.connections 每项必须是对象' };
        if (typeof c.key === 'string' && isGhostManifestReservedRecordKey(c.key)) {
          return {
            ok: false,
            reason: `network.connections[].key 不允许使用对象保留键名 ${JSON.stringify(c.key)}`,
          };
        }
        if (typeof c.key !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(c.key)) {
          return {
            ok: false,
            reason: 'network.connections[].key 必须是小写字母开头的 1–32 位小写/数字/下划线',
          };
        }
        if (seenConnKeys.has(c.key)) {
          return { ok: false, reason: `network.connections 含重复 key ${JSON.stringify(c.key)}` };
        }
        if (secretKeySet.has(c.key)) {
          return {
            ok: false,
            reason: `network.connections[].key ${JSON.stringify(c.key)} 与 network.secrets 的 key 撞名(两者共用命名空间)`,
          };
        }
        if (nodeSecretKeySet.has(c.key)) {
          return {
            ok: false,
            reason: `network.connections[].key ${JSON.stringify(c.key)} 与 node.secretBindings 的 key 撞名(两者共用命名空间)`,
          };
        }
        seenConnKeys.add(c.key);
        if (typeof c.label !== 'string' || c.label.trim().length === 0 || c.label.length > 64) {
          return { ok: false, reason: 'network.connections[].label 必须是 1–64 字符的非空字符串' };
        }
        if (
          c.hint !== undefined &&
          (typeof c.hint !== 'string' || c.hint.trim().length === 0 || c.hint.length > 200)
        ) {
          return { ok: false, reason: 'network.connections[].hint 必须是 1–200 字符的非空字符串' };
        }
        if (!isPlainObject(c.inject)) {
          return {
            ok: false,
            reason: `network.connections[${JSON.stringify(c.key)}].inject 必填(连接凭证要声明注入到哪个请求头)`,
          };
        }
        const cinj = c.inject as Record<string, unknown>;
        if (typeof cinj.header !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(cinj.header)) {
          return {
            ok: false,
            reason: 'network.connections[].inject.header 必须是 1–64 位字母/数字/连字符的头名',
          };
        }
        if (GHOST_NETWORK_FORBIDDEN_INJECT_HEADERS.includes(cinj.header.toLowerCase())) {
          return {
            ok: false,
            reason: `network.connections[].inject.header 不允许使用协议关键头 ${JSON.stringify(cinj.header)}`,
          };
        }
        if (
          typeof cinj.format !== 'string' ||
          cinj.format.length === 0 ||
          cinj.format.length > 200 ||
          cinj.format.split('{value}').length !== 2
        ) {
          return {
            ok: false,
            reason:
              'network.connections[].inject.format 必须是 ≤200 字符且恰含一个 {value} 占位的字符串(如 "Bearer {value}")',
          };
        }
        if (cinj.hosts !== undefined) {
          return {
            ok: false,
            reason:
              'network.connections[].inject.hosts 不允许声明(连接凭证只注入对应连接自身的地址)',
          };
        }
        let connSource: GhostConnectionSource | undefined;
        if (c.source !== undefined) {
          if (
            typeof c.source !== 'string' ||
            !(GHOST_CONNECTION_SOURCES as readonly string[]).includes(c.source)
          ) {
            return {
              ok: false,
              reason: `network.connections[].source 仅支持 ${GHOST_CONNECTION_SOURCES.join(' / ')}(缺省 user)`,
            };
          }
          if (c.source === 'glab-cli') connSource = 'glab-cli';
        }
        if (
          connSource === 'glab-cli' &&
          !(
            (cinj.header === 'PRIVATE-TOKEN' && cinj.format === '{value}') ||
            (cinj.header === 'Authorization' && cinj.format === 'Bearer {value}')
          )
        ) {
          return {
            ok: false,
            reason:
              'network.connections[].source 为 glab-cli 时 inject 必须是 PRIVATE-TOKEN: {value} 或 Authorization: Bearer {value}',
          };
        }
        if (c.maxConnections !== undefined) {
          if (
            typeof c.maxConnections !== 'number' ||
            !Number.isInteger(c.maxConnections) ||
            c.maxConnections < 1 ||
            c.maxConnections > GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL
          ) {
            return {
              ok: false,
              reason: `network.connections[].maxConnections 必须是 1–${GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL} 的整数(缺省 ${GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL})`,
            };
          }
        }
        connections.push({
          key: c.key,
          label: c.label,
          ...(connSource !== undefined ? { source: connSource } : {}),
          ...(c.hint !== undefined ? { hint: c.hint as string } : {}),
          inject: { header: cinj.header, format: cinj.format },
          ...(c.maxConnections !== undefined ? { maxConnections: c.maxConnections as number } : {}),
        });
      }
    }
    network = {
      hosts,
      ...(secrets !== undefined ? { secrets } : {}),
      ...(connections !== undefined ? { connections } : {}),
    };
  }

  let setup: GhostSetupDecl | undefined;
  if (raw.setup !== undefined) {
    if (!isPlainObject(raw.setup)) {
      return {
        ok: false,
        reason: 'setup 必须是对象(如 { "requires": [{ "anyOf": ["secret:api_key"] }] })',
      };
    }
    const su = raw.setup as Record<string, unknown>;
    if (!Array.isArray(su.requires) || su.requires.length > GHOST_SETUP_MAX_GROUPS) {
      return {
        ok: false,
        reason: `setup.requires 必须是 0–${GHOST_SETUP_MAX_GROUPS} 组的数组(空数组 = 显式声明无使用前置需求)`,
      };
    }
    const secretByKey = new Map<
      string,
      { hostDerivedSource: 'login-email' | 'gh-cli' | 'oidc-token' | null }
    >([
      ...(network?.secrets ?? []).map(
        (s) =>
          [
            s.key,
            {
              hostDerivedSource:
                s.source === 'login-email' || s.source === 'gh-cli' || s.source === 'oidc-token'
                  ? s.source
                  : null,
            },
          ] as const,
      ),
      ...(node?.secretBindings ?? []).filter((s) => !s.oauthSecret).map((s) => [s.key, { hostDerivedSource: null }] as const),
    ]);
    const connectionByKey = new Map((network?.connections ?? []).map((c) => [c.key, c] as const));
    const groups: GhostSetupGroup[] = [];
    for (const g of su.requires) {
      if (
        !isPlainObject(g) ||
        !Array.isArray(g.anyOf) ||
        g.anyOf.length === 0 ||
        g.anyOf.length > GHOST_SETUP_MAX_ITEMS_PER_GROUP
      ) {
        return {
          ok: false,
          reason: `setup.requires 每组必须是 { "anyOf": [...] } 且组内 1–${GHOST_SETUP_MAX_ITEMS_PER_GROUP} 条`,
        };
      }
      const items: GhostSetupRequirement[] = [];
      const seenRefs = new Set<string>();
      for (const it of g.anyOf) {
        let item: GhostSetupRequirement;
        if (typeof it === 'string') {
          const m = /^(secret|connection):(.+)$/.exec(it);
          if (!m) {
            return {
              ok: false,
              reason: `setup 条目 ${JSON.stringify(it)} 形态不对(字符串条目须为 "secret:<key>" 或 "connection:<key>";kv 用对象 { "kv": "<key>", "label": "..." })`,
            };
          }
          const [, refKind, refKey] = m;
          if (refKind === 'secret') {
            const decl = secretByKey.get(refKey);
            if (!decl) {
              return {
                ok: false,
                reason: `setup 引用了未声明的凭证 ${JSON.stringify(refKey)}(必须逐字取自 network.secrets[].key 或 node.secretBindings[].key)`,
              };
            }
            if (decl.hostDerivedSource) {
              return {
                ok: false,
                reason: `setup 不允许引用 ${decl.hostDerivedSource} 源凭证 ${JSON.stringify(refKey)}(Host 派生身份没有用户配置动作可引导)`,
              };
            }
            item = { kind: 'secret', key: refKey };
          } else {
            const connDecl = connectionByKey.get(refKey);
            if (!connDecl) {
              return {
                ok: false,
                reason: `setup 引用了未声明的连接 ${JSON.stringify(refKey)}(必须逐字取自 network.connections[].key)`,
              };
            }
            if (connDecl.source === 'glab-cli') {
              return {
                ok: false,
                reason: `setup 不允许引用 glab-cli 源连接 ${JSON.stringify(refKey)}(优先复用本机 glab 登录时没有同步前置动作可拦)`,
              };
            }
            item = { kind: 'connection', key: refKey };
          }
        } else if (isPlainObject(it)) {
          if (typeof it.kv === 'string' && isGhostManifestReservedRecordKey(it.kv)) {
            return {
              ok: false,
              reason: `setup kv 条目的 kv 不允许使用对象保留键名 ${JSON.stringify(it.kv)}`,
            };
          }
          if (typeof it.kv !== 'string' || !GHOST_SETUP_KV_KEY_RE.test(it.kv)) {
            return {
              ok: false,
              reason: 'setup kv 条目的 kv 必须是 1–64 位字母/数字/下划线/点/连字符的键名',
            };
          }
          if (
            typeof it.label !== 'string' ||
            it.label.trim().length === 0 ||
            it.label.length > 64
          ) {
            return {
              ok: false,
              reason: 'setup kv 条目必须带 1–64 字符的 label(kv 键名宿主无先验,弹窗要有名字可展示)',
            };
          }
          if (raw.settingsHtml === undefined) {
            return {
              ok: false,
              reason:
                'setup 引用了 kv 参数但没有 settingsHtml——参数由意识设置界面收单,没有界面就没人填',
            };
          }
          item = { kind: 'kv', key: it.kv, label: it.label };
        } else {
          return {
            ok: false,
            reason: 'setup.requires[].anyOf 每条必须是字符串引用或 { "kv", "label" } 对象',
          };
        }
        const ref = `${item.kind}:${item.key}`;
        if (seenRefs.has(ref)) {
          return { ok: false, reason: `setup 同组内含重复条目 ${JSON.stringify(ref)}` };
        }
        seenRefs.add(ref);
        items.push(item);
      }
      groups.push({ anyOf: items });
    }
    setup = { requires: groups };
  }

  if (raw.command !== undefined) {
    if (
      typeof raw.command !== 'string' ||
      raw.command.length === 0 ||
      raw.command.length > 32 ||
      /[\s/]/.test(raw.command)
    ) {
      return { ok: false, reason: 'command 必须是 1–32 字符、不含空白与 "/" 的字符串' };
    }
    if (tools === undefined) {
      return { ok: false, reason: '声明了 command 但没有 tools——没有工具的指令无事可做' };
    }
  }

  let keywords: string[] | undefined;
  if (raw.keywords !== undefined) {
    if (!Array.isArray(raw.keywords) || raw.keywords.length === 0 || raw.keywords.length > 8) {
      return { ok: false, reason: 'keywords 必须是 1–8 项的数组' };
    }
    if (tools === undefined) {
      return { ok: false, reason: '声明了 keywords 但没有 tools——没有工具的触发词无事可做' };
    }
    const seen = new Set<string>();
    keywords = [];
    for (const k of raw.keywords) {
      if (typeof k !== 'string') return { ok: false, reason: 'keywords 每项必须是字符串' };
      const word = k.trim();
      if (word.length < 2 || word.length > 24) {
        return {
          ok: false,
          reason: `keywords 每项须为 2–24 字符(单字词命中面失控):${JSON.stringify(k)}`,
        };
      }
      const fold = word.toLowerCase();
      if (seen.has(fold)) continue;
      seen.add(fold);
      keywords.push(word);
    }
  }

  if (raw.mcpApps !== undefined && raw.schemaVersion !== 3) return { ok: false, reason: 'mcpApps requires schemaVersion 3' };
  const parsedMcpApps = raw.mcpApps === undefined ? undefined : parseGhostMcpApps(raw.mcpApps, tools ?? [], network?.hosts ?? [], isSafePluginUiPath);
  if (parsedMcpApps === null) return { ok: false, reason: ghostMcpAppsValidationError(raw.mcpApps) };
  const mcpApps = parsedMcpApps;
  return {
    ok: true,
    manifest: {
      ...prepared.unknownV3Fields,
      ...(mcpApps !== undefined ? { mcpApps } : {}),
      schemaVersion: prepared.schemaVersion,
      id: raw.id,
      name: raw.name,
      version: raw.version,
      ...(raw.releaseNotes !== undefined ? { releaseNotes: raw.releaseNotes as string } : {}),
      ...(raw.minCindyVersion !== undefined
        ? { minCindyVersion: raw.minCindyVersion as string }
        : {}),
      kind: 'chip',
      ...(raw.author !== undefined ? { author: raw.author as string } : {}),
      ...(locales !== undefined ? { locales } : {}),
      ...(raw.description !== undefined ? { description: raw.description as string } : {}),
      ...(raw.whenToUse !== undefined ? { whenToUse: raw.whenToUse as string } : {}),
      ...(readme !== undefined ? { readme } : {}),
      ...(raw.icon !== undefined ? { icon: raw.icon as string } : {}),
      entry: raw.entry,
      ...(raw.launch !== undefined ? { launch: raw.launch as GhostLaunchMode } : {}),
      ...(raw.settingsHtml !== undefined ? { settingsHtml: raw.settingsHtml as string } : {}),
      ...(raw.mobile !== undefined ? { mobile: raw.mobile as GhostManifest['mobile'] } : {}),
      ...(raw.settingsHeight !== undefined ? { settingsHeight: raw.settingsHeight as number } : {}),
      ...(raw.showTaskPreferences !== undefined
        ? { showTaskPreferences: raw.showTaskPreferences as boolean }
        : {}),
      ...(raw.githubRelease !== undefined ? { githubRelease: raw.githubRelease } : {}),
      ...(raw.imEntrance !== undefined ? { imEntrance: raw.imEntrance as boolean } : {}),
      ...(imEntranceMetadata ? { imEntranceMetadata } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(prepared.schemaVersion === 3 && raw.agentSettings !== undefined
        ? { agentSettings: parseGhostAgentSettings(raw.agentSettings, tools) }
        : {}),
      ...(raw.mail === true ? { mail: true as const } : {}),
      ...(mailReader ? { mailReader: { ...(raw.mailReader as Record<string, unknown>), ...mailReader } } : {}),
      ...(card !== undefined || prepared.v3BaseCard || slots.includes('card')
        ? { card: card ?? {} }
        : {}),
      ...(cindy !== undefined ? { cindy } : {}),
      ...(agent !== undefined || prepared.v3BaseAgent || slots.includes('agent')
        ? { agent: agent ?? {} }
        : {}),
      ...(node !== undefined ? { node } : {}),
      ...(subscribe !== undefined ? { subscribe } : {}),
      ...(routineEvents !== undefined ? { routineEvents } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(harnesses !== undefined ? { harnesses } : {}),
      ...(fileOpener !== undefined ? { fileOpener } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(network !== undefined ? { network } : {}),
      ...(preview !== undefined ? { preview } : {}),
      ...(browserExtension !== undefined ? { browserExtension } : {}),
      ...(skill !== undefined ? { skill } : {}),
      ...(manual !== undefined ? { manual } : {}),
      ...(slots.includes('notify') ? { notify: true as const } : {}),
      ...(slots.includes('badge') ? { badge: true as const } : {}),
      ...(slots.includes('confirm') ? { confirm: true as const } : {}),
      ...(slots.includes('form') ? { form: true as const } : {}),
      ...(slots.includes('fs') ? { fs: true as const } : {}),
      ...(slots.includes('device-sync') ? { deviceSync: true as const } : {}),
      ...(slots.includes('library') ? { library: true as const } : {}),
      ...(slots.includes('session-context') ? { sessionContext: true as const } : {}),
      ...(slots.includes('pick') ? { pick: true as const } : {}),
      ...(slots.includes('workspace') ? { workspace: true as const } : {}),
      ...(slots.includes('ios-simulator') ? { iosSimulator: true as const } : {}),
      ...(slots.includes('live-screen') ? { liveScreen: true as const } : {}),
      ...(setup !== undefined ? { setup } : {}),
      ...(raw.command !== undefined ? { command: raw.command as string } : {}),
      ...(keywords !== undefined ? { keywords } : {}),
      ...(panel !== undefined ? { panel } : {}),
      ...(mainView !== undefined ? { mainView } : {}),
      ...(taskView !== undefined ? { taskView } : {}),
    },
    unsupportedLegacySlots: prepared.unsupportedLegacySlots,
  };
}

export function validateNormalizedGhostManifest(raw: unknown): ManifestValidation {
  const authorInput = isPlainObject(raw) ? withLegacyAuthorSlots(raw) : raw;
  const authorResult = validateInstalledGhostManifest(authorInput);
  if (authorResult.ok || !isPlainObject(raw) || raw.setup === undefined) return authorResult;
  if (!isPlainObject(raw.setup) || !Array.isArray(raw.setup.requires)) {
    return { ok: false, reason: '标准化清单 setup 必须是带 requires 数组的对象' };
  }

  const requires: Array<{ anyOf: Array<string | { kv: unknown; label: unknown }> }> = [];
  for (const group of raw.setup.requires) {
    if (!isPlainObject(group) || !Array.isArray(group.anyOf)) {
      return { ok: false, reason: '标准化清单 setup.requires 每组必须是带 anyOf 数组的对象' };
    }
    const anyOf: Array<string | { kv: unknown; label: unknown }> = [];
    for (const requirement of group.anyOf) {
      if (!isPlainObject(requirement)) {
        return { ok: false, reason: '标准化清单 setup 条目必须是 { kind, key } 对象' };
      }
      if (requirement.kind === 'secret' || requirement.kind === 'connection') {
        if (typeof requirement.key !== 'string') {
          return { ok: false, reason: '标准化清单 setup 条目的 key 必须是字符串' };
        }
        anyOf.push(`${requirement.kind}:${requirement.key}`);
        continue;
      }
      if (requirement.kind === 'kv') {
        anyOf.push({ kv: requirement.key, label: requirement.label });
        continue;
      }
      return { ok: false, reason: '标准化清单 setup 条目的 kind 不受支持' };
    }
    requires.push({ anyOf });
  }

  return validateInstalledGhostManifest({ ...withLegacyAuthorSlots(raw), setup: { requires } });
}

function withLegacyAuthorSlots(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw.schemaVersion !== 2) return raw;
  const slots: unknown[] = Array.isArray(raw.slots) ? [...raw.slots] : [];
  if (!Array.isArray(raw.slots)) {
    for (const [field, slot] of V3_DECLARATION_TO_LEGACY_SLOT) {
      if (raw[field] !== undefined) slots.push(slot);
    }
    for (const field of V3_BOOLEAN_CAPABILITY_FIELDS) {
      if (raw[field] === true) slots.push(V3_BOOLEAN_TO_LEGACY_SLOT[field]);
    }
  }
  const legacy: Record<string, unknown> = { ...raw, slots };
  for (const field of V3_BOOLEAN_CAPABILITY_FIELDS) delete legacy[field];
  return legacy;
}

export function ghostManifestToLegacyV2DigestFormat(
  manifest: unknown,
  source?: unknown,
): unknown {
  if (!isPlainObject(manifest)) return manifest;
  if (
    manifest.schemaVersion === 2 &&
    isPlainObject(source) &&
    source.schemaVersion === 2 &&
    Array.isArray(source.slots)
  ) {
    const legacy = withLegacyAuthorSlots({
      ...manifest,
      slots: source.slots.map((slot) => (slot === 'model' ? 'cindy' : slot)),
    });
    const sourceCard = isPlainObject(source.card) ? source.card : null;
    if (sourceCard?.externalLinks === true) legacy.card = { externalLinks: true };
    else delete legacy.card;
    const sourceAgent = isPlainObject(source.agent) ? source.agent : null;
    const legacyAgent: Record<string, true> = {};
    for (const field of ['background', 'errand', 'schedule'] as const) {
      if (sourceAgent?.[field] === true) legacyAgent[field] = true;
    }
    if (Object.keys(legacyAgent).length > 0) legacy.agent = legacyAgent;
    else delete legacy.agent;
    return legacy;
  }
  return withLegacyAuthorSlots(manifest);
}

export function ghostManifestToAuthorFormat(manifest: GhostManifest): Record<string, unknown> {
  const authorManifest = withLegacyAuthorSlots(manifest);
  if (manifest.setup === undefined) return { ...authorManifest };
  return {
    ...authorManifest,
    setup: {
      requires: manifest.setup.requires.map((group) => ({
        anyOf: group.anyOf.map((requirement) => {
          if (requirement.kind === 'kv') {
            return { kv: requirement.key, label: requirement.label };
          }
          return `${requirement.kind}:${requirement.key}`;
        }),
      })),
    },
  };
}

export interface GhostPipeToolCall {
  type: 'tool-call';
  callId: string;
  tool: string;
  args: Record<string, unknown>;
}

export type GhostPipeToolResult =
  | { type: 'tool-result'; callId: string; ok: true; result: unknown }
  | { type: 'tool-result'; callId: string; ok: false; errorCode?: string; message: string };

export interface GhostPipeToolProgress {
  type: 'tool-progress';
  callId: string;
  progress?: number;
  total?: number;
  message?: string;
}

export const GHOST_PIPE_CALL_MAX_TOTAL_MS = 30 * 60_000;

export type GhostAppRegion = 'cn' | 'global';

export interface GhostPipeHostToolRequest {
  type: 'host-tool-request';
  server: string;
  tool: string;
  args: Record<string, unknown>;
  callId?: string;
}

export type GhostPipeHostRequest =
  | {
      type: 'host-request';
      kind: 'app-context';
    }
  | {
      type: 'host-request';
      kind: 'capabilities';
    }
  | {
      type: 'host-request';
      kind: 'cindy-preference';
      capability: GhostMediaCapability;
    }
  | {
      type: 'host-request';
      kind: 'control-points';
    }
  | {
      type: 'host-request';
      kind: 'resource-usage';
    }
  | {
      type: 'host-request';
      kind: 'org-im-status';
      provider: GhostOrgImProvider;
    }
  | {
      type: 'host-request';
      kind: 'open-org-im-settings';
      provider: GhostOrgImProvider;
      intent?: 'connect';
    };

export const GHOST_ORG_IM_PROVIDERS = ['wecom'] as const;
export type GhostOrgImProvider = (typeof GHOST_ORG_IM_PROVIDERS)[number];

export type GhostOrgImStatusResult =
  | {
      ok: true;
      provider: GhostOrgImProvider;
      discoverUrl: string | null;
      enabled: boolean;
      linked: boolean;
      botName: string | null;
    }
  | { ok: false; errorCode: 'INVALID_REQUEST' | 'HOST_NOT_READY' };

export type GhostOpenOrgImSettingsResult =
  | { ok: true }
  | { ok: false; errorCode: 'INVALID_REQUEST' | 'PERMISSION_DENIED' | 'HOST_NOT_READY' };

export interface GhostResourceUsageResult {
  ok: true;
  capturedAt: string;
  machine: {
    memoryTotalBytes: number | null;
    memoryAvailableBytes: number | null;
    cpuBusyPercent: number | null;
    cpuLogicalCores: number | null;
    cpuLoadAverage1m: number | null;
  };
  plugin: {
    memoryBytes: number | null;
    cpuPercent: number | null;
  };
  gpu: { memoryBytes: number | null };
}

export type GhostStartTaskRouteResult =
  | { outcome: 'routed'; pluginName: string; route: GhostModelRoute; modelName: string; reason: string }
  | { outcome: 'kept'; pluginName: string; why: 'no-opinion' | 'failed' | 'unavailable-route'; modelName: string };

export interface GhostEventSourceCandidate {
  plugin: string;
  name: string;
  state: 'listening' | 'disconnected' | 'error' | 'stopped' | 'unknown';
  events: Array<{ type: string; name: string; fields: string[] }>;
}

export interface GhostControlPointCandidate {
  pluginId: string;
  name: string;
  remoteToolApproval?: true;
}

export interface GhostControlPointInfo {
  id: GhostControlPointId;
  actions: readonly GhostControlPointAction[];
  timeoutMs: number;
  declared: boolean;
  active: boolean;
}

export interface GhostPipeRecommendationsUpdate {
  type: 'recommendations-update';
  items: GhostRecommendation[];
}

export const GHOST_AGENT_RUN_MODES = ['continue', 'fork', 'new'] as const;
export type GhostAgentRunMode = (typeof GHOST_AGENT_RUN_MODES)[number];

export const GHOST_AGENT_TRIGGER_KINDS = ['user-action', 'background'] as const;
export type GhostAgentTriggerKind = (typeof GHOST_AGENT_TRIGGER_KINDS)[number];

export interface GhostPipeAgentRequest {
  type: 'agent-request';
  mode: GhostAgentRunMode;
  trigger?: GhostAgentTriggerKind;
  promptTemplate: string;
  userMessage: string;
  event?: unknown;
  userActionToken?: string;
  sessionId?: string;
  title?: string;
}

export type GhostPipeAgentResult =
  | {
      ok: true;
      sessionId: string;
      mode: GhostAgentRunMode;
      disposition: 'created' | 'resumed' | 'active' | 'queued' | 'forked';
    }
  | {
      ok: false;
      errorCode:
        | 'INVALID_REQUEST'
        | 'PERMISSION_DENIED'
        | 'TOKEN_EXPIRED'
        | 'RATE_LIMITED'
        | 'HOST_NOT_READY'
        | 'SESSION_NOT_FOUND'
        | 'SESSION_UNAVAILABLE'
        | 'FORK_FAILED'
        | 'INTERNAL';
      message: string;
    };

export const GHOST_ERRAND_MAX_TASK_CHARS = 32_768;
export const GHOST_ERRAND_MAX_CONTEXT_JSON_CHARS = 65_536;
export const GHOST_ERRAND_MAX_RESULT_CHARS = 65_536;
export const GHOST_ERRAND_JOB_TTL_MS = 30 * 60_000;
export const GHOST_ERRAND_MIN_INTERVAL_MS = 10_000;
export const GHOST_ERRAND_SESSION_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const GHOST_ERRAND_PERMISSION_MODES = [...PLUGIN_TASK_PERMISSION_MODES, 'plan', 'acceptEdits'] as const;
export type GhostErrandPermissionMode = (typeof GHOST_ERRAND_PERMISSION_MODES)[number];

export type GhostPipeAgentErrandRequest =
  | {
      type: 'agent-errand-request';
      kind: 'run';
      task: string;
      context?: unknown;
      title?: string;
      sessionKey?: string;
      workingDir?: string;
      mode?: 'wait';
      callId?: string;
      userActionToken?: string;
    }
  | {
      type: 'agent-errand-request';
      kind: 'query';
      jobId: string;
    };

export type GhostAgentErrandErrorCode =
  | 'INVALID_REQUEST'
  | 'PERMISSION_DENIED'
  | 'BUSY'
  | 'RATE_LIMITED'
  | 'HOST_NOT_READY'
  | 'JOB_NOT_FOUND'
  | 'SESSION_UNAVAILABLE'
  | 'TURN_FAILED'
  | 'TIMEOUT'
  | 'INTERNAL';

export type GhostPipeAgentErrandResult =
  | {
      ok: true;
      jobId: string;
      status: 'running';
      sessionId?: string;
      elapsedSeconds?: number;
    }
  | {
      ok: true;
      jobId: string;
      status: 'done';
      sessionId: string;
      text: string;
      agentKind?: string;
      model?: string;
    }
  | { ok: false; errorCode: GhostAgentErrandErrorCode; message: string };

export const GHOST_NODE_REQUEST_MAX_TOTAL_MS = 15 * 60_000;

export interface GhostDownloadConfirmText { body: string; confirmText?: string }
export interface GhostDownloadConfirmDetails {
  hostname: string;
  filename: string | null;
  bytes: number | null;
  note?: string;
}

export type GhostPipeDownloadRequest =
  | { type: 'download-request'; kind: 'start'; id: string; url: string; sha256: string; bytes?: number }
  | ({ type: 'download-request'; kind: 'confirm'; id: string; url: string; sha256: string; bytes: number } & GhostDownloadConfirmText)
  | { type: 'download-request'; kind: 'confirmed-start'; id: string; url: string; sha256: string; bytes: number; grant: string }
  | { type: 'download-request'; kind: 'cancel'; id: string };

export type GhostPipeDownloadResult =
  | { ok: true; token: string; bytes: number; sha256: string; fromCache: boolean }
  | { ok: true }
  | { ok: false; message: string; cancelled?: true };

export interface GhostPipeDownloadProgress {
  type: 'event';
  name: 'download-progress';
  data: {
    id: string;
    phase: 'queued' | 'downloading' | 'verifying' | 'retrying' | 'completed' | 'failed' | 'cancelled';
    loaded?: number;
    total?: number | null;
    speedBps?: number;
    attempt?: number;
    delayMs?: number;
    fromCache?: boolean;
  };
}

export interface GhostPipeNodeRequest {
  type: 'node-request';
  downloadTokens?: Record<string, string>;
  authAccount?: string;
  callId?: string;
  cancelWithCall?: boolean;
  method: string;
  promptSecrets?: boolean;
  params?: unknown;
  timeoutMs?: number;
  maxTotalMs?: number;
  entry?: string;
}

export type GhostPipeNodeResult =
  | { ok: true; result: unknown }
  | {
      ok: false;
      errorCode:
        | 'CANCELLED'
        | 'INVALID_REQUEST'
        | 'PERMISSION_DENIED'
        | 'HOST_INJECTION_REQUIRED'
        | 'PROCESS_START_FAILED'
        | 'PROCESS_EXITED'
        | 'PROTOCOL_ERROR'
        | 'TIMEOUT'
        | 'RATE_LIMITED'
        | 'INTERNAL';
      message: string;
      data?: unknown;
    };

export const GHOST_PICK_TITLE_MAX_CHARS = 80;
export const GHOST_PICK_MIN_INTERVAL_MS = 3000;

export interface GhostPipePickRequest {
  type: 'pick-request';
  mobilePageId?: string;
  mode: 'directory' | 'file';
  access?: 'files';
  accept?: string[];
  multiple?: boolean;
  into?: 'media' | 'library';
  path?: string;
  callId?: string;
  title?: string;
  deposit?: boolean;
}

export type GhostPipePickResult =
  | {
      ok: true;
      name: string;
      directoryRef?: string;
      path?: string;
      dir_deposit?: DirDepositReceiptShape;
      files?: Array<{ name: string; size: number; mimeType: string; ref?: string; sha256?: string; deposit?: DirDepositReceiptShape; path?: string }>;
    }
  | {
      ok: false;
      errorCode:
        | 'PERMISSION_DENIED'
        | 'INVALID_REQUEST'
        | 'CANCELLED'
        | 'RATE_LIMITED'
        | 'BUSY'
        | 'TOO_LARGE'
        | 'UNSUPPORTED'
        | 'INTERNAL';
      message: string;
      limitBytes?: number;
      files?: Extract<GhostPipePickResult, { ok: true }>['files'];
      failedFile?: { index: number; name: string };
    };

export interface DirDepositReceiptShape {
  token: string;
  file_count: number;
  total_bytes: number;
  rel_paths: string[];
}

export const GHOST_WORKSPACE_TITLE_MAX_CHARS = 100;
export const GHOST_WORKSPACE_MIN_INTERVAL_MS = 3000;

export type GhostPipeWorkspaceRequest =
  | {
      type: 'workspace-request';
      mobilePageId?: string;
      kind: 'ensure-session';
      mode: 'pick';
      title?: string;
      focus?: boolean;
    }
  | {
      type: 'workspace-request';
      mobilePageId?: string;
      kind: 'ensure-session';
      mode: 'dir';
      dir: string;
      callId: string;
      title?: string;
      focus?: boolean;
    };

export type GhostPipeWorkspaceResult =
  | {
      ok: true;
      sessionId: string;
      created: boolean;
      name: string;
    }
  | {
      ok: false;
      errorCode:
        | 'PERMISSION_DENIED'
        | 'INVALID_REQUEST'
        | 'CANCELLED'
        | 'RATE_LIMITED'
        | 'BUSY'
        | 'DIR_NOT_FOUND'
        | 'NOT_DIRECTORY'
        | 'HOST_NOT_READY'
        | 'INTERNAL';
      message: string;
    };

export const GHOST_MEDIA_HANDOVER_MIME = 'application/x-cindy-ghost-handover';

export interface GhostMediaHandover {
  uri: string;
  sourceToken?: string;
}

export interface GhostPanelMediaTarget {
  ghostId: string;
  instanceId?: string;
}
export interface GhostPipePreviewRequest {
  type: 'preview-request';
  mobilePageId?: string;
  url: string;
  sessionId?: string;
  reuseExisting?: boolean;
}

export type GhostPipePreviewResult =
  | { ok: true }
  | {
      ok: false;
      errorCode:
        | 'PERMISSION_DENIED'
        | 'INVALID_REQUEST'
        | 'URL_NOT_ALLOWED'
        | 'RATE_LIMITED'
        | 'HOST_NOT_READY'
        | 'INTERNAL';
      message: string;
    };

export type GhostPipeBrowserExtensionRequest =
  | { type: 'browser-extension-request'; kind: 'status' }
  | { type: 'browser-extension-request'; kind: 'act'; action: string; payload?: Record<string, unknown> }
  | { type: 'browser-extension-request'; kind: 'setPolicy'; policy: unknown }
  | { type: 'browser-extension-request'; kind: 'setTrustedClients'; clients: unknown[] }
  | { type: 'browser-extension-request'; kind: 'relayActive'; id: string }
  | { type: 'browser-extension-request'; kind: 'relayProgress'; id: string; progress: unknown }
  | { type: 'browser-extension-request'; kind: 'relayResult'; id: string; result: unknown };

export type GhostPipeBrowserExtensionResult =
  | { ok: true; [key: string]: unknown }
  | {
      ok: false;
      errorCode?: 'PERMISSION_DENIED' | 'INVALID_REQUEST' | 'HOST_NOT_READY' | 'INTERNAL';
      error?: string;
      message: string;
      execution?: 'not_executed' | 'executed' | 'unknown';
      [key: string]: unknown;
    };

export interface GhostPipeBrowserExtensionRelay {
  type: 'event';
  name: 'browser-extension-relay';
  id: string;
  clientId: string;
  request: unknown;
  ts: number;
}

export type GhostPipeTaskViewResult =
  | { ok: true; sessionId: string; focusRequested?: true }
  | {
      ok: false;
      errorCode: 'PERMISSION_DENIED' | 'INVALID_REQUEST' | 'HOST_NOT_READY' | 'INTERNAL';
      message: string;
    };

export type GhostContextUsageResult =
  | { ok: false; errorCode: 'PERMISSION_DENIED' | 'UNAVAILABLE' | 'UNSUPPORTED' }
  | { ok: true; status: 'waiting'; routeGeneration: string }
  | ({ ok: true; status: 'available'; routeGeneration: string; source: 'codex-last-input';
      sampledAt: number; usedTokens: number } & (
    | { windowTrusted: false }
    | { windowTrusted: true; contextWindow: number; percentage: number }
  ));

export interface GhostPipeSessionStateRequest {
  type: 'session-state-request';
  sessionIds: string[];
}

export type GhostSessionState = 'active' | 'archived' | 'deleted' | 'out_of_scope';

export type GhostPipeSessionStateResult =
  | { ok: true; sessions: Array<{ sessionId: string; status: GhostSessionState }> }
  | {
      ok: false;
      errorCode: 'PERMISSION_DENIED' | 'INVALID_REQUEST' | 'HOST_NOT_READY' | 'INTERNAL';
      message: string;
    };

export interface GhostPipeScheduleDraftRequest {
  type: 'schedule-request';
  primaryDeviceOnly?: boolean;
  preRunCheck?: boolean;
  mobilePageId?: string;
  name: string;
  prompt: string;
  intervalMs?: number;
}

export type GhostPipeScheduleDraftResult =
  | { ok: true }
  | {
      ok: false;
      errorCode:
        'PERMISSION_DENIED' | 'INVALID_REQUEST' | 'RATE_LIMITED' | 'HOST_NOT_READY' | 'INTERNAL';
      message: string;
    };

export interface GhostScheduleDraftPush {
  primaryHostKey?: string;
  preRunPlugin?: { pluginId: string; onFailure: 'allow' };
  requestId: string;
  ghostId: string;
  namespace?: string | null;
  ghostName: string;
  iconDataUrl?: string;
  name: string;
  prompt: string;
  intervalMs?: number;
}

export interface GhostAppContextResult {
  ok: true;
  context: {
    region: GhostAppRegion;
    locale: ReturnType<typeof ghostAppContextLocale>;
    uiLocale?: SupportedLocale;
    organization?: GhostAppContextOrganization;
  };
}

export type GhostAgentModelsResult =
  | {
      ok: true;
      models: Array<{
        visible?: boolean;
        id: string;
        name: string;
        agent: 'codex' | 'claude-code' | 'pi' | 'acp';
        providerId: string;
        providerName: string;
        harnessName?: string;
        efforts: string[];
        defaultEffort: string | null;
        description?: string;
        icon?: string;
        group?: string;
        contextWindow?: number;
        supportsFastMode?: boolean;
        supportsUltrafastMode?: true;
        effortDisplayNames?: Record<string, string>;
        logoKind?: string;
      }>;
      agentDeviceId?: string;
      locations?: Array<{ agentDeviceId: string; name: string }>;
      supportsRemoteRoutes?: boolean;
      modelGroups?: Array<{
        id: string;
        name: string;
        strategy: string;
        candidateCount: number;
        note?: string;
        effort?: string;
        parent?: { id: string; name: string };
      }>;
    }
  | { ok: false; errorCode: 'PERMISSION_DENIED' | 'NOT_AVAILABLE'; message: string };

export interface GhostModelPreferenceItem {
  providerId: string;
  modelId: string;
  agent: 'cc' | 'codex' | 'pi';
  effort?: string;
  fast?: true | 'ultrafast';
}
export type GhostModelPreferencesResult =
  | { ok: true; favorites: Array<GhostModelPreferenceItem & { uid: string }>; recents: GhostModelPreferenceItem[] }
  | { ok: true; favorites: Array<GhostModelPreferenceItem & { uid: string }> }
  | { ok: false; errorCode: 'PERMISSION_DENIED' | 'NOT_AVAILABLE' | 'INVALID_REQUEST' | 'CONFLICT'; message: string };

export const GHOST_MEDIA_MODEL_TYPES = ['image', 'video'] as const;
export type GhostMediaModelType = (typeof GHOST_MEDIA_MODEL_TYPES)[number];

export const GHOST_MEDIA_CAPABILITIES = [
  'image.generate',
  'image.edit',
  'video.generate',
  'video.edit',
] as const;
export type GhostMediaCapability = (typeof GHOST_MEDIA_CAPABILITIES)[number];

export type GhostCindyPreferenceResult =
  | { ok: true; capability: GhostMediaCapability; modelId: string; providerId: string }
  | {
      ok: false;
      errorCode: 'INVALID_REQUEST' | 'PERMISSION_DENIED' | 'NOT_AVAILABLE';
      message: string;
    };

export type GhostMediaModelsResult =
  | {
      ok: true;
      type: GhostMediaModelType;
      models: Array<{
        id: string;
        name: string;
        providerId: string;
        modalities?: { input: string[]; output: string[] };
      }>;
      defaultModelId: string | null;
      defaultProviderId: string | null;
    }
  | {
      ok: false;
      errorCode: 'PERMISSION_DENIED' | 'NOT_AVAILABLE';
      message: string;
    };

export interface GhostPipeCardUpdate {
  type: 'card-update';
  sourceCallId?: string;
  supersededBy?: string;
  callId: string;
  html: string;
  height?: number;
  v?: 1 | 2;
  state?: 'working' | 'done';
}

export const GHOST_CARD_WORKING_WINDOW_MS = 30 * 60_000;

export const GHOST_CARD_HTML_MAX_BYTES = 32 * 1024;
export const GHOST_CARD_HEIGHT_MIN = 1;
export const GHOST_CARD_HEIGHT_MAX = 900;
export const GHOST_CARD_HEIGHT_DEFAULT = 240;
export const GHOST_CARD_MIN_INTERVAL_MS = 1000;

export const GHOST_CARD_ACTION_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;

export const GHOST_CARD_ACTION_INFLIGHT_MS = 8000;

export const GHOST_CARD_ACTION_PROMPT_MAX_LEN = 2000;
export const GHOST_CARD_PROMPT_PLACEHOLDER_MAX_LEN = 128;

export const GHOST_CARD_LINK_MAX_LEN = 2048;

export function isGhostCardLinkAllowed(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.length > GHOST_CARD_LINK_MAX_LEN) {
    return false;
  }
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    if (c <= 32 || c === 127) return false;
  }
  if (ghostCardSessionLinkId(url)) return true;
  if (!/^https?:\/\//i.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isGhostCardCopyLinkAllowed(url: string): boolean {
  return /^https?:\/\//i.test(url) && isGhostCardLinkAllowed(url);
}

export const GHOST_CARD_SPAWN_SEP = '::sp';

export function isTurnEndGhostCardHtml(html: string): boolean {
  return html.includes(' data-ghost-placement="turn-end"');
}

export function isFullWidthGhostCardHtml(html: string): boolean {
  return html.includes(' data-ghost-width="full"');
}

export type GhostCardModelSelection = PluginModelSelection & { agentDeviceId?: string };

export function isGhostCardModelSelection(value: unknown): value is GhostCardModelSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { agentDeviceId, ...route } = value as Record<string, unknown>;
  if (agentDeviceId !== undefined && (typeof agentDeviceId !== 'string' || !agentDeviceId.trim()
    || agentDeviceId.length > 128 || agentDeviceId === 'local')) return false;
  return isPluginModelSelection(route);
}

export function ghostCardDeclaresModelSelect(html: string, actionId: string): boolean {
  return GHOST_CARD_ACTION_ID_RE.test(actionId) &&
    html.includes(` data-ghost-action="${actionId}" data-ghost-model-select="`);
}

export const GHOST_CARD_ICONS = ['settings', 'copy', 'rotate-ccw', 'refresh-cw', 'bell', 'file-text', 'external-link'] as const;
export type GhostCardIconName = (typeof GHOST_CARD_ICONS)[number];
export function isGhostCardIconName(value: string): value is GhostCardIconName {
  return (GHOST_CARD_ICONS as readonly string[]).includes(value);
}

export const GHOST_CARD_STATUSES = ['running', 'queued', 'success', 'failure', 'waiting', 'cancelled', 'skipped'] as const;
export type GhostCardStatus = (typeof GHOST_CARD_STATUSES)[number];
export function isGhostCardStatus(value: string): value is GhostCardStatus {
  return (GHOST_CARD_STATUSES as readonly string[]).includes(value);
}

export const GHOST_CARD_PROGRESS_MAX_SEGMENTS = 60;

export function parseGhostCardProgress(value: string): GhostCardStatus[] | null {
  const segments = value.trim().split(',').map(segment => segment.trim());
  if (!segments.length || segments.length > GHOST_CARD_PROGRESS_MAX_SEGMENTS) return null;
  return segments.every(isGhostCardStatus) ? segments as GhostCardStatus[] : null;
}

export function ghostCardRootCallId(callId: string): string {
  const i = callId.indexOf(GHOST_CARD_SPAWN_SEP);
  return i === -1 ? callId : callId.slice(0, i);
}

export const GHOST_CARD_REOPEN_WINDOW_MS = 600_000;

export const GHOST_CARD_ID_KEY = 'xdt_card_id';

export const GHOST_CARD_TURN_END_KEY = 'xdt_card_turn_end';

export const GHOST_NOTIFY_TONES = ['info', 'success', 'warning', 'error'] as const;
export type GhostNotifyTone = (typeof GHOST_NOTIFY_TONES)[number];

export interface GhostPipeNotify {
  type: 'notify';
  mobilePageId?: string;
  text: string;
  tone?: GhostNotifyTone;
}

export type GhostPipeNotifyResult = { ok: true } | { ok: false; message: string };

export interface GhostPipeBadge {
  type: 'badge';
  unread: boolean;
  summary?: string;
}

export type GhostPipeBadgeResult = { ok: true } | { ok: false; message: string };

export const GHOST_BADGE_SUMMARY_MAX_CHARS = 80;

export const GHOST_BADGE_MIN_INTERVAL_MS = 500;

export const GHOST_NOTIFY_MAX_CHARS = 200;

export const GHOST_HOST_NOTICE_KEYS = [
  'secretSaved',
  'oauthConnected',
  'oauthConnectedNoLabel',
  'connectionAdded',
] as const;
export type GhostHostNoticeKey = (typeof GHOST_HOST_NOTICE_KEYS)[number];

export const GHOST_NOTIFY_MIN_INTERVAL_MS = 5000;

export interface GhostPipeConfirm {
  type: 'confirm-request';
  mobilePageId?: string;
  body: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

export type GhostPipeConfirmResult =
  | { ok: true; confirmed: boolean }
  | {
      ok: false;
      errorCode:
        | 'PERMISSION_DENIED'
        | 'INVALID_REQUEST'
        | 'RATE_LIMITED'
        | 'BUSY'
        | 'UNAVAILABLE'
        | 'LIFECYCLE_INVALIDATED'
        | 'INTERNAL';
      message: string;
    };

export const GHOST_CONFIRM_BODY_MAX_CHARS = 300;

export const GHOST_CONFIRM_BUTTON_MAX_CHARS = 12;

export const GHOST_CONFIRM_MIN_INTERVAL_MS = 3000;

export const GHOST_CONFIRM_TIMEOUT_MS = 90_000;

export const GHOST_MODEL_TIERS = ['draft', 'standard', 'best'] as const;
export type GhostModelTier = (typeof GHOST_MODEL_TIERS)[number];

export const GHOST_IMAGE_ASPECT_RATIOS = ['1:1', '3:2', '2:3'] as const;
export type GhostImageAspectRatio = (typeof GHOST_IMAGE_ASPECT_RATIOS)[number];

export const GHOST_VIDEO_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'] as const;
export type GhostVideoRatio = (typeof GHOST_VIDEO_RATIOS)[number];

export const GHOST_VIDEO_RESOLUTIONS = ['480p', '720p', '1080p'] as const;
export type GhostVideoResolution = (typeof GHOST_VIDEO_RESOLUTIONS)[number];

export const GHOST_VIDEO_REF_MODES = ['first_and_last_frame', 'reference_image'] as const;
export type GhostVideoRefMode = (typeof GHOST_VIDEO_REF_MODES)[number];

export const GHOST_VIDEO_REF_MODE_DEFAULT: GhostVideoRefMode = 'first_and_last_frame';

export const GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE: Readonly<Record<GhostVideoRefMode, number>> = {
  first_and_last_frame: 2,
  reference_image: 9,
};

export const GHOST_VIDEO_REF_IMAGE_MAX_TOTAL_BYTES_BY_REF_MODE: Readonly<
  Record<GhostVideoRefMode, number | null>
> = {
  first_and_last_frame: null,
  reference_image: 100 * 1024 * 1024,
};

export const GHOST_VIDEO_MAX_DURATION_SECONDS = 60;
export const GHOST_VIDEO_MAX_FPS = 120;

export const GHOST_CINDY_JOB_TTL_MS = 30 * 60_000;

export const GHOST_CINDY_MAX_ASYNC_JOBS = 2;

export const GHOST_CINDY_DEPOSIT_MAX_BYTES = 50 * 1024 * 1024;

export const GHOST_CINDY_DEPOSIT_QUOTA_BYTES = 1024 * 1024 * 1024;

export const GHOST_CINDY_DEPOSIT_BURST = 8;
export const GHOST_CINDY_DEPOSIT_REFILL_MS = 1000;

export const GHOST_ONESHOT_TEXT_MAX_PROMPT_CHARS = 32_768;
export const GHOST_ONESHOT_TEXT_TIMEOUT_MS = 60_000;

export const GHOST_CINDY_SEARCH_MAX_QUERY_CHARS = 2000;
export const GHOST_CINDY_SEARCH_DEFAULT_RESULTS = 5;
export const GHOST_CINDY_SEARCH_MAX_RESULTS = 10;

export const GHOST_CINDY_EMBED_MAX_TEXTS = 32;
export const GHOST_CINDY_EMBED_MAX_CHARS_PER_TEXT = 8_192;
export const GHOST_CINDY_EMBED_MAX_TOTAL_CHARS = 65_536;
export const GHOST_CINDY_EMBED_TIMEOUT_MS = 60_000;

export const GHOST_DIRECT_MEDIA_OPERATIONS = [
  'image.generate', 'video.generate', 'video.poll', 'video.content',
  'audio.speech', 'audio.transcribe',
] as const;
export type GhostDirectMediaOperation = (typeof GHOST_DIRECT_MEDIA_OPERATIONS)[number];

export type GhostDirectMediaRequest = {
  type: 'cindy-request';
  kind: 'media_request';
  model: string;
} & (
  | { operation: 'image.generate' | 'video.generate' | 'audio.speech'; body: Record<string, unknown> }
  | { operation: 'audio.transcribe'; body: Record<string, string>; audioHash: string }
  | { operation: 'video.poll' | 'video.content'; jobRef: string }
);

export interface GhostDirectMediaResponse {
  ok: true;
  status: number;
  contentType: string;
  body: string;
  encoding: 'utf8' | 'base64';
  jobRef?: string;
}

export type GhostPipeCindyRequest =
  | GhostDirectMediaRequest
  | {
      type: 'cindy-request';
      kind: 'gen_image';
      prompt: string;
      tier?: GhostModelTier;
      model?: string;
      aspectRatio?: GhostImageAspectRatio;
      callId?: string;
    }
  | {
      type: 'cindy-request';
      kind: 'edit_image';
      prompt: string;
      hashes: string[];
      tier?: GhostModelTier;
      model?: string;
      aspectRatio?: GhostImageAspectRatio;
      callId?: string;
    }
  | {
      type: 'cindy-request';
      kind: 'gen_video';
      prompt: string;
      tier?: GhostModelTier;
      model?: string;
      ratio?: GhostVideoRatio;
      resolution?: GhostVideoResolution;
      duration?: number;
      fps?: number;
      audio?: boolean;
      callId?: string;
      mode?: 'submit';
    }
  | {
      type: 'cindy-request';
      kind: 'edit_video';
      prompt: string;
      hashes: string[];
      refMode?: GhostVideoRefMode;
      tier?: GhostModelTier;
      model?: string;
      ratio?: GhostVideoRatio;
      resolution?: GhostVideoResolution;
      duration?: number;
      fps?: number;
      audio?: boolean;
      callId?: string;
      mode?: 'submit';
    }
  | {
      type: 'cindy-request';
      kind: 'search_web';
      query: string;
      limit?: number;
      provider: 'cindy';
      callId: string;
      callerTool: string;
    }
  | { type: 'cindy-request'; kind: 'list_models'; api: 'decisions' | 'rerank' }
  | { type: 'cindy-request'; kind: 'decisions' | 'rerank'; model?: string; providerId?: string;
      questions?: Record<string, unknown>; state?: unknown; query?: string; documents?: string[]; top_n?: number; callId?: string }
  | {
      type: 'cindy-request';
      kind: 'query_job';
      jobId: string;
    }
  | {
      type: 'cindy-request';
      kind: 'deposit_media';
      data: string;
      label?: string;
      callId?: string;
    }
  | {
      type: 'cindy-request';
      kind: 'release_media';
      hash: string;
    }
  | {
      type: 'cindy-request';
      kind: 'oneshot_text';
      prompt: string;
      expectJson?: boolean;
      maxTokens?: number;
      callId?: string;
    }
  | {
      type: 'cindy-request';
      kind: 'embed_text';
      texts?: string[];
      documents?: string[][];
      inputType?: GhostCindyEmbedInputType;
      dimensions?: number;
      tier?: GhostModelTier;
      model?: string;
      callId?: string;
    };

export const GHOST_CINDY_EMBED_INPUT_TYPES = ['document', 'query'] as const;
export type GhostCindyEmbedInputType = (typeof GHOST_CINDY_EMBED_INPUT_TYPES)[number];

export interface GhostVideoResultParams {
  durationSeconds?: number;
  resolution?: string;
  ratio?: string;
  fps?: number;
  audio?: boolean;
}

interface GhostCindyEmbedResultMeta {
  model: string;
  upstreamModel?: string;
  dim: number;
  modelLabel: string;
}

export type GhostPipeModelResult =
  | GhostDirectMediaResponse
  | { ok: true; models: Array<Partial<DecisionModelExecution> & {
      model: string; providerId: string; name: string;
      source?: 'cindy' | 'own' | 'remote'; subscription?: boolean;
      agentDeviceId?: string; deviceName?: string; shared?: boolean;
    }> }
  | { ok: true; model: string; providerId?: string; agentDeviceId?: string; source?: 'own' | 'remote';
      answers?: unknown; results?: Array<{ index: number; relevance_score: number }>;
      usage: unknown; estimatedCost: { amount: number; currency: 'USD' | 'CNY' } | null }

  | {
      ok: true;
      url: string;
      hash: string;
      ext: string;
      model: string;
      modelLabel: string;
      width?: number;
      height?: number;
      videoParams?: GhostVideoResultParams;
    }
  | {
      ok: true;
      jobId: string;
      status: 'running';
      expectedSeconds?: number;
      elapsedSeconds?: number;
    }
  | {
      ok: true;
      jobId: string;
      status: 'done';
      url: string;
      hash: string;
      ext: string;
      model: string;
      modelLabel: string;
      videoParams?: GhostVideoResultParams;
    }
  | {
      ok: true;
      url: string;
      hash: string;
      ext: string;
      bytes: number;
      deduplicated: boolean;
      quotaUsedBytes: number;
      quotaLimitBytes: number;
    }
  | {
      ok: true;
      released: boolean;
      quotaUsedBytes: number;
      quotaLimitBytes: number;
    }
  | {
      ok: true;
      text: string;
      model?: string;
    }
  | ({
      ok: true;
      embeddings: number[][];
      documentEmbeddings?: never;
    } & GhostCindyEmbedResultMeta)
  | ({
      ok: true;
      embeddings?: never;
      documentEmbeddings: number[][][];
    } & GhostCindyEmbedResultMeta)
  | {
      ok: true;
      provider: 'cindy';
      results: Array<{
        title: string;
        url: string;
        snippet: string;
      }>;
    }
  | {
      ok: false;
      message: string;
      errorCode?: string;
      retryable?: boolean;
      outcomeKnown?: boolean;
    };

export const GHOST_SUB_QUEUE_MAX = 100;
export const GHOST_HOOK_TIMEOUT_MS = 3000;
export const GHOST_ASSISTANT_HOOK_TIMEOUT_MS = 5 * 60_000;
export const GHOST_HOOK_FUSE_THRESHOLD = 3;
export const GHOST_HOOK_REWRITE_MAX_CHARS = 16_000;

export type GhostActivityEventName =
  | 'did-thinking-start'
  | 'did-thinking-end'
  | 'did-approval-start'
  | 'did-approval-end'
  | 'did-user-input-start'
  | 'did-user-input-end';

export type GhostDidEventName =
  | typeof GHOST_COMPOSER_STATE_EVENT
  | 'did-tool-execution'
  | 'did-native-recovery'
  | 'did-message-created'
  | 'did-task-state-changed'
  | 'did-turn-start'
  | 'did-turn-end'
  | 'did-subagent-usage'
  | 'did-remote-usage'
  | 'did-session-created'
  | 'did-session-archived'
  | 'did-session-switched'
  | GhostActivityEventName;

export interface GhostEventTurnStartData {
  sessionId: string;
  agent: string;
  model?: string;
}

export interface GhostEventTurnEndData extends GhostEventTurnStartData {
  turnStartedAt?: number;
  durationMs: number;
  endReason: 'completed' | 'interrupted' | 'error';
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    requests?: GhostTurnUsageSegment[];
    segmentsComplete?: boolean;
  };
}

export interface GhostEventSubagentUsageData extends GhostEventTurnStartData {
  requests: GhostTurnUsageSegment[];
}

export interface GhostEventRemoteUsageData {
  sessionId: string;
  agent: string;
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };
}

export interface GhostTurnUsageSegment {
  agentRole?: 'main' | 'subagent';
  subagentId?: string;
  usageId?: string;
  includedInTurnTotal?: boolean;
  requestId?: string;
  requestStartedAt?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheCreate1hTokens?: number;
  reasoningTokens?: number;
  model?: string;
  modelConfirmed?: boolean;
  complete?: boolean;
  requestBoundaryUnknown?: boolean;
}
export interface GhostEventSessionData {
  sessionId: string;
  workdir?: string;
}

export interface GhostEventThinkingData {
  sessionId: string;
  blockId: string;
}

export interface GhostEventInteractionActivityData {
  sessionId: string;
  requestId: string;
}

export type GhostEventActivityData = GhostEventThinkingData | GhostEventInteractionActivityData;

export type GhostDidEventData =
  GhostEventTurnStartData | GhostEventTurnEndData | GhostEventSubagentUsageData | GhostEventRemoteUsageData | GhostEventSessionData | GhostEventActivityData | GhostTaskEventData |
  GhostToolExecutionData | GhostNativeRecoveryData | GhostComposerState;
export interface GhostNativeRecoveryData {
  sessionId: string;
  engine: 'claude-code' | 'codex' | 'pi';
  nativeEvent: string;
  metadata: Readonly<Record<string, string | number | boolean>>;
}
export interface GhostToolExecutionData {
  sessionId: string;
  eventType: string;
  source?: string;
  payload: unknown;
  truncated?: true;
}
export interface GhostTaskEventData {
  sessionId: string;
  messageId?: string;
  role?: 'user' | 'assistant';
  content?: unknown;
  createdAt?: string;
  historyCursor?: string;
  state?: Record<string, unknown>;
}

export type GhostMessageHookData = { sessionId: string; text: string; model?: string };

export interface GhostScheduleRunPointData {
  scheduleId: string;
  runId: string;
  name: string;
  prompt: string;
  executionMode: 'agent' | 'script';
  trigger: 'manual' | 'cron' | 'interval' | 'once';
  firedAt: number;
}

export interface GhostRoutineRunPointData {
  routineId: string;
  runId: string;
  botId: string;
  name: string;
  prompt: string;
  builtin: string | null;
  triggerIds: string[];
  events: { id: string; type: string; sourceId?: string; occurredAt: number; subject?: string; data: Record<string, unknown> }[];
}

export interface GhostStartTaskPointData {
  modelId: string;
  text: string;
  attachmentCount: number;
  route: GhostModelRoute;
}

export interface GhostRuntimePointData {
  sessionId: string;
  route: GhostModelRoute;
  text?: string;
  attachmentCount?: number;
  phase?: 'select' | 'payload';
  request?: Record<string, unknown>;
  retained?: Array<{ token: string; chars: number; preview: string }>;
}

export interface GhostModelPayloadPointData extends Omit<GhostRuntimePointData, 'route' | 'phase'> {
  phase: 'payload';
  requestId?: string;
  requestStartedAt?: number;
  route: GhostModelRoute | { agentKind: 'acp'; harnessId: string; providerId: string; model: string; agentDeviceId?: never };
}

export const GHOST_MODEL_REQUEST_MAX_CHARS = 4_194_304;

export interface GhostMemorySearchPointData {
  sessionId: string;
  query: string;
  limit: number;
  type?: 'user' | 'feedback' | 'project' | 'reference';
}
export interface GhostComposeContextPointData { sessionId: string; text: string }

export type GhostToolPointData = import('@cindy/maker-core/tool-lifecycle').ToolLifecycleEvent & { sessionId: string };
export interface GhostRemoteToolApprovalData {
  sessionId: string;
  remoteApproval: true;
  phase: 'call';
  agent: string;
  toolName: string;
  requestId: string;
}
export type GhostControlPointData = GhostScheduleRunPointData | GhostRoutineRunPointData | GhostStartTaskPointData | GhostRuntimePointData | GhostModelPayloadPointData | GhostMemorySearchPointData | GhostComposeContextPointData | GhostToolPointData | GhostRemoteToolApprovalData;

export interface GhostPickerModel {
  pluginId: string;
  pluginName: string;
  pluginIcon?: string;
  id: string;
  name: string;
  description?: string;
}

export type GhostControlPointResult =
  | { action: 'allow' }
  | {
      action: 'skip' | 'block' | 'skip-optimization';
      ghostId: string;
      ghostName: string;
      reason: string;
      failure: boolean;
    }
  | { action: 'route'; ghostId: string; ghostName: string; route: GhostModelRoute; reason: string };

export type GhostRuntimeControlPointResult = GhostControlPointResult
  | { action: 'tool'; ghostId: string; ghostName: string; tool: import('@cindy/maker-core/tool-lifecycle').ToolLifecycleVerdict }
  | { action: 'context'; ghostId: string; ghostName: string; blocks: GhostContextBlock[] }
  | { action: 'memories'; ghostId: string; ghostName: string; entries: GhostMemoryEntry[] }
  | { action: 'transform'; ghostId: string; ghostName: string; request: Record<string, unknown>; readbackTool?: string };


export interface GhostPipeCompanionsChanged { type: 'companions-changed'; subscriptionId: string; seq: number; reason?: 'heartbeat' }

export interface GhostPipeRoutineSubscriptions {
  type: 'routine-subscriptions';
  subscriptions: import('@cindy/maker-scheduler').PluginEventSubscription[];
}

export type GhostPipeEventPush =
  | GhostPipeDownloadProgress
  | GhostPipeBrowserExtensionRelay
  | {
      type: 'event';
      name: GhostDidEventName;
      topic: GhostSubscribeTopic;
      seq: number;
      ts: number;
      dropped?: number;
      data: GhostDidEventData;
    }
  | {
      type: 'event';
      name: 'will-user-message';
      hookId: string;
      ts: number;
      data: GhostMessageHookData;
    }
  | {
      type: 'event';
      name: 'will-assistant-message';
      hookId: string;
      ts: number;
      data: GhostMessageHookData;
    }
  | {
      type: 'event';
      name: GhostControlPointId;
      hookId: string;
      ts: number;
      deadline: number;
      data: GhostControlPointData;
    }
  | {
      type: 'event';
      name: 'open-file';
      requestId: string;
      ts: number;
      deadline: number;
      data: { path: string };
    }
  | {
      type: 'event';
      name: 'node-notification';
      method: string;
      params?: unknown;
      ts: number;
    }
  | {
      type: 'event';
      name: 'node-status';
      state: 'starting' | 'running' | 'stopped' | 'crashed';
      message?: string;
      entry?: string;
      ts: number;
    }
  | {
      type: 'event';
      name: 'card-action';
      mobilePageId?: string;
      callId: string;
      actionId: string;
      sessionId?: string;
      userActionToken?: string;
      prompt?: string;
      formValues?: Record<string, string>;
      mailAttachment?: { path: string; filename: string; bytes: number; sha256: string; contentId?: string };
      formChange?: boolean;
      modelSelection?: GhostCardModelSelection;
      spawnCallId: string;
      clickId?: string;
      ts: number;
    };

export interface GhostPipeFileOpenResult {
  type: 'file-open-result';
  requestId: string;
  ok: boolean;
}

export interface GhostPipeEventVerdict {
  type: 'event-verdict';
  hookId: string;
  action: 'allow' | 'block' | 'rewrite' | 'render' | 'skip' | 'route' | 'transform' | 'context' | 'memories' | 'tool';
  tool?: import('@cindy/maker-core/tool-lifecycle').ToolLifecycleVerdict;
  blocks?: GhostContextBlock[];
  entries?: GhostMemoryEntry[];
  request?: Record<string, unknown>;
  readbackTool?: string;
  route?: GhostModelRoute;
  reason?: string;
  text?: string;
  html?: string;
  height?: number;
}

export const GHOST_FETCH_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type GhostFetchMethod = (typeof GHOST_FETCH_METHODS)[number];

export const GHOST_FETCH_BODY_MAX_BYTES = 5 * 1024 * 1024;
export const GHOST_NODE_NETWORK_REQUEST_MAX_CHARS = 2 * 1024 * 1024;
export const GHOST_FETCH_RAW_FILE_MAX_BYTES = 16 * 1024 * 1024;

function utf8ByteLengthExceeds(value: string, maxBytes: number): boolean {
  if (value.length > maxBytes) return true;
  if (value.length * 3 <= maxBytes) return false;
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return true;
  }
  return false;
}

export function isGhostNodeNetworkRequestWithinLimit(request: Record<string, unknown>): boolean {
  const body = request.body;
  if (typeof body === 'string') {
    if (utf8ByteLengthExceeds(body, GHOST_FETCH_BODY_MAX_BYTES)) return false;
    const { body: _ignored, ...envelope } = request;
    void _ignored;
    try {
      return JSON.stringify(envelope).length <= GHOST_NODE_NETWORK_REQUEST_MAX_CHARS;
    } catch {
      return false;
    }
  }
  try {
    return JSON.stringify(request).length <= GHOST_NODE_NETWORK_REQUEST_MAX_CHARS;
  } catch {
    return false;
  }
}
export const GHOST_FETCH_RESPONSE_MAX_BYTES = 50 * 1024 * 1024;
export const GHOST_FETCH_TIMEOUT_DEFAULT_MS = 30_000;
export const GHOST_FETCH_TIMEOUT_MIN_MS = 1_000;
export const GHOST_FETCH_TIMEOUT_MAX_MS = 60_000;
export const GHOST_FETCH_INFLIGHT_LIMIT = 4;

export const GHOST_FETCH_MEDIA_MAX_BYTES = 256 * 1024 * 1024;
export const GHOST_FETCH_MEDIA_TIMEOUT_DEFAULT_MS = 120_000;
export const GHOST_FETCH_MEDIA_TIMEOUT_MAX_MS = 300_000;
export const GHOST_FETCH_LABEL_MAX_CHARS = 200;

export const GHOST_FETCH_UPLOAD_MAX_FILES = 4;
export const GHOST_FETCH_UPLOAD_MAX_BYTES_PER_FILE = 64 * 1024 * 1024;
export const GHOST_FETCH_UPLOAD_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const GHOST_FETCH_UPLOAD_FIELD_RE = /^[A-Za-z0-9_-]{1,64}$/;

export const GHOST_HANDOFF_FILES_ARG = 'cindy_handoff_files';
export const GHOST_HANDOFF_REF_RE = /^handoff:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export const GHOST_HANDOFF_TTL_MS = 7 * 24 * 60 * 60_000;
export const GHOST_HANDOFF_RENEW_INTERVAL_MS = 60 * 60_000;
export const GHOST_HANDOFF_MAX_FILES = 4;
export const GHOST_HANDOFF_MAX_BYTES_PER_FILE = 64 * 1024 * 1024;
export const GHOST_HANDOFF_MAX_BATCH_BYTES = 128 * 1024 * 1024;
export const GHOST_HANDOFF_QUOTA_BYTES = 512 * 1024 * 1024;
export const GHOST_HANDOFF_QUOTA_FILES = 200;
export const GHOST_HANDOFF_UNAVAILABLE = 'HANDOFF_UNAVAILABLE';

export function ghostToolDeclaresHandoff(tool: GhostToolDecl | undefined): boolean {
  const properties = tool?.parameters?.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties) ||
      !Object.prototype.hasOwnProperty.call(properties, GHOST_HANDOFF_FILES_ARG)) return false;
  const schema = (properties as Record<string, unknown>)[GHOST_HANDOFF_FILES_ARG];
  return Boolean(schema && typeof schema === 'object' && (schema as { type?: unknown }).type === 'array');
}

export interface GhostHandoffFile {
  ref: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  createdAt: number;
  expiresAt: number;
}
export const GHOST_MEDIA_HASH_RE = /^[a-f0-9]{64}$/;

export const GHOST_FETCH_DIR_UPLOAD_MAX_FILES = 500;
export const GHOST_FETCH_DIR_UPLOAD_MAX_BYTES_PER_FILE = 50 * 1024 * 1024;
export const GHOST_FETCH_DIR_UPLOAD_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
export const GHOST_FETCH_DIR_UPLOAD_MAX_FIELDS = 8;
export const GHOST_FETCH_DIR_UPLOAD_FIELD_VALUE_MAX_CHARS = 131072;
export const GHOST_DIR_DEPOSIT_TOKEN_RE = /^[a-f0-9-]{36}$/;
export const GHOST_DIR_DEPOSIT_TTL_MS = 10 * 60_000;

export const GHOST_SAVE_DEPOSIT_TTL_MS = 10 * 60_000;
export const GHOST_SAVE_DEPOSIT_MAX_USES = 16;
export const GHOST_SAVE_DEPOSIT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const GHOST_FETCH_FILE_MAX_BYTES = 256 * 1024 * 1024;
export const GHOST_FETCH_FILE_NAME_MAX_CHARS = 128;

export const GHOST_FS_ROOTS = ['data', 'workdir', 'save', 'picked'] as const;
export type GhostFsRoot = (typeof GHOST_FS_ROOTS)[number];
export const GHOST_FS_OPS = ['write', 'read', 'list', 'delete', 'watch', 'changes', 'unwatch'] as const;
export type GhostFsOp = (typeof GHOST_FS_OPS)[number];

export const GHOST_FS_PATH_MAX_CHARS = 256;
export const GHOST_FS_WRITE_MAX_BYTES = 16 * 1024 * 1024;
export const GHOST_FS_READ_MAX_BYTES = 16 * 1024 * 1024;
export const GHOST_FS_DATA_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const GHOST_FS_DATA_MAX_FILES = 2000;
export const GHOST_FS_LIST_MAX_ENTRIES = 2000;

export interface GhostPipeFsRequest {
  type: 'fs-request';
  op: GhostFsOp;
  root: GhostFsRoot;
  directoryRef?: string;
  path?: string;
  content?: string;
  encoding?: 'utf8' | 'base64';
  token?: string;
  callId?: string;
  watchId?: string;
  cursor?: number;
}

export interface GhostFsListEntry {
  path: string;
  type?: 'file' | 'directory';
  bytes: number;
  mtime: number;
}

export type GhostPipeFsResult =
  | {
      ok: true;
      op: 'write';
      path: string;
      bytes: number;
    }
  | {
      ok: true;
      op: 'read';
      path: string;
      content: string;
      encoding: 'utf8' | 'base64';
      bytes: number;
    }
  | { ok: true; op: 'list'; entries: GhostFsListEntry[]; truncated?: boolean }
  | { ok: true; op: 'delete'; path: string; existed: boolean }
  | { ok: true; op: 'watch'; watchId: string; cursor: number }
  | { ok: true; op: 'changes'; watchId: string; cursor: number; events: Array<{ sequence: number; path: string; type: 'create' | 'update' | 'delete' }>; resetRequired: boolean }
  | { ok: true; op: 'unwatch'; watchId: string }
  | { ok: false; message: string; errorCode?: 'NOT_FOUND' };

export const GHOST_LIBRARY_OPS = [
  'open',
  'status',
  'capabilities',
  'read',
  'write',
  'writeBegin',
  'writeChunk',
  'writeCommit',
  'writeAbort',
  'list',
  'stat',
  'mkdir',
  'delete',
  'rename',
  'db.open',
  'db.exec',
  'db.batch',
  'db.migrate',
  'db.backup',
  'db.check',
  'db.userVersion',
  'reveal',
  'saveAs',
  'clipboardWrite',
  'staging.begin',
  'staging.chunk',
  'staging.commit',
  'staging.list',
  'staging.read',
  'staging.release',
  'staging.abort',
] as const;
export type GhostLibraryOp = (typeof GHOST_LIBRARY_OPS)[number];

export const GHOST_LIBRARY_CAPABILITY_OPERATIONS = ['clipboardWrite', 'saveAs'] as const;
export type GhostLibraryCapabilityOperation = (typeof GHOST_LIBRARY_CAPABILITY_OPERATIONS)[number];

export const GHOST_LIBRARY_STAGING_OPERATIONS = [
  'staging.begin',
  'staging.chunk',
  'staging.commit',
  'staging.list',
  'staging.read',
  'staging.release',
  'staging.abort',
] as const;
export type GhostLibraryStagingOperation = (typeof GHOST_LIBRARY_STAGING_OPERATIONS)[number];

export const GHOST_LIBRARY_STAGING_LIMITS_V1 = {
  version: 1 as const,
  maxTaskBytes: 8 * 1024 * 1024 * 1024,
  maxTotalBytes: 8 * 1024 * 1024 * 1024,
  maxConcurrentWrites: 4,
  maxChunkBytes: 16 * 1024 * 1024,
  reserveBytes: 1024 * 1024 * 1024,
};

export const GHOST_LIBRARY_CAPABILITIES_V1 = {
  version: 1 as const,
  operations: [...GHOST_LIBRARY_CAPABILITY_OPERATIONS, ...GHOST_LIBRARY_STAGING_OPERATIONS] as const,
  staging: GHOST_LIBRARY_STAGING_LIMITS_V1,
};

export const GHOST_LIBRARY_ERROR_REASONS = [
  'IMPLEMENTATION_UNSUPPORTED',
  'NO_VISIBLE_WINDOW',
  'PERMISSION_DENIED',
  'LIBRARY_UNAVAILABLE',
  'INVALID_REQUEST',
  'CANCELLED',
  'usage-checkpoint-io',
] as const;
export type GhostLibraryErrorReason = (typeof GHOST_LIBRARY_ERROR_REASONS)[number];

export function classifyGhostLibraryOperationSupport(
  result: unknown,
  operation: GhostLibraryCapabilityOperation,
): 'supported' | 'unsupported' | 'unknown' {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'unknown';
  const row = result as Record<string, unknown>;
  if (row.ok !== true || row.op !== 'capabilities') return 'unknown';
  const caps = row.capabilities;
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return 'unknown';
  const body = caps as Record<string, unknown>;
  if (body.version !== 1 || !Array.isArray(body.operations)) return 'unknown';
  if (!body.operations.every((item) => typeof item === 'string')) return 'unknown';
  const known = new Set<string>(GHOST_LIBRARY_CAPABILITY_OPERATIONS);
  const listed = new Set<string>();
  for (const item of body.operations) {
    if (known.has(item)) listed.add(item);
  }
  return listed.has(operation) ? 'supported' : 'unsupported';
}

export type GhostPipeDeviceSyncRequest =
  | { type: 'device-sync-request'; op: 'status' }
  | { type: 'device-sync-request'; op: 'request'; peer: string; data: unknown }
  | { type: 'device-sync-request'; op: 'reply'; requestId: string; data: unknown };

export interface GhostPipeLibraryRequest {
  type: 'library-request';
  op: GhostLibraryOp;
  path?: string;
  content?: string;
  encoding?: 'utf8' | 'base64';
  ifNotExists?: boolean;
  totalBytes?: number;
  sha256?: string;
  streamId?: string;
  seq?: number;
  recursive?: boolean;
  cursor?: string;
  limit?: number;
  recursiveDelete?: boolean;
  from?: string;
  to?: string;
  overwrite?: boolean;
  dbPath?: string;
  sql?: string;
  params?: unknown;
  statements?: Array<{ sql: string; params?: unknown }>;
  targetVersion?: number;
  steps?: Array<{ toVersion: number; sql: string[] }>;
  offset?: number;
  length?: number;
  name?: string;
  taskId?: string;
  sourceRevision?: string;
  mime?: string;
  recovery?: Record<string, unknown>;
  stagingId?: string;
  bytes?: number;
  libraryIdentity?: string;
  libraryGeneration?: number;
}

export type GhostPipeLibraryResult =
  | {
      ok: true;
      op: 'open' | 'status';
      state: 'ready' | 'readonly' | 'unavailable';
      reason?: string;
      usedBytes: number;
      fileCount: number;
      diskFreeBytes?: number | null;
      softLimitBytes?: number;
      softLimitExceeded?: boolean;
      location?: 'default' | 'custom';
      authorizedReadonly?: boolean;
      libraryGeneration?: number;
      libraryIdentity?: string;
    }
  | {
      ok: true;
      op: 'read';
      path: string;
      content: string;
      encoding: 'utf8' | 'base64';
      bytes: number;
      sha256: string;
    }
  | {
      ok: true;
      op: 'write' | 'writeCommit';
      path: string;
      bytes: number;
      sha256: string;
      libraryGeneration?: number;
      libraryIdentity?: string;
    }
  | { ok: true; op: 'writeBegin'; streamId: string }
  | { ok: true; op: 'writeChunk'; accepted: number }
  | { ok: true; op: 'writeAbort'; aborted: boolean }
  | {
      ok: true;
      op: 'list';
      entries: Array<{ path: string; kind: 'file' | 'dir'; bytes: number; mtime: number }>;
      hasMore: boolean;
      nextCursor: string | null;
    }
  | { ok: true; op: 'stat'; path: string; kind: 'file' | 'dir'; bytes: number; mtime: number }
  | { ok: true; op: 'mkdir'; path: string; existed: boolean }
  | { ok: true; op: 'delete'; path: string; existed: boolean }
  | { ok: true; op: 'rename'; from: string; to: string }
  | { ok: true; op: 'db.open'; opened: boolean }
  | {
      ok: true;
      op: 'db.exec';
      rows?: unknown[];
      changes?: number;
      lastInsertRowid?: string | number;
    }
  | { ok: true; op: 'db.batch'; applied: number }
  | { ok: true; op: 'db.migrate'; fromVersion: number; toVersion: number }
  | { ok: true; op: 'db.backup'; backedUp: boolean }
  | { ok: true; op: 'db.check'; healthy: boolean; detail: string }
  | { ok: true; op: 'db.userVersion'; version: number | null }
  | { ok: true; op: 'reveal'; path: string }
  | { ok: true; op: 'saveAs'; cancelled: true }
  | { ok: true; op: 'saveAs'; cancelled: false; path: string; bytes: number }
  | { ok: true; op: 'clipboardWrite'; bytes: number }
  | {
      ok: true;
      op: 'capabilities';
      capabilities: {
        version: 1;
        operations: ReadonlyArray<GhostLibraryCapabilityOperation | GhostLibraryStagingOperation>;
        staging?: {
          version: 1;
          maxTaskBytes: number;
          maxTotalBytes: number;
          maxConcurrentWrites: number;
          maxChunkBytes: number;
          reserveBytes: number;
        };
      };
    }
  | { ok: true; op: 'staging.begin'; stagingId: string }
  | { ok: true; op: 'staging.chunk'; accepted: number }
  | {
      ok: true;
      op: 'staging.commit';
      stagingId: string;
      taskId: string;
      sourceRevision: string;
      sha256: string;
      bytes: number;
      mime: string;
      durable: true;
    }
  | {
      ok: true;
      op: 'staging.list';
      items: Array<{
        stagingId: string;
        taskId: string;
        sourceRevision: string;
        sha256: string;
        bytes: number;
        mime: string;
        durable: true;
        recovery: Record<string, unknown>;
      }>;
      hasMore: boolean;
      nextCursor: string | null;
    }
  | {
      ok: true;
      op: 'staging.read';
      stagingId: string;
      content: string;
      encoding: 'base64';
      bytes: number;
      sha256: string;
    }
  | { ok: true; op: 'staging.release'; stagingId: string; released: boolean }
  | { ok: true; op: 'staging.abort'; aborted: boolean }
  | { ok: false; errorCode: string; message: string; reason?: GhostLibraryErrorReason; retryable?: boolean };

export interface GhostLibraryOverview {
  supported: boolean;
  state: 'ready' | 'readonly' | 'unavailable';
  reason: string | null;
  location: 'default' | 'custom';
  customCandidate: string | null;
  usedBytes: number;
  fileCount: number;
  diskFreeBytes: number | null;
  softLimitBytes: number;
  softLimitExceeded: boolean;
  orphaned: boolean;
  legacyLibrary: {
    usedBytes: number;
    fileCount: number;
    provenance: 'uninstalled' | 'unknown';
  } | null;
  legacyLibraryInUse: boolean;
}

export interface GhostPipeFetchRequest {
  type: 'fetch-request';
  url: string;
  method?: GhostFetchMethod;
  headers?: Record<string, string>;
  body?: string;
  rawFile?: { ref: string; offset?: number; length?: number };
  auth?: 'auto' | 'none';
  upload?: { hashes?: string[]; library?: string[]; handoff?: string[]; field?: string; fields?: Record<string, string> };
  uploadDir?: {
    token: string;
    fields?: Record<string, string>;
    fileFieldPrefix?: string;
    fileField?: string;
  };
  timeoutMs?: number;
  as?: 'text' | 'media' | 'file' | 'library' | 'stream';
  path?: string;
  saveTo?: { token: string; filename?: string };
  label?: string;
  authAccount?: string;
  callId?: string;
  mcpAppsManual?: boolean;
}

export type GhostPipeFetchResult =
  | { ok: true; status: number; headers: Record<string, string>; connectionId: string }
  | {
      ok: true;
      status: number;
      headers: Record<string, string>;
      body: string;
      truncated?: boolean;
    }
  | {
      ok: true;
      status: number;
      headers: Record<string, string>;
      media: { url: string; hash: string; ext: string; bytes: number };
    }
  | {
      ok: true;
      status: number;
      headers: Record<string, string>;
      file: { file_name: string; bytes: number; mime_type: string };
    }
  | { ok: true; status: number; headers: Record<string, string>;
      library: { path: string; bytes: number; sha256: string; ref: string } }
  | {
      ok: false;
      message: string;
      errorCode?: string;
      limitBytes?: number;
    };

export interface GhostNetworkEvent {
  sequence: number;
  type: 'text' | 'binary' | 'end' | 'error';
  data?: string;
  errorCode?: string;
  code?: number;
}

export type GhostPipeNetworkRequest =
  | { type: 'network-request'; op: 'open'; url: string; headers?: Record<string, string>; protocols?: string[] }
  | { type: 'network-request'; op: 'read'; connectionId: string; cursor?: number; waitMs?: number }
  | { type: 'network-request'; op: 'send'; connectionId: string; data: string; binary?: boolean }
  | { type: 'network-request'; op: 'close'; connectionId: string };

export type GhostPipeNetworkResult =
  | { ok: true; connectionId: string }
  | { ok: true; events: GhostNetworkEvent[]; nextCursor: number; closed: boolean; resetRequired: boolean }
  | { ok: true }
  | { ok: false; errorCode: string; message: string };

export type GhostToolCallErrorCode =
  | 'GHOST_NOT_FOUND'
  | 'GHOST_NAMESPACE_MISMATCH'
  | 'GHOST_ASLEEP'
  | 'GHOST_DISABLED_IN_WORKDIR'
  | 'TOOL_NOT_FOUND'
  | 'GHOST_CRASHED'
  | 'TIMEOUT'
  | 'ATTACHMENT_INVALID'
  | 'DIR_INVALID'
  | 'PLUGIN_TOOL_ERROR'
  | 'INTERNAL';

const GHOST_HOST_ERROR_CODES: ReadonlySet<string> = new Set([
  'GHOST_NOT_FOUND',
  'GHOST_NAMESPACE_MISMATCH',
  'GHOST_ASLEEP',
  'GHOST_DISABLED_IN_WORKDIR',
  'TOOL_NOT_FOUND',
  'GHOST_CRASHED',
  'TIMEOUT',
  'ATTACHMENT_INVALID',
  'DIR_INVALID',
  'INTERNAL',
]);

export function isGhostPluginErrorCode(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Z][A-Z0-9_]{0,63}$/.test(value) &&
    !GHOST_HOST_ERROR_CODES.has(value)
  );
}

export interface GhostModelImage {
  data: string;
  mimeType: string;
}

export type GhostToolCallResult =
  | { ok: true; result: unknown; images?: GhostModelImage[] }
  | { ok: false; errorCode: GhostToolCallErrorCode | (string & {}); message: string };

export const GHOST_CALL_TOOL_NAMES: readonly string[] = [
  'mcp__cindy__ghost_call',
  'mcp__cindy_ghosts__ghost_call',
  'mcp:cindy:ghost_call',
  'mcp:cindy_ghosts:ghost_call',
];

export function isGhostCallToolName(name: string | undefined | null): boolean {
  return typeof name === 'string' && GHOST_CALL_TOOL_NAMES.includes(name);
}

export const STARTUP_GHOST_TOOL_PREFIX = 'ghost_start_';

export function isGhostStartupToolCallName(name: string): boolean {
  return name.startsWith(`mcp__cindy__${STARTUP_GHOST_TOOL_PREFIX}`) ||
    name.startsWith(`mcp:cindy:${STARTUP_GHOST_TOOL_PREFIX}`);
}

export type GhostPipeRoutineRequest =
  | { type: 'routine-request'; action: 'status'; status: 'listening' | 'disconnected' | 'error' }
  | { type: 'routine-request'; action: 'publish'; event: import('@cindy/maker-scheduler').RoutineEvent }
  | { type: 'routine-request'; action: 'subscriptions' };

export function hasGhostUiPermission(ghost: InstalledGhost): boolean {
  return ghost.enabled && ghost.approval.state === 'approved' && ghost.uiCapabilityApproved === true
    && pluginHasToolUi(ghost.manifest);
}

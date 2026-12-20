import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const AGENT_KIND: HostIpcSchema = { type: 'string', enum: ['claude-code', 'codex', 'pi', 'acp'] };
const SCHEDULE_STATUS: HostIpcSchema = { type: 'string', enum: ['active', 'paused', 'expired'] };
const RUN_STATUS: HostIpcSchema = { type: 'string', enum: ['running', 'success', 'failed', 'aborted', 'interrupted', 'skipped'] };
const RUN_PHASE: HostIpcSchema = {
  type: 'string',
  enum: ['loading', 'claiming', 'persisting', 'running', 'queued', 'cancelling', 'finalizing'],
};
const EXECUTION_MODE: HostIpcSchema = { type: 'string', enum: ['agent', 'script'] };
const LIFECYCLE: HostIpcSchema = { type: 'string', enum: ['oneshot', 'resident'], optional: true };
const WORKSPACE_KIND: HostIpcSchema = { type: 'string', enum: ['project', 'dialogue'] };
const SOURCE: HostIpcSchema = { type: 'string', enum: ['user', 'project', 'bot'] };
const COST_ATTRIBUTION: HostIpcSchema = {
  type: 'string',
  enum: ['exact', 'direct', 'mixed', 'zero', 'unavailable', 'legacy'],
};

const ID: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 256 };
const OPTIONAL_STRING: HostIpcSchema = { type: 'string', optional: true };
const OPTIONAL_NULLABLE_STRING: HostIpcSchema = { type: 'string', optional: true, nullable: true };
const NOTIFY: HostIpcSchema = {
  type: 'object',
  properties: {
    desktop: { type: 'boolean' },
    feishu: { type: 'boolean' },
    wecomGroup: { type: 'boolean', optional: true },
  },
};
const OPAQUE_OBJECT: HostIpcSchema = { type: 'json' };
const OPTIONAL_OPAQUE: HostIpcSchema = { type: 'json', optional: true, nullable: true };
const RESIDENT_EXECUTOR: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    state: {
      type: 'string',
      enum: ['starting', 'running', 'restarting', 'unresponsive', 'circuit_open', 'ended', 'stopping', 'stopped', 'unknown'],
    },
    startedAt: { type: 'number', optional: true },
    restartCount: { type: 'number', optional: true },
  },
};
const RESIDENT_STATUS: HostIpcSchema = {
  type: 'object', properties: {
    state: { type: 'string', enum: ['starting', 'running', 'restarting', 'unresponsive', 'circuit_open', 'ended', 'stopping', 'stopped', 'unknown'] },
    startedAt: { type: 'number', nullable: true }, restartCount: { type: 'number' },
    memoryMb: { type: 'number', nullable: true }, lastError: { type: 'string', nullable: true }, pid: { type: 'number', nullable: true },
  },
};
const FAST_MODE: HostIpcSchema = {
  type: 'oneOf',
  optional: true,
  nullable: true,
  variants: [
    { type: 'boolean' },
    { type: 'string', enum: ['ultrafast'] },
  ],
};

export const SCHEDULE = {
  type: 'object',
  properties: {
    id: ID,
    name: { type: 'string' },
    prompt: { type: 'string' },
    kind: { type: 'string', enum: ['cron'] },
    cronExpr: { type: 'string' },
    timezone: { type: 'string' },
    recurring: { type: 'boolean' },
    manual: { type: 'boolean' },
    agentKind: AGENT_KIND,
    workspaceKind: WORKSPACE_KIND,
    useWorktree: { type: 'boolean' },
    notify: NOTIFY,
    status: SCHEDULE_STATUS,
    createdAt: { type: 'number' },
    updatedAt: { type: 'number' },
    jobType: { type: 'string', enum: ['prompt', 'issue-triage'], optional: true },
    jobConfig: OPTIONAL_STRING,
    source: { ...SOURCE, optional: true },
    projectConfigId: OPTIONAL_STRING,
    intervalMs: { type: 'number', optional: true },
    modelAgentKind: { ...AGENT_KIND, optional: true },
    agentDeviceId: OPTIONAL_STRING,
    modelAgentDeviceId: OPTIONAL_STRING,
    model: OPTIONAL_STRING,
    providerId: OPTIONAL_STRING,
    effort: OPTIONAL_STRING,
    modelGroup: OPTIONAL_STRING,
    fastMode: FAST_MODE,
    workingDir: OPTIONAL_STRING,
    inheritedProjectDir: OPTIONAL_STRING,
    targetSessionId: OPTIONAL_STRING,
    persistentSession: { type: 'boolean', optional: true },
    silentWhenIdle: { type: 'boolean', optional: true },
    executionMode: { ...EXECUTION_MODE, optional: true },
    lifecycle: LIFECYCLE,
    residentConfig: OPTIONAL_OPAQUE,
    scriptConfig: OPTIONAL_OPAQUE,
    prTrigger: OPTIONAL_OPAQUE,
    preRunHook: OPTIONAL_OPAQUE,
    webhookTrigger: OPTIONAL_OPAQUE,
    preRunPlugin: OPTIONAL_OPAQUE,
    primaryHostKey: OPTIONAL_STRING,
    lastFiredAt: { type: 'number', optional: true },
    lastFinishedAt: { type: 'number', optional: true },
    nextFireAt: { type: 'number', optional: true },
    expireAt: { type: 'number', optional: true, nullable: true },
    residentExecutor: RESIDENT_EXECUTOR,
    scheduleRevision: { type: 'number', optional: true },
  },
} as const satisfies HostIpcSchema;

const SCHEDULE_GROUP = { ...SCHEDULE, properties: { ...SCHEDULE.properties, groupDelivery: OPTIONAL_OPAQUE } } as const;

const RUN = {
  type: 'object',
  properties: {
    id: ID,
    scheduleId: ID,
    firedAt: { type: 'number' },
    status: RUN_STATUS,
    sessionId: OPTIONAL_STRING,
    finishedAt: { type: 'number', optional: true },
    errorMsg: OPTIONAL_STRING,
    failureRecovered: { type: 'boolean', optional: true },
    costUsd: { type: 'number', optional: true },
    estimatedValueUsd: { type: 'number', optional: true },
    totalTokens: { type: 'number', optional: true },
    costAttribution: { ...COST_ATTRIBUTION, optional: true },
    resultText: OPTIONAL_STRING,
    completionNotificationRequested: { type: 'boolean', optional: true },
    mrObservation: OPTIONAL_OPAQUE,
    costMoney: OPTIONAL_OPAQUE,
    estimatedValueMoney: OPTIONAL_OPAQUE,
    estimatedValueAmounts: { type: 'array', items: OPAQUE_OBJECT, optional: true },
    preRunHookResult: OPTIONAL_OPAQUE,
    triggerSource: { type: 'string', enum: ['webhook', 'pr-status', 'pr-check'], optional: true },
    readAt: { type: 'number', optional: true },
    heartbeatAt: { type: 'number', optional: true },
    feishuNeedsConfirmation: { type: 'boolean', optional: true },
  },
} as const satisfies HostIpcSchema;

const RUN_GROUP = {
  ...RUN,
  properties: { ...RUN.properties, groupNeedsConfirmation: { type: 'boolean', optional: true } },
} as const satisfies HostIpcSchema;

const SIDEBAR_RUN = {
  type: 'object',
  properties: {
    runId: ID,
    scheduleId: ID,
    scheduleName: { type: 'string' },
    scheduleStatus: SCHEDULE_STATUS,
    status: RUN_STATUS,
    scheduleSource: { ...SOURCE, optional: true },
    nextFireAt: { type: 'number', optional: true },
    workingDir: OPTIONAL_STRING,
    projectConfigId: OPTIONAL_STRING,
    sessionId: OPTIONAL_STRING,
    costAttribution: { ...COST_ATTRIBUTION, optional: true },
    readAt: { type: 'number', optional: true },
    firedAt: { type: 'number', optional: true },
    finishedAt: { type: 'number', optional: true },
    canSwitchPluginEngine: { type: 'boolean', literal: true, optional: true },
    failureKind: { type: 'string', enum: ['precheck', 'rate-limit', 'execution'], optional: true },
    preRunBlocked: { type: 'boolean', literal: true, optional: true },
    preRunTransientQuiet: { type: 'boolean', literal: true, optional: true },
    errorMsg: OPTIONAL_STRING,
    failureRecovered: { type: 'boolean', optional: true },
    missingPlugin: OPTIONAL_OPAQUE,
    prCheckDiagnosis: OPTIONAL_OPAQUE,
  },
} as const satisfies HostIpcSchema;

const SIDEBAR_RUN_V2 = {
  ...SIDEBAR_RUN,
  properties: { ...SIDEBAR_RUN.properties, precheckContext: OPTIONAL_OPAQUE },
} as const satisfies HostIpcSchema;

const POLICY: HostIpcSchema = {
  type: 'object',
  properties: {
    runId: ID,
    sessionId: OPTIONAL_STRING,
    silenced: { type: 'boolean' },
  },
};

function sidebarIndexResult(items: HostIpcSchema): HostIpcSchema {
  return {
    type: 'object',
    properties: {
      runs: { type: 'array', items },
      inflightRunIds: { type: 'array', items: { type: 'string' } },
      inflightPolicies: { type: 'array', items: POLICY },
    },
  };
}

const INFLIGHT_RUN: HostIpcSchema = {
  type: 'object',
  properties: {
    scheduleId: ID,
    runId: ID,
    source: { type: 'string', enum: ['automatic', 'run-now'] },
    startedAt: { type: 'number' },
    phase: RUN_PHASE,
    lastProgressAt: { type: 'number' },
    scheduleName: OPTIONAL_STRING,
    executionMode: { ...EXECUTION_MODE, optional: true },
    slotWaitMs: { type: 'number', optional: true },
  },
};

const WAITING_SCHEDULE: HostIpcSchema = {
  type: 'object',
  properties: {
    scheduleId: ID,
    scheduleName: { type: 'string' },
    waitingSince: { type: 'number' },
  },
};

const DEFERRED_SCHEDULE: HostIpcSchema = {
  type: 'object',
  properties: {
    scheduleId: ID,
    scheduleName: { type: 'string' },
    count: { type: 'number' },
    firstAt: { type: 'number' },
    targetSessionId: OPTIONAL_STRING,
    lastReason: OPTIONAL_STRING,
  },
};

const RUNTIME_SNAPSHOT: HostIpcSchema = {
  type: 'object',
  properties: {
    schedulerInstanceId: { type: 'string' },
    inFlight: { type: 'number' },
    slotsInUse: { type: 'number' },
    maxConcurrentRuns: { type: 'number' },
    inFlightRuns: { type: 'array', items: INFLIGHT_RUN },
    waitingSchedules: { type: 'array', items: WAITING_SCHEDULE },
    processId: { type: 'number', optional: true },
    deferredSchedules: { type: 'array', items: DEFERRED_SCHEDULE, optional: true },
  },
};

const RUN_NOW_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    runId: ID,
    deferred: { type: 'boolean', optional: true },
    silenced: { type: 'boolean', optional: true },
  },
};

const CREATE_PROPERTIES = {
  name: { type: 'string', nonBlank: true, maxLength: 512 },
  prompt: { type: 'string', maxLength: 200_000, optional: true },
  jobType: { type: 'string', enum: ['prompt', 'issue-triage'], optional: true },
  jobConfig: { type: 'string', optional: true },
  kind: { type: 'string', enum: ['cron'] },
  cronExpr: { type: 'string', nonBlank: true, maxLength: 256 },
  timezone: { type: 'string', nonBlank: true, maxLength: 128 },
  recurring: { type: 'boolean' },
  manual: { type: 'boolean', optional: true },
  intervalMs: { type: 'number', optional: true, nullable: true },
  agentKind: AGENT_KIND,
  modelAgentKind: { ...AGENT_KIND, optional: true, nullable: true },
  modelAgentDeviceId: OPTIONAL_NULLABLE_STRING,
  model: OPTIONAL_NULLABLE_STRING,
  providerId: OPTIONAL_NULLABLE_STRING,
  agentDeviceId: OPTIONAL_NULLABLE_STRING,
  effort: OPTIONAL_NULLABLE_STRING,
  modelGroup: OPTIONAL_NULLABLE_STRING,
  fastMode: FAST_MODE,
  workspaceKind: { ...WORKSPACE_KIND, optional: true },
  workingDir: OPTIONAL_NULLABLE_STRING,
  inheritedProjectDir: OPTIONAL_NULLABLE_STRING,
  useWorktree: { type: 'boolean' },
  targetSessionId: OPTIONAL_NULLABLE_STRING,
  persistentSession: { type: 'boolean', optional: true },
  silentWhenIdle: { type: 'boolean', optional: true },
  executionMode: { ...EXECUTION_MODE, optional: true },
  lifecycle: LIFECYCLE,
  residentConfig: OPTIONAL_OPAQUE,
  scriptConfig: OPTIONAL_OPAQUE,
  prTrigger: OPTIONAL_OPAQUE,
  preRunHook: OPTIONAL_OPAQUE,
  webhookTrigger: OPTIONAL_OPAQUE,
  primaryHostKey: OPTIONAL_STRING,
  preRunPlugin: OPTIONAL_OPAQUE,
  notify: NOTIFY,
  expireAt: { type: 'number', optional: true, nullable: true },
} as const satisfies Readonly<Record<string, HostIpcSchema>>;

const CREATE_INPUT = { type: 'object', properties: CREATE_PROPERTIES } as const satisfies HostIpcSchema;

export const MAKER_SCHEDULE_PATCH_CLEAR_KEYS: readonly string[] = Object.freeze(
  Object.entries(CREATE_PROPERTIES)
    .filter(([key, schema]) => key !== 'prTrigger' && (schema as HostIpcSchema).nullable)
    .map(([key]) => key),
);

const PATCH_CLEAR_KEY_SET: ReadonlySet<string> = new Set(MAKER_SCHEDULE_PATCH_CLEAR_KEYS);

const PATCH_INPUT = {
  type: 'object',
  properties: Object.fromEntries(
    Object.entries(CREATE_PROPERTIES).map(([key, schema]) => {
      const property: HostIpcSchema = schema;
      return [key, {
        ...property,
        optional: true,
        ...(PATCH_CLEAR_KEY_SET.has(key) ? { encodeUndefinedAsNull: true as const } : {}),
      }];
    }),
  ),
} as const satisfies HostIpcSchema;

const EXPECTED: HostIpcSchema = { type: 'json', optional: true };

const FILTER: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: { status: { ...SCHEDULE_STATUS, optional: true, nullable: true } },
};

const RUN_NOW_OPTIONS: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: { expectedSchedule: { type: 'json', optional: true } },
};

const RUN_NOW_V2_OPTIONS: HostIpcSchema = {
  type: 'object',
  optional: true,
  nullable: true,
  properties: { expectedSchedule: { type: 'json', optional: true }, note: { type: 'string', optional: true, maxLength: 2000 } },
};

const TEMPLATE: HostIpcSchema = {
  type: 'object',
  properties: {
    id: ID,
    name: { type: 'string' },
    description: { type: 'string' },
    category: { type: 'string' },
    icon: OPTIONAL_STRING,
    source: { type: 'string', enum: ['builtin', 'user', 'project'] },
    prompt: OPTIONAL_STRING,
    cronExpr: OPTIONAL_STRING,
    timezone: OPTIONAL_STRING,
    recurring: { type: 'boolean', optional: true },
    agentKind: { ...AGENT_KIND, optional: true },
    model: OPTIONAL_STRING,
    providerId: OPTIONAL_STRING,
    effort: OPTIONAL_STRING,
    fastMode: { ...FAST_MODE, nullable: false },
    useWorktree: { type: 'boolean', optional: true },
    persistentSession: { type: 'boolean', optional: true },
    silentWhenIdle: { type: 'boolean', optional: true },
    notify: { ...NOTIFY, optional: true },
    parameters: {
      type: 'array',
      optional: true,
      items: { type: 'object', properties: {
        key: ID,
        label: { type: 'string' },
        type: { type: 'string', enum: ['string', 'number', 'boolean', 'select'] },
        required: { type: 'boolean' },
        default: OPTIONAL_STRING,
        options: { type: 'array', items: { type: 'string' }, optional: true },
        placeholder: OPTIONAL_STRING,
      } },
    },
    capabilities: { type: 'array', items: { type: 'string', enum: ['worktree', 'pr', 'web', 'params'] }, optional: true },
    createdAt: { type: 'number', optional: true },
    updatedAt: { type: 'number', optional: true },
  },
};

export const MAKER_SCHEDULE_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:schedule:create',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [CREATE_INPUT],
    result: SCHEDULE,
  },
  {
    channel: 'maker:schedule:create:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ ...CREATE_INPUT, properties: { ...CREATE_PROPERTIES, groupDelivery: OPTIONAL_OPAQUE } }],
    result: SCHEDULE_GROUP,
  },
  {
    channel: 'maker:schedule:delete',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID],
    result: { type: 'void' },
  },
  {
    channel: 'maker:schedule:delete-run',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID],
    result: { type: 'void' },
  },
  {
    channel: 'maker:schedule:feishu-delivery',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    params: [ID],
    result: { type: 'object', nullable: true, properties: {
      state: { type: 'string', enum: ['authorized', 'unavailable'] },
    } },
  },
  {
    channel: 'maker:schedule:get',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [ID],
    result: { ...SCHEDULE, nullable: true },
  },
  {
    channel: 'maker:schedule:get-inflight-count',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [ID],
    result: { type: 'number' },
  },
  {
    channel: 'maker:schedule:get-runtime-state',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: RUNTIME_SNAPSHOT,
  },
  {
    channel: 'maker:schedule:get-unread-count',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'number' },
  },
  {
    channel: 'maker:schedule:get:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [ID],
    result: { ...SCHEDULE_GROUP, nullable: true },
  },
  {
    channel: 'maker:schedule:group-delivery',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID, OPTIONAL_STRING],
    result: {
      type: 'object',
      nullable: true,
      properties: {
        state: { type: 'string', enum: ['confirm', 'authorized', 'unavailable'] },
        name: OPTIONAL_STRING,
        senderName: OPTIONAL_STRING,
        sender: { type: 'string', enum: ['assistant', 'bot'], optional: true },
        reason: OPTIONAL_STRING,
        token: OPTIONAL_STRING,
      },
    },
  },
  {
    channel: 'maker:schedule:group-delivery-targets',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'array', items: {
      type: 'object',
      properties: {
        id: ID,
        name: { type: 'string' },
        assistantEnabled: { type: 'boolean' },
        eligibleBuddies: { type: 'array', items: {
          type: 'object',
          properties: { botId: ID, name: { type: 'string' } },
        } },
      },
    } },
  },
  {
    channel: 'maker:schedule:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [FILTER],
    result: { type: 'array', items: SCHEDULE },
  },
  {
    channel: 'maker:schedule:list-cost-summaries',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    params: [],
    result: { type: 'array', maxItems: 0, items: { type: 'json' } },
  },
  {
    channel: 'maker:schedule:list-runs',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [ID, { type: 'number', optional: true, nullable: true }],
    result: { type: 'array', items: RUN },
  },
  {
    channel: 'maker:schedule:list-runs:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [ID, { type: 'number', optional: true, nullable: true }],
    result: { type: 'array', items: RUN_GROUP },
  },
  {
    channel: 'maker:schedule:list-sidebar-index-runs',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: sidebarIndexResult(SIDEBAR_RUN),
  },
  {
    channel: 'maker:schedule:list-sidebar-index-runs:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: sidebarIndexResult(SIDEBAR_RUN_V2),
  },
  {
    channel: 'maker:schedule:list-templates',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    params: [],
    result: { type: 'array', items: TEMPLATE },
  },
  {
    channel: 'maker:schedule:list:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [FILTER],
    result: { type: 'array', items: SCHEDULE_GROUP },
  },
  {
    channel: 'maker:schedule:mark-all-runs-read',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: { type: 'number' },
  },
  {
    channel: 'maker:schedule:mark-run-read',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID],
    result: { type: 'void' },
  },
  {
    channel: 'maker:schedule:mark-schedule-runs-read',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID],
    result: { type: 'number' },
  },
  {
    channel: 'maker:schedule:pause',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID],
    result: SCHEDULE,
  },
  {
    channel: 'maker:schedule:resident-log', contractVersion: 1, audience: ['local'],
    access: 'read', sender: 'trusted-app-renderer', params: [ID],
    result: { type: 'object', properties: {
      lines: { type: 'array', items: { type: 'string' } },
      restartMarkers: { type: 'array', items: { type: 'object', properties: {
        afterLine: { type: 'number' }, count: { type: 'number' },
      } } },
    } },
  },
  {
    channel: 'maker:schedule:resident-restart', contractVersion: 1, audience: ['local'],
    access: 'write', sender: 'trusted-app-renderer', params: [ID], result: RESIDENT_STATUS,
    timeoutMs: 270_000, awaitsAcceptedWork: true,
  },
  {
    channel: 'maker:schedule:resident-status', contractVersion: 1, audience: ['local'],
    access: 'read', sender: 'trusted-app-renderer', params: [ID], result: RESIDENT_STATUS,
  },
  {
    channel: 'maker:schedule:resume',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID, EXPECTED],
    result: SCHEDULE,
  },
  {
    channel: 'maker:schedule:run-now',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID, RUN_NOW_OPTIONS],
    result: RUN_NOW_RESULT,
    timeoutMs: 270_000,
    awaitsAcceptedWork: true,
  },
  {
    channel: 'maker:schedule:run-now:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID, RUN_NOW_V2_OPTIONS],
    result: RUN_NOW_RESULT,
    timeoutMs: 270_000,
    awaitsAcceptedWork: true,
  },
  {
    channel: 'maker:schedule:script-capability-status',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    nativeOnly: true,
    params: [],
    result: { type: 'object', properties: {
      statuses: { type: 'array', items: { type: 'object', properties: {
        capability: { type: 'string' },
        state: { type: 'string', enum: ['ok', 'ghost-missing', 'ghost-asleep'] },
        ghostName: OPTIONAL_STRING,
      } } },
    } },
  },
  {
    channel: 'maker:schedule:update',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID, PATCH_INPUT, EXPECTED],
    result: SCHEDULE,
  },
  {
    channel: 'maker:schedule:update:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [ID, { ...PATCH_INPUT, properties: { ...PATCH_INPUT.properties, groupDelivery: OPTIONAL_OPAQUE } }, EXPECTED],
    result: SCHEDULE_GROUP,
  },
];

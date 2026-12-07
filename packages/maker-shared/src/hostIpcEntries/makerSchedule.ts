/**
 * Registry entries for maker:schedule:* — the scheduler core a Host serves to a
 * local trusted desktop window in client mode.
 *
 * Only the channels whose handlers are pure Node (the shared
 * createScheduleOperations map over the Host scheduler) are registered here.
 * Webhook management, hook generation/testing, script capability probing and
 * template creation stay in Batch 5A-2: they need Desktop-only wiring.
 *
 * Results deliberately describe the top-level wire shape. Nested configuration
 * objects (scriptConfig, preRunHook, webhookTrigger, ...) are validated by the
 * scheduler when written and are passed through unchanged; declaring them here
 * would pin a shape the UI does not read field by field.
 */

import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const AGENT_KIND: HostIpcSchema = { type: 'string', enum: ['claude-code', 'codex', 'pi', 'acp'] };
const SCHEDULE_STATUS: HostIpcSchema = { type: 'string', enum: ['active', 'paused', 'expired'] };
const RUN_STATUS: HostIpcSchema = { type: 'string', enum: ['running', 'success', 'failed', 'aborted', 'interrupted', 'skipped'] };
const RUN_PHASE: HostIpcSchema = {
  type: 'string',
  enum: ['loading', 'claiming', 'persisting', 'running', 'queued', 'cancelling', 'finalizing'],
};
const EXECUTION_MODE: HostIpcSchema = { type: 'string', enum: ['agent', 'script'] };
const WORKSPACE_KIND: HostIpcSchema = { type: 'string', enum: ['project', 'dialogue'] };
const SOURCE: HostIpcSchema = { type: 'string', enum: ['user', 'project', 'bot'] };
const COST_ATTRIBUTION: HostIpcSchema = {
  type: 'string',
  enum: ['exact', 'direct', 'mixed', 'zero', 'unavailable', 'legacy'],
};

const ID: HostIpcSchema = { type: 'string', nonBlank: true, maxLength: 256 };
const OPTIONAL_STRING: HostIpcSchema = { type: 'string', optional: true };
/** A field whose explicit null clears it (the scheduler's patch contract). */
const OPTIONAL_NULLABLE_STRING: HostIpcSchema = { type: 'string', optional: true, nullable: true };
const NOTIFY: HostIpcSchema = {
  type: 'object',
  properties: {
    desktop: { type: 'boolean' },
    feishu: { type: 'boolean' },
    wecomGroup: { type: 'boolean', optional: true },
  },
};
/** Opaque scheduler-owned JSON; the scheduler validates it on write. */
const OPAQUE_OBJECT: HostIpcSchema = { type: 'json' };
const OPTIONAL_OPAQUE: HostIpcSchema = { type: 'json', optional: true, nullable: true };
/**
 * 持续运行执行体的读数。只有带监督器的桌面端会填；不跑执行体的 Host 省略该字段，
 * 控制端据此显示「此电脑版本不支持查看」，而不是把缺字段当成运行中。
 */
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
const FAST_MODE: HostIpcSchema = {
  type: 'oneOf',
  optional: true,
  nullable: true,
  variants: [
    { type: 'boolean' },
    { type: 'string', enum: ['ultrafast'] },
  ],
};

const SCHEDULE = {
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
    scheduleRevision: { type: 'number', optional: true },
    // 运行方式与阈值的 wire 形状。lifecycle 缺省即 'oneshot'（老客户端忽略不认的
    // 字段，行为不变）；residentConfig 是可选阈值补丁，引擎写入时已做范围校验。
    lifecycle: { type: 'string', enum: ['oneshot', 'resident'], optional: true },
    residentConfig: OPTIONAL_OPAQUE,
    residentExecutor: RESIDENT_EXECUTOR,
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
    // Added by the Host's Feishu delivery ledger; older clients ignore them.
    feishuNeedsConfirmation: { type: 'boolean', optional: true },
  },
} as const satisfies HostIpcSchema;

const RUN_GROUP = {
  ...RUN,
  properties: { ...RUN.properties, groupNeedsConfirmation: { type: 'boolean', optional: true } },
} as const satisfies HostIpcSchema;

const SIDEBAR_RUN: HostIpcSchema = {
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
};

const POLICY: HostIpcSchema = {
  type: 'object',
  properties: {
    runId: ID,
    sessionId: OPTIONAL_STRING,
    silenced: { type: 'boolean' },
  },
};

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
  scriptConfig: OPTIONAL_OPAQUE,
  prTrigger: OPTIONAL_OPAQUE,
  preRunHook: OPTIONAL_OPAQUE,
  webhookTrigger: OPTIONAL_OPAQUE,
  primaryHostKey: OPTIONAL_STRING,
  preRunPlugin: OPTIONAL_OPAQUE,
  notify: NOTIFY,
  expireAt: { type: 'number', optional: true, nullable: true },
  // 持续运行：创建/修改时都允许带上运行方式与阈值补丁；缺省即 'oneshot'。
  lifecycle: { type: 'string', enum: ['oneshot', 'resident'], optional: true },
  residentConfig: OPTIONAL_OPAQUE,
} as const satisfies Readonly<Record<string, HostIpcSchema>>;

const CREATE_INPUT = { type: 'object', properties: CREATE_PROPERTIES } as const satisfies HostIpcSchema;

/**
 * Patch keys whose own undefined means "clear the stored value". The desktop
 * proxy encodes exactly these as null on the wire, and the Host update binding
 * restores them to own undefined before the shared operation runs, so a
 * client-mode edit is identical to the desktop in-process IPC call.
 *
 * prTrigger stays out on purpose. Its three states differ: omitting the key
 * keeps the stored rule, undefined clears the column so a saved shell command
 * can match again, and null stores an explicit "disabled" rule that must not
 * fall back to shell matching. Encoding undefined as null would re-enable a
 * rule the user had turned off.
 */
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

/**
 * Sorted by channel name (registry test). Written as literal objects so the
 * channel-coverage scanner in scripts/host-channel-coverage.mjs can see them.
 */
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
    result: {
      type: 'object',
      properties: {
        runs: { type: 'array', items: SIDEBAR_RUN },
        inflightRunIds: { type: 'array', items: { type: 'string' } },
        inflightPolicies: { type: 'array', items: POLICY },
      },
    },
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
    // Desktop IPC waits for the run's terminal state. The bound stays below the
    // transport's five-minute response-header limit; a run that outlives it is
    // reported as an unknown result, never as a failure, and is not replayed.
    timeoutMs: 270_000,
    awaitsAcceptedWork: true,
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

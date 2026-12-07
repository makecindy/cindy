export type RemoteScheduleStatus = 'active' | 'paused' | 'expired';
export type RemoteScheduleAgentKind = 'claude-code' | 'codex' | 'pi' | 'acp';
export type RemoteScheduleWorkspaceKind = 'project' | 'dialogue';
export type RemoteScheduleRunStatus = 'running' | 'success' | 'failed' | 'aborted' | 'interrupted' | 'skipped';
export type RemoteScheduleExecutionMode = 'agent' | 'script';

export type RemoteTimestamp = number | string | null | undefined;

export interface RemoteScheduleNotifyConfig {
  desktop?: boolean;
  feishu?: boolean;
  wecomGroup?: boolean;
}

export interface ScheduleGroupDeliveryTarget {
  id: string;
  name: string;
  assistantEnabled: boolean;
  eligibleBuddies: Array<{ botId: string; name: string }>;
}

export interface RemoteScheduleGroupDelivery {
  groupId: string;
  threadRootId?: string;
  sender: 'assistant' | 'bot';
  botId?: string;
  groupName?: string;
}

export interface RemoteScheduleWriteInput {
  name: string;
  prompt: string;
  kind: 'cron';
  cronExpr: string;
  timezone: string;
  recurring: boolean;
  manual?: boolean;
  /**
   * Interval 语义间隔(毫秒)。这个类型跨 device-link 的 JSON 边界传输,而
   * JSON.stringify 会丢掉值为 undefined 的 key——所以「清空间隔、退回 cron
   * 壁钟语义」必须用可序列化的 null 表达(desktop 接收端归一化成引擎的
   * 「带 key 的 undefined」)。省略 key 的含义随用途而不同:本类型同时服务
   * create() 与 update() 的 patch(见 mobileMakerTransport 的 schedule 面),
   * create 里省略 = 不设间隔(纯 cron 语义),update 里省略 = 不修改现有值。
   */
  intervalMs?: number | null;
  /** Absolute Unix milliseconds; null clears, omission preserves on update. */
  expireAt?: number | null;
  agentKind: RemoteScheduleAgentKind;
  modelAgentKind?: RemoteScheduleAgentKind;
  /** Absent = inherit bound task; empty string = automation host. */
  modelAgentDeviceId?: string;
  model?: string;
  providerId?: string;
  /**
   * Agent 运行位置(相对任务所在电脑的另一台电脑);null = 任务所在电脑。省略时若本次
   * 改了模型或来源,host 把运行位置归回任务所在电脑(来源与位置成对),否则保留原值。
   */
  agentDeviceId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  /** Optional smart route id; null clears on update, omitted preserves / unused on older hosts. */
  modelGroup?: string | null;
  workspaceKind?: RemoteScheduleWorkspaceKind;
  workingDir?: string;
  useWorktree: boolean;
  targetSessionId?: string;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  preRunHook?: { command: string; timeoutMs?: number } | null;
  groupDelivery?: RemoteScheduleGroupDelivery | null;
  notify: RemoteScheduleNotifyConfig;
}

export interface RemoteTemplateParameter {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  required: boolean;
  default?: string;
  options?: string[];
  placeholder?: string;
}

export interface RemoteScheduleTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  icon?: string;
  source: 'builtin' | 'user' | 'project';
  prompt?: string;
  cronExpr?: string;
  timezone?: string;
  recurring?: boolean;
  agentKind?: RemoteScheduleAgentKind;
  model?: string;
  providerId?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  useWorktree?: boolean;
  persistentSession?: boolean;
  notify?: RemoteScheduleNotifyConfig;
  parameters?: RemoteTemplateParameter[];
  createdAt?: number;
  updatedAt?: number;
}

export interface RemoteScheduleCreateFromTemplateInput {
  templateId: string;
  paramValues?: Record<string, string>;
  overrides?: Partial<RemoteScheduleWriteInput>;
}

export interface RemoteSchedule {
  /** 运行方式；旧版本电脑省略，视为跑完即止。 */
  lifecycle?: 'oneshot' | 'resident';
  /**
   * 执行体的最新读数（仅持续运行）。旧版本电脑省略该字段，控制端应显示
   * 「不支持查看」而不是猜测运行中。
   */
  residentExecutor?: {
    state: import('./residentExecutor.js').ResidentExecutorState;
    startedAt?: number;
    restartCount?: number;
  };
  id: string;
  name: string;
  prompt?: string;
  // 仅运行脚本任务(桌面端高级功能,见 docs/dev-rules/remote-and-mobile-adaptation.md)在移动端只读:mobile 侧
  // 没有编辑 scriptConfig 的 UI,这里只需要知道"这是脚本任务"以豁免 prompt 必填
  // 校验——不在 RemoteScheduleWriteInput 里暴露,避免 mobile 误写这个字段。
  executionMode?: RemoteScheduleExecutionMode;
  source?: 'user' | 'project';
  projectConfigId?: string;
  kind?: 'cron';
  cronExpr?: string;
  timezone?: string;
  recurring?: boolean;
  manual?: boolean;
  /** 存在 = 开启了 Webhook 触发；旧版本电脑不返回。 */
  webhookTrigger?: { endpointId: string; events?: string[] };
  intervalMs?: number;
  agentKind?: RemoteScheduleAgentKind;
  modelAgentKind?: RemoteScheduleAgentKind;
  /** Absent = inherit bound task; empty string = automation host. */
  modelAgentDeviceId?: string;
  model?: string;
  providerId?: string;
  /** Agent 运行位置;省略 = 任务所在电脑。 */
  agentDeviceId?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  /** Optional smart route id; null clears on update, omitted preserves / unused on older hosts. */
  modelGroup?: string | null;
  workspaceKind?: RemoteScheduleWorkspaceKind;
  workingDir?: string;
  useWorktree?: boolean;
  targetSessionId?: string;
  persistentSession?: boolean;
  silentWhenIdle?: boolean;
  preRunHook?: { command: string; timeoutMs?: number } | null;
  groupDelivery?: RemoteScheduleGroupDelivery | null;
  notify?: RemoteScheduleNotifyConfig;
  status: RemoteScheduleStatus;
  createdAt?: RemoteTimestamp;
  updatedAt?: RemoteTimestamp;
  lastFiredAt?: RemoteTimestamp;
  lastFinishedAt?: RemoteTimestamp;
  nextFireAt?: RemoteTimestamp;
  expireAt?: RemoteTimestamp;
  /**
   * Opt-in tunnel list projection marker (`maker:schedule:list` with `{ summaryOnly: true }`).
   * When true, heavy fields (`prompt`, `preRunHook`, execution/model/notify config) were omitted
   * before tunnel serialization; callers must hydrate via `maker:schedule:get(id)` before editing
   * or showing full configuration. Older hosts omit this flag and return full schedules.
   */
  summaryOnly?: true;
}

export interface RemoteScheduleListOptions {
  sessionBindings?: boolean;
  summaryOnly?: boolean;
}

export interface RemoteScheduleRun {
  id: string;
  scheduleId: string;
  sessionId?: string;
  firedAt?: RemoteTimestamp;
  finishedAt?: RemoteTimestamp;
  status: RemoteScheduleRunStatus;
  errorMsg?: string;
  /** Optional lightweight host projection; history and read receipts stay unchanged. */
  failureKind?: 'precheck' | 'rate-limit' | 'execution';
  failureRecovered?: boolean;
  /** Lightweight host projection of preRunHookResult.missingPlugin. */
  missingPlugin?: unknown;
  prCheckDiagnosis?: unknown;
  /** Lightweight host projection of preRunHookResult.transientQuiet (24h quiet window). */
  preRunTransientQuiet?: true;
  preRunHookResult?: {
    decision?: string;
    checkSucceeded?: boolean;
    transientQuiet?: boolean;
    stderr?: string;
    prCheckDiagnosis?: unknown;
    missingPlugin?: unknown;
  };
  resultText?: string;
  costUsd?: number;
  estimatedValueUsd?: number;
  costMoney?: RemoteScheduleRunMoney;
  estimatedValueMoney?: RemoteScheduleRunMoney;
  estimatedValueAmounts?: RemoteScheduleRunMoney[];
  costAttribution?: 'exact' | 'direct' | 'mixed' | 'zero' | 'unavailable' | 'legacy';
  readAt?: RemoteTimestamp;
  groupNeedsConfirmation?: boolean;
}

export interface RemoteScheduleRunMoney {
  amount: number;
  currency: 'CNY' | 'USD';
  approximate: boolean;
  kind: 'actual-cost' | 'value-estimate';
  estimateReasons?: Array<
    'fixed-fx' | 'legacy-usd' | 'subscription-value' | 'reference-price' | 'inferred-currency'
  >;
}

export interface ScheduleListFilter {
  status?: RemoteScheduleStatus;
}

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
  intervalMs?: number | null;
  expireAt?: number | null;
  agentKind: RemoteScheduleAgentKind;
  modelAgentKind?: RemoteScheduleAgentKind;
  modelAgentDeviceId?: string;
  model?: string;
  providerId?: string;
  agentDeviceId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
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
  lifecycle?: 'oneshot' | 'resident';
  residentExecutor?: {
    state: import('./residentExecutor.js').ResidentExecutorState;
    startedAt?: number;
    restartCount?: number;
  };
  id: string;
  name: string;
  prompt?: string;
  executionMode?: RemoteScheduleExecutionMode;
  source?: 'user' | 'project';
  projectConfigId?: string;
  kind?: 'cron';
  cronExpr?: string;
  timezone?: string;
  recurring?: boolean;
  manual?: boolean;
  webhookTrigger?: { endpointId: string; events?: string[] };
  intervalMs?: number;
  agentKind?: RemoteScheduleAgentKind;
  modelAgentKind?: RemoteScheduleAgentKind;
  modelAgentDeviceId?: string;
  model?: string;
  providerId?: string;
  agentDeviceId?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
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
  failureKind?: 'precheck' | 'rate-limit' | 'execution';
  failureRecovered?: boolean;
  missingPlugin?: unknown;
  preRunBlocked?: true;
  precheckContext?: unknown;
  prCheckDiagnosis?: unknown;
  preRunTransientQuiet?: true;
  preRunHookResult?: {
    automationHost?: { hostOnly?: boolean };
    decision?: string;
    checkSucceeded?: boolean;
    transientQuiet?: boolean;
    stderr?: string;
    precheckContext?: unknown;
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

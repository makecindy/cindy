export function slackHookInstallUrl(wsUrl: string): string {
  return `${wsUrl.replace(/^ws(s?):\/\//, 'http$1://').replace(/\/+$/, '')}/slack/install`;
}

export const HOOK_CONTROL_INVOKE = {
  GET: 'maker:hook-control:get',
  SET_ENABLED: 'maker:hook-control:set-enabled',
  SET_LIFECYCLE_ANNOUNCEMENT: 'maker:hook-control:set-lifecycle-announcement',
  ADD_PROJECT: 'maker:hook-control:add-project',
  REMOVE_PROJECT: 'maker:hook-control:remove-project',
  SET_PROVIDER_DEFAULT_WORKSPACE: 'maker:hook-control:set-provider-default-workspace',
  SET_X_COMPANION: 'maker:hook-control:set-x-companion',
  SET_PROVIDER_COMPANION: 'maker:hook-control:set-provider-companion',
  BIND_REVOKE: 'maker:hook-control:bind-revoke',
  SHARED_PREFS_GET: 'maker:hook-control:shared-prefs-get',
  SHARED_PREFS_SET: 'maker:hook-control:shared-prefs-set',
  ADD_BINDING: 'maker:hook-control:add-binding',
  REBIND_TEAM: 'maker:hook-control:rebind-team',
  REVOKE_TEAM: 'maker:hook-control:revoke-team',
  SET_SLACK_COMMUNICATIONS: 'maker:hook-control:set-slack-communications',
  CANCEL_PENDING_BIND: 'maker:hook-control:cancel-pending-bind',
  SET_PROVIDER_ENABLED: 'maker:hook-control:set-provider-enabled',
  PROVIDER_BIND_START: 'maker:hook-control:provider-bind-start',
  PROVIDER_BIND_CANCEL: 'maker:hook-control:provider-bind-cancel',
  PROVIDER_BIND_CONFIRM: 'maker:hook-control:provider-bind-confirm',
  PROVIDER_BIND_REVOKE: 'maker:hook-control:provider-bind-revoke',
  PROVIDER_BIND_SELECT: 'maker:hook-control:provider-bind-select',
  PROVIDER_OPEN_ACTION: 'maker:hook-control:provider-open-action',
  FEISHU_GROUPS_LIST: 'maker:hook-control:feishu-groups-list',
  FEISHU_GROUP_SETTINGS_SET: 'maker:hook-control:feishu-group-settings-set',
  TELEGRAM_BEHAVIOR_GET: 'maker:hook-control:telegram-behavior-get',
  TELEGRAM_BEHAVIOR_SET: 'maker:hook-control:telegram-behavior-set',
  TELEGRAM_GROUPS_LIST: 'maker:hook-control:telegram-groups-list',
  TELEGRAM_GROUP_ACTIVATION_SET: 'maker:hook-control:telegram-group-activation-set',
  WORKSPACE_PROVIDER_SOURCE_GET: 'maker:hook-control:workspace-provider-source-get',
  WORKSPACE_PROVIDER_SOURCE_SET: 'maker:hook-control:workspace-provider-source-set',
} as const;

export const HOOK_CONTROL_EVENT = {
  STATUS_CHANGED: 'maker:hook-control:status-changed',
  SHARED_PREFS_CHANGED: 'maker:hook-control:shared-prefs-changed',
  TELEGRAM_BEHAVIOR_CHANGED: 'maker:hook-control:telegram-behavior-changed',
  WORKSPACE_PROVIDER_SOURCE_CHANGED: 'maker:hook-control:workspace-provider-source-changed',
} as const;

export const HOOK_AUTHORIZATION_OPEN_CHANNEL = 'maker:hook-control:open-authorization';
export const HOOK_AUTHORIZATION_OPEN_MAX_AGE_MS = 60_000;

export interface HookAuthorizationOpenRequest {
  provider: 'slack' | 'x';
  url: string;
  issuedAt: number;
}

export const HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES = 256;

export type HookProvider = 'slack' | 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap';

export type NeutralHookProvider = Exclude<HookProvider, 'slack'>;

export type ProviderBindingState =
  | 'none'
  | 'pending'
  | 'awaiting_confirmation'
  | 'confirmed'
  | 'denied'
  | 'expired'
  | 'failed'
  | 'revoked'
  | 'superseded';

export interface ProviderBindingView {
  workingDevice?: { name: string | null; isCurrent: boolean };
  provider: HookProvider;
  state: ProviderBindingState;
  attemptId: string | null;
  bindingId: string | null;
  principalId: string | null;
  principalName: string | null;
  tenantKey?: string | null;
  tenantName?: string | null;
  scopeId: string | null;
  scopeName: string | null;
  connectUrl: string | null;
  bindCode: string | null;
  expiresAt: number | null;
  reason: string | null;
  remediationUrl: string | null;
  actions: string[];
}

export interface FeishuAppView {
  appId: string;
  brand: 'feishu' | 'lark';
  appType: 'self_built' | 'store';
  botName: string | null;
  organization: string | null;
  tenantName?: string | null;
}

export interface ProviderHookView {
  feishuGroupSettingsAvailable?: boolean;
  feishuGroupSettings?: Record<string, import('./feishuGroupSettings').FeishuGroupSettings>;
  applications?: FeishuAppView[];
  companionBotId?: string | null;
  enabled: boolean;
  url: string;
  status: HookConnectionStatus;
  lastError: string | null;
  available: boolean;
  capabilityPending: boolean;
  behaviorAvailable?: boolean;
  binding: ProviderBindingView | null;
  bindings?: ProviderBindingView[];
  multiBindAvailable?: boolean;
  defaultWorkspace: string | null;
}

export type TelegramHookView = ProviderHookView;

export type ProviderOpenAction = 'connect' | 'provider' | 'add-to-group';

export type TelegramOpenAction = ProviderOpenAction;

export type HookBindingState =
  'none' | 'pending' | 'confirmed' | 'denied' | 'expired' | 'failed' | 'revoked';

export interface HookBindingView {
  state: HookBindingState;
  slackUserId: string | null;
  slackUserName: string | null;
  message: string | null;
  authorizeUrl: string | null;
  reason: string | null;
  installUrl: string | null;
  teamName: string | null;
}

export const HOOK_BIND_REASON_NOT_INSTALLED = 'not-installed';

export const HOOK_BIND_REASON_SUPERSEDED = 'superseded';

export const HOOK_BIND_REASON_APP_CHANGED = 'app_changed';

export const HOOK_BIND_REASON_WECOM_BOT_NOT_CONFIGURED = 'wecom_bot_not_configured';

export const HOOK_BIND_REASON_DINGTALK_BOT_NOT_CONFIGURED = 'dingtalk_bot_not_configured';

export const HOOK_BIND_REASON_TAPTAP_EXPIRED = 'taptap_bind_expired';

export const HOOK_BIND_REASON_TAPTAP_CODE_CONTESTED = 'taptap_bind_code_contested';

export const HOOK_BIND_REASON_ALREADY_BOUND = 'already-bound';

export interface HookTeamBindingView {
  teamId: string;
  teamName: string | null;
  slackUserId: string;
  slackUserName: string | null;
  displaced: boolean;
  communicationsEnabled?: boolean;
}

export interface HookPendingBindView {
  purpose?: 'communications';
  state: 'pending' | 'denied' | 'expired' | 'failed';
  message: string | null;
  authorizeUrl: string | null;
  reason: string | null;
  installUrl: string | null;
  teamId: string | null;
  intent: 'add' | 'rebind';
}

export type HookConnectionStatus = 'disabled' | 'connecting' | 'connected' | 'standby' | 'error';

export interface OfficialTelegramStatus {
  enabled: boolean;
  status: HookConnectionStatus;
  bindingState: ProviderBindingState;
  available: boolean;
}

export interface SlackHookView {
  enabled: boolean;
  companionBotId?: string | null;
  lifecycleAnnouncement: boolean;
  url: string;
  workspaces: Record<string, string>;
  removedProjects?: Record<string, string>;
  status: HookConnectionStatus;
  lastError: string | null;
  binding: HookBindingView | null;
  bindings: HookTeamBindingView[];
  pendingBind: HookPendingBindView | null;
  serverMultiTeam: boolean;
  serverSlackCommunications?: boolean;
  telegram: ProviderHookView;
  x: ProviderHookView;
  feishu: ProviderHookView;
  discord: ProviderHookView;
  wecom: ProviderHookView;
  dingtalk: ProviderHookView;
  taptap: ProviderHookView;
}

export const HOOK_WORKSPACE_ALIAS_RE =
  /^(?![\\/])(?![A-Za-z]:[\\/])(?!file:)(?!\s)\P{Cc}{1,32}(?<!\s)$/iu;

export const HOOK_CHAT_WORKSPACE_ALIAS = 'chat';

export interface HookWorkspaceProviderSourceEntry {
  agentDeviceId?: string | null;
  channel: 'slack' | 'telegram' | 'x' | 'feishu' | 'shared';
  teamId: string | null;
  workspace: string;
  providerId: string;
  modelGroup?: string;
}

export type HookWorkspaceWorktreeMode = 'on-demand' | 'direct';

export interface HookWorkspacePrefs {
  workspace: string;
  model: string | null;
  effort: string | null;
  agentKind: string | null;
  permissionMode: string | null;
  worktreeMode?: HookWorkspaceWorktreeMode | null;
  teamId?: string | null;
}

export interface HookPrefsView {
  bound: boolean;
  prefs: HookWorkspacePrefs[];
}

export interface SharedProjectPrefsView {
  prefs: HookWorkspacePrefs[];
}

export interface ProviderPrefsView extends HookPrefsView {
  provider: HookProvider;
  bindingId: string | null;
  scopeId: string | null;
}

export type TelegramHookEmojiReactions = 'off' | 'minimal' | 'expressive';
export type TelegramHookReplyQuoteDm = 'off' | 'first';
export type TelegramHookReplyQuoteGroup = 'off' | 'first' | 'all';
export type TelegramHookGroupActivationMode = 'mention' | 'always';

export interface TelegramHookBehavior {
  emojiReactions: TelegramHookEmojiReactions;
  replyQuoteDm: TelegramHookReplyQuoteDm;
  replyQuoteGroup: TelegramHookReplyQuoteGroup;
}

export interface TelegramHookBehaviorState extends TelegramHookBehavior {
  bound: boolean;
  bindingId: string;
  groupActivation: Record<string, 'always'>;
}

export type TelegramHookBehaviorPatch = Partial<TelegramHookBehavior>;

export interface TelegramHookKnownGroup {
  chatId: string;
  chatName: string | null;
  activation: TelegramHookGroupActivationMode;
}

export interface HookPrefsPatch {
  model?: string | null;
  effort?: string | null;
  agentKind?: string | null;
  permissionMode?: string | null;
  worktreeMode?: HookWorkspaceWorktreeMode | null;
}

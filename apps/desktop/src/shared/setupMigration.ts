import type {
  SetupSnapshotMcpServer,
  SetupSnapshotPluginSource,
  SetupSnapshotProvider,
  SetupSnapshotSection,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from './dataOwnerPush';
import type { DeviceLinkPeerLinksSnapshot } from './deviceLinkIpc';
import type { GhostInstallConsentFacts } from './ghostInstallConsent';

export function projectTransferPath(
  snapshot: Pick<DeviceLinkPeerLinksSnapshot, 'agentNetRoutes' | 'links'>,
  deviceId: string,
) {
  const route = snapshot.agentNetRoutes?.find((peer) => peer.deviceId === deviceId);
  if (route?.path === 'direct' || route?.path === 'relay') return route.path;
  return snapshot.links.find((peer) => peer.deviceId === deviceId && peer.open)?.path ?? null;
}

export const SETUP_MIGRATION_IPC = {
  SOURCES: 'setup-migration:sources',
  PREVIEW: 'setup-migration:preview',
  APPLY: 'setup-migration:apply',
  STATE: 'setup-migration:state',
  DISMISS: 'setup-migration:dismiss',
  FIRST_RUN_GUIDE: 'setup-migration:first-run-guide',
  RELOAD_RESUME: 'setup-migration:reload-resume',
  PROGRESS: 'setup-migration:progress',
  HOST_READY: 'setup-migration:host-ready',
  HOST_REQUEST: 'setup-migration:host-request',
  HOST_REPLY: 'setup-migration:host-reply',
} as const;

export const SETUP_MIGRATION_RENDERER_PREF_KEYS: readonly string[] = [
  'theme',
  'theme.familyId',
  'theme.lightId',
  'theme.darkId',
  'language',
  'notifications.enabled',
  'notifications.feishuEnabled',
  'notifications.wecomGroupEnabled',
  'notifications.agentIslandEnabled',
  'notifications.agentIslandLiveActivity',
  'notifications.agentIslandSubtleReminders',
  'notifications.agentIslandSoundSettings',
  'notifications.agentIslandMascotSkin',
  'chat.streamFadePreference',
  'chat.runningIndicatorStyle',
  'chat.runningIndicatorOrbColor',
  'chat.runningIndicatorSparkleColor',
  'chat.runningIndicatorMatrixColor',
  'chat.messageNavRail.enabled',
  'chat.sessionRecap.enabled',
  'chat.sendShortcutPreference',
  'chat.followUpBehavior',
  'chat.linkOpenPreference',
  'chat.webLinkOpenPreference',
  'bots.chat.showReplyTarget',
  'bots.sidebar.pendingTaskOpenTarget',
  'fileBrowser.showIgnoredDirs',
  'home.usageDashboard.enabled',
  'worktree.modelNaming.enabled',
  'sidebar.cardMode',
  'sidebar.mainListMode',
  'sidebar.collapse.dialogueLimit',
  'sidebar.collapse.projectLimit',
  'sidebar.collapse.projectSessionLimit',
  'chip.metrics.selected',
  'cindy.richAnswer.viewState.v1',
  'input.swallowActivationClick',
];
export const SETUP_MIGRATION_RENDERER_PREF_PREFIXES: readonly string[] = [
  'experimental.',
  'userPrompt.value.',
];

export function isPortableRendererPrefKey(key: string): boolean {
  return (
    SETUP_MIGRATION_RENDERER_PREF_KEYS.includes(key) ||
    SETUP_MIGRATION_RENDERER_PREF_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

export interface SetupMigrationHostRequest {
  requestId: string;
  expiresAt: number;
  ownerStamp: DataOwnerPushStamp;
}

export interface SetupMigrationHostReply {
  requestId: string;
  prefs?: Record<string, string>;
  failed?: true;
}

export type SetupMigrationSourceUnavailableReason =
  | 'offline'
  | 'remote-control-off'
  | 'control-disabled';

export interface SetupMigrationSource {
  deviceId: string;
  name: string;
  platform: string;
  online: boolean;
  lastSeenAt: string | null;
  unavailable?: SetupMigrationSourceUnavailableReason;
}

export type SetupMigrationItemState = 'ready' | 'present' | 'kept' | 'unavailable';

export type SetupMigrationUnavailableReason =
  | 'not-in-catalog'
  | 'source-not-added'
  | 'needs-sign-in'
  | 'local-only'
  | 'platform'
  | 'invalid';

interface ItemBase {
  key: string;
  state: SetupMigrationItemState;
  reason?: SetupMigrationUnavailableReason;
}

export interface SetupMigrationPluginItem extends ItemBase {
  ghostId: string;
  name: string;
  version: string;
  namespace: string | null;
  pluginId: string | null;
  source: SetupSnapshotPluginSource;
  marketName: string | null;
  enabledOnSource: boolean;
  consent: GhostInstallConsentFacts | null;
}

export interface SetupMigrationSkillItem extends ItemBase {
  name: string;
  version: string | null;
  catalogScope: 'market' | 'team' | null;
  enabledOnSource: boolean;
  localTransfer?: true;
}

export interface SetupMigrationSettingsItem extends ItemBase {
  id: string;
  changeCount: number;
  keptCount: number;
}

export interface SetupMigrationMcpItem extends ItemBase {
  server: SetupSnapshotMcpServer;
}

export interface SetupMigrationProviderItem extends ItemBase {
  provider: SetupSnapshotProvider;
}

export interface SetupMigrationBuiltinToolItem extends ItemBase {
  id: string;
  enabled: boolean;
}

export type SetupMigrationAccessId = 'remote-control' | 'keep-awake';

export interface SetupMigrationAccessItem extends ItemBase {
  id: SetupMigrationAccessId;
}

export interface SetupMigrationRendererPrefsItem extends ItemBase {
  values: Record<string, string>;
}

export interface SetupMigrationSecretRef {
  kind: 'provider' | 'mcp' | 'builtin' | 'plugin';
  ref: string;
  name: string;
}

export interface SetupMigrationSecretsItem extends ItemBase {
  items: SetupMigrationSecretRef[];
}

export interface SetupMigrationSshHostItem extends ItemBase {
  id: string;
  displayName: string;
  hostname: string;
  port: number;
  user: string;
}

export const BUILTIN_SECRET_NAMES: Readonly<Record<string, string>> = {
  brave: 'Brave Search',
  tavily: 'Tavily',
  mivo: 'Mivo',
  xai: 'xAI',
  gemini: 'Google Gemini',
  'openai-images': 'OpenAI Images',
};

export const SETUP_USER_MEMORY_KEY = 'user-memory';
export const SETUP_MIGRATION_SECRETS_KEY = 'secrets';

export type SetupMigrationChecklistKind =
  | 'plugin-setup'
  | 'plugin-manual'
  | 'market-source'
  | 'skill-manual'
  | 'provider-key'
  | 'provider-connection'
  | 'provider-sign-in'
  | 'local-model'
  | 'local-mcp'
  | 'mcp-token'
  | 'builtin-key'
  | 'im-channel'
  | 'computer-use'
  | 'android-automation'
  | 'remote-desktop'
  | 'ssh'
  | 'ssh-host';

export interface SetupMigrationChecklistItem {
  id: string;
  kind: SetupMigrationChecklistKind;
  label: string;
  ref?: string;
  details?: string[];
  done?: boolean;
  mcpCredentialsCopied?: true;
  providerConnectionCopied?: true;
  sshAddedUnverified?: true;
}

export interface SetupMigrationPlan {
  planId: string;
  source: { deviceId: string; name: string; platform: string };
  createdAt: number;
  plugins: SetupMigrationPluginItem[];
  skills: SetupMigrationSkillItem[];
  settings: SetupMigrationSettingsItem[];
  rendererPrefs: SetupMigrationRendererPrefsItem | null;
  providers: SetupMigrationProviderItem[];
  mcpServers: SetupMigrationMcpItem[];
  builtinTools: SetupMigrationBuiltinToolItem[];
  access: SetupMigrationAccessItem[];
  userMemory?: { key: typeof SETUP_USER_MEMORY_KEY; state: 'ready' };
  secrets: SetupMigrationSecretsItem | null;
  sshHosts: SetupMigrationSshHostItem[];
  checklist: SetupMigrationChecklistItem[];
  unavailable: SetupSnapshotSection[];
}

export interface SetupMigrationApplyRequest {
  planId: string;
  keys: string[];
  approvedPluginKeys: string[];
}

export type SetupMigrationOutcome = 'done' | 'skipped' | 'failed';

export interface SetupMigrationResult {
  key: string;
  outcome: SetupMigrationOutcome;
  code?: string;
}

export interface SetupMigrationApplyResponse {
  results: SetupMigrationResult[];
  checklist: SetupMigrationChecklistItem[];
  handledKeys: string[];
}

export interface SetupMigrationProgress {
  planId: string;
  key: string;
  phase: 'running' | SetupMigrationOutcome;
  completed: number;
  total: number;
  confirmCode?: string;
  confirmDeadlineAt?: number;
}

export interface SetupMigrationState {
  lastRun: {
    sourceName: string;
    finishedAt: number;
    checklist: SetupMigrationChecklistItem[];
  } | null;
  pendingMigrationOffer?: boolean;
}

export interface SetupMigrationPreviewSummary {
  deviceId: string;
  name: string;
  platform: string;
  plugins: number;
  skills: number;
  providers: number;
  mcpServers: number;
  sshHosts: number;
  settings: number;
}

export interface SetupMigrationFirstRunGuideOptions {
  recheck?: boolean;
  pendingOnly?: boolean;
}

export interface SetupMigrationFirstRunGuide {
  show: boolean;
  migration: boolean;
  legacyMigrated: boolean;
  hasOtherDesktops?: boolean;
  recommendedSource?: SetupMigrationPreviewSummary | null;
  otherDesktops?: SetupMigrationSource[];
}

export type SetupMigrationDismissRequest =
  | { kind: 'checklist-item'; id: string }
  | { kind: 'checklist' }
  | { kind: 'pending-offer' };

export type SetupMigrationReloadResume =
  | { action: 'guide'; manual: boolean; migration: boolean; legacyMigrated: boolean; hasOtherDesktops: boolean }
  | { action: 'open-item'; itemId: string }
  | { action: 'walkthrough'; itemIds: string[] }
  | { action: 'checklist-banner' };

export interface SetupMigrationApi {
  sources(): Promise<SetupMigrationSource[]>;
  preview(deviceId: string, options?: { forceRefresh?: boolean }): Promise<SetupMigrationPlan>;
  apply(request: SetupMigrationApplyRequest): Promise<SetupMigrationApplyResponse>;
  state(): Promise<SetupMigrationState>;
  dismiss(request: SetupMigrationDismissRequest): Promise<SetupMigrationState>;
  firstRunGuide(options?: SetupMigrationFirstRunGuideOptions): Promise<SetupMigrationFirstRunGuide>;
  reloadResume(generation: number, resume?: SetupMigrationReloadResume): Promise<SetupMigrationReloadResume | null>;
  onProgress(listener: (progress: SetupMigrationProgress) => void): () => void;
  host: {
    ready(): void;
    reply(reply: SetupMigrationHostReply): void;
    onRequest(listener: (request: SetupMigrationHostRequest) => void): () => void;
  };
}

/**
 * New-computer setup: read a non-secret configuration snapshot from another computer on the
 * same account and rebuild it here (docs/product-rules/new-device-setup-migration.md).
 *
 * Main owns the snapshot transport, the plan and everything that installs or writes host
 * state (plugins, skills, settings files). The renderer applies what it already owns or
 * already edits through existing settings APIs (interface preferences, providers, MCP,
 * built-in tool switches, remote access switches). Secrets never appear in these types.
 */
import type {
  SetupSnapshotMcpServer,
  SetupSnapshotPluginSource,
  SetupSnapshotProvider,
  SetupSnapshotSection,
} from '@cindy/device-link';
import type { DataOwnerPushStamp } from './dataOwnerPush';
import type { GhostInstallConsentFacts } from './ghostInstallConsent';

export const SETUP_MIGRATION_IPC = {
  SOURCES: 'setup-migration:sources',
  PREVIEW: 'setup-migration:preview',
  APPLY: 'setup-migration:apply',
  STATE: 'setup-migration:state',
  DISMISS: 'setup-migration:dismiss',
  FIRST_RUN_GUIDE: 'setup-migration:first-run-guide',
  RELOAD_RESUME: 'setup-migration:reload-resume',
  PROGRESS: 'setup-migration:progress',
  /** Renderer → Main: this window can answer interface-preference reads for another computer. */
  HOST_READY: 'setup-migration:host-ready',
  HOST_REQUEST: 'setup-migration:host-request',
  HOST_REPLY: 'setup-migration:host-reply',
} as const;

/**
 * Interface preferences that live in renderer localStorage and mean the same on any computer.
 * Window positions, sidebars, device pickers, microphone ids and model memories are excluded.
 */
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
  'chat.sendShortcutPreference',
  'chat.followUpBehavior',
  'chat.linkOpenPreference',
  'chat.webLinkOpenPreference',
  'bots.chat.showReplyTarget',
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
  // The window-behavior settings file only caches this for macOS window creation; the
  // switch and the Windows click handling read this key, so both must move together.
  'input.swallowActivationClick',
];
export const SETUP_MIGRATION_RENDERER_PREF_PREFIXES: readonly string[] = [
  'experimental.',
  // Per-account personal prompt (`userPrompt.value.<owner>`); only the signed-in account's moves.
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
  /** Absent when the computer can be read now. */
  unavailable?: SetupMigrationSourceUnavailableReason;
}

/**
 * `ready` = will be copied; `present` = already the same here; `kept` = this computer already
 * has its own value, which is kept; `unavailable` = cannot be copied right now (see reason).
 */
export type SetupMigrationItemState = 'ready' | 'present' | 'kept' | 'unavailable';

export type SetupMigrationUnavailableReason =
  | 'not-in-catalog'
  | 'source-not-added'
  | 'needs-sign-in'
  | 'local-only'
  | 'platform'
  | 'invalid';

interface ItemBase {
  /** Stable selection key inside one plan. */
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
  /** Permissions this computer will ask for, computed by Main from the market release. */
  consent: GhostInstallConsentFacts | null;
}

export interface SetupMigrationSkillItem extends ItemBase {
  name: string;
  version: string | null;
  catalogScope: 'market' | 'team' | null;
  enabledOnSource: boolean;
  /** True when a local/handwritten skill will be transferred encrypted after source confirmation (v2+). */
  localTransfer?: true;
}

export interface SetupMigrationSettingsItem extends ItemBase {
  /** Settings group id; the renderer owns its label. */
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

/** One key the other computer may copy after a person there allows it; names only, never values. */
export interface SetupMigrationSecretRef {
  kind: 'provider' | 'mcp' | 'builtin' | 'plugin';
  /** Provider / MCP id, built-in key id or plugin item key. */
  ref: string;
  name: string;
}

/** Copy the keys of the chosen connections, plugins and built-in tools (key `secrets`). */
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

/** Display names of built-in keys; ids come from the other computer. */
export const BUILTIN_SECRET_NAMES: Readonly<Record<string, string>> = {
  brave: 'Brave Search',
  tavily: 'Tavily',
  mivo: 'Mivo',
  xai: 'xAI',
  gemini: 'Google Gemini',
  'openai-images': 'OpenAI Images',
};

/** Selection key of the keys step. */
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

/** One thing that must be done once on this computer; never contains secret material. */
export interface SetupMigrationChecklistItem {
  id: string;
  kind: SetupMigrationChecklistKind;
  /** Object name shown to the user (plugin, provider, channel…); may be empty. */
  label: string;
  /** Host identity used to open the right settings page (ghost instance, provider id…). */
  ref?: string;
  /** Extra labels, e.g. which plugin accounts are missing. */
  details?: string[];
  done?: boolean;
  /** This run copied the known non-URL MCP credentials; not inferred from an old token. */
  mcpCredentialsCopied?: true;
  /** This run copied the full custom provider connection (including URL credentials). */
  providerConnectionCopied?: true;
  /** SSH host was added locally before connectivity verification failed; require ready status to auto-complete. */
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
  /** Null when the other computer predates the keys step or has nothing to copy. */
  secrets: SetupMigrationSecretsItem | null;
  /** Servers for the SSH step; empty when the other computer predates it. */
  sshHosts: SetupMigrationSshHostItem[];
  /** Known before applying: credentials, logins and permissions this computer will need. */
  checklist: SetupMigrationChecklistItem[];
  /** Sections the other computer could not read this time. */
  unavailable: SetupSnapshotSection[];
}

export interface SetupMigrationApplyRequest {
  planId: string;
  /** Plan keys the user left selected. */
  keys: string[];
  /** Plugin keys whose permissions the user confirmed in the batch confirmation. */
  approvedPluginKeys: string[];
}

export type SetupMigrationOutcome = 'done' | 'skipped' | 'failed';

export interface SetupMigrationResult {
  key: string;
  outcome: SetupMigrationOutcome;
  /** Stable error code for display; never a raw error message. */
  code?: string;
}

export interface SetupMigrationApplyResponse {
  results: SetupMigrationResult[];
  checklist: SetupMigrationChecklistItem[];
  /** Renderer-owned keys Main already applied with copied keys; the window skips them. */
  handledKeys: string[];
}

export interface SetupMigrationProgress {
  planId: string;
  key: string;
  phase: 'running' | SetupMigrationOutcome;
  completed: number;
  total: number;
  /** While the other computer is asked: the code shown there, so the person can compare. */
  confirmCode?: string;
  /** Epoch ms when the confirmation prompt on the other computer times out. */
  confirmDeadlineAt?: number;
}

export interface SetupMigrationState {
  lastRun: {
    sourceName: string;
    finishedAt: number;
    checklist: SetupMigrationChecklistItem[];
  } | null;
  /** True when a returning user signed in while all other desktops were unreachable. */
  pendingMigrationOffer?: boolean;
}

/** Non-secret counts of the first ready source probed during returning-user sign-in detection. */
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
  /** Re-probe devices from the guide's migration step without consuming the one-time gate. */
  recheck?: boolean;
  /** Only check whether a deferred returning-user offer now has a ready computer online. */
  pendingOnly?: boolean;
}

/** Main's one-time answer after a sign-in (or entering local mode) on this computer. */
export interface SetupMigrationFirstRunGuide {
  /** True once per account on this computer: show the get-started guide now. */
  show: boolean;
  /** Another computer of this account holds something worth copying here. */
  migration: boolean;
  /** Data of an earlier app version was brought over during this sign-in. */
  legacyMigrated: boolean;
  /** Other desktops exist on this account (even if currently offline / remote-control-off). */
  hasOtherDesktops?: boolean;
  /** Summary of the first ready source computer found during detection. */
  recommendedSource?: SetupMigrationPreviewSummary | null;
  /** Other desktop computers discovered during detection (including unavailable ones). */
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
  /**
   * Ask after a sign-in or local-mode entry made in this run (not a session restored at
   * startup). Main answers `show: true` at most once per account on this computer unless
   * `recheck` or `pendingOnly` is requested.
   */
  firstRunGuide(options?: SetupMigrationFirstRunGuideOptions): Promise<SetupMigrationFirstRunGuide>;
  reloadResume(generation: number, resume?: SetupMigrationReloadResume): Promise<SetupMigrationReloadResume | null>;
  onProgress(listener: (progress: SetupMigrationProgress) => void): () => void;
  host: {
    ready(): void;
    reply(reply: SetupMigrationHostReply): void;
    onRequest(listener: (request: SetupMigrationHostRequest) => void): () => void;
  };
}

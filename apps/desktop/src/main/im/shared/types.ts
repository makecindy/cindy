import type { ImContextSnapshot, ImMessageSource } from '../../../shared/imMessageSource';
import type { ImDefaultAgentKind, ImDefaultEffort } from '../../../shared/imDefaultSettings';
import type { ProviderView } from '@cindy/model-providers';
import type { ResolvedImSessionDefaults } from '../defaultSessionSettings';

import type {
  AgentKind,
  Effort,
  InteractionDecision,
  InteractionRequest,
  PermissionMode,
  TurnPermissionPolicy,
} from '@cindy/maker-core';
import type { GroupHistoryAccessScope } from './groupHistoryAccess';
import type { ChannelToolScope, TelegramReplyMediaScope } from './channelToolScope';
import type { ImChannelNoteSource } from './channelNote';
import type { ImOutputDriver, IMAttachment, IMMessageEvent, IMUnsupportedEntry, TextChannelIM } from '@cindy/im';

export type ImChannelName =
  | 'feishu'
  | 'slack'
  | 'discord'
  | 'wechat'
  | 'telegram'
  | 'dingtalk'
  | 'wecom'
  | 'imessage';

export interface ImDefaultResolutionOptions {
  dryRun?: boolean;
  newTask?: true;
}

export interface ImLaneProjectDefaults {
  fingerprint: string;
  permissionMode: PermissionMode | null;
  resolve(providerSnapshot?: ProviderView[] | null, options?: ImDefaultResolutionOptions): Promise<ResolvedImSessionDefaults>;
}

export interface ImLaneRouteOverride {
  agentKind: ImDefaultAgentKind;
  model: string;
  providerId: string | null;
  agentDeviceId: string | null;
  effort: ImDefaultEffort | '';
  modelGroup?: string | null;
}

export interface ImOrchestratorConfig {
  agentKind: AgentKind;
  defaultModel: string;
  defaultPermissionMode: PermissionMode;
  effortOverrides?: Readonly<Partial<Record<string, Effort>>>;
}

export interface ImSessionNamespace {
  source: ImChannelName;
  sessionIdFor(botContextId: string, userId: string, scopeKey?: string): string;
  createTaskOnNew?: boolean;
  defaultTitle(userId: string): string;
  workspaceKind?: 'project' | 'dialogue';
  ensureWorkingDir(botContextId: string, userId?: string): string;
  extraInsertColumns(botContextId: string, userId: string, scopeKey?: string): Record<string, unknown>;
  permissionModeFor?(
    userId: string,
    projectPermissionMode?: PermissionMode | null,
    botContextId?: string,
  ): PermissionMode | null;
  routeOverrideFor?(botContextId: string, userId: string): ImLaneRouteOverride | null;
  laneWorkingDirFor?(botContextId: string, userId: string): Promise<string | null | undefined>;
  laneProjectDefaultsFor?(botContextId: string, userId: string, workingDir: string): ImLaneProjectDefaults | null;
  resolveSessionTitle?(userId: string, scopeKey?: string): Promise<string | null>;
  skipOneshotTitleFor?(userId: string): boolean;
  composeGeneratedTitle?(
    userId: string,
    scopeKey: string | undefined,
    generated: string,
    sessionId: string,
  ): Promise<string | null>;
  generatedTitlePrefix?: string | (() => string);
}

export type ImCompanionLane =
  | { kind: 'owner-dm' }
  | { kind: 'group'; chatId: string; threadId: string }
  | { kind: 'guest-dm'; userId: string }
  | { kind: 'direct-topic'; userId: string; scopeKey: string };

export interface ImChannelAdapter {
  companionLane?: (userId: string, scopeKey?: string) => ImCompanionLane;
  steerWhileBusy?(botId: string, chatId: string): boolean;
  requiresCompanionLane?(userId: string): boolean;
  blocksLocalTaskAccess?: (userId: string) => boolean;
  resolveNotificationReply?: (event: IMMessageEvent) => Promise<string | null>;
  notificationReplyText?: { unavailable: string; commands: string };

  channel: ImChannelName;
  messageSourceIm?(): string;
  im: TextChannelIM;
  getBotContextId?(): string;
  getBotDisplayName?(): string;
  output: ImOutputDriver;
  replyUsage?: {
    help(botContextId: string, userId: string): string | undefined;
    command(botContextId: string, userId: string, args: readonly string[]): Promise<string | null | undefined>;
    footer(botContextId: string, userId: string, tokens: number): string | undefined;
  };
  connectedOwnerChatForInput?(botId: string, input: ImMessageSource): string | undefined;
  connectedChatForLane?(botId: string, routeKey: string): string | undefined;
  scheduledNotificationText?(text: string): string | null | undefined;
  config: ImOrchestratorConfig;
  ui: ImUiTextPack;
  sessions: ImSessionNamespace;
  processingEmoji: string;
  queuedEmoji?: string;
  silentQueue?: boolean;
  terminalReactionEmoji?(kind: 'done' | 'aborted' | 'error'): string | null;
  interactionExpiredNotice?: string;
  projectSwitching?: boolean;
  threadScoped?: boolean;
  buildVendorOptions(userId: string, scopeKey?: string): Record<string, unknown>;
  handleTextInteraction?(
    userId: string,
    request: InteractionRequest,
    options?: { timeoutMs?: number; sharedPermission?: import('../../maker-ipc/sharedPermission').SharedPermission },
  ): Promise<InteractionDecision>;
  cancelTextInteraction?(
    userId: string,
    requestId: string,
    decision: InteractionDecision,
  ): boolean;
  onUserMessagePersisted?(args: {
    sessionId: string;
    userMessageId: string | null;
    persisted: boolean;
  }): Promise<void>;
  ambientTurnGate?(event: IMMessageEvent): Promise<'proceed' | 'skip'>;
  prepareAgentTurnText?(event: IMMessageEvent): Promise<{
    agentText: string;
    contextSnapshot?: ImContextSnapshot;
    replyContext?: IMMessageEvent['replyContext'];
    contextAttachments?: IMAttachment[];
    commit?: () => void | Promise<void>;
  } | null>;
  turnPermissionPolicyFor?(event: IMMessageEvent): TurnPermissionPolicy | undefined;
  turnPolicyOptionalForMode?(
    permissionMode: PermissionMode,
    turnPermissionPolicy: TurnPermissionPolicy,
  ): boolean;
  groupHistoryAccessFor?(event: IMMessageEvent): GroupHistoryAccessScope | undefined;
  channelToolScopeFor?(event: IMMessageEvent): ChannelToolScope | undefined;
  replyMediaScopeFor?(userId: string): TelegramReplyMediaScope;
  startFileRecovery?(authorize: (payload: import('@cindy/im').FileDeliveryPayload) => Promise<boolean>): () => void;
  reportDeliveryFailure?(sessionId: string): Promise<void>;
  replyFileTransport?(): Pick<import('@cindy/im').FeishuIM, 'getBotAppId' | 'getOwnerOpenId' | 'sendReplyFile'>;
  resolveReplyInput?(sessionId: string, input: ImMessageSource): Promise<{ userId: string; scopeKey: string } | null>;
  channelNoteSourceFor?(
    event: IMMessageEvent,
  ): ImChannelNoteSource | null | Promise<ImChannelNoteSource | null>;
}

export interface ImUiTextPack {
  slash: {
    new: string;
    help: string;
    start?: string;
    unknownCommand: (cmd: string) => string;
    interactiveCommandUnsupported?: (cmd: string) => string;
    settings?: (info: {
      workspace: string;
      agent: string;
      model: string;
      effort: string;
      permission: string;
    }) => string;
    settingsCompanion?: (info: {
      workspace: string;
      agent: string;
      model: string;
      effort: string;
      permission: string;
    }) => string;
    localTaskAccessUnavailable?: (cmd: string) => string;
    detachedBySlash: string;
    detachedByRevoke: string;
    notAttached: string;
    companionDmNew?: string;
    companionLaneNew?: string;
    companionManagedCommand?: string;
  };
  agent: {
    completedNoText: string;
    runtimeError: (errMsg: string) => string;
    sendInternalError: (errMsg: string) => string;
    apiKeyMissing: string;
    authMissing?: (details: {
      agentKind: string;
      model: string;
      providerId: string | null;
      providerLabel: string | null;
      missing: string | null;
      attached?: boolean;
    }) => string;
    controlInProgress: string;
    credentialBusy: string;
    queuedNotice: (position: number) => string;
    stopDone: (droppedQueued: number) => string;
    stopIdle: string;
    scheduledTaskHeader: (name: string | null) => string;
    unsupportedOnly: (entries: IMUnsupportedEntry[]) => string;
    unsupportedNotice: (entries: IMUnsupportedEntry[]) => string;
    companionUnavailable?: (reason: string) => string;
  };
  error?: {
    agentUnsupported: string;
    permissionModeUnsupported: string | ((permissionMode: string) => string);
    agentSwitchAlsoCheckPermissionMode?: string;
  };
  cards: {
    permission: {
      title: (toolName: string) => string;
      paramsLabel: string;
      btnAllowOnce: string;
      btnAllowAlways: string;
      btnDeny: string;
      resolvedAllowOnce: string;
      resolvedAllowAlways: string;
      resolvedDeny: string;
      dmRoutedNotice?: string | ((toolName: string) => string);
    };
    permissionModeFix?: {
      title: string;
      body: (sessionTitle: string) => string;
      btnFix: string;
      resolved: string;
      failed: (reason: string) => string;
    };
    ask: {
      title: (header: string) => string;
      noOptionsHint: string;
      resolved: (optionLabel: string) => string;
      multi?: {
        title: string;
        multiSelectHint: string;
        submitLabel: string;
        selectedMark: string;
      };
    };
    plan: {
      title: string;
      btnApprove: string;
      btnReject: string;
      resolvedApproved: string;
      resolvedRejected: string;
    };
    model: {
      title: string;
      currentLine: (label: string, effort: string | null, description: string) => string;
      hint: string;
      optionLabel: (providerName: string, label: string, effort: string | null) => string;
      resolved: (label: string, effort: string | null) => string;
      failed: (reason: string) => string;
    };
    permissionMode: {
      title: string;
      currentLine: (label: string, description: string) => string;
      hint: string;
      optionLabel: (label: string) => string;
      resolved: (label: string) => string;
      failed: (reason: string) => string;
      fullAccessConfirmTitle: string;
      fullAccessConfirmBody: string;
      btnConfirmFullAccess: string;
      btnCancelFullAccess: string;
      fullAccessCancelled: string;
    };
    project?: {
      title: string;
      hint: (currentName: string) => string;
      emptyBody: string;
      btnDialogue: string;
      btnCancel: string;
      resolvedPick: (displayName: string) => string;
      resolvedDialogue: string;
      resolvedCancel: string;
      switchFailed: (reason: string) => string;
      attachedUnsupported: string;
      dialogueName: string;
    };
    control: {
      title: string;
      emptyBody: string;
      recentSessions?: {
        title: string;
        hint: string;
        emptyBody: string;
        optionLabel: (title: string, workspaceName: string | null) => string;
      };
      hint: string;
      attachedSwitchHint: (sessionTitle: string) => string;
      btnExit: string;
      resolvedExit: string;
      sessionPickerTitle: (displayName: string) => string;
      sessionPickerHint: string;
      sessionPickerEmptyBody: (displayName: string) => string;
      btnNew: string;
      btnBack: string;
      resolvedSessionPick: (sessionTitle: string, workspaceName: string) => string;
      resolvedNewSession: (workspaceName: string) => string;
      attachFailed: (reason: string) => string;
      staleGroupCard?: string;
      sessionBusyOldCardPlaceholder: string;
      sessionBusyPrompts: ReadonlyArray<(sessionTitle: string) => string>;
      takeoverLoadingPrompts: ReadonlyArray<(sessionTitle: string) => string>;
      sessionAttachedOneshotPrompts: ReadonlyArray<string>;
      newSessionWelcomePrompts: ReadonlyArray<(workspaceName: string) => string>;
    };
  };
  thread?: {
    sessionHeaderCard: { title: string; body: string };
    sessionHeaderTitled: (title: string) => { title: string; body: string };
    controlAnchorCard: { title: string; body: string };
    controlCancelled: string;
    btnStartControl: string;
    takeoverCard: (sessionTitle: string, workspaceName: string) => { title: string; body: string };
    takeoverNewSessionCard: (workspaceName: string) => { title: string; body: string };
    btnExitTakeover: string;
    takeoverExited: (sessionTitle: string | null) => { title?: string; body: string };
    takeoverReplaced: (sessionTitle: string) => string;
    newDeprecated: string;
    perThreadConfigUnsupported: string;
    exctrAllDone: (count: number) => string;
    exctrNothing: string;
  };
}

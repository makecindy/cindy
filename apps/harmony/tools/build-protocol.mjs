import { build } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { legalFiles } from './distribution-files.mjs';
import { fileURLToPath } from 'node:url';

export function matchesImporter(importer, suffix) {
  return importer.replaceAll('\\', '/').endsWith(suffix);
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const managementMessages = {};
for (const locale of ['en','zh-CN','zh-TW','zh-Hans-x-lzh','zh-Hant-x-lzh','de','es','fr','ja','ko','pt-BR','pt-PT']) {
  const directory = resolve(root, 'apps/mobile/src/i18n/locales', locale);
  const connectionSettings = JSON.parse(readFileSync(resolve(directory, 'settings.json'), 'utf8'));
  const relay = JSON.parse(readFileSync(resolve(directory, 'relay.json'), 'utf8'));
  const devices = JSON.parse(readFileSync(resolve(directory, 'devices.json'), 'utf8'));
  const { status, detail, lastSeen, emptyTitle, emptyCopy } = devices.presentation.deviceList;
  const { details, fields, currentlyOnline, availableSection, offlineSection, showAllOffline, showFewerOffline, unknown } = devices.management;
  const shared = JSON.parse(readFileSync(resolve(directory, 'sharedTask.json'), 'utf8'));
  const plugins = JSON.parse(readFileSync(resolve(directory, 'plugins.json'), 'utf8'));
  const deviceLink = JSON.parse(readFileSync(resolve(directory, 'deviceLink.json'), 'utf8'));
  const remoteGuide = {
    ...devices.presentation.home.noDevice,
    loading: devices.list.loading,
    ...Object.fromEntries(['brandEyebrow', 'connectStep1', 'connectStep2', 'connectStep3',
      'sectionFirstRun', 'sectionOffline', 'sectionRemoteDisabled', 'sectionAccessRevoked',
      'retryAccess', 'recheck', 'cloudTeaserTitle', 'cloudTeaserCopy'].map(key => [key, deviceLink[key]])),
  };
  const connection = deviceLink.avatarConnection;
  const connectionNotice = {
    cachedHistoryTitle: deviceLink.cachedHistory.title,
    cachedHistoryHint: deviceLink.cachedHistory.hint,
    syncing: deviceLink.recovery.syncing,
    syncingHint: deviceLink.recovery.syncingHint,
    syncFailed: devices.list.syncFailed,
    authFailedTitle: deviceLink.authFailedTitle,
    authFailedHint: deviceLink.authFailedHint,
    deviceRemovedTitle: deviceLink.deviceRemovedTitle,
    deviceRemovedHint: deviceLink.deviceRemovedHint,
    tooManyConnectionsTitle: deviceLink.tooManyConnectionsTitle,
    tooManyConnectionsHint: deviceLink.tooManyConnectionsHint,
    versionMismatchTitle: deviceLink.versionMismatchTitle,
    versionMismatchHint: deviceLink.versionMismatchHint,
  };
  const session = JSON.parse(readFileSync(resolve(directory, 'session.json'), 'utf8'));
  const message = JSON.parse(readFileSync(resolve(directory, 'message.json'), 'utf8'));
  const group = JSON.parse(readFileSync(resolve(directory, 'groupChat.json'), 'utf8'));
  const automations = JSON.parse(readFileSync(resolve(directory, 'automations.json'), 'utf8'));
  const models = JSON.parse(readFileSync(resolve(directory, 'models.json'), 'utf8'));
  const settings = JSON.parse(readFileSync(resolve(directory, 'settings.json'), 'utf8'));
  const { muteNotifications, unmuteNotifications, muteNotificationsHint, mutedBadge } = settings.projectInfo;
  const { unusedTitle, revoke, revoked, createdAt, expired, expiresIn, expiresInHours, expiresInHoursMinutes } =
    JSON.parse(readFileSync(resolve(directory, 'providerShare.json'), 'utf8')).manage.link;
  const providerShare = { manage: { link: { unusedTitle, revoke, revoked, createdAt, expired, expiresIn, expiresInHours, expiresInHoursMinutes } } };
  const giftCard = JSON.parse(readFileSync(resolve(directory, 'giftCard.json'), 'utf8'));
  const terminal = JSON.parse(readFileSync(resolve(directory, 'remoteTerminal.json'), 'utf8'));
  managementMessages[locale] = { terminal, wol:devices.management.wol, screen:devices.management.control, providerShare, copy: message.svg.copy, clearLocalLogs: settings.localLogs.clear, muteNotifications, unmuteNotifications, muteNotificationsHint, mutedBadge, status, detail, lastSeen, emptyTitle, emptyCopy, details, fields, currentlyOnline,
    availableSection, offlineSection, showAllOffline, showFewerOffline, unknown, other: devices.usageOther,
    unnamed: devices.cloudCompanion.unknownDevice, tasks: devices.list.menu.showDeviceTasks, current: devices.glance.current,
    mcp: connectionSettings.mcp, voice: connectionSettings.voice, callSettings: message.voiceCall.settings, relay,
    installed: plugins.installed, joinedEmpty: shared.joinedEmptyTitle, filters: automations.filters,
    remoteGuide,
    searchSchedules: automations.searchPlaceholder, searchPlugins: plugins.search, plans: devices.usagePlans, connection, connectionNotice,
    models: {
      picker: models.picker,
      options: models.options,
      unified: models.unified,
      modelGroups: models.modelGroups,
      contextWindowSwitch: models.contextWindowSwitch,
      switchOutcome: models.switchOutcome,
      modelHiddenReselect: session.common.modelHiddenReselect,
    },
    group: { ...group.groupSettings, settings: group.settings, lifecycle: group.lifecycle, mask: { catchup: group.mask.catchup }, errors: group.errors,
      emptyTopics: group.thread.indexEmptyAll, memberCount: group.memberCount_other, memberCountOne: group.memberCount_one, external: group.externalBadge },
    mentions: { ambiguous: group.errors.mentionAmbiguous, all: group.mention.all, allBots: group.mention.allBots, allHint: group.mention.allHint,
      allBotsHint: group.mention.allBotsHint, assistant: group.mention.groupBuddyTag, buddy: group.groupSettings.teammateTag,
      owner: group.settings.roles.owner, admin: group.settings.roles.admin, member: group.settings.roles.member, guest: group.settings.roles.guest,
      companionOf: group.groupSettings.companionOf, paused: group.memberStatus.paused, unavailable: group.memberStatus.unavailable,
      external: group.externalBadge },
    unread: plugins.unread, usageWaiting: devices.usageWaiting, usageUpdateDesktop: devices.usageUpdateDesktop,
    localScope: devices.usageOnlyDevice, allScope: devices.presentation.home.allComputers,
    preview: devices.list.preview, viewAllRuns: devices.list.viewAllRuns,
    taskDetail: {
      replyFailed: session.tail.replyFailed,
      codexCompactionNotConverging: session.tail.codexCompactionNotConverging,
      codexCompactionNotConvergingModelSwitch: session.tail.codexCompactionNotConvergingModelSwitch,
      remoteRunWaiting: session.tail.remoteRunWaiting,
      remoteRunEnded: session.tail.remoteRunEnded,
      remoteRunManual: session.tail.remoteRunManual,
      showErrorDetails: session.tail.showErrorDetails,
      hideErrorDetails: session.tail.hideErrorDetails,
      continueTask: session.tail.continueTask,
      dismissNotice: session.tail.dismissNotice,
      retrySend: message.queue.retrySend,
      automationOriginNamed: message.renderer.automationOriginNamed,
      automationOrigin: message.renderer.automationOrigin,
      expand: message.renderer.expand,
      collapse: message.renderer.collapse,
      expandMessage: message.renderer.expandMessage,
      collapseMessage: message.renderer.collapseMessage,
    },
    giftCard: {
      title: giftCard.title,
      from: giftCard.from,
      doneTitle: giftCard.doneTitle,
      doneDescriptionNoDate: giftCard.doneDescriptionNoDate,
      doneDescriptionPurchased: giftCard.doneDescriptionPurchased,
      pendingTitle: giftCard.pendingTitle,
      pendingDescription: giftCard.pendingDescription,
      pendingDescriptionPurchased: giftCard.pendingDescriptionPurchased,
    },
    companionImport: devices.companionImport,
    today: session.menu.usage.today, tokenUnit: session.menu.usage.tokenUnit, lastUpdated: session.menu.usage.lastUpdated };
}
const bundle = await build({
  absWorkingDir: root,
  stdin: {
    resolveDir: root,
    contents: `
      export { resolveWorktreeEligibility, buildWorktreeCreateRequest, parseWorktreeCreateResult } from './apps/mobile/src/session/newSessionWorktree.ts';
      export { normalizeRemoteOpDirEntries, buildFileBrowserGridItems, filterFileNameMatches } from './packages/maker-shared/src/fileBrowserGrid.ts';
      export { formatGhostCommandInsertion, expandGhostCommand, parseGhostCommandWord, splitGhostDirective } from './packages/maker-shared/src/ghostCommand.ts';
      export { readSessionMenuAccountUsage } from './apps/mobile/src/session/readSessionMenuAccountUsage.ts';
      export { NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS } from './packages/model-providers/src/types.ts';
      export { summarizeContextUsage, summarizeAccountRateLimits } from './packages/maker-shared/src/sessionControls.ts';
      export { patchSessionWithDeleteTarget, isTransientRemoteError, withTransientRemoteRetry } from './packages/maker-shared/src/deviceLinkContract.ts';
      export { SHARED_TASK_HOST_CHANNEL } from './packages/device-link/src/sharedTaskApi.ts';
      export { sharedTaskErrorKey } from './apps/mobile/src/device-link/sharedTaskCompatibility.ts';
      export { CINDY_MAKE_ENABLED, filterCindyMakeSharedTasks, isCindyMakeSource } from './packages/maker-shared/src/cindyMakeFeature.ts';
      export { createPluginManagementClient } from './apps/mobile/src/plugins/pluginManagementClient.ts';
      export { marketItemMatchesPlugin } from './apps/mobile/src/plugins/pluginManagementTypes.ts';
      export { DEVICE_LINK_USAGE_WIDGET_SNAPSHOT_CHANNEL } from './packages/maker-shared/src/deviceLinkContract.ts';
      export { MobileVoiceCallController } from './apps/mobile/src/voice-call/MobileVoiceCallController.ts';
      export { DL_VOICE_CALL_EVENT_CHANNEL } from './packages/device-link/src/voiceCall.ts';
      export { SHARED_TASK_CAPABILITY } from './packages/device-link/src/sharedTask.ts';
      export { createSharedTaskApi } from './packages/device-link/src/sharedTaskApi.ts';
      export { startSharedTaskAccessWatch } from './packages/device-link/src/sharedTaskAccessWatch.ts';
      export { sharedTaskHostPeer, parseSharedTaskPeer } from './packages/device-link/src/sharedTaskPeer.ts';
      export { parseAgentNetSharingInvitation } from './packages/agent-net/src/sharingInvitation.ts';
      export { parseSharedTaskInvitationIntent, parseSharedTaskInvitation, sharedTaskInvitationServer, sharedTaskAccountName, buildSharedTaskInvitationLink } from './packages/device-link/src/sharedTaskInvitation.ts';
      export { readOrcaCollabPolicy } from './packages/maker-shared/src/orcaTeam.ts';
      export { isTeammateProjectPath } from './packages/maker-shared/src/teammateProject.ts';
      export { textComposerDocument, composerDocumentFromSerializedMessage, composerDocumentProjectedText, reconcileComposerProjectedText, serializeComposerDocument } from './apps/mobile/src/session/composerDocument.ts';
      export { filterMobileDesktopCommands, parseMobileDesktopCommand, buildLearnStartRequest } from './apps/mobile/src/session/desktopSlashCommands.ts';
      export { buildQueueRowPresentation, queueItemVisibleText, queueMoveTargetIndex, queueMoveAnchor, isQueueMoveAnchorStaleError } from './packages/maker-shared/src/queue.ts';
      export { prepareMobileQueuedSessionReferences, prepareMobileQueuedSessionReferencesForSteer } from './apps/mobile/src/session/sessionReferences.ts';
      export { parseGoalCommand } from './packages/maker-shared/src/goalCommand.ts';
      export { detectComposerPluginTrigger, appendComposerPluginTrigger, filterComposerPlugins, placeComposerPlugin } from './apps/mobile/src/session/composerPlugins.ts';
      export { composerSlashInvocationName, detectComposerTrigger, mergeSlashCommands, filterSlashCommands, filterAtResources, insertSlashCommand, insertAtResource, serializeAtResource } from './packages/maker-shared/src/composerPalette.ts';
      export { canUseLocalCodexRateLimitControl } from './apps/mobile/src/session/sessionControls.ts';
      export { summarizeCodexRateLimitReset } from './packages/maker-shared/src/sessionControls.ts';
      export { parseOrcaTeamWorkers, indexActiveOrcaWorkersByLead, getActiveOrcaWorkersForLead } from './packages/maker-shared/src/orcaTeam.ts';
      export { ORCA_EXECUTION_DEVICES_CHANNEL } from './packages/device-link/src/orcaRemoteWorker.ts';
      export { TASK_TAG_COLORS, taskTagNameKey } from './packages/maker-shared/src/taskTags.ts';
      export { default as zhTagNames } from './apps/mobile/src/i18n/locales/zh-CN/taskTags.json';
      export { default as enTagNames } from './apps/mobile/src/i18n/locales/en/taskTags.json';
      export { PROJECT_EMOJIS, validProjectIcon } from './packages/maker-shared/src/projectIcons.ts';
      export { parseProjectDirectories } from './packages/maker-shared/src/projectDirectories.ts';
      export { HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED, parseHostProjectAliasesSnapshot, resolveProjectDirectories, projectAliasComparisonKey, PROJECT_SETTINGS_SET_CHANNEL, resolveProjectIcon, resolveProjectNotificationsMuted, PROJECT_ALIASES_GET_CHANNEL } from './packages/maker-shared/src/projectAliasSync.ts';
      export { PROJECT_AUTO_ICON_CHANNEL, PROJECT_ICON_IMAGE_CHANNEL, isProjectImage, isProjectImageDraft, parseAutomaticProjectIcon, parseProjectLetters, defaultProjectLetters, defaultProjectColor, projectDirectoryName } from './packages/maker-shared/src/projectIcons.ts';
      export { redactSensitiveText, requiresAgentErrorConfigurationChange } from './packages/maker-shared/src/errorRedaction.ts';
      export { isHookSchedulerOrigin } from './packages/maker-shared/src/messageSource.ts';
      export { AUTOMATION_USER_MESSAGE_VISUAL_LINE_THRESHOLD, AUTOMATION_USER_MESSAGE_COLLAPSED_LINES, LONG_USER_MESSAGE_VISUAL_LINE_THRESHOLD, LONG_USER_MESSAGE_COLLAPSED_LINES, shouldAutoCollapseUserMessageContent, truncateTextToVisualLines } from './apps/mobile/src/session/userMessageCollapse.ts';
      export { projectHistoryWorkLines } from './packages/maker-shared/src/historyWorkLines.ts';
      export { projectWorkActivities } from './packages/maker-shared/src/workActivityProjection.ts';
      export { buildMessageToolResultPairing, isAgentTaskToolCall, parseMessageToolUse } from './packages/maker-shared/src/messageNormalize.ts';
      export { formatPayloadToolUseSummary } from './packages/maker-shared/src/payloadSummary.ts';
      export { describeToolUse } from './packages/maker-shared/src/toolUseDescriptor.ts';
      export { isToolResultFailureLike } from './packages/maker-shared/src/messagePresentation.ts';
      export { tokenizeThinkingText } from './packages/maker-shared/src/thinkingText.ts';
      export { formatToolRowText, summarizeTodoCardPresentation } from './packages/maker-shared/src/messagePresentation.ts';
      export { formatToolResultCompactionBytes, parseToolResultCompactionMarker } from './packages/maker-shared/src/toolResultCompaction.ts';
      export { TOOL_ROW_VERB_I18N_KEY, INTENT_ROW_VERB_KEY } from './apps/mobile/src/i18n/agentActionVerbKeys.ts';
      export { agentActionRow as englishTool } from './apps/mobile/src/i18n/locales/en/chat.json';
      export { normalizeAnnotationPoint, shouldAppendAnnotationPoint, drawAnnotationStrokes, summarizeAnnotationRegions, ANNOTATION_STROKE_COLOR } from './packages/maker-shared/src/imageAnnotation.ts';
      export { splitRichAnswer, RichAnswerStream, RichInteractionMemory, RichSubmissionController, richResolvedValues, richLabel, richAction, richSendText, richOptions, richRange, richChart, richLinePlot, richVector, richMediaSource, richTableColumns, richTableRows, richDisplay, richSafeUrl, richOpenTarget, richRepeat, richRepeatScope, richCallPreview, richCallOptions, RichCallController, RICH_ANSWER_CALL_CHANNEL, richMarkTools, richMarks, richMarksValue, richNextMarkId } from './packages/maker-shared/src/richAnswer.ts';
      export { groupWorkRuns, isDeliveryProseText, isSteerUserRow, formatDuration } from './packages/maker-shared/src/messageRender.ts';
      export { findMessageTodoInsertions, isAgentPlanToolName, isPlanUserBoundary, applyCodexPlanSnapshotOnDone } from './packages/maker-shared/src/messageRender.ts';
      export { isContinuationMessage, remoteRunInterruptionKey } from './packages/maker-shared/src/syntheticTrigger.ts';
      export { FILE_INLINE_MAX_BYTES } from './packages/device-link/src/fileAccess.ts';
      export { RemoteDesktopViewerSession } from './packages/device-link/src/remoteDesktopViewerSession.ts';
      export { resolveDesktopIceServers, REMOTE_DESKTOP_ICE_CONFIG_PATH } from './packages/device-link/src/remoteDesktopIceConfig.ts';
      export { WOL_WAKE_CHANNEL, parseWolProbeReply, parseWolWakeReply, parseWolPowerReply, resolveSupportedWolPowerActions } from './packages/device-link/src/wol.ts';
      export { DL_REMOTE_TERMINAL_CHANNEL, DL_REMOTE_TERMINAL_EVENT_CHANNEL, parseRemoteTerminalStatusReply, parseRemoteTerminalOpenReply,
        parseRemoteTerminalReadReply, parseRemoteTerminalPushPayload } from './packages/device-link/src/remoteTerminal.ts';
      export { AnsiTerminalBuffer } from './apps/mobile/src/remote-terminal/terminalBuffer.ts';
      export { parseRemoteDesktopSessionsReply, parseRemoteDesktopStandaloneLockReply, REMOTE_DESKTOP_CHANNEL, REMOTE_DESKTOP_MAX_CLIPBOARD_CHARS, REMOTE_DESKTOP_MAX_FRAME_BYTES } from './packages/device-link/src/remoteDesktop.ts';
      export { USER_BUBBLE_PRESETS, bubbleHueColor, parseUserBubblePreference, resolveUserBubbleColors } from './packages/maker-shared/src/userBubbleAppearance.ts';
      export { isOwnUserBubble } from './apps/mobile/src/session/userBubbleOwnership.ts';
      export { sharedTaskAuthorName, sharedTaskAuthorAccountId } from './packages/maker-shared/src/sharedTask.ts';
      export { resolveRemoteInvokeTimeoutMs } from './packages/device-link/src/invokePolicy.ts';
      export { messageCostParts } from './packages/maker-shared/src/usageCostDetails.ts';
      export { formatCompactTokens } from './packages/maker-shared/src/usageFormat.ts';
      export { normalizeUsageCostRows, groupUsageCostRows } from './packages/maker-shared/src/usageCostDetails.ts';
      export { parseOrcaWorkerRoles } from './packages/device-link/src/orcaWorkerRoles.ts';
      export { isLocalOnlyProviderForAgent } from './packages/model-providers/src/provider-identity.ts';
      export { isSubscriptionDirectRoute } from './packages/model-providers/src/classification.ts';
      export { isSubagentResultError, normalizeAgentTaskTerminalStatus } from './packages/maker-shared/src/agentTask.ts';
      export { remotePrStatuses, prStatusQuery, sessionPrUrl, parseSessionPrUrl, prNumberLabel } from './packages/maker-shared/src/sessionPrRefs.ts';
      export { createWorkerLabel, ORCA_PREDEFINED_WORKER_ROLES, ORCA_WORKER_ROLE_MAX_LENGTH } from './packages/maker-shared/src/orcaTeam.ts';
      export { formatRemoteMoney, resolveSessionTotalMoney, normalizeRemoteMoney } from './apps/mobile/src/session/remoteMoney.ts';
      export { readSentPastedTextRanges, readSentSlashCommandRanges } from './apps/mobile/src/session/sentMessageAtoms.ts';
      export { boundAgentReferenceText, readAgentInputReferences } from './packages/maker-shared/src/agentInputProjection.ts';
      export { collectBotMessageTimeGroups, formatBotMessageGroupTime } from './packages/maker-shared/src/botTimeline.ts';
      export { ambiguousBotGroupMentionLabels, findBotGroupMentionQuery, insertBotGroupMention, resolveBotGroupMentions, retainBotGroupTrackedMentions } from './packages/maker-shared/src/botGroupMentions.ts';
      export { botGroupQuoteFromMessage, buildBotGroupQuoteCard, readBotGroupQuoteCard } from './packages/maker-shared/src/botGroupQuote.ts';
      export { resolveHomeAvatarConnection, resolveHomeAvatarNoticeState } from './apps/mobile/src/session/homeAvatarConnection.ts';
      export { isBlockingConnectionIssue, isOptimisticConnectionError, resolveConnectionBannerVisibility, resolveConnectionBannerSyncActionVisibility, resolveHomeDeviceDisconnected } from './apps/mobile/src/components/connectionBannerVisibility.ts';
      export { CONNECTION_NOTICE_DELAY_MS } from './apps/mobile/src/components/connectionNoticeDelay.ts';
      export const managementMessages = ${JSON.stringify(managementMessages)};
      export { classifyMobileHomeNoDevice } from './packages/maker-shared/src/mobileHome.ts';
      export { isMobilePlatform, deviceDisplayName, compareDevicesByName, toDeviceListItems, toDeviceListItem, platformLabel } from './packages/maker-shared/src/deviceList.ts';
      export { buildDeviceManagementSections, DEVICE_MANAGEMENT_OFFLINE_PREVIEW_COUNT, deviceManagementStatusText } from './apps/mobile/src/session/deviceManagementSections.ts';
      export { readChatReplyQuote } from './packages/maker-shared/src/chatReplyQuote.ts';
      export { isSyntheticTriggerText } from './packages/maker-shared/src/syntheticTrigger.ts';
      export { buildTaskDeepLink } from './packages/maker-shared/src/brandIdentity.ts';
      export { isSharedTaskPeer } from './packages/device-link/src/sharedTaskPeer.ts';
      export { hasBotGroupCollection, botGroupMemberLinks, botGroupResourceRef, botGroupChatDataFromResource, BOT_GROUP_CLIENT_PRIMITIVES } from './apps/mobile/src/session/botGroupRemote.ts';
      export { createConversationListState } from './packages/maker-shared/src/chatConversationList.ts';
      export function createRoomMemberSearch(members) {
        return require('./packages/maker-shared/src/botGroupMemberSearch.ts').createBotGroupMemberSearch(members);
      }
      export { createBotGroupMemberSearch } from './packages/maker-shared/src/botGroupMemberSearch.ts';
      export { chatGroupMembership, chatGroupInvitationActor, chatGroupCanInviteBots, sortBotGroupMembers } from './packages/maker-shared/src/botGroupPresentation.ts';
      export { chatGroupNotificationPreference, resolveBotGroupMemberInvitePermission, resolveBotGroupBotInvitePermission,
        BOT_GROUP_MIN_MEMBERS, BOT_GROUP_MAX_MEMBERS, BOT_GROUP_NAME_MAX_CHARS, BOT_GROUP_SLOWMODE_PRESET_SECONDS,
        normalizeBotGroupSlowmodeSeconds } from './packages/maker-shared/src/botGroupChat.ts';
      export { chatGroupMentionRoster, chatGroupOwnerName, sortBotGroupMentionCandidates, botGroupMentionOptions, isActiveBotGroupMember } from './packages/maker-shared/src/botGroupPresentation.ts';
      export { botGroupMemberMentionLabels, botGroupMentionDisplayName, botGroupMentionMember, chatMessageMentions,
        LEGACY_BOT_GROUP_ALL_BOTS_LABELS, splitMobileBotGroupMentionSegments } from './apps/mobile/src/session/botGroupMentions.ts';
      export { BOT_GROUP_ASSISTANT_AVATAR } from './packages/maker-shared/src/botGroupChat.ts';
      export { botGroupListMessage, botGroupListTaskTitle, botGroupActivityAt, chatGroupMemberName } from './packages/maker-shared/src/botGroupPresentation.ts';
      export { botGroupMessageSummaryText, readBotGroupTaskCard, readBotGroupThreadShareCard } from './packages/maker-shared/src/botGroupChat.ts';
      export { HomeDeviceSyncLimiter, readHomeSessionList } from './apps/mobile/src/session/homeDeviceSync.ts';
      export { HOME_LIST_FOCUS_REUSE_MAX_MS } from './apps/mobile/src/session/homeListFreshness.ts';
      export { PeerRecoveryScheduler } from './packages/device-link/src/peerRecoveryScheduler.ts';
      export { INDEFINITE_SNOOZE_UNTIL } from './packages/maker-shared/src/liveTaskPriority.ts';
      export { taskSnoozeOptions, formatTaskSnoozeTime } from './packages/maker-shared/src/taskSnoozeOptions.ts';
      export { parseMobilePiSessionTree } from './apps/mobile/src/session/piSessionTreeModel.ts';
      export { resolveMobileSessionRightStatus } from './apps/mobile/src/session/sessionRightStatus.ts';
      export { mobileSessionBulkPatch } from './packages/maker-shared/src/sessionSelection.ts';
      export { resolveTeammateStatus, isUnreadGroupMentionForSelf } from './packages/maker-shared/src/teammateStatus.ts';
      export { isTeammateTask } from './apps/mobile/src/session/teammateTaskSource.ts';
      export { taskInboxSection, taskInboxWakeAt, taskSnoozeUntil, isTeammateOwnInboxTask, liveTaskPriorityRank } from './packages/maker-shared/src/liveTaskPriority.ts';
      export { remoteSessionDisplayTitle, formatRemoteSessionSidebarTime, buildSessionScheduleIndex, automationGroupKey, inboxAutoRuns } from './packages/maker-shared/src/sessionList.ts';
      export { normalizeScheduleList, normalizeScheduleRuns } from './packages/maker-shared/src/scheduleModel.ts';
      export { historyAfter } from './packages/maker-shared/src/historyAfter.ts';
      export { HistoryViewController } from './packages/maker-shared/src/historyViewController.ts';
      export { historyDetailRevision, historyViewLeaves, isHistoryViewUnavailable } from './packages/maker-shared/src/historyView.ts';
      export { DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1 } from './packages/device-link/src/transport.ts';
      export { exportDeviceFile } from './packages/device-link/src/fileAccess.ts';
      export { readTokenSpeedSnapshot, receiveTokenSpeedSnapshot, emptyRateHistory, recordTokenSpeed, recordRunningTokenRate, RATE_SAMPLE_FRESH_MS } from './packages/maker-shared/src/runningTokenRateHistory.ts';
      export { getSessionListCollapseView } from './packages/maker-shared/src/sessionListCollapse.ts';
      export { sessionTaskProjectIconDirectory } from './packages/maker-shared/src/worktreePaths.ts';
      export { getSessionArchivedActivityAt, getSessionInboxActivityAt, hasPendingSessionInterruption } from './packages/maker-shared/src/sessionActivity.ts';
      export { resolveLoginStage } from './apps/mobile/src/auth/loginSkinLayout.ts';
      export { buildLegacyAttachmentOssRef, parseAttachmentOssRef, isSharedTaskMediaKey } from './packages/device-link/src/attachmentOssRef.ts';
      export { listRemoteMcpForDevice, runRemoteMcpAction, inferMcpDefaultsFromUrl, isValidMcpHeaderName } from './apps/mobile/src/settings/remoteMcpManagement.ts';
      export { COMPATIBLE_REMOTE_REALTIME_PROTOCOLS, COMPATIBLE_REMOTE_SPEECH_PROTOCOLS, classifyRemoteVoiceSettingsError,
        parseRemoteVoiceSettingsResult, isRemoteVoiceSettingsV2, isRemoteVoiceSettingsV3, supportsRealtimeSpeed,
        visibleRemoteVoiceModels, visibleRemoteSpeechModels, remoteSpeechModelKey, remoteVoiceModelKey,
        findRemoteVoiceModel, findRemoteSpeechModel, buildSelectionForModel, buildSpeechSelectionForModel,
        resolveRemoteVoiceOptions, findRecommendedRemoteTierModel, VOICE_SPEED_PRESETS, parseRemoteVoiceVoicesResult }
        from './apps/mobile/src/voice-call/mobileVoiceSettingsModel.ts';
      export { mobileRelayAuthCrypto } from './apps/mobile/src/device-link/relayAuthCrypto.ts';
      export { createRelaySigningKey, isRelayPublicKey, relayPublicKeyOf, RelayFrameAuthenticator } from './packages/device-link/src/selfHostedRelayAuth.ts';
      export { createRelayJoinIdentity, normalizeRelayBaseUrl, fetchRelayCertificates, acceptRelayDeviceCert, parseRelayJoinLink,
        isRelayLinkForOtherAccount, fetchRelayInfo, submitRelayPairRequest, waitForRelayApproval } from './packages/device-link/src/selfHostedRelay.ts';
      export { parseRelayAccountOffers, parseRelayAccountJoinBoard, serializeRelayAccountJoinBoard, RELAY_ACCOUNT_INVITE_WAIT_MS,
        RELAY_ACCOUNT_ACK_WAIT_MS, RELAY_JOIN_PREFERENCE, RELAY_OFFERS_PREFERENCE } from './packages/device-link/src/relayAccountDirectory.ts';
      export { RoutedDeviceLinkClient } from './packages/device-link/src/routedClient.ts';
      export { DeviceLinkClient } from './packages/device-link/src/client.ts';
      export { permissionModeOrAsk } from './packages/maker-shared/src/permissionMode.ts';
      export { questionToolImageRefs } from './packages/maker-shared/src/payloadSummary.ts';
      export { findAskQuestionContextTarget, buildAskUserFollowUpIndex, formatAsyncQuestionReplyDisplay, formatAsyncQuestionSupplement, isAnsweredAsyncQuestionClientId, isAsyncQuestionReplyClientId, asyncQuestionReplyDisplayText, normalizeAskQuestions, normalizeAskSkippedKeys, classifyAskUserCard, answerKey, askQuestionOptions, askAnswerError, encodeMultiSelectAnswer, selectionFromAnswer, buildPermissionReviewPresentation } from './packages/maker-shared/src/interaction.ts';
      export { readRemoteTextSnapshot, reconcileRemoteText, consumeRemoteSessionSync } from './packages/maker-shared/src/remoteTextStream.ts';
      export { isTurnContinuationBoundaryEvent } from './packages/maker-shared/src/turnContinuation.ts';
      export { providerMonogram, buildMobileModelSections, flattenProviderSections, isSelectedSourceDisconnected } from './apps/mobile/src/session/providerModelSections.ts';
      export { actualSourceIdForModel, nativeDefaultSourceId, getModel, chatEligibleSourcesForModel, modelSupportsFastMode } from './packages/model-providers/src/registry.ts';
      export { orderEffortsForDisplay } from '@cindy/model-providers/effort-resolution';
      export { unifiedModelEntries, resolveStoredModelEntry } from '@cindy/model-providers/unified-selection';
      export { withEffectiveModelContextWindows, remoteInvocationModels } from '@cindy/model-providers/remote-models';
      export { modelBrand as resolveModelBrand } from '@cindy/model-providers/model-brand';
      export { isCustomRoutedProvider } from './packages/model-providers/src/provider-identity.ts';
      export { isModelVisible, resolveModelIconKind } from './packages/model-providers/src/sections.ts';
      export { mobileUnifiedEntries, listedMobileEntries, resolveMobileModelConfig, sameConfiguration, addModelFavorite, matchesEntry, modelKey } from './apps/mobile/src/session/unifiedMobileModels.ts';
      export { modelNeedsReselection } from './apps/mobile/src/session/modelReselection.ts';
      export { quickSpeedOf, quickSpeedFast, subtitleWithoutEffort } from './apps/mobile/src/session/modelQuickConfig.ts';
      export { mobileCostMarks, mobileQuotaSource, mobileCycleQuota, mobileWeeklyQuota, quotaCountdown, mobileProviderAccountTitle } from './apps/mobile/src/session/mobileModelRowPresentation.ts';
      export { PLUGIN_ENGINE_AGENT_KIND, PLUGIN_ENGINE_PROVIDER_PREFIX, isPluginEngineProviderId, isPluginEngineSessionKind, pluginEngineKeyFromProviderId, pluginEngineHostRoutedProviderId, MOBILE_SOURCE_ROUTE_PROVIDER_PREFIX, isMobileSourceRouteProviderId } from './apps/mobile/src/session/pluginEngineIdentity.ts';
      export { parseCompanionModelGroups, MODEL_GROUP_EFFORTS } from './apps/mobile/src/session/companionProfileData.ts';
      export { MODEL_FAVORITES_GET, MODEL_FAVORITES_APPLY, MODEL_FAVORITES_CHANGED, parseModelFavorites, MODEL_GROUP_FAVORITE_PROVIDER_ID, MODEL_GROUP_FAVORITE_WIRE_AGENT, PLUGIN_ENGINE_FAVORITE_WIRE_AGENT, agentDeviceFavoriteSource, parseAgentDeviceFavoriteSource, parseProviderShareFavoriteSource } from './packages/device-link/src/modelFavorites.ts';
      export { pickPluginEngineWeeklyQuota, effectivePluginWindowMinutes } from './packages/maker-shared/src/pluginEngineQuota.ts';
      export { quotaLevelFromRemaining } from './packages/maker-shared/src/quotaLevel.ts';
      export { resolveProviderLogoKind, isProviderLogoKind, PROVIDER_LOGO_PATHS, MODEL_SPECTRUM_COLORS,
        CINDY_MARK_TRANSFORM, CINDY_MARK_PATH, CINDY_MARK_EARRING_PATH, CINDY_MARK_EARRING_COLOR } from './packages/model-providers/src/providerBranding.ts';
      export { OPENAI_PROVIDER_PATH, ANTHROPIC_PROVIDER_PATH, XD_SYMBOL_PATHS, XD_VIEW_BOX } from './apps/mobile/src/components/vendorIconPaths.ts';
      export { resolveProviderSvgColorScheme } from './apps/mobile/src/session/resolveProviderSvgColorScheme.ts';
      export { PROTOCOL_VERSION, providerPickerListArgs, isScopedPeer, CONTROLLER_CAPABILITY_PLUGIN_ENGINE_SWITCH_INTENT_V1, CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1, CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1 } from './packages/device-link/src/protocol.ts';
      export { readVoiceCallRecord } from './apps/desktop/src/shared/voiceConversation.ts';
      export { dbToMakerAgentKind, dbToMakerEngineKind } from './apps/desktop/src/shared/agentKindConversion.ts';
      export { BOT_AVATAR_MAX_BYTES, isManagedBotAvatarUrl } from './apps/desktop/src/shared/botAvatarValue.ts';
      export { sniffMediaMime } from './apps/desktop/src/main/cindy-media/sniffMediaMime.ts';
      export { classifyChatPathLinkTarget, classifyInlineCodePathCandidate, findBareFilePathMatch, resolveChatAbsPath, toWorkdirRel } from './apps/mobile/src/session/chatPathCandidate.ts';
      export { mobileMarkdownImageUrlForWorkdir, mobileMarkdownManagedImagePreviewUrl } from './apps/mobile/src/session/markdownImageSource.ts';
      export { buildMessageContentLayout } from './apps/mobile/src/session/messageContentLayout.ts';
      export { richVisualStyle } from './packages/maker-shared/src/richAnswer.ts';
      export { getFileVisualKind } from './packages/maker-shared/src/filePresentation.ts';
      export { isPayloadDesktopLocalMediaUrl } from './packages/maker-shared/src/payloadSummary.ts';
      export { buildMobileVoiceDictionaryEntryViews, isFresherSameHostMobileVoiceDictionarySnapshot } from './apps/mobile/src/session/mobileVoiceDictionarySnapshot.ts';
      export { DEVICE_LINK_VOICE_DICTIONARY_GET_CHANNEL, DEVICE_LINK_MEDIA_FETCH_CHANNEL } from './packages/maker-shared/src/deviceLinkContract.ts';
      export { REMOTE_RESOURCE_PROTOCOL_VERSION, REMOTE_RESOURCE_INVOKE_CHANNEL, resolveRemoteText } from './packages/device-link/src/remoteResources.ts';
      export { COMPANION_IMPORT_BOTS_PRIMITIVE, COMPANION_IMPORT_CHUNK_PRIMITIVE, COMPANION_IMPORT_GROK_BOT_PRIMITIVE, compactCompanionImportSelection, companionImportIssueKey, companionImportReasonKey, remoteCompanionImportApi, toggleCompanionImportEntries } from './packages/maker-shared/src/companionImport.ts';
      export { projectGiftCardPreview, projectGiftCardRedemption, giftCardCodeFromInput, giftCardCodeRegion, giftCardFaceName } from './packages/maker-shared/src/giftCard.ts';
      export { giftCardAmountLabel } from './packages/maker-shared/src/giftCardAmount.ts';
      export { HTML_SNAPSHOT_CSP, withSnapshotHtmlCsp } from './packages/maker-shared/src/htmlPreviewCsp.ts';
      export { HTML_SNAPSHOT_MAX_ENTRIES, HTML_SNAPSHOT_MAX_BYTES } from './apps/mobile/src/session/htmlDirectorySnapshot.ts';
      export { publishGroupInvite } from './apps/mobile/src/chat/publishGroupInvite.ts';
      export { uploadPublicAvatar, GROUP_AVATAR_MAX_BYTES } from './apps/mobile/src/chat/publicAvatarUpload.ts';
      export { formatShareExpiry, shareableProviders } from './apps/mobile/src/provider-share/providerShareManagementPresentation.ts';
      export { authApiBaseUrl, deviceLinkApiBaseUrl, chatApiBaseUrl, shareBaseUrl, ossApiBaseUrl } from './config/endpoint.json';
    `,
  },
  banner: { js: "import systemDateTime from '@ohos.systemDateTime'; import harmonyUrl from '@ohos.url'; " +
    "const harmonyNow = () => systemDateTime.getUptime(systemDateTime.TimeType.ACTIVE); " +
    "const harmonyURL = harmonyUrl.URL; const harmonySearchParams = harmonyUrl.URLParams;" },
  define: { 'performance.now': 'harmonyNow', URL: 'harmonyURL', URLSearchParams: 'harmonySearchParams', '__DEV__': 'false' },
  inject: [fileURLToPath(new URL('abort-controller.mjs', import.meta.url))],
  metafile: true, bundle: true, format: 'esm', target: 'es2021', minifyWhitespace: true, legalComments: 'none',
  nodePaths: [fileURLToPath(new URL('node_modules', import.meta.url))],
  outfile: 'apps/harmony/entry/src/main/ets/services/protocol.generated.js',
  plugins: [{
    name: 'cindy-workspace',
    setup(b) {
      b.onResolve({filter:/^@cindy\/device-link$/}, ({importer}) =>
        matchesImporter(importer, '/agent-net/src/portableBytes.ts') ? {path:resolve(root,'packages/device-link/src/selfHostedRelayAuth.ts')} : undefined);
      b.onResolve({filter:/^@cindy\/plugin-protocol$/}, ({importer})=>
        matchesImporter(importer, '/pluginManagementTypes.ts') ? {path:resolve(root,'packages/plugin-protocol/src/toolUi.ts')}:undefined);
      b.onResolve({filter:/^@cindy\/auth-client$/}, ({importer})=>
        matchesImporter(importer, '/authOwnerGeneration.ts') ? {path:resolve(root,'packages/auth-client/src/accountMetadata.ts')}:undefined);
      b.onResolve({filter:/^@cindy\/device-link$/}, ({importer})=>matchesImporter(importer, '/pluginManagementClient.ts') ?
        {path:'plugin-channels',namespace:'harmony'}:undefined);
      b.onLoad({filter:/^plugin-channels$/,namespace:'harmony'},()=>({resolveDir:root,contents:
        "export {isSharedTaskPeer} from './packages/device-link/src/sharedTaskPeer'; export {isProviderSharePeer} from './packages/device-link/src/providerSharePeer'; export {REMOTE_RESOURCE_INVOKE_CHANNEL,REMOTE_RESOURCE_MANIFEST_CHANNEL} from './packages/device-link/src/remoteResources';"}));
      b.onResolve({filter:/^expo-crypto$/}, ({importer}) => matchesImporter(importer, '/relayAuthCrypto.ts')
        ? {path:'relay-random',namespace:'harmony'} : undefined);
      b.onLoad({filter:/^relay-random$/,namespace:'harmony'}, () => ({contents:
        "import crypto from '@ohos.security.cryptoFramework';export const getRandomBytes=size=>crypto.createRandom().generateRandomSync(size).data;"}));
      b.onResolve({ filter: /^@ohos\.security\.cryptoFramework$/ }, ({path}) => ({ path, external: true }));
      b.onResolve({filter:/^@cindy\/device-link$/}, ({importer}) => matchesImporter(importer, '/remoteMcpManagement.ts')
        ? {path:resolve(root,'packages/device-link/src/deviceRemoteSettings.ts')} : undefined);
      b.onResolve({filter:/^@cindy\/device-link$/}, ({importer})=>matchesImporter(importer, '/MobileVoiceCallController.ts') ||
        matchesImporter(importer, '/mobileVoiceSettingsModel.ts') ?
        {path:'voice-call-link',namespace:'harmony'}:undefined);
      b.onLoad({filter:/^voice-call-link$/,namespace:'harmony'},()=>({resolveDir:root,contents:
        "export * from './packages/device-link/src/voiceCall'; export { remoteVoiceExitIntent } from './packages/device-link/src/voiceExitIntent';"}));
      b.onResolve({filter:/^@cindy\/voice-input-core$/}, ({importer}) =>
        matchesImporter(importer, '/MobileVoiceCallController.ts') ? {path:resolve(root,'packages/voice-input-core/src/SpeakerGate.ts')} : undefined);
      b.onResolve({filter:/^\.\/pluginEngines$/}, ({importer}) =>
        matchesImporter(importer, '/providerModelSections.ts') ? {path:resolve(root,'apps/mobile/src/session/pluginEngineIdentity.ts')} : undefined);
      b.onResolve({filter:/^@\/session\/pluginEngines$/}, ({importer}) =>
        matchesImporter(importer, '/providerShareManagementPresentation.ts') ? {path:resolve(root,'apps/mobile/src/session/pluginEngineIdentity.ts')} : undefined);
      b.onResolve({filter:/^\.\/sourceRouteProviders$/}, ({importer}) =>
        matchesImporter(importer, '/mobileModelRowPresentation.ts') ? {path:resolve(root,'apps/mobile/src/session/pluginEngineIdentity.ts')} : undefined);
      b.onResolve({filter:/^@\/device-link\/remoteResources$/}, ({importer}) =>
        matchesImporter(importer, '/companionProfileData.ts') ? {path:'companion-remote-resources',namespace:'harmony'} : undefined);
      b.onLoad({filter:/^companion-remote-resources$/,namespace:'harmony'}, () => ({contents:'export function normalizeRemoteCollectionItems() { return []; }'}));
      b.onResolve({filter:/^@\/api\/expoAndroidDnsFailure$/}, () => ({path:resolve(root,'apps/mobile/src/api/expoAndroidDnsFailure.ts')}));
      b.onResolve({filter:/^@\/debug\/mobileDebugLog$/}, ({importer})=>
        matchesImporter(importer, '/mobileVoiceDiagnostics.ts') ? {path:'voice-diagnostic',namespace:'harmony'}:undefined);
      b.onLoad({filter:/^voice-diagnostic$/,namespace:'harmony'},()=>({contents:'export function mobileDebugLog() {}'}));
      b.onResolve({filter: /^@cindy\//}, ({path}) => {
        const [, name, ...subpath] = path.split('/');
        const dir = resolve(root, 'packages', name);
        const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
        const target = pkg.exports?.[subpath.length ? './' + subpath.join('/') : '.'] ?? pkg.main;
        return { path: resolve(dir, typeof target === 'string' ? target : target.import ?? target.default) };
      });
    }
  }]
});

const rawDir = resolve(root, 'apps/harmony/entry/src/main/resources/rawfile');
mkdirSync(rawDir, { recursive: true });
const source = readFileSync(resolve(root, 'apps/mobile/src/session/richContentAssets.generated.ts'), 'utf8').replace(/\r\n/g, '\n');
const inventory = JSON.parse(readFileSync(resolve(root, 'docs/legal/vendor/harmony-asset-licenses.json'), 'utf8'));
if (createHash('sha256').update(source).digest('hex') !== inventory.assetSha256) {
  throw new Error('Update the Harmony asset license inventory for the changed mobile rich-content bundle');
}
const sbom = JSON.parse(readFileSync(resolve(root, legalFiles['mobile-harmony.spdx.json']), 'utf8'));
const packages = new Set(sbom.packages.map(pkg => pkg.name + '@' + pkg.versionInfo));
for (const pkg of inventory.packages) {
  if (!packages.has(pkg.name + '@' + pkg.version)) throw new Error('Regenerate Harmony SBOM for ' + pkg.name);
}
for (const [input, usage] of Object.entries(Object.values(bundle.metafile.outputs)[0].inputs)) {
  if (!usage.bytesInOutput || !input.includes('node_modules/')) continue;
  let dir = dirname(resolve(root, input));
  let pkg;
  while (dirname(dir) !== dir && dir !== root) {
    if (existsSync(resolve(dir, 'package.json'))) {
      const manifest = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
      if (manifest.name && manifest.version) { pkg = manifest; break; }
    }
    dir = dirname(dir);
  }
  if (!pkg) throw new Error('Missing package identity for ' + input);
  if (!packages.has(pkg.name + '@' + pkg.version)) throw new Error('Missing Harmony HAP notice for ' + input);
}
const legalDir = resolve(rawDir, 'legal');
mkdirSync(legalDir, { recursive: true });
for (const [name, relative] of Object.entries(legalFiles)) copyFileSync(resolve(root, relative), resolve(legalDir, name));
const visualAssets = Object.fromEntries(source
  .split('\n').flatMap(line => {
    const m = /^export const (MOBILE_\w+) = (".*");$/.exec(line);
    return m ? [[m[1], JSON.parse(m[2])]] : [];
  }));
const drawio = readFileSync(resolve(root,'apps/desktop/src/renderer/vendor/drawio/viewer-static.min.js'),'utf8');
const mermaid = visualAssets.MOBILE_MERMAID_JS || gunzipSync(readFileSync(resolve(root,'apps/mobile/assets/webview-runtimes/mermaid.cgz'))).toString('utf8');
for (const kind of ['math','diagram','drawio']) {
  const math = kind === 'math';
  const library = kind==='drawio' ? drawio : math ? visualAssets.MOBILE_KATEX_JS : mermaid;
  if (!library) throw new Error('Missing mobile visual assets');
  const render = kind==='drawio'
    ? "root.textContent='';const el=document.createElement('div');root.appendChild(el);el.setAttribute('data-mxgraph',JSON.stringify({xml:text,nav:true,resize:true,toolbar:'zoom layers pages','dark-mode':dark?'1':'0','check-visible-state':false}));GraphViewer.createViewerForElement(el);"
    : math
    ? "window.katex.render(text,root,{displayMode:true,throwOnError:false,trust:false,strict:'warn'});"
    : "mermaid.initialize({startOnLoad:false,securityLevel:'strict',theme:dark?'dark':'default',flowchart:{htmlLabels:false},maxTextSize:50000}); const out=await mermaid.render('diagram'+revision,text); if(seq===revision) root.innerHTML=out.svg;";
  const html = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:; font-src data:">' +
    '<style>html,body{margin:0;background:transparent;font:15px sans-serif}#root{overflow:auto;overflow-wrap:anywhere}svg{max-width:100%;height:auto}pre{white-space:pre-wrap}' +
    (math ? visualAssets.MOBILE_KATEX_CSS : '') + '</style><div id="root"></div><script>' + (kind==='drawio'?'var mxLoadResources=false;var mxLoadStylesheets=false;':'') + library.replace(/<\/script/gi,'<\\/script') +
    '</script><script>let seq=0;window.paint=async function(text,ink,dark){const revision=++seq;const root=document.getElementById("root");root.textContent=text;root.style.color=ink;try{' +
    render + '}catch{if(seq===revision)root.textContent=text;}};</script>';
  writeFileSync(resolve(rawDir,'answer-'+kind+'.generated.html'),html);
}

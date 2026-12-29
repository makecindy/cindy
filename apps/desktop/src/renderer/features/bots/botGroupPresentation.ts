import {
  BOT_GROUP_MAX_MEMBERS,
  BOT_GROUP_MIN_MEMBERS,
  type BotGroupErrorCode,
  type BotGroupMessageView,
  type BotGroupNoticeCode,
} from '../../../shared/botGroupChat';
import { botGroupErrorVariant, botGroupNoticeVariant } from '@cindy/maker-shared/botGroupPresentation';

export {
  BOT_GROUP_JOIN_SUMMARY_NAMES,
  botGroupComposerPlanState,
  botGroupNewMessageCount,
  botGroupMemberNames,
  botGroupPathBasename,
  botGroupPlanFilePath,
  botGroupPlanFollowUp,
  botGroupPreviewLine,
  botGroupSidebarPlanPreview,
  canMentionAllInBotGroup,
  collapseBotGroupMemberJoined,
  continuableRoundEndId,
  currentBotGroupPlanStep,
  findFirstUnreadBotGroupMessageId,
  hasUnreadBotGroupMessages,
  isActiveBotGroupMember,
  isBotGroupDivisionBlocked,
  isRunningBotGroupSidebarPreview,
  mergeBotGroupMessages,
  groupOwnBotGroupMessageFailures,
  projectBotGroupExecutionFailures,
  mergeBotGroupPlans,
  openBotGroupPlan,
  botGroupActivityAt,
  type BotGroupComposerPlanState,
  type BotGroupMentionContextInput,
  type BotGroupPlanFollowUp,
  type BotGroupSidebarPlanPreview,
  type BotGroupUnreadBoundary,
} from '@cindy/maker-shared/botGroupPresentation';

export { BOT_GROUP_MAX_MEMBERS, BOT_GROUP_MIN_MEMBERS };

export const BOT_GROUP_SETTINGS_PARAM = 'groupSettings';
export const BOT_GROUP_SETTINGS_PAGE_PARAM = 'groupSettingsPage';

export function botGroupErrorKey(errorCode: BotGroupErrorCode | null | undefined, fallback: string): string {
  if (errorCode === 'PROJECT_NOT_REGISTERED') return 'bots.groupChat.settings.projectDirNotRegistered';
  if (errorCode === 'STOP_OWNERSHIP_UNKNOWN') return 'bots.groupChat.errors.stopOwnershipUnknown';
  if (errorCode === 'REVISION_CONFLICT') return 'bots.groupChat.errors.revisionConflict';
  if (errorCode === 'NOTHING_TO_STOP') return 'bots.groupChat.errors.nothingToStop';
  const variant = botGroupErrorVariant(errorCode);
  return variant ? `bots.groupChat.errors.${variant}` : fallback;
}

export function botGroupNoticeKey(code: BotGroupNoticeCode | null, planScoped: boolean): string | null {
  const variant = botGroupNoticeVariant(code, planScoped);
  return variant ? `bots.groupChat.notice.${variant}` : null;
}

export function collectBotGroupSharedReplies(
  messages: readonly BotGroupMessageView[],
  threadRootId?: string,
): Map<string, { messageId: string; bySelf: boolean }> {
  const shares = new Map<string, { messageId: string; bySelf: boolean }>();
  for (const message of messages) {
    const share = message.threadShare;
    if (share?.status !== 'available') continue;
    if (threadRootId !== undefined && share.threadRootId !== threadRootId) continue;
    const bySelf = message.authorKind === 'user' && message.isSelf !== false;
    if (!shares.has(share.messageId) || bySelf) shares.set(share.messageId, { messageId: message.id, bySelf });
  }
  return shares;
}

import { deviceDisplayName, type DeviceNameSource } from './deviceList.js';
import { RichAnswerStream, splitRichAnswer, richMarkdown, richString, richLabel, richResolvedValues, richChart, richOptions, richCalculationUnavailable } from './richAnswer.js';
import { readBotGroupProcessCard } from './botGroupProcess.js';
import { filterBotGroupMentionCandidates, SCHEDULED_GROUP_DELIVERY_NAMESPACE } from './botGroupMentions.js';
import { readBotGroupQuoteCard } from './botGroupQuote.js';
import { readBotGroupLiveTaskCard, readBotGroupTaskCard } from './botGroupTask.js';
import { isPrHost } from './sessionPrRefs.js';
import { isOwnBotGroupWork, isRelevantBotGroupFailure } from './teammateStatus.js';
import {
  BOT_GROUP_ASSISTANT_NAME,
  botGroupFollowedRootIds,
  botGroupMessageHeadline,
  botGroupOwnWords,
  type botGroupThreadMentionReads,
  isBotGroupPlanOpen,
  isBotGroupCapabilityNoticeCode,
  readBotGroupAssistantNotice,
  readBotGroupCapabilityNotice,
  readBotGroupRuntimeFailureReason,
  readBotGroupThreadShareCard,
  readImportedBotGroupRuntimeFailureCode,
  stripBotGroupAttachmentLinks,
  type BotGroupAuthorKind,
  type BotGroupDetail,
  type BotGroupErrorCode,
  type BotGroupExecutionFailureView,
  type BotGroupInvitePermission,
  type BotGroupMention,
  type BotGroupMemberView,
  canMemberUseBotGroupInvitePermission,
  type BotGroupMessageView,
  type BotGroupNoticeCode,
  type BotGroupPlanStepView,
  type BotGroupPlanView,
  type BotGroupReplyMode,
  type BotGroupRoundView,
  type BotGroupSummary,
  type BotGroupThreadCodeRef,
  type BotGroupThreadRootKind,
  type BotGroupThreadSummary,
} from './botGroupChat.js';

export interface GroupAssistantComputerDirectoryEntry extends DeviceNameSource {
  online?: boolean;
  isSelf?: boolean;
}

export interface GroupAssistantComputerOptionsConfig {
  registeredIds?: ReadonlySet<string> | null;
  selectedId?: string | null;
  selfDeviceId?: string | null;
}

export interface GroupAssistantComputerOption {
  id: string;
  name: string;
  isSelf: boolean;
  online: boolean | null;
}

export function groupAssistantComputerOptions(
  computers: readonly { id: string; name: string }[] | undefined,
  directory: readonly GroupAssistantComputerDirectoryEntry[] | null,
  unnamed: string,
  config?: GroupAssistantComputerOptionsConfig,
): GroupAssistantComputerOption[] | undefined {
  if (!computers) return undefined;
  const byId = new Map(directory?.map(device => [device.deviceId, device]));
  const selfId = config?.selfDeviceId?.trim() || directory?.find(device => device.isSelf)?.deviceId || null;
  const selectedId = config?.selectedId?.trim() || null;
  const registeredIds = config?.registeredIds ?? null;

  let kept = computers;
  if (registeredIds !== null) {
    const filtered = computers.filter(({ id }) =>
      registeredIds.has(id) || (selectedId !== null && id === selectedId) || (selfId !== null && id === selfId),
    );
    if (filtered.length > 0) kept = filtered;
  }

  const peers = kept.map(({ id, name }) => {
    const entry = byId.get(id);
    const known = entry?.name?.trim();
    const isSelf = Boolean(entry?.isSelf || (selfId !== null && id === selfId));
    const online = typeof entry?.online === 'boolean' ? entry.online : null;
    return { deviceId: id, name: known && known !== id ? known : name, isSelf, online };
  });

  const rank = (peer: { isSelf: boolean; online: boolean | null }) =>
    peer.isSelf ? 0 : peer.online === true ? 1 : peer.online === null ? 2 : 3;

  return peers
    .map((peer, index) => ({
      index,
      rank: rank(peer),
      option: {
        id: peer.deviceId,
        name: deviceDisplayName(peer.deviceId, peer.name, unnamed, peers),
        isSelf: peer.isSelf,
        online: peer.online,
      },
    }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ option }) => option);
}

interface ChatGroupNamedMember {
  id: string; kind: string; state: string; name: string; ownerActorId?: string; ownerName?: string; assistant?: boolean;
  nickname?: string | null; orgName?: string | null; showOrgName?: boolean;
}

export const BOT_GROUP_ORG_SEPARATOR = ' · ';

export function chatGroupHumanDisplayName(member: {
  name: string;
  actorKind?: string;
  kind?: string;
  nickname?: string | null;
  orgName?: string | null;
  showOrgName?: boolean;
}): string {
  const name = member.name.trim();
  const kind = member.actorKind ?? member.kind;
  if (kind && kind !== 'human') return name;
  if (member.nickname?.trim() || member.showOrgName !== true) return name;
  const org = member.orgName?.trim();
  if (!org) return name;
  const suffix = `${BOT_GROUP_ORG_SEPARATOR}${org}`;
  return name.endsWith(suffix) ? name : `${name}${suffix}`;
}

export function chatGroupOwnedCompanionLabels(
  member: Pick<BotGroupMemberView, 'actorKind' | 'assistant' | 'isOwned' | 'ownerName' | 'name' | 'nickname' | 'displayName'>,
): string[] {
  const owner = member.actorKind === 'bot' && member.assistant !== true ? member.ownerName?.trim() : '';
  if (!owner) return [];
  const name = member.name.trim();
  const raw = member.nickname?.trim() || member.displayName?.trim();
  return raw === name || !name.endsWith(` (${owner})`) ? [chatGroupQualifiedName(name, owner)] : [];
}

export function chatGroupMentionRoster(
  members: readonly BotGroupMemberView[], conversationKind?: 'direct', assistantEnabled = true,
): Array<BotGroupMemberView & { aliases?: string[] }> {
  const roster: Array<BotGroupMemberView & { aliases?: string[] }> = [];
  for (const member of members) {
    if ((conversationKind === 'direct' && member.isSelf) || (!assistantEnabled && member.assistant)) continue;
    const name = chatGroupHumanDisplayName(member);
    const aliases = chatGroupOwnedCompanionLabels(member);
    const displayMember = name === member.name ? member : { ...member, name, displayName: member.name };
    roster.push(aliases.length ? { ...displayMember, aliases } : displayMember);
  }
  return roster;
}

export function canMentionBotGroupMember(
  member: BotGroupMemberView | null | undefined,
  options: { assistantEnabled?: boolean; direct?: boolean; readOnly?: boolean } = {},
): member is BotGroupMemberView {
  if (!member || options.direct || options.readOnly) return false;
  if (member.isSelf === true) return false;
  if (member.assistant === true && !options.assistantEnabled) return false;
  return isActiveBotGroupMember(member) && Boolean(member.botId && member.name.trim());
}

export function botGroupRichAnswerMentions(input: {
  direct?: boolean;
  assistantEnabled?: boolean;
  authorKind?: BotGroupAuthorKind;
  authorBotId?: string | null;
  members: readonly BotGroupMemberView[];
}): BotGroupMention {
  const empty: BotGroupMention = { all: false, botIds: [] };
  if (input.direct || input.authorKind !== 'bot' || !input.authorBotId) return empty;
  const member = input.members.find(candidate => candidate.botId === input.authorBotId);
  return canMentionBotGroupMember(member, { direct: input.direct, assistantEnabled: input.assistantEnabled })
    ? { all: false, botIds: [input.authorBotId] } : empty;
}

export function botGroupMentionMemberRoleBadge(
  member: Pick<BotGroupMemberView, 'actorKind' | 'assistant' | 'role'>,
): 'owner' | 'admin' | 'buddy' | 'assistant' | null {
  if (member.assistant) return 'assistant';
  if (member.actorKind === 'bot') return 'buddy';
  return member.role === 'owner' || member.role === 'admin' ? member.role : null;
}

export type BotGroupMentionOption = {
  label: string;
  dividerBefore?: boolean;
  recommended?: 'thread' | 'recent';
} & (
  | { kind: 'all' | 'allBots' }
  | {
      kind: 'member';
      member: BotGroupMemberView;
      badge?: ReturnType<typeof botGroupMentionMemberRoleBadge>;
      ownBuddy?: true;
    }
);

export interface BotGroupMentionContextMessage {
  id?: string;
  authorBotId?: string | null;
  authorName?: string;
  authorKind?: string;
  isSelf?: boolean;
  deleted?: boolean;
  kind?: string;
  mentions?: { all: boolean; allBots?: boolean; botIds: string[] };
  title?: string | null;
  content?: string;
  quote?: { messageId?: string; authorName?: string } | null;
  threadPreview?: {
    replies?: ReadonlyArray<{ authorBotId?: string | null }>;
  };
}

export interface BotGroupMentionContextInput {
  mode?: 'group' | 'thread';
  messages?: readonly BotGroupMentionContextMessage[];
  rootMessage?: BotGroupMentionContextMessage | null;
  quoteAuthorBotId?: string | null;
  quoteMessageId?: string | null;
  quoteAuthorName?: string | null;
  activeSpeakerIds?: readonly (string | null | undefined)[];
  topicText?: string | null;
}

const MAX_THREAD_CONTEXT_MENTIONS = 8;
const MAX_GROUP_CONTEXT_MENTIONS = 6;
const MAX_THREAD_CONTEXT_MESSAGES = 50;
const MAX_GROUP_CONTEXT_MESSAGES = 20;
const ASCII_SUBJECT_LABEL_RE = /^[a-z0-9_.\s-]+$/i;
const ASCII_WORD_CHAR_RE = /[a-z0-9_]/i;

function normalizeMentionSubject(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function memberPlainSubjectNames(member: BotGroupMemberView): string[] {
  const names: string[] = [];
  const raw = member.name.trim();
  const suffix = member.actorKind === 'human' && member.showOrgName && member.orgName
    ? `${BOT_GROUP_ORG_SEPARATOR}${member.orgName.trim()}`
    : member.actorKind === 'bot' && member.ownerName?.trim()
      ? ` (${member.ownerName.trim()})`
      : '';
  const base = suffix && raw.endsWith(suffix) ? raw.slice(0, -suffix.length).trim() : raw;
  for (const candidate of [base, member.nickname?.trim(), member.displayName?.trim()]) {
    if (!candidate) continue;
    const normalized = normalizeMentionSubject(candidate);
    if (Array.from(normalized).length >= 2 && !names.includes(normalized)) {
      names.push(normalized);
    }
  }
  return names;
}

function textMentionsSubjectLabel(text: string, label: string): boolean {
  if (!text || !label) return false;
  if (!ASCII_SUBJECT_LABEL_RE.test(label)) return text.includes(label);
  let start = text.indexOf(label);
  while (start >= 0) {
    const before = start > 0 ? text[start - 1] ?? '' : '';
    const after = text[start + label.length] ?? '';
    if (!ASCII_WORD_CHAR_RE.test(before) && !ASCII_WORD_CHAR_RE.test(after)) return true;
    start = text.indexOf(label, start + 1);
  }
  return false;
}

export function collectBotGroupMentionContextIds(
  members: readonly BotGroupMemberView[],
  context?: BotGroupMentionContextInput | null,
): string[] {
  if (!context || members.length === 0) return [];
  const mode = context.mode === 'thread' ? 'thread' : 'group';
  const limit = mode === 'thread' ? MAX_THREAD_CONTEXT_MENTIONS : MAX_GROUP_CONTEXT_MENTIONS;
  const byId = new Map<string, BotGroupMemberView>();
  const activeMembers: BotGroupMemberView[] = [];
  for (const member of members) {
    if (!isActiveBotGroupMember(member)) continue;
    activeMembers.push(member);
    if (member.isSelf === true) continue;
    byId.set(member.botId, member);
    if (member.actorId && member.actorId !== member.botId) byId.set(member.actorId, member);
  }
  if (byId.size === 0) return [];

  const ordered: string[] = [];
  const seen = new Set<string>();
  const addId = (rawId: string | null | undefined) => {
    if (!rawId || ordered.length >= limit) return;
    const member = byId.get(rawId);
    if (!member || seen.has(member.botId)) return;
    seen.add(member.botId);
    ordered.push(member.botId);
  };

  const rawMessages = context.messages ?? [];
  const root = context.rootMessage && context.rootMessage.deleted !== true ? context.rootMessage : null;
  const messageAuthorById = new Map<string, string>();
  for (const message of rawMessages) {
    if (message.id && message.authorBotId) messageAuthorById.set(message.id, message.authorBotId);
  }
  if (root?.id && root.authorBotId) messageAuthorById.set(root.id, root.authorBotId);

  const uniqueMemberByExactName = new Map<string, string | null>();
  for (const member of activeMembers) {
    for (const raw of [member.name, member.displayName, member.nickname]) {
      if (!raw) continue;
      const key = normalizeMentionSubject(raw);
      if (!key) continue;
      const existing = uniqueMemberByExactName.get(key);
      if (existing === undefined) uniqueMemberByExactName.set(key, member.isSelf === true ? null : member.botId);
      else if (existing !== member.botId) uniqueMemberByExactName.set(key, null);
    }
  }
  const addQuote = (quote?: { messageId?: string | null; authorName?: string | null } | null) => {
    if (!quote) return;
    if (quote.messageId && messageAuthorById.has(quote.messageId)) {
      addId(messageAuthorById.get(quote.messageId));
      return;
    }
    if (quote.authorName) {
      const matched = uniqueMemberByExactName.get(normalizeMentionSubject(quote.authorName));
      if (matched) addId(matched);
    }
  };

  addId(context.quoteAuthorBotId);
  if (context.quoteMessageId || context.quoteAuthorName) {
    addQuote({ messageId: context.quoteMessageId, authorName: context.quoteAuthorName });
  }
  for (const speakerId of context.activeSpeakerIds ?? []) addId(speakerId);

  const scanLimit = mode === 'thread' ? MAX_THREAD_CONTEXT_MESSAGES : MAX_GROUP_CONTEXT_MESSAGES;
  const recentMessages: BotGroupMentionContextMessage[] = [];
  for (let i = rawMessages.length - 1; i >= 0 && recentMessages.length < scanLimit; i -= 1) {
    const message = rawMessages[i]!;
    if (message.deleted === true || message.kind === 'notice') continue;
    recentMessages.push(message);
    addId(message.authorBotId);
    for (const mentionedId of message.mentions?.botIds ?? []) addId(mentionedId);
    addQuote(message.quote);
    if (mode === 'group' && message.threadPreview?.replies?.length) {
      for (let j = message.threadPreview.replies.length - 1; j >= 0; j -= 1) {
        addId(message.threadPreview.replies[j]?.authorBotId);
      }
    }
  }

  if (root) {
    addId(root.authorBotId);
    for (const mentionedId of root.mentions?.botIds ?? []) addId(mentionedId);
  }

  if (ordered.length < limit) {
    const subjectTexts: string[] = [];
    const pushText = (value: string | null | undefined) => {
      if (!value) return;
      const normalized = normalizeMentionSubject(value);
      if (normalized) subjectTexts.push(normalized);
    };
    if (mode === 'thread') {
      pushText(root?.title);
      pushText(root?.content);
      for (const message of recentMessages.slice(0, 3)) {
        pushText(message.title);
        pushText(message.content);
      }
    } else {
      pushText(context.topicText);
      for (const message of recentMessages.slice(0, 5)) {
        pushText(message.title);
        pushText(message.content);
      }
    }

    if (subjectTexts.length > 0) {
      const labelOwners = new Map<string, Set<string>>();
      const memberLabels = new Map<string, string[]>();
      for (const member of activeMembers) {
        if (member.assistant === true) continue;
        const labels = memberPlainSubjectNames(member);
        memberLabels.set(member.botId, labels);
        for (const label of labels) {
          let owners = labelOwners.get(label);
          if (!owners) {
            owners = new Set();
            labelOwners.set(label, owners);
          }
          owners.add(member.botId);
        }
      }

      const uniqueMatchers: Array<{ botId: string; labels: string[] }> = [];
      for (const member of activeMembers) {
        if (member.isSelf === true || member.assistant === true || seen.has(member.botId)) continue;
        const labels = (memberLabels.get(member.botId) ?? []).filter(label => (labelOwners.get(label)?.size ?? 0) === 1);
        if (labels.length > 0) uniqueMatchers.push({ botId: member.botId, labels });
      }

      for (const text of subjectTexts) {
        if (ordered.length >= limit) break;
        for (const matcher of uniqueMatchers) {
          if (ordered.length >= limit) break;
          if (seen.has(matcher.botId)) continue;
          if (matcher.labels.some(label => textMentionsSubjectLabel(text, label))) {
            addId(matcher.botId);
          }
        }
      }
    }
  }

  return ordered;
}

function buildMentionMemberOption(
  member: BotGroupMemberView,
  recommended?: 'thread' | 'recent',
): BotGroupMentionOption {
  const badge = botGroupMentionMemberRoleBadge(member);
  const ownBuddy = badge === 'buddy' && member.isOwned === true ? true : undefined;
  return {
    kind: 'member',
    label: member.name,
    member,
    badge,
    ...(ownBuddy ? { ownBuddy } : {}),
    ...(recommended ? { recommended } : {}),
  };
}

export function botGroupMentionOptions(
  matches: readonly BotGroupMemberView[],
  query: string,
  broadcasts: { all?: string; allBots?: string },
  context?: { mode?: 'group' | 'thread'; contextIds?: readonly string[] },
): BotGroupMentionOption[] {
  const { allBots, all } = broadcasts;
  const trimmed = query.trim();
  const contextIds = context?.contextIds ?? [];
  const contextSet = new Set(contextIds);
  const recKind: 'thread' | 'recent' = context?.mode === 'thread' ? 'thread' : 'recent';

  if (trimmed) {
    const result: BotGroupMentionOption[] = matches.map(member =>
      buildMentionMemberOption(member, contextSet.has(member.botId) ? recKind : undefined),
    );
    const matchedBroadcasts: BotGroupMentionOption[] = [];
    if (allBots && filterBotGroupMentionCandidates(query, [{ name: allBots }]).length) {
      matchedBroadcasts.push({ kind: 'allBots', label: allBots });
    }
    if (all && filterBotGroupMentionCandidates(query, [{ name: all }]).length) {
      matchedBroadcasts.push({ kind: 'all', label: all, ...(matchedBroadcasts.length > 0 ? { dividerBefore: true } : {}) });
    }
    if (matchedBroadcasts.length > 0) {
      if (result.length > 0) matchedBroadcasts[0]!.dividerBefore = true;
      result.push(...matchedBroadcasts);
    }
    return result;
  }

  const recommended: BotGroupMentionOption[] = [];
  if (contextIds.length > 0) {
    const byId = new Map(matches.map(member => [member.botId, member]));
    for (const id of contextIds) {
      const member = byId.get(id);
      if (member) recommended.push(buildMentionMemberOption(member, recKind));
    }
  }
  const recommendedIds = new Set(
    recommended.flatMap(option => (option.kind === 'member' ? [option.member.botId] : [])),
  );

  const priorityBuddies: BotGroupMentionOption[] = [];
  const otherBuddies: BotGroupMentionOption[] = [];
  const others: BotGroupMentionOption[] = [];
  if (all && filterBotGroupMentionCandidates(query, [{ name: all }]).length) {
    others.push({ kind: 'all', label: all });
  }
  for (const member of matches) {
    if (recommendedIds.has(member.botId)) continue;
    const option = buildMentionMemberOption(member);
    if (option.kind !== 'member') continue;
    if (option.badge === 'assistant' || option.ownBuddy) {
      priorityBuddies.push(option);
    } else if (option.badge === 'buddy') {
      otherBuddies.push(option);
    } else {
      others.push(option);
    }
  }
  const buddies: BotGroupMentionOption[] = [...priorityBuddies];
  if (allBots && filterBotGroupMentionCandidates(query, [{ name: allBots }]).length) {
    buddies.push({ kind: 'allBots', label: allBots });
  }
  buddies.push(...otherBuddies);

  const sections = [recommended, buddies, others].filter(section => section.length > 0);
  for (let i = 1; i < sections.length; i += 1) {
    sections[i]![0]!.dividerBefore = true;
  }
  return sections.flat();
}

function botGroupMentionTier(member: BotGroupMemberView): number {
  if (member.assistant) return 0;
  if (member.actorKind === 'bot') return member.isOwned ? 1 : 2;
  if (member.isSelf) return 6;
  if (member.role === 'owner') return 3;
  if (member.role === 'admin') return 4;
  return 5;
}

export function sortBotGroupMentionCandidates(members: readonly BotGroupMemberView[]): BotGroupMemberView[] {
  return [...members].sort((a, b) => botGroupMentionTier(a) - botGroupMentionTier(b));
}

export function groupShareSpeaker(
  message: Pick<BotGroupMessageView, 'authorKind' | 'authorName' | 'maskAttribution'>,
  member?: Pick<BotGroupMemberView, 'actorKind' | 'nickname' | 'displayName' | 'name' | 'ownerName' | 'orgName' | 'showOrgName'>,
  mask: { name: string } | undefined = message.maskAttribution?.self,
) {
  const name = member?.name.trim() ?? '';
  const suffix = member?.actorKind === 'human' && member.showOrgName && member.orgName
    ? `${BOT_GROUP_ORG_SEPARATOR}${member.orgName}`
    : member?.ownerName ? ` (${member.ownerName})` : '';
  const baseName = suffix && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
  return {
    name: mask?.name.trim() || member?.nickname?.trim() || member?.displayName?.trim() || baseName || message.authorName.trim(),
    isBuddy: Boolean(mask) || (message.authorKind === 'bot' && (!member?.actorKind || member.actorKind === 'bot')),
  };
}

export function chatGroupOwnerName(member: ChatGroupNamedMember, members: readonly ChatGroupNamedMember[]): string {
  const owner = member.kind === 'bot' && member.ownerActorId
    ? members.find(candidate => candidate.id === member.ownerActorId && candidate.kind === 'human' && candidate.state === 'joined')
    : undefined;
  return owner?.name.trim() || member.ownerName?.trim() || '';
}

function chatGroupQualifiedName(name: string, owner: string): string {
  return `${name} (${owner})`;
}

export function chatGroupQualifiedMemberName(member: ChatGroupNamedMember, members: readonly ChatGroupNamedMember[]): string {
  const owner = chatGroupOwnerName(member, members);
  return member.kind === 'bot' && member.assistant !== true && owner ? chatGroupQualifiedName(member.name, owner) : member.name;
}

export function chatGroupMemberName(
  member: ChatGroupNamedMember, members: readonly ChatGroupNamedMember[], _selfId?: string,
  options: { assistantEnabled?: boolean; everyNamesake?: boolean } = {},
): string {
  if (member.kind !== 'bot' || member.assistant === true) return member.name;
  const owner = chatGroupOwnerName(member, members);
  if (!owner) return member.name;
  const labelled = chatGroupQualifiedName(member.name, owner);
  const plain = member.name.trim();
  if (!plain) return member.name;
  const assistantActive = options.assistantEnabled !== false;
  const plainLower = plain.toLowerCase();
  const occupied = members.some(other => {
    if (other.id === member.id || other.state !== 'joined') return false;
    const raw = other.name.trim();
    const rawLower = raw.toLowerCase();
    if (other.assistant === true) return assistantActive && (rawLower === plainLower || BOT_GROUP_ASSISTANT_NAME.toLowerCase() === plainLower);
    if (other.kind !== 'bot') return rawLower === plainLower || chatGroupHumanDisplayName(other).toLowerCase() === plainLower;
    const sameOwner = member.ownerActorId && other.ownerActorId
      ? other.ownerActorId === member.ownerActorId
      : chatGroupOwnerName(other, members) === owner;
    if (!sameOwner && rawLower === plainLower) return true;
    if (!plainLower.startsWith(`${rawLower} (`)) return false;
    const otherOwner = chatGroupOwnerName(other, members);
    return !!otherOwner && chatGroupQualifiedName(other.name, otherOwner).trim().toLowerCase() === plainLower;
  });
  return occupied ? labelled : member.name;
}

export function chatGroupManagementActor<M extends { id: string; ownerActorId: string; state: string; role: string }>(
  members: readonly M[], selfId: string,
): string | undefined {
  const eligible = members.filter(member => member.ownerActorId === selfId && member.state === 'joined'
    && (member.role === 'owner' || member.role === 'admin'));
  return (eligible.find(member => member.role === 'owner')
    ?? eligible.find(member => member.id === selfId) ?? eligible[0])?.id;
}

export function chatGroupInvitationActor<M extends { id: string; ownerActorId: string; state: string; role: string; external?: boolean }>(
  members: readonly M[], selfId: string, allowOrPermission: boolean | BotGroupInvitePermission,
): string | undefined {
  const manager = chatGroupManagementActor(members, selfId);
  if (manager) return manager;
  const permission: BotGroupInvitePermission = typeof allowOrPermission === 'boolean'
    ? (allowOrPermission ? 'all_members' : 'managers_only')
    : allowOrPermission;
  if (permission === 'managers_only') return undefined;
  const eligible = members.filter(member => member.ownerActorId === selfId && member.state === 'joined');
  const selfMember = eligible.find(member => member.id === selfId) ?? eligible[0];
  if (!selfMember || !canMemberUseBotGroupInvitePermission(selfMember, permission)) return undefined;
  return selfMember.id;
}

export function chatGroupCanInviteBots<M extends { id: string; ownerActorId: string; state: string; role: string; external?: boolean }>(
  members: readonly M[], selfId: string, permission: BotGroupInvitePermission,
): boolean {
  if (chatGroupManagementActor(members, selfId)) return true;
  const eligible = members.filter(member => member.ownerActorId === selfId && member.state === 'joined');
  const selfMember = eligible.find(member => member.id === selfId) ?? eligible[0];
  return canMemberUseBotGroupInvitePermission(selfMember, permission);
}

export function chatGroupOwnCompanionRemoval<M extends { id: string; ownerActorId: string; state: string; kind: string }>(
  members: readonly M[], selfId: string, actorId: string, assistantId?: string | null,
): M | undefined {
  return members.find(member => member.id === actorId && member.state === 'joined' && member.kind === 'bot'
    && member.ownerActorId === selfId && member.id !== assistantId);
}

export function isActiveBotGroupMember(member: Pick<BotGroupMemberView, 'status'>): boolean {
  return member.status === 'active';
}

function botGroupMemberListTier(member: BotGroupMemberView): number {
  if (member.assistant === true) return 2;
  if (member.actorKind === 'bot' || member.actorKind === 'integration') {
    return member.isOwned === true ? 3 : 4;
  }
  if (member.role === 'owner') return 0;
  if (member.role === 'admin') return 1;
  return 5;
}

export function sortBotGroupMembers(members: readonly BotGroupMemberView[]): BotGroupMemberView[] {
  if (members.length <= 1) return [...members];
  return members
    .map((member, index) => ({ member, index, tier: botGroupMemberListTier(member) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map(entry => entry.member);
}

export function chatGroupTransferCandidates(members: readonly BotGroupMemberView[]): BotGroupMemberView[] {
  const admins: BotGroupMemberView[] = [];
  const others: BotGroupMemberView[] = [];
  for (const member of members) {
    if (member.actorKind !== 'human' || member.isSelf || member.role === 'owner' || !member.actorId) continue;
    if (member.role === 'admin') admins.push(member);
    else others.push(member);
  }
  return [...admins, ...others];
}

export function chatGroupMembership(group: Pick<BotGroupSummary, 'serverBacked' | 'members'>) {
  const self = group.members.find(member => member.isSelf === true);
  const owned = (member: BotGroupMemberView) => member.isOwned === true || member.isSelf === true;
  const owner = group.serverBacked === true && group.members.some(member => owned(member) && member.role === 'owner');
  const manager = owner || (group.serverBacked === true && group.members.some(member => owned(member) && member.role === 'admin'));
  const otherOwner = group.members.some(member => member.isOwned === false && !member.isSelf && member.role === 'owner');
  const canLeave = group.serverBacked === true && !!self?.actorId && (!owner || otherOwner);
  const transferCandidates = owner && !otherOwner ? chatGroupTransferCandidates(group.members) : [];
  const mustTransferToLeave = owner && !otherOwner && !!self?.actorId && transferCandidates.length > 0;
  const mustDissolveToLeave = owner && !otherOwner && transferCandidates.length === 0;
  return { self, owner, manager, canLeave, transferCandidates, mustTransferToLeave, mustDissolveToLeave };
}

export function canMentionAllInBotGroup(
  group: Pick<BotGroupSummary, 'conversationKind' | 'serverBacked' | 'supportsMemberMentionAll' | 'allowMemberMentionAll' | 'members'>,
): boolean {
  if (group.conversationKind === 'direct' || group.serverBacked !== true || group.supportsMemberMentionAll !== true) return true;
  if (group.allowMemberMentionAll === true) return true;
  const self = group.members.find(member => member.isSelf === true);
  return self?.role === 'owner' || self?.role === 'admin';
}

type BotGroupListBlock = {
  type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown; text?: unknown; fallback?: unknown;
};
export interface BotGroupListCandidate {
  seq: string;
  deleted?: boolean;
  threadRootId?: string | null;
  origin?: unknown;
  author?: { kind?: unknown };
  content: readonly BotGroupListBlock[];
}

const hasWords = (value: unknown) => typeof value === 'string' && value.trim() !== '';

export function isBotGroupListMessage(message: BotGroupListCandidate): boolean {
  if (message.deleted === true || (message.threadRootId !== null && message.threadRootId !== undefined)) return false;
  if (message.origin === 'system' || message.author?.kind === 'system') return false;
  if (message.content.some(block => block.namespace === 'cindy.group-notice')) return false;
  if (readImportedBotGroupRuntimeFailureCode(message)) return false;
  if (readBotGroupAssistantNotice(message) || readBotGroupCapabilityNotice(message)) return false;
  if (readBotGroupThreadShareCard(message)) return true;
  const bot = message.author?.kind === 'bot';
  return message.content.some(block => {
    if (readBotGroupProcessCard(block) || readBotGroupQuoteCard(block)) return false;
    if (readBotGroupLiveTaskCard(block) || readBotGroupTaskCard(block)) return bot;
    if (block.type === 'media') return true;
    if (block.type === 'text') return hasWords(block.text);
    if (block.namespace === 'cindy.local-history') return (block.data as { activity?: unknown } | undefined)?.activity === true && hasWords(block.fallback);
    return hasWords(block.fallback);
  });
}

export function botGroupListMessage<T extends BotGroupListCandidate>(messages: readonly T[]): T | undefined {
  let latest: T | undefined;
  for (const message of messages) {
    if (isBotGroupListMessage(message) && (!latest || BigInt(message.seq) > BigInt(latest.seq))) latest = message;
  }
  return latest;
}

const BOT_GROUP_LIST_PAGE_LIMIT = 20;
const BOT_GROUP_LIST_MAX_PAGES = 10;

export async function readBotGroupListMessagePage<T extends BotGroupListCandidate>(
  read: (query: URLSearchParams) => Promise<T[]>,
  maxPages = BOT_GROUP_LIST_MAX_PAGES,
): Promise<T[]> {
  const limit = BOT_GROUP_LIST_PAGE_LIMIT;
  const pages = Math.max(1, Math.trunc(maxPages));
  const query = new URLSearchParams({ limit: String(limit) });
  for (let page = 0; page < pages; page++) {
    const messages = await read(query);
    if (!Array.isArray(messages)) throw new Error('INVALID_CHAT_RESPONSE');
    if (botGroupListMessage(messages)) return messages;
    if (messages.length < limit) return [];
    const next = messages.at(-1)?.seq;
    const before = query.get('before');
    if (!next || !/^\d+$/.test(next) || (before !== null && BigInt(next) >= BigInt(before))) throw new Error('CHAT_PAGINATION_STALLED');
    query.set('before', next);
  }
  return [];
}

export function botGroupListTaskTitle(message: Pick<BotGroupListCandidate, 'author' | 'content'>): string | undefined {
  if (message.author?.kind !== 'bot') return undefined;
  for (const block of message.content) {
    const task = readBotGroupLiveTaskCard(block) ?? readBotGroupTaskCard(block);
    if (task) return task.title.trim();
  }
  return undefined;
}

export function botGroupActivityAt(group: { createdAt: number; lastMessage?: { createdAt: number } | null }): number {
  const lastAt = group.lastMessage?.createdAt ?? 0;
  return Math.max(Number.isFinite(lastAt) ? lastAt : 0, Number.isFinite(group.createdAt) ? group.createdAt : 0);
}

export function botGroupMemberNames(
  members: readonly Pick<BotGroupMemberView, 'name'>[],
  separator: string,
): string {
  return members
    .map((member) => member.name.trim())
    .filter(Boolean)
    .join(separator);
}

export function botGroupPreviewLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export type BotGroupUnreadBoundary =
  | { kind: 'sequence'; sequence: string; throughSequence: bigint }
  | { kind: 'time'; at: number; throughSequence: bigint };

const NON_NEGATIVE_INTEGER_SEQUENCE = /^\d+$/;

function parseBotGroupSequence(value: number | string | null | undefined): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string' && NON_NEGATIVE_INTEGER_SEQUENCE.test(value)) return BigInt(value);
  return null;
}

function isBotGroupVisibleTimelineMessage(
  message: Pick<BotGroupMessageView, 'kind' | 'authorKind' | 'deleted' | 'capabilityNoticeCode' | 'threadRootId'> & { pending?: boolean },
  threadRootId?: string,
): boolean {
  if (message.pending || message.deleted || (message.threadRootId ?? undefined) !== threadRootId) return false;
  if (message.authorKind === 'system') return false;
  return message.kind === 'message' || message.kind === 'plan'
    || (message.kind === 'notice' && message.authorKind === 'bot' && isBotGroupCapabilityNoticeCode(message.capabilityNoticeCode));
}

function isBotGroupIncomingMessage(
  message: Pick<BotGroupMessageView, 'kind' | 'authorKind' | 'isSelf' | 'deleted' | 'capabilityNoticeCode' | 'threadRootId'> & { pending?: boolean },
  threadRootId?: string,
): boolean {
  if (!isBotGroupVisibleTimelineMessage(message, threadRootId)) return false;
  if (message.isSelf === true) return false;
  return message.authorKind === 'bot' || message.isSelf === false;
}

function isAfterBotGroupUnreadBoundary(
  message: Pick<BotGroupMessageView, 'sequence' | 'serverSequence' | 'createdAt'>,
  boundary: BotGroupUnreadBoundary,
): boolean {
  const messageSeq = parseBotGroupSequence(message.serverSequence ?? message.sequence);
  if (messageSeq === null || messageSeq > boundary.throughSequence) return false;
  if (boundary.kind === 'sequence') {
    const boundarySeq = parseBotGroupSequence(boundary.sequence);
    return boundarySeq !== null && messageSeq > boundarySeq;
  }
  return Number.isFinite(boundary.at) && Number.isFinite(message.createdAt) && message.createdAt > boundary.at;
}

export function latestBotGroupMainReadMessage(
  messages: readonly BotGroupMessageView[],
  matches?: (message: BotGroupMessageView) => boolean,
): BotGroupMessageView | undefined {
  let latest: BotGroupMessageView | undefined;
  for (const message of messages) {
    if (message.threadRootId || message.runtimeFailureCode || message.id.startsWith('execution-failure:') || (matches && !matches(message))) continue;
    if (!latest || message.sequence >= latest.sequence) latest = message;
  }
  return latest;
}

export function hasUnreadBotGroupMessages(
  messages: readonly (BotGroupMessageView & { pending?: boolean })[],
  boundary: BotGroupUnreadBoundary | null | undefined,
  threadRootId?: string,
): boolean {
  if (!boundary) return false;
  return messages.some((message) => isBotGroupIncomingMessage(message, threadRootId) && isAfterBotGroupUnreadBoundary(message, boundary));
}

export function findFirstUnreadBotGroupMessageId(
  messages: readonly (BotGroupMessageView & { pending?: boolean })[],
  boundary: BotGroupUnreadBoundary | null | undefined,
  threadRootId?: string,
  hasEarlierMessage = false,
): string | null {
  if (!boundary) return null;
  for (const message of messages) {
    if (!isBotGroupVisibleTimelineMessage(message, threadRootId)) continue;
    if (isBotGroupIncomingMessage(message, threadRootId) && isAfterBotGroupUnreadBoundary(message, boundary)) {
      return hasEarlierMessage ? message.id : null;
    }
    hasEarlierMessage = true;
  }
  return null;
}

export const BOT_GROUP_JOIN_SUMMARY_NAMES = 2;

export function isBotGroupMemberJoinedNotice(
  message: Pick<BotGroupMessageView, 'kind' | 'authorKind' | 'noticeCode' | 'deleted' | 'threadRootId'>,
): boolean {
  return !message.deleted
    && !message.threadRootId
    && message.kind === 'notice'
    && message.authorKind === 'system'
    && message.noticeCode === 'member-joined';
}

export interface BotGroupCollapsedMemberJoins<M> {
  messages: M[];
  joinedNamesByMessageId: ReadonlyMap<string, readonly string[]>;
}

export function collapseBotGroupMemberJoined<
  M extends Pick<BotGroupMessageView, 'id' | 'kind' | 'authorKind' | 'authorName' | 'noticeCode' | 'deleted' | 'threadRootId'>,
>(messages: readonly M[]): BotGroupCollapsedMemberJoins<M> {
  const collapsed: M[] = [];
  const joinedNamesByMessageId = new Map<string, readonly string[]>();
  let runAnchor: M | null = null;
  let runNames: string[] = [];
  let runSeen: Set<string> | null = null;
  let runLength = 0;

  const flush = () => {
    if (runAnchor && runLength > 1) {
      joinedNamesByMessageId.set(runAnchor.id, runNames);
    }
    runAnchor = null;
    runNames = [];
    runSeen = null;
    runLength = 0;
  };

  for (const message of messages) {
    const name = isBotGroupMemberJoinedNotice(message) ? message.authorName.trim() : '';
    if (name) {
      if (!runAnchor) {
        runAnchor = message;
        runNames = [name];
        runSeen = new Set([name]);
        runLength = 1;
        collapsed.push(message);
      } else {
        runLength += 1;
        if (!runSeen!.has(name)) {
          runSeen!.add(name);
          runNames.push(name);
        }
      }
      continue;
    }
    flush();
    collapsed.push(message);
  }
  flush();

  return { messages: collapsed, joinedNamesByMessageId };
}

export function botGroupNewMessageCount(messages: readonly BotGroupMessageView[], seenThrough: number | string | null, threadRootId?: string): number {
  if (seenThrough === null) return 0;
  const incoming = new Set<string>();
  for (const message of messages) {
    if (BigInt(message.serverSequence ?? message.sequence) <= BigInt(seenThrough) || !isBotGroupIncomingMessage(message, threadRootId)) continue;
    incoming.add(message.id);
  }
  return incoming.size;
}

export function continuableRoundEndId(
  messages: readonly Pick<BotGroupMessageView, 'id' | 'kind'>[],
  round: { status: 'idle' | 'running'; canContinue: boolean },
): string | null {
  if (round.status !== 'idle' || !round.canContinue) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.kind === 'round-end') return message.id;
  }
  return null;
}

export function mergeBotGroupMessages(
  older: readonly BotGroupMessageView[],
  latest: readonly BotGroupMessageView[],
): BotGroupMessageView[] {
  const bySequence = new Map<number, BotGroupMessageView>();
  for (const message of [...older, ...latest]) bySequence.set(message.sequence, message);
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

export function interleaveBotGroupWork<M extends { createdAt: number; id?: string; serverMessageId?: string; process?: { executionId: string } }, W extends { startedAt?: number; timelineAt?: number; sourceMessageId?: string; executionId?: string }>(
  messages: readonly M[], work: readonly W[],
): Array<{ kind: 'message'; value: M; index: number } | { kind: 'work'; value: W }> {
  const source = (item: W) => item.sourceMessageId ? messages.find(message =>
    message.id === item.sourceMessageId || message.serverMessageId === item.sourceMessageId) : undefined;
  const timestamp = (item: W) => Number.isFinite(item.timelineAt) ? item.timelineAt!
    : source(item)?.createdAt ?? (Number.isFinite(item.startedAt) ? item.startedAt! : 0);
  const completed = new Set(messages.flatMap(message => message.process ? [message.process.executionId] : []));
  const anchored = new Map<M, W[]>();
  const pending = work.filter(item => !item.executionId || !completed.has(item.executionId))
    .sort((a, b) => timestamp(a) - timestamp(b)).filter(item => {
      const request = !Number.isFinite(item.timelineAt) ? source(item) : undefined;
      if (!request) return true;
      const list = anchored.get(request) ?? [];
      list.push(item); anchored.set(request, list);
      return false;
    });
  const result: Array<{ kind: 'message'; value: M; index: number } | { kind: 'work'; value: W }> = [];
  let index = 0;
  for (const [messageIndex, message] of messages.entries()) {
    while (!message.id?.startsWith('execution-failure:') && index < pending.length && timestamp(pending[index]!) < message.createdAt) {
      result.push({ kind: 'work', value: pending[index++]! });
    }
    result.push({ kind: 'message', value: message, index: messageIndex });
    for (const item of anchored.get(message) ?? []) result.push({ kind: 'work', value: item });
  }
  for (; index < pending.length; index++) result.push({ kind: 'work', value: pending[index]! });
  return result;
}

export function botGroupExecutionFailureBatches(sourceIds: readonly string[]): string[][] {
  const unique = [...new Set(sourceIds)];
  const batches: string[][] = [];
  for (let offset = 0; offset < unique.length; offset += 100) batches.push(unique.slice(offset, offset + 100));
  return batches;
}

export function projectBotGroupExecutionFailures(
  messages: readonly BotGroupMessageView[],
  failures: readonly BotGroupExecutionFailureView[] = [],
): BotGroupMessageView[] {
  const bySource = new Map<string, BotGroupExecutionFailureView[]>();
  for (const failure of failures) {
    const entries = bySource.get(failure.sourceMessageId) ?? [];
    entries.push(failure);
    bySource.set(failure.sourceMessageId, entries);
  }
  return messages.flatMap(source => [source, ...(source.deleted ? [] : bySource.get(source.id) ?? []).map((failure): BotGroupMessageView => ({
    id: `execution-failure:${failure.executionId}:${failure.epoch}`, sequence: source.sequence,
    kind: 'notice', authorKind: 'system', authorBotId: failure.botId, authorName: failure.botName,
    content: '', noticeCode: failure.code === 'RUNTIME_TIMEOUT' ? 'member-timeout' : 'member-failed',
    runtimeFailureCode: failure.code, failureSourceMessageId: source.id, mentions: { all: false, botIds: [] }, planId: failure.planId,
    ...(readBotGroupRuntimeFailureReason(failure.code, failure.reason) ? { runtimeFailureReason: failure.reason } : {}),
    ...(failure.localDiagnostic ? { runtimeFailureDiagnostic: failure.localDiagnostic } : {}),
    threadRootId: source.threadRootId ?? null, files: [], attachments: [], createdAt: failure.updatedAt ?? source.createdAt,
  }))]);
}

export function groupOwnBotGroupMessageFailures(
  messages: readonly Pick<BotGroupMessageView, 'id' | 'deleted' | 'isSelf' | 'authorKind'>[],
  failures: readonly BotGroupExecutionFailureView[] = [],
  members: readonly Pick<BotGroupMemberView, 'botId' | 'actorId' | 'assistant' | 'isOwned'>[] = [],
  selfActorId?: string,
): Map<string, BotGroupExecutionFailureView[]> {
  const result = new Map<string, BotGroupExecutionFailureView[]>();
  if (!failures.length || !messages.length) return result;
  const sourceById = new Map(messages.map(m => [m.id, m]));
  const memberById = new Map<string, Pick<BotGroupMemberView, 'botId' | 'actorId' | 'assistant' | 'isOwned'>>();
  for (const member of members) {
    memberById.set(member.botId, member);
    if (member.actorId) memberById.set(member.actorId, member);
  }
  const seen = new Set<string>();
  for (const failure of failures) {
    const source = sourceById.get(failure.sourceMessageId);
    if (!source || source.deleted) continue;
    const dedupeKey = `${failure.sourceMessageId}\0${failure.executionId}:${failure.epoch}`;
    if (seen.has(dedupeKey)) continue;
    const member = memberById.get(failure.botId);
    const isSelfRequested = failure.requesterId
      ? (!!selfActorId && failure.requesterId === selfActorId)
      : (source.isSelf === true || (source.isSelf === undefined && source.authorKind === 'user'));
    const own = selfActorId
      ? isRelevantBotGroupFailure({
          bot_id: failure.botId,
          requester_id: failure.requesterId ?? (source.isSelf === true ? selfActorId : undefined),
          mask_owner_id: failure.maskOwnerId,
          plan_id: failure.planId,
        }, {
          selfId: selfActorId,
          member,
          planCreatorId: failure.planCreatorId,
        })
      : (!failure.maskOwnerId && (isSelfRequested || isOwnBotGroupWork(member, false)));
    if (!own) continue;
    seen.add(dedupeKey);
    const list = result.get(source.id) ?? [];
    list.push(failure);
    result.set(source.id, list);
  }
  return result;
}

export type BotGroupErrorVariant =
  | 'turnAlreadyStarted'
  | 'invalidAttachment'
  | 'attachmentUnavailable'
  | 'attachmentTooLarge'
  | 'mediaUploadFailed'
  | 'authRequired'
  | 'chatUnavailable'
  | 'importPending'
  | 'requestTimeout'
  | 'permissionDenied'
  | 'serviceError'
  | 'groupArchived'
  | 'groupDissolved'
  | 'lifecycleUnavailable'
  | 'lastOwner'
  | 'memberLimit'
  | 'memberUnavailable'
  | 'mentionUnavailable'
  | 'allBotsMentionDisabled'
  | 'allHumansMentionForbidden'
  | 'notFound'
  | 'hostNotReady'
  | 'planOpen'
  | 'planClosed'
  | 'quoteUnavailable'
  | 'topicPostForbidden'
  | 'threadShareForbidden'
  | 'topicRootDeleted'
  | 'messageDeleteForbidden'
  | 'slowmodeLimited'
  | 'topicLocked'
  | 'topicLockForbidden'
  | 'topicRenameForbidden'
  | 'topicTitleRequired';

const ERROR_VARIANTS: ReadonlyMap<string, BotGroupErrorVariant> = new Map<BotGroupErrorCode, BotGroupErrorVariant>([
  ['INVALID_ATTACHMENT', 'invalidAttachment'],
  ['ATTACHMENT_UNAVAILABLE', 'attachmentUnavailable'],
  ['ATTACHMENT_TOO_LARGE', 'attachmentTooLarge'],
  ['MEDIA_UPLOAD_FAILED', 'mediaUploadFailed'],
  ['AUTH_REQUIRED', 'authRequired'],
  ['CHAT_UNAVAILABLE', 'chatUnavailable'],
  ['IMPORT_PENDING', 'importPending'],
  ['REQUEST_TIMEOUT', 'requestTimeout'],
  ['PERMISSION_DENIED', 'permissionDenied'],
  ['SERVICE_ERROR', 'serviceError'],
  ['GROUP_ARCHIVED', 'groupArchived'],
  ['GROUP_DISSOLVED', 'groupDissolved'],
  ['LIFECYCLE_UNAVAILABLE', 'lifecycleUnavailable'],
  ['LAST_OWNER', 'lastOwner'],
  ['MEMBER_LIMIT', 'memberLimit'],
  ['MEMBER_UNAVAILABLE', 'memberUnavailable'],
  ['MENTION_UNAVAILABLE', 'mentionUnavailable'],
  ['ALL_BOTS_MENTION_DISABLED', 'allBotsMentionDisabled'],
  ['ALL_HUMANS_MENTION_FORBIDDEN', 'allHumansMentionForbidden'],
  ['NOT_FOUND', 'notFound'],
  ['HOST_NOT_READY', 'hostNotReady'],
  ['PLAN_OPEN', 'planOpen'],
  ['PLAN_CLOSED', 'planClosed'],
  ['TURN_ALREADY_STARTED', 'turnAlreadyStarted'],
  ['QUOTE_UNAVAILABLE', 'quoteUnavailable'],
  ['TOPIC_POST_FORBIDDEN', 'topicPostForbidden'],
  ['THREAD_SHARE_FORBIDDEN', 'threadShareForbidden'],
  ['TOPIC_ROOT_DELETED', 'topicRootDeleted'],
  ['MESSAGE_DELETE_FORBIDDEN', 'messageDeleteForbidden'],
  ['SLOWMODE_LIMITED', 'slowmodeLimited'],
  ['TOPIC_LOCKED', 'topicLocked'],
  ['TOPIC_LOCK_FORBIDDEN', 'topicLockForbidden'],
  ['TOPIC_RENAME_FORBIDDEN', 'topicRenameForbidden'],
  ['TOPIC_TITLE_REQUIRED', 'topicTitleRequired'],
]);

export function botGroupErrorVariant(errorCode: BotGroupErrorCode | null | undefined): BotGroupErrorVariant | null {
  return (errorCode && ERROR_VARIANTS.get(errorCode)) || null;
}

export function mergeBotGroupPlans(
  older: readonly BotGroupPlanView[],
  latest: readonly BotGroupPlanView[],
): BotGroupPlanView[] {
  const byId = new Map<string, BotGroupPlanView>();
  for (const plan of older) byId.set(plan.id, plan);
  for (const plan of latest) byId.set(plan.id, plan);
  return [...byId.values()];
}

export function openBotGroupPlan(
  group: Pick<BotGroupDetail, 'openPlan' | 'plans'>,
): BotGroupPlanView | null {
  const openId = group.openPlan?.id;
  if (!openId) return null;
  const plan = group.plans.find((candidate) => candidate.id === openId);
  return plan && isBotGroupPlanOpen(plan.status) ? plan : null;
}

export function currentBotGroupPlanStep(plan: BotGroupPlanView): BotGroupPlanStepView | null {
  if (plan.currentStep === null) return null;
  return plan.steps.find((step) => step.position === plan.currentStep) ?? null;
}

export function botGroupPlanStepState(plan: BotGroupPlanView, step: BotGroupPlanStepView) {
  if (plan.kind === 'talk' && step.status === 'running' && plan.status === 'stopped') return 'stopped';
  if (plan.kind === 'talk' && step.status === 'running' && step.executionStatus === 'queued') return 'queued';
  if (plan.kind === 'talk' && step.status === 'done' && step.resultMessageId === null) return 'skipped';
  return step.status;
}

export function canSkipBotGroupPlanStep(plan: BotGroupPlanView, step: BotGroupPlanStepView): boolean {
  if (plan.kind !== 'talk' || plan.canManage !== true || step.canStop !== true || plan.currentStep === null) return false;
  if (plan.supportsPendingSkip === true && ['running', 'waiting'].includes(plan.status)
    && step.position > plan.currentStep && step.status === 'pending') return true;
  return plan.status === 'running' && step.position === plan.currentStep
    && step.status === 'running' && step.executionStatus === 'queued' && !!step.executionId;
}

export type BotGroupPlanFollowUp =
  | { kind: 'continue'; next: BotGroupPlanStepView }
  | { kind: 'retry'; failed: BotGroupPlanStepView };

export function botGroupPlanFollowUp(plan: BotGroupPlanView | null): BotGroupPlanFollowUp | null {
  if (!plan || plan.status !== 'waiting') return null;
  const current = currentBotGroupPlanStep(plan);
  if (!current) return null;
  if (current.status === 'failed') return { kind: 'retry', failed: current };
  if (current.status !== 'done' && !(plan.kind === 'talk' && current.status === 'skipped')) return null;
  const index = plan.steps.indexOf(current);
  const next = plan.steps.slice(index + 1).find((step) => step.status === 'pending');
  return next ? { kind: 'continue', next } : null;
}

export type BotGroupComposerPlanState =
  | { kind: 'proposed' }
  | { kind: 'running'; botName: string; talk?: boolean }
  | { kind: 'waiting'; botName: string; stepDone: boolean };

export function botGroupComposerPlanState(plan: BotGroupPlanView | null, replyMode: BotGroupReplyMode = 'all'): BotGroupComposerPlanState | null {
  if (!plan) return null;
  if (plan.status === 'proposed') return { kind: 'proposed' };
  const current = currentBotGroupPlanStep(plan);
  const botName = replyMode === 'mentioned' ? '' : current?.botName.trim() ?? '';
  if (plan.status === 'running' && plan.kind === 'talk') return plan.canAdd === false || replyMode === 'mentioned' ? null : { kind: 'running', botName, talk: true };
  if (plan.status === 'running') return { kind: 'running', botName };
  if (plan.status === 'waiting' && plan.kind === 'talk') return null;
  if (plan.status === 'waiting') return { kind: 'waiting', botName, stepDone: current?.status === 'done' };
  return null;
}

export function isBotGroupDivisionBlocked(state: BotGroupComposerPlanState | null): boolean {
  return state?.kind === 'running' || state?.kind === 'waiting';
}

export type BotGroupNoticeVariant =
  | 'memberJoined'
  | 'memberFailed'
  | 'memberTimeout'
  | 'memberUnavailable'
  | 'planFailed'
  | 'planStopped'
  | 'workdirUnavailable'
  | 'stepFailed'
  | 'stepTimeout'
  | 'stepUnavailable';

const NOTICE_VARIANTS: ReadonlyMap<string, BotGroupNoticeVariant> = new Map<BotGroupNoticeCode, BotGroupNoticeVariant>([
  ['member-joined', 'memberJoined'],
  ['member-failed', 'memberFailed'],
  ['member-timeout', 'memberTimeout'],
  ['member-unavailable', 'memberUnavailable'],
  ['plan-failed', 'planFailed'],
  ['plan-stopped', 'planStopped'],
  ['workdir-unavailable', 'workdirUnavailable'],
]);

const STEP_NOTICE_VARIANTS: ReadonlyMap<string, BotGroupNoticeVariant> = new Map<BotGroupNoticeCode, BotGroupNoticeVariant>([
  ['member-failed', 'stepFailed'],
  ['member-timeout', 'stepTimeout'],
  ['member-unavailable', 'stepUnavailable'],
]);

export function botGroupNoticeVariant(
  code: BotGroupNoticeCode | null,
  planScoped: boolean,
): BotGroupNoticeVariant | null {
  if (!code) return null;
  return (planScoped ? STEP_NOTICE_VARIANTS.get(code) : undefined) ?? NOTICE_VARIANTS.get(code) ?? null;
}

export function botGroupPlanFilePath(workDir: string | null, file: string): string | null {
  if (!workDir || !file) return null;
  if (file.startsWith('/') || file.includes('\\') || /^[A-Za-z]:/.test(file)) return null;
  const segments = file.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  const windows = /^[A-Za-z]:[\\/]/.test(workDir) || workDir.startsWith('\\\\');
  const separator = windows ? '\\' : '/';
  let baseEnd = workDir.length;
  while (baseEnd > 0 && (workDir.charCodeAt(baseEnd - 1) === 47 || workDir.charCodeAt(baseEnd - 1) === 92)) {
    baseEnd -= 1;
  }
  const base = workDir.slice(0, baseEnd);
  return `${base}${separator}${segments.join(separator)}`;
}

export type BotGroupSidebarPlanPreview =
  | { kind: 'planning'; botName: string }
  | { kind: 'running'; botName: string; step: number | null; total: number }
  | { kind: 'proposed'; organizerName: string }
  | { kind: 'step-done'; botName: string }
  | { kind: 'step-failed'; botName: string }
  | { kind: 'waiting' };

export function isRunningBotGroupSidebarPreview(
  preview: BotGroupSidebarPlanPreview | null,
): preview is Extract<BotGroupSidebarPlanPreview, { kind: 'planning' | 'running' }> {
  return preview?.kind === 'planning' || preview?.kind === 'running';
}

export function botGroupSidebarPlanPreview(group: BotGroupSummary): BotGroupSidebarPlanPreview | null {
  const memberName = (botId: string | null) =>
    group.members.find((member) => member.botId === botId)?.name.trim() ?? '';
  if (group.planningBotId) return { kind: 'planning', botName: memberName(group.planningBotId) };
  const plan = group.openPlan;
  if (!plan) return null;
  const botName = plan.currentBotName?.trim() ?? '';
  if (plan.status === 'running' && plan.currentStepStatus === 'running') {
    return {
      kind: 'running',
      botName,
      step: plan.currentStep === null ? null : plan.currentStep + 1,
      total: plan.stepCount,
    };
  }
  if (plan.status === 'proposed') return { kind: 'proposed', organizerName: memberName(group.organizerBotId) };
  if (plan.status === 'waiting' || plan.status === 'running') {
    if (botName && plan.currentStepStatus === 'done') return { kind: 'step-done', botName };
    if (botName && plan.currentStepStatus === 'failed') return { kind: 'step-failed', botName };
    if (plan.status === 'waiting') return { kind: 'waiting' };
  }
  return null;
}

export function botGroupPathBasename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function publicMediaLink(src: string): string | null {
  try {
    const url = new URL(src);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `<${url.href.replace(/[<>\\]/g, char => encodeURIComponent(char))}>`;
  } catch {
    return null;
  }
}

export function botGroupBodyParts(content: string, authorKind?: BotGroupMessageView['authorKind']): Array<{ kind: 'text' | 'markdown'; content: string }> {
  if (authorKind !== 'bot') return [{ kind: 'markdown', content }];
  const parts = splitRichAnswer(content);
  return parts.flatMap((part, index) => {
    const source = content.slice(part.key, parts[index + 1]?.key ?? content.length);
    if (part.kind !== 'rich') return [{ kind: 'markdown' as const, content: part.kind === 'draft' ? part.source : source }];
    const doc = new RichAnswerStream().update(part.source, true);
    if (doc.issues) return [{ kind: 'markdown' as const, content: source }];
    const values = richResolvedValues(doc);
    let unavailableChart = false;
    const result: Array<{ kind: 'text' | 'markdown'; content: string }> = [];
    const add = (text: string, kind: 'text' | 'markdown' = 'text') => {
      if (text.trim()) result.push({ kind, content: text });
    };
    const visit = (id: string) => {
      const node = doc.nodes.get(id);
      if (!node) return;
      const label = richString(node, 'label');
      if (['image', 'video', 'audio', 'svg'].includes(node.kind)) {
        const description = [label, richString(node, 'alt'), richString(node, 'caption')].filter(text => text.trim()).join('\n');
        const placeholder = node.kind === 'image' ? '🖼' : node.kind === 'video' ? '🎞' : node.kind === 'audio' ? '♪' : '◇';
        add(description || placeholder);
        const link = publicMediaLink(richString(node, 'src'));
        if (link) add(link, 'markdown');
      } else {
        const markdown = richMarkdown(node);
        if (markdown !== null) {
          add(markdown, 'markdown');
          add(richString(node, 'caption'));
        }
        else if (['text', 'heading'].includes(node.kind)) add(richLabel(node, values));
        else if (node.kind === 'stat') add([label, richLabel(node, values)].filter(Boolean).join(': '));
        else if (node.kind === 'chart') {
          unavailableChart ||= richCalculationUnavailable(node, values);
          add([label, ...richChart(node, values).map(item => `${item.label}: ${item.value}`)].filter(Boolean).join('\n'));
        }
        else if (node.kind === 'icon') add([label, richString(node, 'text')].filter(Boolean).join('\n'));
        else if (node.kind === 'divider') add('---', 'markdown');
        else {
          const current = node.props.default;
          const selected = node.kind === 'select' ? richOptions(node).find(option => option.value === current)?.label : undefined;
          const display = selected ?? (typeof current === 'string' || typeof current === 'number' || typeof current === 'boolean' ? String(current) : '');
          add([label, display && display + richString(node, 'suffix')].filter(Boolean).join(': '));
        }
      }
      node.children.forEach(visit);
    };
    doc.roots.forEach(visit);
    return result.length && !unavailableChart ? result : [{ kind: 'markdown' as const, content: source }];
  });
}

const QUEUE_VISIBLE_STEPS = 3;

export function botGroupQueueWindow(plan: BotGroupPlanView): { start: number; end: number } {
  const count = plan.steps.length;
  if (count <= QUEUE_VISIBLE_STEPS + 1) return { start: 0, end: count };
  const active = plan.steps.findIndex((step) => step.status !== 'done' && step.status !== 'skipped');
  const start = Math.min(Math.max((active < 0 ? count - 1 : active) - 1, 0), count - QUEUE_VISIBLE_STEPS);
  return { start, end: start + QUEUE_VISIBLE_STEPS };
}

export type BotGroupThreadFilter = 'mine' | 'all';

export function isBotGroupThreadMine(thread: BotGroupThreadSummary): boolean {
  return thread.participated === true
    || thread.mentionedMe === true
    || thread.following === true
    || thread.unread.mentioned === true;
}

export function isBotGroupThreadActionable(thread: BotGroupThreadSummary, openRootId: string | null = null): boolean {
  return thread.rootId !== openRootId
    && thread.unread.count > 0
    && (thread.unread.mentioned === true || thread.following === true);
}

export function botGroupThreadPreview(
  thread: BotGroupThreadSummary,
  filter: BotGroupThreadFilter,
  reads?: ReturnType<typeof botGroupThreadMentionReads>,
) {
  let mention = filter === 'mine' && thread.unread.mentioned && thread.unread.count > 0
    && thread.lastMention?.messageId.trim() ? thread.lastMention : null;
  if (mention && reads?.read.has(mention.messageId)) {
    const remaining = reads.unread.get(thread.rootId);
    if (!remaining && thread.lastReply?.createdAt === mention.createdAt && thread.lastReply.text === mention.text) return null;
    mention = remaining ?? null;
  }
  const message = mention ?? thread.lastReply;
  if (!message) return null;
  return {
    authorName: message.authorName.trim(),
    text: message.text.replace(/\s+/g, ' ').trim(),
    focusMessageId: mention?.messageId,
  };
}

export function runningBotGroupThreadIds(round: BotGroupRoundView | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  if (round?.status === 'running') {
    for (const speaker of round.speakers) {
      if (speaker.threadRootId && speaker.executionStatus === 'running' && !speaker.stopping) {
        ids.add(speaker.threadRootId);
      }
    }
  }
  return ids;
}

export function includeRunningThreadRoots(
  threads: readonly BotGroupThreadSummary[],
  runningIds: ReadonlySet<string>,
  messages: readonly BotGroupMessageView[] | undefined,
  { selfActorId, threadReadSignature, followOverrides }: {
    selfActorId?: string;
    threadReadSignature?: string;
    followOverrides?: ReadonlyMap<string, boolean>;
  } = {},
): readonly BotGroupThreadSummary[] {
  if (!runningIds.size || !messages?.length) return threads;
  const missing = new Set(runningIds);
  for (const thread of threads) missing.delete(thread.rootId);
  if (!missing.size) return threads;
  const followed = botGroupFollowedRootIds(threadReadSignature);
  const pending: BotGroupThreadSummary[] = [];
  for (const root of messages) {
    if (!missing.has(root.id) || !isBotGroupVisibleTimelineMessage(root)
      || root.kind !== 'message' || (root.replyCount ?? 0) > 0) continue;
    const title = stripBotGroupAttachmentLinks(botGroupOwnWords(botGroupMessageHeadline(root)).trim());
    const file = root.attachments?.[0];
    pending.push({
      rootId: root.id, rootAuthorName: root.authorName, rootAuthorBotId: root.authorBotId,
      rootText: title || file?.name || '',
      rootKind: !title && file ? (file.category === 'image' ? 'image' : 'file') : undefined,
      rootCreatedAt: root.createdAt, participated: root.isSelf === true,
      following: followOverrides?.get(root.id) ?? (followed.has(root.id.toLowerCase()) || undefined),
      mentionedMe: !!selfActorId && !root.isSelf && !root.mentions.all && root.mentions.botIds.includes(selfActorId),
      replyCount: 0, unread: { count: 0, mentioned: false }, lastReply: null,
    });
    missing.delete(root.id);
    if (!missing.size) break;
  }
  return pending.length ? [...threads, ...pending] : threads;
}

export function hasActionableGroupThreads(
  threads: readonly BotGroupThreadSummary[] | undefined,
  openRootId: string | null = null,
): boolean {
  return Boolean(threads?.some(thread => isBotGroupThreadActionable(thread, openRootId)));
}

export function botGroupThreadActivityAt(thread: BotGroupThreadSummary): number {
  const candidates = [thread.lastReply?.createdAt, thread.lastMention?.createdAt, thread.rootCreatedAt];
  return candidates.reduce<number>((latest, value) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(latest, value) : latest), 0);
}

const THREAD_GH_CODE_REF_RE =
  /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/([1-9]\d*)\b/gi;
const THREAD_GL_CODE_REF_RE =
  /https:\/\/([^/\s<>"'`]+)\/((?:[A-Za-z0-9_.-]+\/)+)([A-Za-z0-9_.-]+)\/-\/(merge_requests|issues)\/([1-9]\d*)\b/gi;

export function extractBotGroupThreadCodeRefs(
  texts: readonly string[],
  limit = 8,
): BotGroupThreadCodeRef[] {
  const seen = new Set<string>();
  const refs: BotGroupThreadCodeRef[] = [];
  for (const text of texts) {
    if (!text) continue;
    const candidates: Array<{ index: number; ref: BotGroupThreadCodeRef }> = [];
    for (const match of text.matchAll(THREAD_GH_CODE_REF_RE)) {
      const owner = match[1]!.toLowerCase();
      const repo = match[2]!.replace(/\.git$/i, '').toLowerCase();
      const kind: 'issue' | 'pr' = match[3]!.toLowerCase() === 'pull' ? 'pr' : 'issue';
      const number = Number(match[4]);
      if (!Number.isSafeInteger(number) || number <= 0) continue;
      if (`${owner}/${repo}`.split('/').some(part => part === '.' || part === '..')) continue;
      candidates.push({
        index: match.index ?? 0,
        ref: {
          kind,
          provider: 'github',
          host: 'github.com',
          owner,
          repo,
          number,
          url: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
        },
      });
    }
    for (const match of text.matchAll(THREAD_GL_CODE_REF_RE)) {
      const host = match[1]!.toLowerCase();
      const owner = match[2]!.slice(0, -1).toLowerCase();
      const repo = match[3]!.toLowerCase();
      const kind: 'issue' | 'pr' = match[4]!.toLowerCase() === 'merge_requests' ? 'pr' : 'issue';
      const number = Number(match[5]);
      if (!isPrHost(host) || !Number.isSafeInteger(number) || number <= 0) continue;
      if (`${owner}/${repo}`.split('/').some(part => part === '.' || part === '..')) continue;
      const project = `${owner}/${repo}`.split('/').map(encodeURIComponent).join('/');
      candidates.push({
        index: match.index ?? 0,
        ref: {
          kind,
          provider: 'gitlab',
          host,
          owner,
          repo,
          number,
          url: `https://${host}/${project}/-/${kind === 'pr' ? 'merge_requests' : 'issues'}/${number}`,
        },
      });
    }
    for (const { ref } of candidates.sort((a, b) => a.index - b.index)) {
      const key = `${ref.kind}:${ref.provider ?? 'github'}:${(ref.host ?? 'github.com').toLowerCase()}/${ref.owner}/${ref.repo}#${ref.number}`;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push(ref);
      if (refs.length >= limit) return refs;
    }
  }
  return refs;
}

export function extractBotGroupThreadCodeRefsFromMessages(
  messages: readonly {
    content: readonly {
      type?: unknown;
      text?: unknown;
      fallback?: unknown;
      namespace?: unknown;
      schemaRevision?: unknown;
      data?: unknown;
    }[];
  }[],
  limit = 8,
): BotGroupThreadCodeRef[] {
  const texts: string[] = [];
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'media') continue;
      if (readBotGroupQuoteCard(block) || readBotGroupProcessCard(block) || readBotGroupTaskCard(block)) continue;
      const liveTask = readBotGroupLiveTaskCard(block);
      if (liveTask) {
        if (liveTask.prUrl) texts.push(liveTask.prUrl);
        continue;
      }
      const value = typeof block.text === 'string'
        ? block.text
        : typeof block.fallback === 'string'
          ? block.fallback
          : '';
      if (value) texts.push(value);
    }
  }
  return extractBotGroupThreadCodeRefs(texts, limit);
}

export function pickBotGroupThreadDisplayRefs(
  refs: readonly BotGroupThreadCodeRef[] | undefined,
): { issue: BotGroupThreadCodeRef | null; pr: BotGroupThreadCodeRef | null } {
  if (!refs?.length) return { issue: null, pr: null };
  let issue: BotGroupThreadCodeRef | null = null;
  let pr: BotGroupThreadCodeRef | null = null;
  for (const ref of refs) {
    if (ref.kind === 'issue' && !issue) issue = ref;
    else if (ref.kind === 'pr' && !pr) pr = ref;
    if (issue && pr) break;
  }
  return { issue, pr };
}

export function botGroupCodeRefLabel(
  ref: Pick<BotGroupThreadCodeRef, 'kind' | 'provider' | 'number'>,
): string {
  return `${ref.kind === 'pr' && ref.provider === 'gitlab' ? '!' : '#'}${ref.number}`;
}

const IMAGE_MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|heic|heif|bmp|svg|avif)$/i;
const VIDEO_MEDIA_EXT_RE = /\.(?:mp4|mov|m4v|webm|mkv|avi)$/i;
const AUDIO_MEDIA_EXT_RE = /\.(?:mp3|m4a|wav|ogg|opus|aac|flac|amr)$/i;

export interface BotGroupThreadRootFallback {
  kind: BotGroupThreadRootKind;
  text: string;
}

export function describeBotGroupThreadRootFallback(message: {
  deleted?: unknown;
  threadRootId?: unknown;
  author?: { kind?: unknown };
  content: readonly {
    type?: unknown;
    namespace?: unknown;
    schemaRevision?: unknown;
    data?: unknown;
    caption?: unknown;
    mimeType?: unknown;
  }[];
}): BotGroupThreadRootFallback | null {
  if (message.deleted === true) return null;
  if (message.author?.kind === 'bot') {
    const liveTask = message.content.map(readBotGroupLiveTaskCard).find(Boolean);
    if (liveTask) return { kind: 'task', text: liveTask.title.trim() };
    const task = message.content.map(readBotGroupTaskCard).find(Boolean);
    if (task) return { kind: 'task', text: task.title.trim() };
  }
  if (readBotGroupThreadShareCard(message)) return { kind: 'share', text: '' };
  const media = message.content.find(block => block.type === 'media');
  if (media) {
    const caption = typeof media.caption === 'string' ? media.caption.trim() : '';
    const mime = typeof media.mimeType === 'string' ? media.mimeType.toLowerCase() : '';
    const kind: BotGroupThreadRootKind = mime.startsWith('image/') || IMAGE_MEDIA_EXT_RE.test(caption)
      ? 'image'
      : mime.startsWith('video/') || VIDEO_MEDIA_EXT_RE.test(caption)
        ? 'video'
        : mime.startsWith('audio/') || AUDIO_MEDIA_EXT_RE.test(caption)
          ? 'audio'
          : 'file';
    return { kind, text: caption };
  }
  const otherCard = message.content.find(block => block.type === 'card' && block.namespace !== SCHEDULED_GROUP_DELIVERY_NAMESPACE && !readBotGroupQuoteCard(block) && !readBotGroupProcessCard(block));
  if (otherCard) return { kind: 'card', text: '' };
  return null;
}

export function formatBotGroupThreadRootTitle(
  thread: Pick<BotGroupThreadSummary, 'rootText' | 'rootKind'>,
  labels: {
    kinds: Record<BotGroupThreadRootKind, string>;
    empty: string;
  },
): string {
  const text = thread.rootText.trim();
  if (!thread.rootKind) return text || labels.empty;
  const tag = `[${labels.kinds[thread.rootKind]}]`;
  if (thread.rootKind === 'image' || thread.rootKind === 'video' || thread.rootKind === 'audio') {
    return tag;
  }
  return text ? `${tag} ${text}` : tag;
}

function matchesBotGroupThreadQuery(thread: BotGroupThreadSummary, needle: string): boolean {
  if (!needle) return true;
  const fields = [
    thread.rootText,
    thread.rootAuthorName,
    thread.lastReply?.text,
    thread.lastReply?.authorName,
    thread.lastMention?.text,
    thread.lastMention?.authorName,
    ...(thread.responders?.map(responder => responder.authorName) ?? []),
    ...(thread.refs?.flatMap(ref => [botGroupCodeRefLabel(ref), `${ref.owner}/${ref.repo}`]) ?? []),
  ];
  return fields.some(field => typeof field === 'string' && field.toLocaleLowerCase().includes(needle));
}

function compareBotGroupThreadsByActivity(a: BotGroupThreadSummary, b: BotGroupThreadSummary): number {
  return botGroupThreadActivityAt(b) - botGroupThreadActivityAt(a) || a.rootId.localeCompare(b.rootId);
}

export function filterBotGroupThreads(
  threads: readonly BotGroupThreadSummary[],
  filter: BotGroupThreadFilter,
  query: string,
  openRootId: string | null = null,
): { unread: BotGroupThreadSummary[]; recent: BotGroupThreadSummary[] } {
  const needle = query.trim().toLocaleLowerCase();
  const matched = threads.filter((thread) => {
    if (filter === 'mine' && !isBotGroupThreadMine(thread)) return false;
    return matchesBotGroupThreadQuery(thread, needle);
  });
  const unread: BotGroupThreadSummary[] = [];
  const recent: BotGroupThreadSummary[] = [];
  for (const thread of matched) {
    if (isBotGroupThreadActionable(thread, openRootId)) unread.push(thread);
    else recent.push(thread);
  }
  unread.sort(compareBotGroupThreadsByActivity);
  recent.sort(compareBotGroupThreadsByActivity);
  return { unread, recent };
}

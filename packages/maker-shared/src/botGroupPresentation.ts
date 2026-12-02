/**
 * 伙伴群聊的纯展示判定，Desktop 与手机共用（docs/product-rules/bot-group-chat.md）：
 * 排序、成员名单、轮次标记与分工（安排、下一步、交接文件）的判定，以及提示 / 报错
 * 该用哪一句文案（各端按自己的 i18n 命名空间拼 key）。只依赖群聊契约，不碰 React 与 IPC。
 */
import { deviceDisplayName, type DeviceNameSource } from './deviceList.js';
import { RichAnswerStream, splitRichAnswer, richMarkdown, richString, richLabel, richResolvedValues, richChart, richOptions, richCalculationUnavailable } from './richAnswer.js';
import { createBotGroupReplyMentionResolver } from './botGroupMentions.js';
import { readBotGroupProcessCard } from './botGroupProcess.js';
import { readBotGroupQuoteCard } from './botGroupQuote.js';
import { readBotGroupLiveTaskCard, readBotGroupTaskCard } from './botGroupTask.js';
import { isPrHost } from './sessionPrRefs.js';
import {
  BOT_GROUP_ASSISTANT_NAME,
  isBotGroupPlanOpen,
  isBotGroupCapabilityNoticeCode,
  readBotGroupAssistantNotice,
  readBotGroupCapabilityNotice,
  readBotGroupRuntimeFailureReason,
  readBotGroupThreadShareCard,
  readImportedBotGroupRuntimeFailureCode,
  type BotGroupDetail,
  type BotGroupErrorCode,
  type BotGroupExecutionFailureView,
  type BotGroupMemberView,
  type BotGroupMessageView,
  type BotGroupNoticeCode,
  type BotGroupPlanStepView,
  type BotGroupPlanView,
  type BotGroupReplyMode,
  type BotGroupSummary,
  type BotGroupThreadCodeRef,
  type BotGroupThreadRootKind,
  type BotGroupThreadSummary,
} from './botGroupChat.js';

/** Keep the server's eligible targets and routing IDs; resolve labels from this account's directory. */
export function groupAssistantComputerOptions(
  computers: readonly { id: string; name: string }[] | undefined,
  directory: readonly DeviceNameSource[] | null,
  unnamed: string,
) {
  const names = new Map(directory?.map(device => [device.deviceId, device.name?.trim()]));
  const peers = computers?.map(({ id, name }) => {
    const known = names.get(id);
    return { deviceId: id, name: known && known !== id ? known : name };
  });
  return peers?.map(({ deviceId, name }) => ({
    id: deviceId, name: deviceDisplayName(deviceId, name, unnamed, peers),
  }));
}

interface ChatGroupNamedMember {
  id: string; kind: string; state: string; name: string; ownerActorId?: string; ownerName?: string; assistant?: boolean;
  nickname?: string | null; orgName?: string | null; showOrgName?: boolean;
}

/** Language-neutral separator for an enterprise member's default org suffix (`Name · Org`). */
export const BOT_GROUP_ORG_SEPARATOR = ' · ';

/**
 * Formats a human member's display name for UI surfaces. When an enterprise member appears in an
 * external or cross-org group without a custom group nickname (`showOrgName === true`), appends
 * ` · <orgName>` once. Custom nicknames and non-human members keep their own name unchanged.
 */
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

/**
 * One's own companion used to read 「伙伴名 (主人)」, and companions still write that for a namesake:
 * the spelling keeps naming it, in the composer and in sent messages alike.
 */
export function chatGroupOwnedCompanionLabels(member: Pick<BotGroupMemberView, 'actorKind' | 'isOwned' | 'ownerName' | 'name' | 'nickname' | 'displayName'>): string[] {
  const owner = member.actorKind === 'bot' && member.isOwned === true ? member.ownerName?.trim() : '';
  if (!owner) return [];
  const name = member.name.trim();
  const raw = member.nickname?.trim() || member.displayName?.trim();
  // A literal nickname may already end in 「(主人)」. Prefer known raw names over the old suffix heuristic.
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

/** At most this many recently @mentioned members float above managers in the `@` picker. */
export const BOT_GROUP_RECENT_MENTION_LIMIT = 5;
const BOT_GROUP_RECENT_MENTION_MAX_ENTRIES = 50;
const BOT_GROUP_RECENT_MENTION_MAX_GROUPS = 80;

export type BotGroupMentionRecency = Readonly<Record<string, number>>;
export type BotGroupMentionRecencyStore = Record<string, Record<string, number>>;

/** Trailing tag shown in the `@` mention picker to separate Buddies and human managers from regular members. */
export function botGroupMentionMemberRoleBadge(
  member: Pick<BotGroupMemberView, 'actorKind' | 'assistant' | 'role'>,
): 'owner' | 'admin' | 'buddy' | null {
  if (member.assistant === true || member.actorKind === 'bot') return 'buddy';
  return member.role === 'owner' || member.role === 'admin' ? member.role : null;
}

const positiveTime = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

/** Extract the viewer's own latest @mention timestamp per target from loaded messages. */
export function extractOwnRecentBotGroupMentions(
  messages: readonly Pick<BotGroupMessageView, 'isSelf' | 'authorKind' | 'mentions' | 'createdAt' | 'deleted' | 'kind' | 'threadShare' | 'threadRootId' | 'quote' | 'content'>[],
  members: readonly BotGroupMemberView[],
): Record<string, number> {
  let resolveReplyMentions: ReturnType<typeof createBotGroupReplyMentionResolver> | undefined;
  const recent: Record<string, number> = {};
  for (const message of messages) {
    if (message.deleted || message.threadShare || message.kind === 'notice' || message.kind === 'round-end') continue;
    if (!(message.isSelf === true || (message.isSelf === undefined && message.authorKind === 'user'))) continue;
    const at = positiveTime(message.createdAt);
    // A timeline broadcast carries its expanded recipients. Explicit picks on that send
    // are already known to the sending client and recorded there.
    if (!at || message.mentions?.all || message.mentions?.allBots || !message.mentions?.botIds?.length) continue;
    let targets: Iterable<string> = message.mentions.botIds;
    if (message.threadRootId || message.quote) {
      if (!message.content.includes('@')) continue;
      resolveReplyMentions ??= createBotGroupReplyMentionResolver(chatGroupMentionRoster(members));
      targets = resolveReplyMentions(message.content, message.mentions.botIds);
    }
    for (const botId of targets) {
      if (botId && at > (recent[botId] ?? 0)) recent[botId] = at;
    }
  }
  return recent;
}

export function mergeBotGroupMentionRecency(
  ...sources: readonly (BotGroupMentionRecency | null | undefined)[]
): Record<string, number> {
  const merged: Record<string, number> = {};
  for (const source of sources) {
    if (!source) continue;
    for (const [id, rawAt] of Object.entries(source)) {
      const at = positiveTime(rawAt);
      if (id && at > (merged[id] ?? 0)) merged[id] = at;
    }
  }
  return merged;
}

export function recordBotGroupMentionRecency(
  existing: BotGroupMentionRecency | null | undefined,
  botIds: readonly string[],
  now: number,
  maxEntries: number = BOT_GROUP_RECENT_MENTION_MAX_ENTRIES,
): Record<string, number> {
  const next = mergeBotGroupMentionRecency(existing);
  const stamp = positiveTime(now);
  if (stamp > 0) {
    for (const rawId of botIds) {
      const id = rawId.trim();
      if (id && stamp > (next[id] ?? 0)) next[id] = stamp;
    }
  }
  return pruneBotGroupMentionRecency(next, maxEntries);
}

export function pruneBotGroupMentionRecency(
  recent: Record<string, number>,
  maxEntries: number = BOT_GROUP_RECENT_MENTION_MAX_ENTRIES,
): Record<string, number> {
  const limit = Math.max(1, Math.floor(maxEntries));
  const entries = Object.entries(recent);
  if (entries.length <= limit) return recent;
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return Object.fromEntries(entries.slice(0, limit));
}

export function parseBotGroupMentionRecencyStore(raw: string | null): BotGroupMentionRecencyStore {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const store: BotGroupMentionRecencyStore = {};
    for (const [groupId, value] of Object.entries(parsed)) {
      if (!groupId || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const cleaned = mergeBotGroupMentionRecency(value as Record<string, number>);
      if (Object.keys(cleaned).length > 0) store[groupId] = cleaned;
    }
    return store;
  } catch {
    return {};
  }
}

export function pruneBotGroupMentionRecencyStore(
  store: BotGroupMentionRecencyStore,
  maxGroups: number = BOT_GROUP_RECENT_MENTION_MAX_GROUPS,
): BotGroupMentionRecencyStore {
  const entries = Object.entries(store).filter(([, recency]) => Object.keys(recency).length > 0);
  if (entries.length <= maxGroups) return Object.fromEntries(entries);
  entries.sort((a, b) =>
    Math.max(0, ...Object.values(b[1])) - Math.max(0, ...Object.values(a[1])) || a[0].localeCompare(b[0]),
  );
  return Object.fromEntries(entries.slice(0, maxGroups));
}

/** Preserve the snapshot for duplicate or evicted history, so observers and storage stay idle. */
export function updateBotGroupMentionRecencyStore(
  store: BotGroupMentionRecencyStore, groupId: string, times: BotGroupMentionRecency,
): BotGroupMentionRecencyStore {
  const previous = store[groupId] ?? {};
  if (!Object.entries(times).some(([id, at]) => at > (previous[id] ?? 0))) return store;
  const next = pruneBotGroupMentionRecency(mergeBotGroupMentionRecency(previous, times));
  if (!Object.entries(next).some(([id, at]) => at !== previous[id])) return store;
  const pruned = pruneBotGroupMentionRecencyStore({ ...store, [groupId]: next });
  return pruned[groupId] ? pruned : store;
}

function botGroupMentionBaseTier(member: BotGroupMemberView): number {
  if (member.assistant === true) return 0;
  if (member.isSelf === true) return 6;
  const badge = botGroupMentionMemberRoleBadge(member);
  if (badge === 'owner') return 1;
  if (badge === 'admin') return 2;
  if (member.actorKind === 'bot') return member.isOwned === true ? 3 : 4;
  return 5;
}

function mentionRecencyAt(member: BotGroupMemberView, recency: BotGroupMentionRecency | null | undefined): number {
  if (!recency) return 0;
  return Math.max(
    positiveTime(recency[member.botId]),
    member.actorId && member.actorId !== member.botId ? positiveTime(recency[member.actorId]) : 0,
  );
}

/**
 * Order active `@` mention candidates consistently across Desktop and Mobile:
 * 1. Group Cindy (`assistant`) always first.
 * 2. Up to 5 members this user most recently @mentioned in this group, newest first.
 * 3. Human managers: owner -> admin.
 * 4. User's own companions -> other companions -> remaining members (older recency breaks ties).
 * 5. Current user (`isSelf`) stays selectable in groups, sunk to the bottom unless recently @mentioned.
 */
export function sortBotGroupMentionCandidates(
  members: readonly BotGroupMemberView[],
  recentMentionedAt?: BotGroupMentionRecency | null,
): BotGroupMemberView[] {
  if (members.length <= 1) return [...members];
  const decorated = members.map((member, index) => ({
    member,
    index,
    assistant: member.assistant === true,
    tier: botGroupMentionBaseTier(member),
    recentAt: mentionRecencyAt(member, recentMentionedAt),
  }));
  const topRecent = new Set(
    decorated
      .filter(entry => !entry.assistant && entry.recentAt > 0)
      .sort((a, b) => b.recentAt - a.recentAt || a.tier - b.tier || a.index - b.index)
      .slice(0, BOT_GROUP_RECENT_MENTION_LIMIT)
      .map(entry => entry.index),
  );
  decorated.sort((a, b) => {
    if (a.assistant !== b.assistant) return a.assistant ? -1 : 1;
    const aRecent = topRecent.has(a.index);
    const bRecent = topRecent.has(b.index);
    if (aRecent !== bRecent) return aRecent ? -1 : 1;
    if (aRecent) return b.recentAt - a.recentAt || a.tier - b.tier || a.index - b.index;
    return a.tier - b.tier || b.recentAt - a.recentAt || a.index - b.index;
  });
  return decorated.map(entry => entry.member);
}

/** Only the public speaker name and the buddy mark belong in an exported group message. */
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

/** The server's member.name already includes that room's nickname override. Display only; never infer ownership from names. */
export function chatGroupOwnerName(member: ChatGroupNamedMember, members: readonly ChatGroupNamedMember[]): string {
  const owner = member.kind === 'bot' && member.ownerActorId
    ? members.find(candidate => candidate.id === member.ownerActorId && candidate.kind === 'human' && candidate.state === 'joined')
    : undefined;
  return owner?.name.trim() || member.ownerName?.trim() || '';
}

function chatGroupQualifiedName(name: string, owner: string): string {
  return `${name} (${owner})`;
}

/**
 * Group-scoped labels shared by Desktop and the direct phone client; raw member records stay unchanged.
 * A companion someone else brought reads 「伙伴名 (主人)」. Given `selfId`, in a group the viewer has
 * joined (not a direct room, which projects no members), the viewer's own companions read plainly (bot-group-chat.md「群里显示什么」): alone in a group nobody else reads them, and with
 * other people only a namesake (a person, the group's Cindy or someone else's companion) keeps the
 * owner, since an @ written with the plain name is read by everyone. `everyNamesake` keeps namesakes
 * apart even when alone, for the member names a companion reads and @s by. Without `selfId` every
 * companion names its owner, for text other members read too (quote, share and task cards).
 */
export function chatGroupMemberName(
  member: ChatGroupNamedMember, members: readonly ChatGroupNamedMember[], selfId?: string,
  options: { everyNamesake?: boolean } = {},
): string {
  const owner = chatGroupOwnerName(member, members);
  if (member.kind !== 'bot' || !owner) return member.name;
  const labelled = chatGroupQualifiedName(member.name, owner);
  // Only a group the viewer sits in reads its own companions plainly; a direct room keeps the owner.
  if (!selfId || member.ownerActorId !== selfId
    || !members.some(other => other.id === selfId && other.kind === 'human' && other.state === 'joined')) return labelled;
  const othersHere = members.some(other => other.kind === 'human' && other.state === 'joined' && other.id !== selfId);
  if (!othersHere && !options.everyNamesake) return member.name;
  const plain = member.name.trim();
  const occupied = members.some(other => {
    if (other.id === member.id || other.state !== 'joined') return false;
    const raw = other.name.trim();
    if (other.assistant === true) return raw === plain || BOT_GROUP_ASSISTANT_NAME === plain;
    if (other.kind !== 'bot') return raw === plain || chatGroupHumanDisplayName(other) === plain;
    // Identical raw names under one owner cannot be separated by the same suffix. But every
    // companion's qualified name is reserved, whether displayed or only accepted from older text.
    if (other.ownerActorId !== selfId && raw === plain) return true;
    if (!plain.startsWith(`${other.name.trimStart()} (`)) return false;
    const otherOwner = chatGroupOwnerName(other, members);
    return !!otherOwner && chatGroupQualifiedName(other.name, otherOwner).trim() === plain;
  });
  return occupied ? labelled : member.name;
}

/** Choose the signed-in account's group manager for server mutations on either runtime. */
export function chatGroupManagementActor<M extends { id: string; ownerActorId: string; state: string; role: string }>(
  members: readonly M[], selfId: string,
): string | undefined {
  const eligible = members.filter(member => member.ownerActorId === selfId && member.state === 'joined'
    && (member.role === 'owner' || member.role === 'admin'));
  return (eligible.find(member => member.role === 'owner')
    ?? eligible.find(member => member.id === selfId) ?? eligible[0])?.id;
}

/** A group with member invites enabled also lets an ordinary joined member invite on its own authority. */
export function chatGroupInvitationActor<M extends { id: string; ownerActorId: string; state: string; role: string }>(
  members: readonly M[], selfId: string, allowMemberInvites: boolean,
): string | undefined {
  const manager = chatGroupManagementActor(members, selfId);
  if (manager) return manager;
  if (!allowMemberInvites) return undefined;
  const eligible = members.filter(member => member.ownerActorId === selfId && member.state === 'joined');
  return (eligible.find(member => member.id === selfId) ?? eligible[0])?.id;
}

/** Removing one's own companion is a leave by that companion, not an administrator removal. */
export function chatGroupOwnCompanionRemoval<M extends { id: string; ownerActorId: string; state: string; kind: string }>(
  members: readonly M[], selfId: string, actorId: string, assistantId?: string | null,
): M | undefined {
  return members.find(member => member.id === actorId && member.state === 'joined' && member.kind === 'bot'
    && member.ownerActorId === selfId && member.id !== assistantId);
}

/** Only active members can be mentioned, speak, or keep a group sendable. */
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

/**
 * Fixed display order for the group Members list on Desktop and Mobile:
 * owner -> admin -> group Cindy -> user's own buddies -> other AI assistants & buddies -> remaining human members.
 * Preserves input order within each tier and never reorders by mention recency.
 */
export function sortBotGroupMembers(members: readonly BotGroupMemberView[]): BotGroupMemberView[] {
  if (members.length <= 1) return [...members];
  return members
    .map((member, index) => ({ member, index, tier: botGroupMemberListTier(member) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map(entry => entry.member);
}

/** UI affordances only; the server must authorize every mutation against current membership. */
export function chatGroupMembership(group: Pick<BotGroupSummary, 'serverBacked' | 'members'>) {
  const self = group.members.find(member => member.isSelf === true);
  const owned = (member: BotGroupMemberView) => member.isOwned === true || member.isSelf === true;
  const owner = group.serverBacked === true && group.members.some(member => owned(member) && member.role === 'owner');
  const manager = owner || (group.serverBacked === true && group.members.some(member => owned(member) && member.role === 'admin'));
  // Leaving also removes this account's companions. Another owner from this same account
  // therefore cannot satisfy LAST_OWNER, even when the human is only an ordinary member.
  const otherOwner = group.members.some(member => member.isOwned === false && !member.isSelf && member.role === 'owner');
  const canLeave = group.serverBacked === true && !!self?.actorId && (!owner || otherOwner);
  return { self, owner, manager, canLeave };
}

/** Whether the signed-in human may broadcast @所有人 in this group (default managers only; all members when enabled). */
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

/**
 * 「说给群听的话」（bot-group-chat.md「群里显示什么」第 1 条）：主聊天里人或伙伴发给大家的内容。
 * 话题里的回复（含任务卡话题里每一轮工作回复）、伙伴的工作记录、只给某人看的群 Cindy 提示、
 * 伙伴电脑的能力提示、回复失败／超时提示都不算；任务卡只按它发出的那一条算，原地改状态不是新话。
 */
export function isBotGroupListMessage(message: BotGroupListCandidate): boolean {
  if (message.deleted === true || (message.threadRootId !== null && message.threadRootId !== undefined)) return false;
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
    // Imported history keeps its metadata in this card; only an imported activity line is shown.
    if (block.namespace === 'cindy.local-history') return (block.data as { activity?: unknown } | undefined)?.activity === true && hasWords(block.fallback);
    if (block.namespace === 'cindy.membership') return (block.data as { type?: unknown } | undefined)?.type === 'member.joined';
    return hasWords(block.fallback);
  });
}

/**
 * The message a group's list row shows and is ordered by: the newest one said to the group
 * (`isBotGroupListMessage`), by exact server position. Topic replies, task progress and work
 * records never move the row; unread and @ marks report thread activity on their own.
 */
export function botGroupListMessage<T extends BotGroupListCandidate>(messages: readonly T[]): T | undefined {
  let latest: T | undefined;
  for (const message of messages) {
    if (isBotGroupListMessage(message) && (!latest || BigInt(message.seq) > BigInt(latest.seq))) latest = message;
  }
  return latest;
}

/** One line for a list row: the task's title for a task card, never the progress line its teammate wrote. */
export function botGroupListTaskTitle(message: Pick<BotGroupListCandidate, 'author' | 'content'>): string | undefined {
  if (message.author?.kind !== 'bot') return undefined;
  for (const block of message.content) {
    const task = readBotGroupLiveTaskCard(block) ?? readBotGroupTaskCard(block);
    if (task) return task.title.trim();
  }
  return undefined;
}

/** Creation gives empty groups a position; profile/settings edits are not chat activity. */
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

/** Collapse whitespace so a multi-line message fits a one-line preview. */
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

/** Whether any visible incoming message in this timeline sits after the captured read boundary. */
export function hasUnreadBotGroupMessages(
  messages: readonly (BotGroupMessageView & { pending?: boolean })[],
  boundary: BotGroupUnreadBoundary | null | undefined,
  threadRootId?: string,
): boolean {
  if (!boundary) return false;
  return messages.some((message) => isBotGroupIncomingMessage(message, threadRootId) && isAfterBotGroupUnreadBoundary(message, boundary));
}

/**
 * First visible incoming message after the captured read boundary. Only returns a message when
 * at least one earlier real message sits above it, so a brand-new group or truncated unread head
 * does not draw a misleading divider at the top.
 */
export function findFirstUnreadBotGroupMessageId(
  messages: readonly (BotGroupMessageView & { pending?: boolean })[],
  boundary: BotGroupUnreadBoundary | null | undefined,
  threadRootId?: string,
): string | null {
  if (!boundary) return null;
  let hasEarlierMessage = false;
  for (const message of messages) {
    if (!isBotGroupVisibleTimelineMessage(message, threadRootId)) continue;
    if (isBotGroupIncomingMessage(message, threadRootId) && isAfterBotGroupUnreadBoundary(message, boundary)) {
      return hasEarlierMessage ? message.id : null;
    }
    hasEarlierMessage = true;
  }
  return null;
}

/** Leading names shown inline before a collapsed join run summarizes the rest. */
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
  /** Timeline messages with consecutive `member-joined` runs reduced to their first message. */
  messages: M[];
  /** Deduplicated joined names (in order of first appearance) keyed by the run's representative message id. */
  joinedNamesByMessageId: ReadonlyMap<string, readonly string[]>;
}

/**
 * Collapses consecutive `member-joined` system notices into one representative row so mass joins
 * never flood the timeline. Anchoring on the first message preserves React keys and expansion state
 * while more members join, and keeps date dividers attached to real conversation days.
 */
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

/** New arrivals below a reader's viewport, excluding history pages and repeat snapshots. */
export function botGroupNewMessageCount(messages: readonly BotGroupMessageView[], seenThrough: number | string | null, threadRootId?: string): number {
  if (seenThrough === null) return 0;
  const incoming = new Set<string>();
  for (const message of messages) {
    if (BigInt(message.serverSequence ?? message.sequence) <= BigInt(seenThrough) || !isBotGroupIncomingMessage(message, threadRootId)) continue;
    incoming.add(message.id);
  }
  return incoming.size;
}

/**
 * The only round-end that may offer 「继续讨论」: the newest one, and only while
 * the host says the round can be continued.
 */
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

/** Merge real message pages; current execution state never enters the page cache. */
export function mergeBotGroupMessages(
  older: readonly BotGroupMessageView[],
  latest: readonly BotGroupMessageView[],
): BotGroupMessageView[] {
  const bySequence = new Map<number, BotGroupMessageView>();
  for (const message of [...older, ...latest]) bySequence.set(message.sequence, message);
  return [...bySequence.values()].sort((a, b) => a.sequence - b.sequence);
}

/** Insert live executions by their original timestamp without reordering persisted messages.
 * Without a timestamp, use the exact source row when available; older hosts without either precede history.
 * Never use update/observation time: incremental updates must keep an execution in place.
 */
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
    // Projected failures stay beside their source; their update time is not a history anchor.
    while (!message.id?.startsWith('execution-failure:') && index < pending.length && timestamp(pending[index]!) < message.createdAt) {
      result.push({ kind: 'work', value: pending[index++]! });
    }
    result.push({ kind: 'message', value: message, index: messageIndex });
    for (const item of anchored.get(message) ?? []) result.push({ kind: 'work', value: item });
  }
  for (; index < pending.length; index++) result.push({ kind: 'work', value: pending[index]! });
  return result;
}

/** Bound each HTTP reconciliation request to 100 displayed sources, without truncating loaded history. */
export function botGroupExecutionFailureBatches(sourceIds: readonly string[]): string[][] {
  const unique = [...new Set(sourceIds)];
  const batches: string[][] = [];
  for (let offset = 0; offset < unique.length; offset += 100) batches.push(unique.slice(offset, offset + 100));
  return batches;
}

/** Derive notices once, after pagination, from the latest authorized execution snapshot. */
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
    runtimeFailureCode: failure.code, mentions: { all: false, botIds: [] }, planId: failure.planId,
    ...(readBotGroupRuntimeFailureReason(failure.code, failure.reason) ? { runtimeFailureReason: failure.reason } : {}),
    ...(failure.localDiagnostic ? { runtimeFailureDiagnostic: failure.localDiagnostic } : {}),
    threadRootId: source.threadRootId ?? null, files: [], attachments: [], createdAt: failure.updatedAt ?? source.createdAt,
  }))]);
}

/** Copy variant for a refused group action; null keeps the caller's own fallback. */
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
  | 'quoteUnavailable';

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
]);

/** Specific error copy when the host names a cause the user can act on. */
export function botGroupErrorVariant(errorCode: BotGroupErrorCode | null | undefined): BotGroupErrorVariant | null {
  return (errorCode && ERROR_VARIANTS.get(errorCode)) || null;
}

// ---- 分工 (docs/product-rules/bot-group-chat.md §7) --------------------------

/** Merge plan snapshots from an older page under the latest read; the latest wins. */
export function mergeBotGroupPlans(
  older: readonly BotGroupPlanView[],
  latest: readonly BotGroupPlanView[],
): BotGroupPlanView[] {
  const byId = new Map<string, BotGroupPlanView>();
  for (const plan of older) byId.set(plan.id, plan);
  for (const plan of latest) byId.set(plan.id, plan);
  return [...byId.values()];
}

/** The group's open plan with its steps, when the host sent it along with the detail. */
export function openBotGroupPlan(
  group: Pick<BotGroupDetail, 'openPlan' | 'plans'>,
): BotGroupPlanView | null {
  const openId = group.openPlan?.id;
  if (!openId) return null;
  const plan = group.plans.find((candidate) => candidate.id === openId);
  return plan && isBotGroupPlanOpen(plan.status) ? plan : null;
}

/** The step the host reports as current (running, being redone, or last finished / failed). */
export function currentBotGroupPlanStep(plan: BotGroupPlanView): BotGroupPlanStepView | null {
  if (plan.currentStep === null) return null;
  return plan.steps.find((step) => step.position === plan.currentStep) ?? null;
}

/** Assignment and device admission are different states; stopped plans override stale step state. */
export function botGroupPlanStepState(plan: BotGroupPlanView, step: BotGroupPlanStepView) {
  if (plan.kind === 'talk' && step.status === 'running' && plan.status === 'stopped') return 'stopped';
  if (plan.kind === 'talk' && step.status === 'running' && step.executionStatus === 'queued') return 'queued';
  // A discussion turn that finished without publishing a message answered `NO_REPLY`, so the group
  // shows nothing for it: it was skipped, not spoken. Only an explicit `null` counts — a host that
  // does not report the field at all (legacy projection) keeps the plain done state.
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

/**
 * What the timeline offers under a plan that stopped after a step: 「下一步 · 继续」
 * when the step finished and another one waits, 「没做完 · 重试」 when it failed.
 */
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

/** Composer copy that follows the open plan (placeholder and the 「安排分工」 gate). */
export type BotGroupComposerPlanState =
  | { kind: 'proposed' }
  | { kind: 'running'; botName: string; talk?: boolean }
  | { kind: 'waiting'; botName: string; stepDone: boolean };

export function botGroupComposerPlanState(plan: BotGroupPlanView | null, replyMode: BotGroupReplyMode = 'all'): BotGroupComposerPlanState | null {
  if (!plan) return null;
  if (plan.status === 'proposed') return { kind: 'proposed' };
  const current = currentBotGroupPlanStep(plan);
  // Keep the work-plan state for the division gate, but name a recipient only when
  // ordinary text is actually forwarded to that worker (including legacy plans).
  const botName = replyMode === 'mentioned' ? '' : current?.botName.trim() ?? '';
  // Only promise additions when unmentioned words actually reach the speaking teammate.
  if (plan.status === 'running' && plan.kind === 'talk') return plan.canAdd === false || replyMode === 'mentioned' ? null : { kind: 'running', botName, talk: true };
  if (plan.status === 'running') return { kind: 'running', botName };
  // A queue waiting for 继续 takes a new request, not changes to the last answer (bot-group-chat.md §4.0).
  if (plan.status === 'waiting' && plan.kind === 'talk') return null;
  if (plan.status === 'waiting') return { kind: 'waiting', botName, stepDone: current?.status === 'done' };
  return null;
}

/** A plan that is running or waiting blocks a new 「安排分工」 (the host answers PLAN_OPEN). */
export function isBotGroupDivisionBlocked(state: BotGroupComposerPlanState | null): boolean {
  return state?.kind === 'running' || state?.kind === 'waiting';
}

/** Copy variant for a timeline notice; plan-scoped member notices speak about a step. */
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

/** Member notices inside a plan are about a step, not a chat reply. */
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

/**
 * Absolute path of a hand-off file, or null when the entry could leave the plan's
 * work directory. The host lists files relative to `workDir` with POSIX separators;
 * the join follows the work directory's own separator so Windows paths stay native.
 */
export function botGroupPlanFilePath(workDir: string | null, file: string): string | null {
  if (!workDir || !file) return null;
  if (file.startsWith('/') || file.includes('\\') || /^[A-Za-z]:/.test(file)) return null;
  const segments = file.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  const windows = /^[A-Za-z]:[\\/]/.test(workDir) || workDir.startsWith('\\\\');
  const separator = windows ? '\\' : '/';
  const base = workDir.replace(/[\\/]+$/, '');
  return `${base}${separator}${segments.join(separator)}`;
}

export type BotGroupSidebarPlanPreview =
  /** Running treatment: the organizer is working out a plan. */
  | { kind: 'planning'; botName: string }
  /** Running treatment: a step is in progress. `step` is 1-based. */
  | { kind: 'running'; botName: string; step: number | null; total: number }
  | { kind: 'proposed'; organizerName: string }
  | { kind: 'step-done'; botName: string }
  | { kind: 'step-failed'; botName: string }
  /** Waiting, but the host did not name the step (older host or a removed step). */
  | { kind: 'waiting' };

/** Running previews take the speaking row's place (orange sparkles). */
export function isRunningBotGroupSidebarPreview(
  preview: BotGroupSidebarPlanPreview | null,
): preview is Extract<BotGroupSidebarPlanPreview, { kind: 'planning' | 'running' }> {
  return preview?.kind === 'planning' || preview?.kind === 'running';
}

/**
 * Sidebar line for the group's plan: the organizer working out a plan, a step in
 * progress, a plan waiting for 开始, or a step waiting for 继续 / 重试. Null falls back
 * to the speaking row or the latest message.
 */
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

/** Last path segment for compact labels (project folder, file chips). */
export function botGroupPathBasename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Public media stay accessible without granting group bodies local media authority. */
function publicMediaLink(src: string): string | null {
  try {
    const url = new URL(src);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    // Keep the URL inside one autolink; descriptions continue through literal text.
    return `<${url.href.replace(/[<>\\]/g, char => encodeURIComponent(char))}>`;
  } catch {
    return null;
  }
}

/** Display-only body fragments. Literal component text never becomes Markdown syntax. */
export function botGroupBodyParts(content: string, authorKind?: BotGroupMessageView['authorKind']): Array<{ kind: 'text' | 'markdown'; content: string }> {
  if (authorKind !== 'bot') return [{ kind: 'markdown', content }];
  const parts = splitRichAnswer(content);
  return parts.flatMap((part, index) => {
    const source = content.slice(part.key, parts[index + 1]?.key ?? content.length);
    if (part.kind === 'markdown') return [{ kind: 'markdown' as const, content: source }];
    const doc = new RichAnswerStream().update(part.source, true);
    // Preserve malformed or empty answers rather than silently dropping source content.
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
        // Group body has no task-local media authority. Keep its description readable.
        const description = [label, richString(node, 'alt'), richString(node, 'caption')].filter(text => text.trim()).join('\n');
        // A neutral type marker is not a promise that an attachment was delivered.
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
          // Show authored defaults only; an untouched control is not a user answer.
          const current = node.props.default;
          const selected = node.kind === 'select' ? richOptions(node).find(option => option.value === current)?.label : undefined;
          const display = selected ?? (typeof current === 'string' || typeof current === 'number' || typeof current === 'boolean' ? String(current) : '');
          add([label, display && display + richString(node, 'suffix')].filter(Boolean).join(': '));
        }
      }
      node.children.forEach(visit);
    };
    doc.roots.forEach(visit);
    // Do not present a partial chart as complete data; preserve its source block.
    return result.length && !unavailableChart ? result : [{ kind: 'markdown' as const, content: source }];
  });
}

/** A long queue shows this many turns around the current one until it is expanded. */
const QUEUE_VISIBLE_STEPS = 3;

/** The turns a folded queue shows: the one before the current turn, it, and the next. */
export function botGroupQueueWindow(plan: BotGroupPlanView): { start: number; end: number } {
  const count = plan.steps.length;
  // Folding away a single turn saves nothing.
  if (count <= QUEUE_VISIBLE_STEPS + 1) return { start: 0, end: count };
  const active = plan.steps.findIndex((step) => step.status !== 'done' && step.status !== 'skipped');
  const start = Math.min(Math.max((active < 0 ? count - 1 : active) - 1, 0), count - QUEUE_VISIBLE_STEPS);
  return { start, end: start + QUEUE_VISIBLE_STEPS };
}

// ---- In-group 话题 index (Desktop + Mobile) ---------------------------------------------

export type BotGroupThreadFilter = 'mine' | 'all';

/** Threads the reader participated in, was mentioned in (read or unread), or explicitly follows. */
export function isBotGroupThreadMine(thread: BotGroupThreadSummary): boolean {
  return thread.participated === true
    || thread.mentionedMe === true
    || thread.following === true
    || thread.unread.mentioned === true;
}

/** Quiet actionable-unread gate: only unread @mentions or unread replies in followed threads. */
export function isBotGroupThreadActionable(thread: BotGroupThreadSummary, openRootId: string | null = null): boolean {
  return thread.rootId !== openRootId
    && thread.unread.count > 0
    && (thread.unread.mentioned === true || thread.following === true);
}

/** True when any thread in the group has an actionable unread reply (drives the quiet header dot). */
export function hasActionableGroupThreads(
  threads: readonly BotGroupThreadSummary[] | undefined,
  openRootId: string | null = null,
): boolean {
  return Boolean(threads?.some(thread => isBotGroupThreadActionable(thread, openRootId)));
}

/** Chronological anchor for sorting the thread index (newest activity first). */
export function botGroupThreadActivityAt(thread: BotGroupThreadSummary): number {
  const candidates = [thread.lastReply?.createdAt, thread.lastMention?.createdAt, thread.rootCreatedAt];
  return candidates.reduce<number>((latest, value) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(latest, value) : latest), 0);
}

const THREAD_GH_CODE_REF_RE =
  /https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(pull|issues)\/([1-9]\d*)\b/gi;
const THREAD_GL_CODE_REF_RE =
  /https:\/\/([^/\s<>"'`]+)\/((?:[A-Za-z0-9_.-]+\/)+)([A-Za-z0-9_.-]+)\/-\/(merge_requests|issues)\/([1-9]\d*)\b/gi;

/**
 * Deterministically extracts GitHub PR/Issue and GitLab MR/Issue URLs from thread texts.
 * Callers pass texts newest-first (latest replies -> older replies -> root) so the first item
 * of each kind is the thread's most recent PR or Issue. Bare `#123` mentions are never guessed.
 */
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

/** Extracts PR/Issue links from structured chat messages (newest-first), skipping quote/process cards and including task-card PR URLs. */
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

/** Picks at most 1 latest Issue and 1 latest PR for compact sidebar-style row display. */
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

/** Compact number label matching sidebar PR chips (`#13107` / `!42`). */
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

/**
 * Classifies a non-text thread root message (task card, share card, media, or other card)
 * so the thread list can show its type/title instead of falling back to "No text".
 */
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
  const otherCard = message.content.find(block => block.type === 'card' && !readBotGroupQuoteCard(block) && !readBotGroupProcessCard(block));
  if (otherCard) return { kind: 'card', text: '' };
  return null;
}

/** Formats a thread row's single-line title, identifying non-text roots by type/title. */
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

/**
 * Projects a group's threads for the quiet in-group 话题 index:
 * - Filters by scope (`mine` / `all`) and search query.
 * - Keeps actionable unread threads in a compact leading section without letting old unreads
 *   corrupt chronological order in the main list.
 */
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

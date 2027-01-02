import type { BotGroupMemberView, BotGroupMention } from '@cindy/maker-shared/botGroupChat';
import { chatGroupHumanDisplayName, chatGroupMentionRoster, chatGroupOwnedCompanionLabels } from '@cindy/maker-shared/botGroupPresentation';
import { botGroupMentionRanges, isBotGroupMentionMarker, resolveBotGroupMentions, splitBotGroupMentionSegments, stripBotGroupMentionMarker, BOT_GROUP_HUMAN_BROADCAST_LABELS, type BotGroupTextSegment } from '@cindy/maker-shared/botGroupMentions';

export function chatMessageMentions(message: { mentionAudience?: 'humans' | 'bots' | 'everyone'; mentions?: string[] }): BotGroupMention {
  return { all: message.mentionAudience === 'humans' || message.mentionAudience === 'everyone',
    ...(message.mentionAudience === 'bots' || message.mentionAudience === 'everyone' ? { allBots: true } : {}),
    botIds: message.mentions ?? [] };
}

export const LEGACY_BOT_GROUP_ALL_BOTS_LABELS = [
  'All teammates', '모든 동료', 'Alle Teammitglieder', 'Tous les coéquipiers',
  'Todos los compañeros', 'Todos os colegas', '诸同僚', '諸同僚',
] as const;

export const KNOWN_BOT_GROUP_ALL_LABELS = BOT_GROUP_HUMAN_BROADCAST_LABELS;

export const KNOWN_BOT_GROUP_ALL_BOTS_LABELS = [
  '所有伙伴', '所有夥伴', 'All buddies', 'すべての仲間', '모든 동반자',
  'Todos los amigos', 'Tous les amis', 'Alle Freunde', 'Todos os amigos',
  'Semua Rekan', '諸同伴', '诸同伴',
] as const;

export function botGroupMentionDisplayName(member: BotGroupMemberView): string {
  if (member.actorKind === 'human') return chatGroupHumanDisplayName(member);
  return member.name.trim();
}

export interface BotGroupMentionPoint { x: number; y: number }

export interface BotGroupMentionContext {
  members: readonly BotGroupMemberView[];
  mentions: BotGroupMention;
  serverBacked: boolean;
  allLabels: readonly string[];
  allBotsLabels: readonly string[];
  labels: readonly string[];
  selfMemberId?: string;
  emphasize?: boolean;
  onPress(member: BotGroupMemberView, anchor?: BotGroupMentionPoint): void;
}

export function botGroupMemberMentionLabels(member: BotGroupMemberView) {
  return [member.name, botGroupMentionDisplayName(member), member.nickname || member.displayName || member.name, ...chatGroupOwnedCompanionLabels(member)];
}

type MentionRange = { start: number; end: number };
const overlaps = (a: MentionRange, b: MentionRange) => a.start < b.end && b.start < a.end;

function mergeNestedAliases(ranges: readonly MentionRange[]): MentionRange[] {
  const longestByStart = new Map<number, MentionRange>();
  for (const range of ranges) {
    const existing = longestByStart.get(range.start);
    if (!existing || range.end > existing.end) longestByStart.set(range.start, range);
  }
  return [...longestByStart.values()];
}

function confirmedMobileMentionRanges(text: string, context: BotGroupMentionContext): MentionRange[] {
  const { members, mentions, allLabels, allBotsLabels } = context;
  const rangesFor = (labels: readonly string[]) => [...new Set(labels.map(label => label.trim()))]
    .flatMap(label => botGroupMentionRanges(text, label));
  const humanBroadcasts = mentions.all ? rangesFor(allLabels) : [];
  const botBroadcasts = mentions.allBots ? rangesFor(allBotsLabels) : [];
  const broadcasts = [
    humanBroadcasts.filter(range => !botBroadcasts.some(other => range.start === other.start && range.end < other.end)),
    botBroadcasts.filter(range => !humanBroadcasts.some(other => range.start === other.start && range.end < other.end)),
  ];
  const memberRanges = broadcasts.some(ranges => ranges.length > 1)
    ? rangesFor(members.flatMap(botGroupMemberMentionLabels)) : [];
  const fixedBroadcasts = broadcasts.flatMap(ranges => ranges.length === 1 ? ranges : ranges.filter(range =>
    !memberRanges.some(other => overlaps(other, range))
    && !broadcasts.some(group => group.some(other => other !== range && overlaps(other, range)))));
  const groups = mentions.botIds.map(id => {
    const member = members.find(candidate => candidate.botId === id);
    return member
      ? mergeNestedAliases(rangesFor(botGroupMemberMentionLabels(member)))
        .filter(range => !fixedBroadcasts.some(broadcast => overlaps(range, broadcast)))
      : [];
  });
  const candidates = groups.flat();
  const roster = groups.some(ranges => ranges.length > 1) ? chatGroupMentionRoster(members) : [];
  const typedLabels = roster.flatMap(member => [member.name, member.nickname || member.displayName || member.name, ...(member.aliases ?? [])]);
  const possibleRanges = roster.length ? rangesFor([...context.labels, ...typedLabels, ...allLabels, ...allBotsLabels]) : [];
  const personal = groups.flatMap((ranges, index) => ranges.length === 1 ? ranges : ranges.filter(range => {
    if (possibleRanges.some(other => overlaps(other, range) && (other.start !== range.start || other.end > range.end))) return false;
    const spelling = text.slice(range.start, range.end);
    if (!isBotGroupMentionMarker(spelling[0]) || !typedLabels.some(label => spelling.slice(1) === label.trim())) return false;
    const typed = resolveBotGroupMentions(spelling, { members: roster, allLabels, allBotLabels: [...allBotsLabels, 'bots'] });
    return typed.botIds.length === 1 && typed.botIds[0] === mentions.botIds[index];
  }))
    .filter(range => candidates.includes(range) && !candidates.some(other => other !== range && overlaps(other, range))
      && !broadcasts.some(ranges => ranges.some(broadcast => overlaps(range, broadcast))));
  return [...fixedBroadcasts.filter(range => !fixedBroadcasts.some(other => other !== range && overlaps(other, range))), ...personal]
    .sort((a, b) => a.start - b.start);
}

export function splitMobileBotGroupMentionSegments(text: string, labels: readonly string[], context?: BotGroupMentionContext): BotGroupTextSegment[] {
  if (!context?.mentions.botIds.length) return splitBotGroupMentionSegments(text, labels);
  return splitConfirmedMentionRanges(text, confirmedMobileMentionRanges(text, context));
}

function splitConfirmedMentionRanges(text: string, ranges: readonly MentionRange[]): BotGroupTextSegment[] {
  const segments: BotGroupTextSegment[] = [];
  let cursor = 0;
  for (const { start: from, end: to } of ranges) {
    if (from > cursor) segments.push({ text: text.slice(cursor, from), mention: false });
    segments.push({ text: text.slice(from, to), mention: true });
    cursor = to;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), mention: false });
  return segments;
}

export function botGroupMentionMember(label: string, context: BotGroupMentionContext): BotGroupMemberView | undefined {
  const { members, mentions, serverBacked, allLabels, allBotsLabels } = context;
  const name = stripBotGroupMentionMarker(label).trim();
  const fallback = serverBacked && !mentions.all && !mentions.allBots && mentions.botIds.length === 0;
  const broadcast = [...allLabels, '所有人', '全員', '모두', 'all', 'everyone'].some(label => label.toLowerCase() === name.toLowerCase());
  if ((mentions.all || fallback) && broadcast) return undefined;
  const botBroadcast = [...allBotsLabels, ...LEGACY_BOT_GROUP_ALL_BOTS_LABELS, '所有伙伴', '所有夥伴', 'すべての仲間', '모든 동반자', 'all buddies', 'bots'].some(label => label.toLowerCase() === name.toLowerCase());
  if ((mentions.allBots || fallback) && botBroadcast) return undefined;
  const matches = members.filter(member => (fallback || mentions.botIds.includes(member.botId))
    && botGroupMemberMentionLabels(member)
      .some(candidate => candidate?.trim() === name));
  return matches.length === 1 ? matches[0] : undefined;
}

export const BOT_GROUP_MENTION_PICKER_ROW_HEIGHT = 44;
export const BOT_GROUP_MENTION_PICKER_VISIBLE_ROWS = 5;
export const BOT_GROUP_MENTION_PICKER_STRIP_HEIGHT = 44;

export interface BotGroupMentionPickerLayoutInput {
  viewportHeight: number;
  keyboardHeight: number;
  keyboardVisible: boolean;
  topReserve: number;
  bottomReserve: number;
  composerHeight: number;
  chromeHeight: number;
  singleLineInputHeight: number;
  baseComposerMaxHeight: number;
  optionCount: number;
}

export interface BotGroupMentionPickerLayout {
  orientation: 'vertical' | 'horizontal';
  compact: boolean;
  scrollMaxHeight: number;
  composerAutoMaxHeight: number;
}

export function computeBotGroupMentionPickerLayout(
  input: BotGroupMentionPickerLayoutInput,
): BotGroupMentionPickerLayout {
  const safeViewport = Number.isFinite(input.viewportHeight) && input.viewportHeight > 0 ? input.viewportHeight : 812;
  const effectiveKeyboard = input.keyboardVisible
    ? Math.min(Math.max(0, input.keyboardHeight), Math.round(safeViewport * 0.65))
    : 0;
  const topReserve = Math.max(0, input.topReserve);
  const bottomReserve = input.keyboardVisible ? 0 : Math.max(0, input.bottomReserve);
  const available = Math.max(0, safeViewport - effectiveKeyboard - topReserve - bottomReserve);
  const minComposerHeight = Math.max(64, input.chromeHeight + input.singleLineInputHeight);
  const composerAutoMaxHeight = input.keyboardVisible && available < minComposerHeight + BOT_GROUP_MENTION_PICKER_ROW_HEIGHT * 3 + 24
    ? Math.min(
      input.baseComposerMaxHeight,
      Math.max(minComposerHeight, available - BOT_GROUP_MENTION_PICKER_ROW_HEIGHT * 2 - 24),
    )
    : input.baseComposerMaxHeight;
  const effectiveComposer = Math.min(
    Math.max(input.composerHeight, minComposerHeight),
    Math.max(minComposerHeight, composerAutoMaxHeight),
  );
  const availableForPicker = available - effectiveComposer - 16;
  const compact = input.keyboardVisible && availableForPicker < BOT_GROUP_MENTION_PICKER_ROW_HEIGHT * 3 + 12;
  const orientation = input.keyboardVisible
    && input.optionCount > 1
    && availableForPicker < BOT_GROUP_MENTION_PICKER_ROW_HEIGHT * 2 + 8
    ? 'horizontal'
    : 'vertical';
  const verticalPadding = compact ? 4 : 8;
  const scrollMaxHeight = orientation === 'horizontal'
    ? BOT_GROUP_MENTION_PICKER_STRIP_HEIGHT
    : Math.min(
      BOT_GROUP_MENTION_PICKER_VISIBLE_ROWS * BOT_GROUP_MENTION_PICKER_ROW_HEIGHT,
      Math.max(BOT_GROUP_MENTION_PICKER_ROW_HEIGHT, availableForPicker - verticalPadding),
    );
  return {
    orientation,
    compact,
    scrollMaxHeight,
    composerAutoMaxHeight,
  };
}

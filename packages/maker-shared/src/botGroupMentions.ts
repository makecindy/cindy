import { findInlineCodeRanges } from './mathMarkdown.js';
import type { BotGroupMention } from './botGroupChat.js';

export function botGroupMentionAudience(mentions: BotGroupMention): 'humans' | 'bots' | 'everyone' | undefined {
  return mentions.allBots ? (mentions.all ? 'everyone' : 'bots') : mentions.all ? 'humans' : undefined;
}

export interface BotGroupMentionMember {
  botId: string;
  name: string;
  displayName?: string;
  nickname?: string | null;
  aliases?: readonly string[];
}

export interface BotGroupTrackedMention {
  botId: string;
  label: string;
  replyAuthor?: true;
  start: number;
}

export interface BotGroupMentionQuery {
  start: number;
  query: string;
}

const MAX_MENTION_QUERY_CHARS = 32;

const WORD_BEFORE_AT = /[A-Za-z0-9._%+-]/;
const LATIN_WORD_CHAR = /[A-Za-z0-9_]/;

export function isBotGroupMentionMarker(char: string | undefined): boolean {
  return char === '@' || char === '＠';
}

export function hasBotGroupMentionMarker(text: string): boolean {
  return text.includes('@') || text.includes('＠');
}

export function stripBotGroupMentionMarker(text: string): string {
  return isBotGroupMentionMarker(text[0]) ? text.slice(1) : text;
}

function nextBotGroupMentionMarkerIndex(text: string, from: number): number {
  const half = text.indexOf('@', from);
  const full = text.indexOf('＠', from);
  if (half < 0) return full;
  if (full < 0) return half;
  return Math.min(half, full);
}

function lastBotGroupMentionMarkerIndex(text: string): number {
  return Math.max(text.lastIndexOf('@'), text.lastIndexOf('＠'));
}

export function markdownLinkLabelRanges(input: string): Array<[number, number]> {
  if (!input.includes('[')) return [];
  const closeByOpen = new Int32Array(input.length);
  closeByOpen.fill(-1);
  const parens: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (char === '(') {
      parens.push(i);
    } else if (char === ')') {
      const open = parens.pop();
      if (open !== undefined) closeByOpen[open] = i;
    }
  }
  const endByStart = new Int32Array(input.length);
  endByStart.fill(-1);
  const openBrackets: number[] = [];
  let i = 0;
  while (i < input.length) {
    if (input[i] === '\\') {
      let slashEnd = i;
      while (input[slashEnd] === '\\') slashEnd += 1;
      const next = input[slashEnd];
      i = (slashEnd - i) % 2 === 1 && (next === '[' || next === ']') ? slashEnd + 1 : slashEnd;
      continue;
    }
    if (input[i] === '!' && input[i + 1] === '[') {
      openBrackets.push(i + 1);
      i += 2;
      continue;
    }
    if (input[i] === '[') {
      openBrackets.push(i);
      i += 1;
      continue;
    }
    if (input[i] === ']') {
      const openBracket = openBrackets.pop();
      if (openBracket !== undefined && input[i + 1] === '(') {
        const closeParen = closeByOpen[i + 1]!;
        if (closeParen >= 0) {
          const start = openBracket + 1;
          if (i > endByStart[start]!) endByStart[start] = i;
          i = closeParen + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  const ranges: Array<[number, number]> = [];
  for (let start = 0; start < input.length; start += 1) {
    const end = endByStart[start]!;
    if (end < 0) continue;
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) {
      if (end > last[1]) last[1] = end;
    } else {
      ranges.push([start, end]);
    }
  }
  return ranges;
}

function isMentionSuppressedInLinkLabel(ranges: readonly [number, number][], index: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const [start, end] = ranges[mid]!;
    if (index < start) high = mid - 1;
    else if (index >= end) low = mid + 1;
    else return true;
  }
  return false;
}

function isFullWidthMentionSuppressedInLinkLabel(
  text: string,
  ranges: readonly [number, number][],
  index: number,
): boolean {
  return text[index] === '＠' && isMentionSuppressedInLinkLabel(ranges, index);
}

function isMentionStart(text: string, at: number): boolean {
  return at === 0 || !WORD_BEFORE_AT.test(text[at - 1] ?? '');
}

function endsAtBoundary(label: string, next: string | undefined): boolean {
  if (next === undefined) return true;
  const last = label[label.length - 1] ?? '';
  return !(LATIN_WORD_CHAR.test(last) && LATIN_WORD_CHAR.test(next));
}

interface LabelEntry {
  label: string;
  all: boolean;
  allBots?: boolean;
  botIds: string[];
  aliasIds: string[];
}

function typedTargets(entry: LabelEntry): { botIds: string[]; ambiguous: boolean } {
  const candidates = entry.botIds.length ? entry.botIds : entry.aliasIds;
  return candidates.length > 1 ? { botIds: [], ambiguous: true } : { botIds: candidates, ambiguous: false };
}

function buildLabelEntries(
  members: readonly BotGroupMentionMember[],
  allLabels: readonly string[],
  allBotLabels: readonly string[] = [],
): LabelEntry[] {
  const byLabel = new Map<string, LabelEntry>();
  for (const raw of allLabels) {
    const label = raw.trim();
    if (label) byLabel.set(label, { label, all: true, botIds: [], aliasIds: [] });
  }
  for (const raw of allBotLabels) {
    const label = raw.trim();
    if (label) byLabel.set(label, { label, all: false, allBots: true, botIds: [], aliasIds: [] });
  }
  for (const member of members) {
    const add = (raw: string, full: boolean) => {
      const label = raw.trim();
      if (!label || byLabel.get(label)?.all || byLabel.get(label)?.allBots) return;
      const entry = byLabel.get(label) ?? { label, all: false, botIds: [], aliasIds: [] };
      const owners = full ? entry.botIds : entry.aliasIds;
      if (!owners.includes(member.botId)) owners.push(member.botId);
      byLabel.set(label, entry);
    };
    add(member.name, true);
    for (const alias of member.aliases ?? []) add(alias, true);
    add(member.nickname || member.displayName || '', false);
  }
  return [...byLabel.values()].sort((a, b) => b.label.length - a.label.length);
}

interface MentionToken {
  start: number;
  end: number;
  entry: LabelEntry;
  picked?: true;
}

function validPickedLabel(
  text: string,
  mention: BotGroupTrackedMention,
  linkLabelRanges: readonly [number, number][] = markdownLinkLabelRanges(text),
): string | undefined {
  const { start } = mention;
  const label = mention.label.trim();
  return label && start >= 0 && isBotGroupMentionMarker(text[start]) && isMentionStart(text, start)
    && !isFullWidthMentionSuppressedInLinkLabel(text, linkLabelRanges, start)
    && text.startsWith(label, start + 1) && endsAtBoundary(label, text[start + 1 + label.length])
    ? label : undefined;
}

function scanMentionTokens(
  text: string,
  entries: readonly LabelEntry[],
  tracked: readonly BotGroupTrackedMention[] = [],
  linkLabelRanges: readonly [number, number][] = markdownLinkLabelRanges(text),
): MentionToken[] {
  const pickedByStart = new Map<number, MentionToken>();
  for (const mention of tracked) {
    const label = validPickedLabel(text, mention, linkLabelRanges);
    if (!label) continue;
    const start = mention.start;
    const end = start + 1 + label.length;
    const existing = pickedByStart.get(start);
    if (existing?.end === end) existing.entry.botIds.push(mention.botId);
    else if (!existing || end > existing.end) pickedByStart.set(start, {
      start, end, picked: true, entry: { label, all: false, botIds: [mention.botId], aliasIds: [] },
    });
  }
  return scanMentionRanges(text, entries, [...pickedByStart.values()].sort((a, b) => a.start - b.start), linkLabelRanges);
}

function scanMentionRanges(
  text: string,
  entries: readonly LabelEntry[],
  reserved: readonly MentionToken[] = [],
  linkLabelRanges: readonly [number, number][] = markdownLinkLabelRanges(text),
): MentionToken[] {
  let reservedIndex = 0;
  const tokens: MentionToken[] = [];
  let index = nextBotGroupMentionMarkerIndex(text, 0);
  while (index >= 0) {
    let next = index + 1;
    while (reserved[reservedIndex] && reserved[reservedIndex]!.start < index) reservedIndex++;
    const pick = reserved[reservedIndex];
    if (isFullWidthMentionSuppressedInLinkLabel(text, linkLabelRanges, index)) {
      next = index + 1;
    } else if (pick?.start === index) {
      tokens.push(pick);
      next = pick.end;
    } else if (isMentionStart(text, index)) {
      const entry = entries.find(
        (candidate) =>
          (!pick || index + 1 + candidate.label.length <= pick.start) &&
          text.startsWith(candidate.label, index + 1) &&
          endsAtBoundary(candidate.label, text[index + 1 + candidate.label.length]),
      );
      if (entry) {
        const end = index + 1 + entry.label.length;
        tokens.push({ start: index, end, entry });
        next = end;
      }
    }
    index = nextBotGroupMentionMarkerIndex(text, next);
  }
  return tokens;
}

interface MentionInput {
  members: readonly BotGroupMentionMember[];
  allLabels: readonly string[];
  allBotLabels?: readonly string[];
  tracked?: readonly BotGroupTrackedMention[];
}

export function ambiguousBotGroupMentionLabels(text: string, input: MentionInput): string[] {
  const entries = buildLabelEntries(input.members, input.allLabels, input.allBotLabels);
  const labels: string[] = [];
  for (const token of scanMentionTokens(text, entries, input.tracked)) {
    if (token.picked || token.entry.all || token.entry.allBots || !typedTargets(token.entry).ambiguous) continue;
    if (!labels.includes(token.entry.label)) labels.push(token.entry.label);
  }
  return labels;
}

export function resolveBotGroupMentions(
  text: string,
  input: MentionInput,
): BotGroupMention {
  const entries = buildLabelEntries(input.members, input.allLabels, input.allBotLabels);
  const botIds: string[] = [];
  let all = false;
  let allBots = false;
  for (const token of scanMentionTokens(text, entries, input.tracked)) {
    if (token.entry.all) all = true;
    if (token.entry.allBots) allBots = true;
    for (const botId of token.picked ? token.entry.botIds : typedTargets(token.entry).botIds) {
      if (!botIds.includes(botId)) botIds.push(botId);
    }
  }
  return { all, ...(allBots ? { allBots: true } : {}), botIds };
}

export interface BotGroupRelayStep {
  botId: string;
  task: string;
}

const STEP_CONNECTOR = /(?:然后|接着|随后|之后|最后|再由|再|\b(?:and then|then|next))\s*$/i;
const STEP_BOUNDARY = /(?:^|[\n，,。.;；、→>：:])\s*$/;
const STEP_EDGE_CHAR = /^[\s，,。.;；、→>：:-]$/;

function hasBotGroupMentionMarkerFollowedByText(
  text: string,
  linkLabelRanges: readonly [number, number][],
  start = 0,
  end = text.length,
): boolean {
  for (let index = start; index < end; index++) {
    if (isBotGroupMentionMarker(text[index]) && index + 1 < end && /\S/.test(text[index + 1] ?? '')
      && !isFullWidthMentionSuppressedInLinkLabel(text, linkLabelRanges, index)) return true;
  }
  return false;
}

export function splitBotGroupRelaySteps(
  text: string,
  input: { members: readonly BotGroupMentionMember[]; allLabels: readonly string[]; allBotLabels?: readonly string[] },
): BotGroupRelayStep[] | null {
  const linkLabelRanges = markdownLinkLabelRanges(text);
  const tokens = scanMentionTokens(text, buildLabelEntries(input.members, input.allLabels, input.allBotLabels), [], linkLabelRanges);
  if (!tokens.length) return null;
  if (hasBotGroupMentionMarkerFollowedByText(text, linkLabelRanges, 0, tokens[0]!.start)) return null;
  const steps: BotGroupRelayStep[] = [];
  for (const [index, token] of tokens.entries()) {
    const [botId] = token.entry.all || token.entry.allBots ? [] : typedTargets(token.entry).botIds;
    if (!botId) return null;
    if (index > 0 && !STEP_BOUNDARY.test(text.slice(tokens[index - 1]!.end, token.start).replace(STEP_CONNECTOR, ''))) return null;
    let taskStart = token.end;
    let taskEnd = tokens[index + 1]?.start ?? text.length;
    if (index + 1 < tokens.length) {
      const connector = STEP_CONNECTOR.exec(text.slice(taskStart, taskEnd));
      if (connector) taskEnd = taskStart + connector.index;
    }
    while (taskStart < taskEnd && STEP_EDGE_CHAR.test(text[taskStart]!)) taskStart += 1;
    while (taskEnd > taskStart && STEP_EDGE_CHAR.test(text[taskEnd - 1]!)) taskEnd -= 1;
    const task = text.slice(taskStart, taskEnd);
    if (!task || hasBotGroupMentionMarkerFollowedByText(text, linkLabelRanges, taskStart, taskEnd)) return null;
    steps.push({ botId, task });
  }
  return steps;
}

export function retainBotGroupTrackedMentions(
  previousText: string,
  text: string,
  input: {
    members: readonly BotGroupMentionMember[];
    allLabels: readonly string[];
    allBotLabels?: readonly string[];
    tracked: readonly BotGroupTrackedMention[];
    editStart?: number;
    editEnd?: number;
    mapRange?: (start: number, end: number) => number | undefined;
  },
): BotGroupTrackedMention[] {
  if (input.tracked.length === 0) return [];
  let mapRange = input.mapRange;
  if (!mapRange) {
    const prefixLimit = Math.min(previousText.length, text.length, Math.max(0, input.editStart ?? previousText.length));
    let prefix = 0;
    while (prefix < prefixLimit && previousText[prefix] === text[prefix]) prefix++;
    let previousEnd = previousText.length, nextEnd = text.length;
    const suffixLimit = Math.max(prefix, input.editEnd ?? prefix);
    while (previousEnd > suffixLimit && nextEnd > prefix && previousText[previousEnd - 1] === text[nextEnd - 1]) {
      previousEnd--; nextEnd--;
    }
    const delta = text.length - previousText.length;
    mapRange = (start, end) => end <= prefix ? start : start >= previousEnd ? start + delta : undefined;
  }
  const tracked: BotGroupTrackedMention[] = [];
  const linkLabelRanges = markdownLinkLabelRanges(text);
  for (const mention of input.tracked) {
    const start = mapRange(mention.start, mention.start + 1 + mention.label.trim().length);
    if (start === undefined) continue;
    const mapped = start === mention.start ? mention : { ...mention, start };
    if (validPickedLabel(text, mapped, linkLabelRanges)) tracked.push(mapped);
  }
  return tracked;
}

export function findBotGroupMentionQuery(
  text: string, caret: number,
  candidates: readonly { name: string }[] = [],
): BotGroupMentionQuery | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const at = lastBotGroupMentionMarkerIndex(before);
  if (at < 0 || !isMentionStart(before, at)) return null;
  const query = before.slice(at + 1);
  if (query.length > MAX_MENTION_QUERY_CHARS || /\s/.test(query)) {
    const prefix = query.normalize('NFKC').toLowerCase();
    if (/\s$/.test(query) || !candidates.some(member =>
      member.name.normalize('NFKC').trim().toLowerCase().startsWith(prefix),
    )) return null;
  }
  return { start: at, query };
}

export function filterBotGroupMentionCandidates<T extends { name: string }>(
  query: string,
  candidates: readonly T[],
): T[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [...candidates];
  const prefix: T[] = [];
  const inner: T[] = [];
  for (const candidate of candidates) {
    const name = candidate.name.toLocaleLowerCase();
    if (name.startsWith(needle)) prefix.push(candidate);
    else if (name.includes(needle)) inner.push(candidate);
  }
  return [...prefix, ...inner];
}

export function insertBotGroupMention(
  text: string,
  range: { start: number; end: number },
  label: string,
): { text: string; caret: number } {
  const after = text.slice(range.end);
  const inserted = after.startsWith(' ') ? `@${label}` : `@${label} `;
  const caret = range.start + inserted.length + (after.startsWith(' ') ? 1 : 0);
  return { text: text.slice(0, range.start) + inserted + after, caret };
}

export function botGroupReplyMention(
  text: string, tracked: readonly BotGroupTrackedMention[], author: BotGroupMentionMember | undefined,
) {
  const linkLabelRanges = markdownLinkLabelRanges(text);
  const previous = tracked.find(pick => pick.replyAuthor && pick.start === 0 && validPickedLabel(text, pick, linkLabelRanges));
  const label = author?.name.trim();
  if (!previous && !label) return null;
  let end = previous ? previous.label.length + 1 : 0;
  if (previous && text[end] === ' ') end++;
  const next = author && label ? insertBotGroupMention(text, { start: 0, end }, label)
    : { text: text.slice(end), caret: 0 };
  const delta = next.text.length - text.length;
  const picks = tracked.filter(pick => pick !== previous)
    .map(pick => ({ ...pick, start: pick.start + delta }));
  if (author && label) picks.unshift({ botId: author.botId, label, start: 0, replyAuthor: true });
  return { ...next, tracked: picks };
}

export function insertBotGroupMemberMention(
  text: string,
  tracked: readonly BotGroupTrackedMention[],
  selection: { start: number; end: number },
  member: BotGroupMentionMember | undefined,
): { text: string; caret: number; tracked: BotGroupTrackedMention[]; duplicated: boolean } | null {
  const label = member?.name.trim();
  if (!member || !label) return null;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  if (start === end) {
    const probeEnd = start > 0 && text[start - 1] === ' ' ? start - 1 : start;
    const linkLabelRanges = markdownLinkLabelRanges(text);
    const endingPick = tracked.find(
      pick => pick.start + 1 + pick.label.trim().length === probeEnd && validPickedLabel(text, pick, linkLabelRanges),
    );
    if (endingPick) {
      if (endingPick.botId === member.botId) {
        return { text, caret: start, tracked: [...tracked], duplicated: true };
      }
    } else {
      const tokenStart = probeEnd - 1 - label.length;
      if (
        tokenStart >= 0
        && isBotGroupMentionMarker(text[tokenStart])
        && isMentionStart(text, tokenStart)
        && text.slice(tokenStart + 1, probeEnd) === label
        && endsAtBoundary(label, text[probeEnd])
      ) {
        return { text, caret: start, tracked: [...tracked, { botId: member.botId, label, start: tokenStart }], duplicated: false };
      }
    }
  }
  const needsLeadSpace = start > 0 && !/\s$/.test(text.slice(0, start));
  const mentionStart = start + (needsLeadSpace ? 1 : 0);
  const before = text.slice(0, start) + (needsLeadSpace ? ' ' : '');
  const after = text.slice(end);
  const hasTrailingSpace = after.startsWith(' ');
  const inserted = hasTrailingSpace ? `@${label}` : `@${label} `;
  const nextText = before + inserted + after;
  const caret = mentionStart + inserted.length + (hasTrailingSpace ? 1 : 0);
  const delta = nextText.length - text.length;
  const nextLinkLabelRanges = markdownLinkLabelRanges(nextText);
  const nextTracked = tracked
    .flatMap(pick => {
      const pickEnd = pick.start + 1 + pick.label.trim().length;
      if (pickEnd <= start) return [pick];
      if (pick.start >= end) return [{ ...pick, start: pick.start + delta }];
      return [];
    })
    .filter(pick => validPickedLabel(nextText, pick, nextLinkLabelRanges));
  nextTracked.push({ botId: member.botId, label, start: mentionStart });
  return { text: nextText, caret, tracked: nextTracked, duplicated: false };
}

export interface BotGroupTextSegment {
  text: string;
  mention: boolean;
}

export function botGroupMentionRanges(text: string, rawLabel: string): { start: number; end: number }[] {
  const label = rawLabel.trim();
  if (!label) return [];
  const ranges: { start: number; end: number }[] = [];
  const linkLabelRanges = markdownLinkLabelRanges(text);
  for (let start = nextBotGroupMentionMarkerIndex(text, 0); start >= 0; start = nextBotGroupMentionMarkerIndex(text, start + 1)) {
    if (isFullWidthMentionSuppressedInLinkLabel(text, linkLabelRanges, start)) continue;
    if (!text.startsWith(label, start + 1)) continue;
    const end = start + 1 + label.length;
    if (isMentionStart(text, start) && endsAtBoundary(label, text[end])) ranges.push({ start, end });
  }
  return ranges;
}

const BOT_GROUP_LOCALIZED_BROADCAST_LABELS = [
  '所有人', '所有伙伴', '所有夥伴', '诸人', '诸同伴', '众人', '諸人', '諸同伴', '眾人',
  '全員', 'すべての仲間', '모두', '모든 동반자', 'Everyone', 'All buddies',
  'Alle', 'Alle Freunde', 'Todos', 'Todos los amigos', 'Todos os amigos',
  'Tout le monde', 'Tous les amis', 'Semua orang', 'Semua Rekan',
] as const;

export const BOT_GROUP_BROADCAST_MENTION_LABELS = [
  ...BOT_GROUP_LOCALIZED_BROADCAST_LABELS, 'all', 'all bots', 'bots',
] as const;

export const BOT_GROUP_BOT_BROADCAST_LABELS = [
  '所有伙伴', '所有夥伴', 'すべての仲間', '모든 동반자', 'All buddies',
  'Alle Freunde', 'Tous les amis', 'Todos los amigos', 'Todos os amigos', '诸同伴', '諸同伴',
  'All teammates', '모든 동료', 'Alle Teammitglieder', 'Tous les coéquipiers',
  'Todos los compañeros', 'Todos os colegas', '诸同僚', '諸同僚', 'bots',
] as const;

export const BOT_GROUP_HUMAN_BROADCAST_LABELS = [
  '所有人', 'Everyone', '全員', '모두', 'Todos', 'Tout le monde',
  'Alle', 'Semua orang', '眾人', '众人', '诸人', '諸人', 'all',
] as const;

export function matchesBotGroupMentionLabel(text: string, labels: readonly string[]): boolean {
  const name = text.slice(1).trim().toLowerCase();
  return labels.some(label => label.trim().toLowerCase() === name);
}

export function botGroupMentionTone(
  text: string,
  mentions: BotGroupMention,
  allLabels: readonly string[],
  allBotsLabels: readonly string[],
  memberId?: string,
  selfMemberId?: string,
): 'plain' | 'all' | 'self' {
  if (mentions.all && matchesBotGroupMentionLabel(text, allLabels)) return 'all';
  if (mentions.allBots && matchesBotGroupMentionLabel(text, allBotsLabels)) return 'plain';
  return memberId && memberId === selfMemberId && mentions.botIds.includes(memberId) ? 'self' : 'plain';
}

export const BOT_GROUP_RENDERED_BROADCAST_LABELS = [
  ...BOT_GROUP_LOCALIZED_BROADCAST_LABELS, ...BOT_GROUP_BOT_BROADCAST_LABELS,
] as const;

const LEADING_MENTION_SEPARATORS = /^[\s,，:：、]+/;
const SINGLE_MENTION_BOUNDARY = /^[\s,，:：、;；!！?？。~～—–]/;

export function hasLeadingBotGroupMention(text: string, rawLabel: string): boolean {
  const label = rawLabel.trim();
  if (!label) return false;
  const trimmed = text.trimStart();
  if (!isBotGroupMentionMarker(trimmed[0]) || !trimmed.startsWith(label, 1)) return false;
  const after = trimmed.slice(1 + label.length);
  return after.length === 0 || SINGLE_MENTION_BOUNDARY.test(after);
}

export function prependBotGroupMention(text: string, rawLabel: string, competingLabels: readonly string[] = []): string {
  const label = rawLabel.trim();
  if (!label) return text;
  if (hasLeadingBotGroupMention(text, label)) {
    const normalized = text.replace(/^(\s*)＠/, '$1@');
    const leading = normalized.trimStart();
    const longer = competingLabels.some(raw => {
      const other = raw.trim();
      return other.length > label.length && leading.startsWith(`@${other}`)
        && endsAtBoundary(other, leading[other.length + 1]);
    });
    if (!longer) return normalized;
  }
  return text ? `@${label} ${text}` : `@${label}`;
}

export function stripLeadingBotGroupMentions(
  text: string,
  input: {
    members: readonly BotGroupMentionMember[];
    allLabels?: readonly string[];
    allBotLabels?: readonly string[];
  },
): string {
  const entries = buildLabelEntries(input.members, input.allLabels ?? [], input.allBotLabels);
  let rest = text.trim();
  while (isBotGroupMentionMarker(rest[0])) {
    const entry = entries.find((candidate) => {
      const len = candidate.label.length;
      const next = rest[1 + len];
      if (next === '/' || !endsAtBoundary(candidate.label, next)) return false;
      return candidate.all || candidate.allBots
        ? rest.slice(1, 1 + len).toLocaleLowerCase() === candidate.label.toLocaleLowerCase()
        : rest.startsWith(candidate.label, 1);
    });
    if (!entry) break;
    rest = rest.slice(1 + entry.label.length).replace(LEADING_MENTION_SEPARATORS, '');
  }
  return rest;
}

export function splitBotGroupMentionSegments(
  text: string,
  labels: readonly string[],
): BotGroupTextSegment[] {
  const entries = [...new Set(labels.map((label) => label.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((label) => ({ label, all: false, botIds: [], aliasIds: [] }));
  const segments: BotGroupTextSegment[] = [];
  let cursor = 0;
  for (const token of scanMentionRanges(text, entries)) {
    if (token.start > cursor) segments.push({ text: text.slice(cursor, token.start), mention: false });
    segments.push({ text: text.slice(token.start, token.end), mention: true });
    cursor = token.end;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), mention: false });
  return segments;
}

export const GROUP_MENTION_READ_MS = 800;
export const GROUP_MENTION_VISIBLE_FRACTION = 0.6;
export const GROUP_MENTION_HINT_MS = 4000;

export function hasReadableGroupMention(visibleHeight: number, messageHeight: number, viewportHeight: number): boolean {
  return messageHeight > 0 && viewportHeight > 0
    && visibleHeight >= GROUP_MENTION_VISIBLE_FRACTION * Math.min(messageHeight, viewportHeight);
}

export function groupMentionRevealDelta(
  original: { top: number; bottom: number },
  viewport: { top: number; bottom: number },
): number | null {
  if (![original.top, original.bottom, viewport.top, viewport.bottom].every(Number.isFinite)
    || original.bottom <= original.top || viewport.bottom <= viewport.top) return null;
  const start = original.top - viewport.top;
  const end = original.bottom - viewport.bottom;
  const nearest = Math.max(Math.min(start, end), Math.min(0, Math.max(start, end)));
  return Math.abs(nearest) <= 0.5 ? 0 : nearest;
}

const GROUP_MENTION_PREVIEW_MAX_CHARS = 240;
const MENTION_MARKDOWN_BLOCK_PREFIX_RE = /^(?:#{1,6}\s+|>\s*|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/;
const MENTION_MARKDOWN_RULE_RE = /^(?:[-*_]\s*){3,}$/;

function stripMentionMarkdownLinks(input: string): string {
  if (!input.includes('[')) return input;
  let out = '';
  let i = 0;
  let nextCloseBracket = -1;
  let noCloseBracket = false;
  let nextCloseParen = -1;
  let noCloseParen = false;
  while (i < input.length) {
    const isImg = input[i] === '!' && input[i + 1] === '[';
    if ((isImg || input[i] === '[') && !noCloseBracket && !noCloseParen) {
      const openBracket = isImg ? i + 1 : i;
      if (nextCloseBracket <= openBracket) {
        nextCloseBracket = input.indexOf(']', openBracket + 1);
        if (nextCloseBracket < 0) noCloseBracket = true;
      }
      if (!noCloseBracket && input[nextCloseBracket + 1] === '(') {
        const parenSearchStart = nextCloseBracket + 2;
        if (nextCloseParen < parenSearchStart) {
          nextCloseParen = input.indexOf(')', parenSearchStart);
          if (nextCloseParen < 0) noCloseParen = true;
        }
        if (!noCloseParen) {
          out += input.slice(openBracket + 1, nextCloseBracket);
          i = nextCloseParen + 1;
          continue;
        }
      }
    }
    out += input[i]!;
    i += 1;
  }
  return out;
}

function stripMentionMarkdownBlockPrefixes(raw: string): string {
  let rest = raw.trim();
  if (!rest || rest.startsWith('```') || MENTION_MARKDOWN_RULE_RE.test(rest)) return '';
  for (;;) {
    const match = MENTION_MARKDOWN_BLOCK_PREFIX_RE.exec(rest);
    if (!match) break;
    rest = rest.slice(match[0].length);
  }
  return rest;
}

function clipMentionPreview(text: string, max = GROUP_MENTION_PREVIEW_MAX_CHARS): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : text;
}

export function formatBotGroupMentionPreview(text: string): string {
  const parts: string[] = [];
  let collected = 0;
  for (const raw of text.split(/\r?\n/)) {
    const content = stripMentionMarkdownBlockPrefixes(raw).replaceAll('\0', ' ');
    const ranges = findInlineCodeRanges(content);
    let masked = '';
    let cursor = 0;
    for (const [index, [start, end]] of ranges.entries()) {
      masked += content.slice(cursor, start) + `\0${index}\0`;
      cursor = end;
    }
    masked += content.slice(cursor);
    const line = stripMentionMarkdownLinks(masked)
      .replace(/(\*\*|__|~~|`)/g, '')
      .replace(/(^|[\s(（])[*_]([^*_\s][^*_]*)[*_](?=$|[\s.,;:!?)）])/g, '$1$2')
      .replace(/\0(\d+)\0/g, (_, index) => {
        const [start, end] = ranges[Number(index)];
        const width = content.slice(start, end).match(/^`+/)![0].length;
        return content.slice(start + width, end - width);
      })
      .replace(/\s+/g, ' ')
      .trim();
    if (!line) continue;
    parts.push(line);
    collected += line.length + 1;
    if (collected > GROUP_MENTION_PREVIEW_MAX_CHARS + 32) break;
  }
  const compact = parts.join(' ').trim() || text.replace(/\s+/g, ' ').trim();
  return clipMentionPreview(compact);
}

const NO_DISMISSED_MENTIONS: ReadonlySet<string> = new Set();

export function createGroupMentionDismissals(maxGroups = 200) {
  const groups = new Map<string, ReadonlySet<string>>();
  const listeners = new Set<() => void>();
  return {
    get(scope: string): ReadonlySet<string> {
      return groups.get(scope) ?? NO_DISMISSED_MENTIONS;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dismiss(scope: string, messageIds: readonly string[]) {
      const previous = groups.get(scope) ?? NO_DISMISSED_MENTIONS;
      if (messageIds.every(id => previous.has(id))) return;
      groups.delete(scope);
      groups.set(scope, new Set([...previous, ...messageIds]));
      if (groups.size > maxGroups) groups.delete(groups.keys().next().value!);
      for (const listener of listeners) listener();
    },
  };
}

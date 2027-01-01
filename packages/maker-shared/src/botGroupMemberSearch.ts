import { match, pinyin } from 'pinyin-pro';
import type { BotGroupMemberView } from './botGroupChat.js';

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\u03c2/g, '\u03c3');
}

function stripBotOwnerSuffix(member: BotGroupMemberView, normalizedName: string): string {
  if (member.actorKind !== 'bot' || member.assistant === true) return normalizedName;
  const owner = member.ownerName ? normalize(member.ownerName) : '';
  if (!owner) return normalizedName;
  const suffix = ` (${owner})`;
  return normalizedName.endsWith(suffix) ? normalizedName.slice(0, -suffix.length).trim() : normalizedName;
}

function mentionPriorityTier(member: BotGroupMemberView, inContext: boolean): number {
  if (member.assistant === true) return 0;
  if (member.actorKind === 'bot' && member.isOwned === true) return 1;
  if (inContext) return 2;
  if (member.actorKind === 'bot') return 3;
  if (member.isSelf === true) return 7;
  if (member.role === 'owner') return 4;
  if (member.role === 'admin') return 5;
  return 6;
}

function createPinyinMatcher() {
  const pinyinByName = new Map<string, readonly string[]>();
  return (name: string, needle: string): boolean => {
    if (!/\p{Script=Han}/u.test(name)) return false;
    let terms = pinyinByName.get(name);
    if (!terms) {
      const syllables = pinyin(name, {
        type: 'array', toneType: 'none', surname: 'head', v: true, nonZh: 'consecutive',
      });
      terms = [syllables.join(''), syllables.map(syllable => syllable[0] ?? '').join('')];
      pinyinByName.set(name, terms);
    }
    return terms.some(term => term.includes(needle)) ||
      match(name, needle, { continuous: true, precision: 'start' }) !== null;
  };
}

export function createBotGroupMemberSearch(
  members: readonly BotGroupMemberView[],
  directoryLabel?: (member: BotGroupMemberView) => string,
) {
  const roster = members.map(member => ({
    member,
    name: normalize(directoryLabel ? directoryLabel(member) : member.name),
    originalName: directoryLabel && member.displayName ? normalize(member.displayName) : '',
    details: directoryLabel
      ? [member.name, member.displayName, member.ownerName, member.orgName, member.department, member.departmentPath]
          .flatMap(value => value ? [normalize(value)] : [])
      : [],
    ownerName: directoryLabel && member.ownerName ? normalize(member.ownerName) : '',
  }));
  const matchesPinyin = createPinyinMatcher();

  return (query: string): BotGroupMemberView[] => {
    const needle = normalize(query);
    if (!needle) return [...members];
    const phoneticNeedle = needle.replaceAll('ü', 'v');
    const searchPinyin = /^[a-z]+$/.test(phoneticNeedle);
    const exact: BotGroupMemberView[] = [];
    const prefix: BotGroupMemberView[] = [];
    const inner: BotGroupMemberView[] = [];
    const phonetic: BotGroupMemberView[] = [];
    const directoryMatches: BotGroupMemberView[] = [];
    const originalNamePhonetic: BotGroupMemberView[] = [];
    for (const { member, name, originalName, ownerName, details } of roster) {
      if (name === needle) exact.push(member);
      else if (name.startsWith(needle)) prefix.push(member);
      else if (name.includes(needle)) inner.push(member);
      else if (searchPinyin && matchesPinyin(name, phoneticNeedle)) phonetic.push(member);
      else if (details.some(value => value.includes(needle))) directoryMatches.push(member);
      else if (searchPinyin && ((originalName && originalName !== name && matchesPinyin(originalName, phoneticNeedle))
        || (ownerName && matchesPinyin(ownerName, phoneticNeedle)))) {
        originalNamePhonetic.push(member);
      }
    }
    return [...exact, ...prefix, ...inner, ...phonetic, ...directoryMatches, ...originalNamePhonetic];
  };
}

export function createBotGroupMentionSearch(
  members: readonly (BotGroupMemberView & { aliases?: readonly string[] })[],
  options?: { contextIds?: readonly string[] },
) {
  const contextOrder = new Map<string, number>();
  (options?.contextIds ?? []).forEach((id, index) => {
    if (!contextOrder.has(id)) contextOrder.set(id, index);
  });
  const roster = members.map((member, index) => {
    const fullName = normalize(member.name);
    const baseName = stripBotOwnerSuffix(member, fullName);
    const ownerName = member.ownerName ? normalize(member.ownerName) : '';
    const aliasSet = new Set<string>();
    for (const raw of [member.displayName, member.nickname, ...(member.aliases ?? [])]) {
      if (!raw) continue;
      const normalized = normalize(raw);
      if (normalized && normalized !== fullName && normalized !== baseName) aliasSet.add(normalized);
    }
    const contextRank = contextOrder.get(member.botId);
    return {
      member,
      index,
      fullName,
      baseName,
      aliases: [...aliasSet],
      ownerName,
      contextRank: contextRank ?? Number.MAX_SAFE_INTEGER,
      priorityTier: mentionPriorityTier(member, contextRank !== undefined),
    };
  });
  const matchesPinyin = createPinyinMatcher();

  return (query: string): BotGroupMemberView[] => {
    const needle = normalize(query);
    if (!needle) return [...members];
    const phoneticNeedle = needle.replaceAll('ü', 'v');
    const searchPinyin = /^[a-z]+$/.test(phoneticNeedle);
    const hits: Array<{
      member: BotGroupMemberView;
      index: number;
      matchRank: number;
      priorityTier: number;
      contextRank: number;
    }> = [];

    for (const entry of roster) {
      let matchRank: number | null = null;
      if (entry.fullName === needle || entry.baseName === needle) matchRank = 0;
      else if (entry.baseName.startsWith(needle) || entry.fullName.startsWith(needle)) matchRank = 1;
      else if (entry.baseName.includes(needle)) matchRank = 2;
      else if (searchPinyin && matchesPinyin(entry.baseName, phoneticNeedle)) matchRank = 3;
      else if (entry.aliases.some(alias => alias === needle || alias.startsWith(needle))) matchRank = 4;
      else if (entry.aliases.some(alias => alias.includes(needle) || (searchPinyin && matchesPinyin(alias, phoneticNeedle)))) matchRank = 5;
      else if (entry.fullName.includes(needle) || (entry.ownerName && (entry.ownerName.includes(needle) || (searchPinyin && matchesPinyin(entry.ownerName, phoneticNeedle))))) matchRank = 6;

      if (matchRank !== null) {
        hits.push({
          member: entry.member,
          index: entry.index,
          matchRank,
          priorityTier: entry.priorityTier,
          contextRank: entry.contextRank,
        });
      }
    }

    hits.sort((a, b) => {
      const aExact = a.matchRank === 0 ? 0 : 1;
      const bExact = b.matchRank === 0 ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      if (aExact === 0) {
        return a.priorityTier - b.priorityTier || a.contextRank - b.contextRank || a.index - b.index;
      }
      const aOwnerOnly = a.matchRank === 6 ? 1 : 0;
      const bOwnerOnly = b.matchRank === 6 ? 1 : 0;
      if (aOwnerOnly !== bOwnerOnly) return aOwnerOnly - bOwnerOnly;
      if (aOwnerOnly === 1) {
        return a.priorityTier - b.priorityTier || a.contextRank - b.contextRank || a.index - b.index;
      }
      const aBoosted = a.priorityTier <= 2 ? 0 : 1;
      const bBoosted = b.priorityTier <= 2 ? 0 : 1;
      if (aBoosted !== bBoosted) return aBoosted - bBoosted;
      if (aBoosted === 0) {
        return a.priorityTier - b.priorityTier || a.contextRank - b.contextRank || a.matchRank - b.matchRank || a.index - b.index;
      }
      return a.matchRank - b.matchRank || a.priorityTier - b.priorityTier || a.index - b.index;
    });

    return hits.map(hit => hit.member);
  };
}

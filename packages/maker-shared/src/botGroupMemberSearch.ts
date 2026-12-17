import { match, pinyin } from 'pinyin-pro';
import type { BotGroupMemberView } from './botGroupChat.js';

function normalize(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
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
  const pinyinByName = new Map<string, readonly string[]>();

  function matchesPinyin(name: string, needle: string): boolean {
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
  }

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

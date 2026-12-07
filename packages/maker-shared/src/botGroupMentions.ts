/**
 * 群聊输入框里的 @ 点名：纯文本解析，不依赖 React 与 IPC。
 *
 * 输入框是普通 textarea，点名以 `@名字 ` 的形式留在正文里。发送时以正文为准重新解析。
 * 一个 @ 只指向一个身份：从候选里选的按记下的 botId；手打的名字先按完整名（显示名或旧完整名）找，
 * 没有人叫这个完整名字时才按短名（昵称／原名）找，仍对应多位成员就谁也不点名，
 * 由输入框提示从列表选择。成员离群后仍保留显式目标，由宿主拒绝失效目标。
 * 宿主按解析结果决定谁回答（docs/product-rules/bot-group-chat.md §4.1）。
 */
import type { BotGroupMention } from './botGroupChat.js';

/** Wire broadcast identity stays distinct from individually named actors. */
export function botGroupMentionAudience(mentions: BotGroupMention): 'humans' | 'bots' | 'everyone' | undefined {
  return mentions.allBots ? (mentions.all ? 'everyone' : 'bots') : mentions.all ? 'humans' : undefined;
}

export interface BotGroupMentionMember {
  botId: string;
  name: string;
  /** Chat Server's undecorated name, so an existing @name still resolves. */
  displayName?: string;
  nickname?: string | null;
  /** Alternate full names (not short aliases), e.g. 「伙伴名 (所属用户)」 from earlier messages. */
  aliases?: readonly string[];
}

/** An explicitly picked mention; `label` is the text after `@`. */
export interface BotGroupTrackedMention {
  botId: string;
  label: string;
  /** Inserted by the reply action; a new reply can replace its intact prefix. */
  replyAuthor?: true;
  /** UTF-16 index of this picked token's `@` in the untrimmed draft. */
  start: number;
}

export interface BotGroupMentionQuery {
  /** Index of the `@`. */
  start: number;
  /** Text typed after `@`, up to the caret. */
  query: string;
}

/** 候选词最长这么多字；再长就当成普通正文，不再弹候选。 */
const MAX_MENTION_QUERY_CHARS = 32;

/** `@` 紧跟在这些字符后面时是邮箱或标识符的一部分，不是点名。 */
const WORD_BEFORE_AT = /[A-Za-z0-9._%+-]/;
const LATIN_WORD_CHAR = /[A-Za-z0-9_]/;

function isMentionStart(text: string, at: number): boolean {
  return at === 0 || !WORD_BEFORE_AT.test(text[at - 1] ?? '');
}

/**
 * 中文名后面常常直接接正文（「@小满帮我查一下」），所以名字不要求后面跟空格；
 * 只有以拉丁字母或数字结尾的名字才要求词边界，免得 `@Anna` 被当成 `@Ann`。
 */
function endsAtBoundary(label: string, next: string | undefined): boolean {
  if (next === undefined) return true;
  const last = label[label.length - 1] ?? '';
  return !(LATIN_WORD_CHAR.test(last) && LATIN_WORD_CHAR.test(next));
}

interface LabelEntry {
  label: string;
  all: boolean;
  allBots?: boolean;
  /** Members whose current or legacy full name is this label. */
  botIds: string[];
  /** Members this label is only a short name (nickname / undecorated name) of. */
  aliasIds: string[];
}

/**
 * Who an unpicked `@label` names: exactly one identity or nobody. A member whose current or legacy full name
 * is the label wins over members it is only a short name of (「@Cindy」 is the member named
 * 「Cindy」, not 「Cindy (Chris)」); a label several members still share names none of them.
 */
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
  // 最长优先：`@小满满` 不能先被 `@小满` 截走。
  return [...byLabel.values()].sort((a, b) => b.label.length - a.label.length);
}

interface MentionToken {
  start: number;
  end: number;
  entry: LabelEntry;
  picked?: true;
}

function validPickedLabel(text: string, mention: BotGroupTrackedMention): string | undefined {
  const { start } = mention;
  const label = mention.label.trim();
  return label && start >= 0 && isMentionStart(text, start)
    && text.startsWith(`@${label}`, start) && endsAtBoundary(label, text[start + 1 + label.length])
    ? label : undefined;
}

function scanMentionTokens(text: string, entries: readonly LabelEntry[], tracked: readonly BotGroupTrackedMention[] = []): MentionToken[] {
  const pickedByStart = new Map<number, MentionToken>();
  for (const mention of tracked) {
    const label = validPickedLabel(text, mention);
    if (!label) continue;
    const start = mention.start;
    const end = start + 1 + label.length;
    const existing = pickedByStart.get(start);
    if (existing?.end === end) existing.entry.botIds.push(mention.botId);
    else if (!existing || end > existing.end) pickedByStart.set(start, {
      start, end, picked: true, entry: { label, all: false, botIds: [mention.botId], aliasIds: [] },
    });
  }
  // Reserve explicit spans before looking up typed names. A longer name may
  // start before a pick, or at the pick and extend into the surrounding text.
  return scanMentionRanges(text, entries, [...pickedByStart.values()].sort((a, b) => a.start - b.start));
}

/** Match within the gaps between already identified, ordered mention ranges. */
function scanMentionRanges(text: string, entries: readonly LabelEntry[], reserved: readonly MentionToken[] = []): MentionToken[] {
  let reservedIndex = 0;
  const tokens: MentionToken[] = [];
  let index = text.indexOf('@');
  while (index >= 0) {
    let next = index + 1;
    while (reserved[reservedIndex] && reserved[reservedIndex]!.start < index) reservedIndex++;
    const pick = reserved[reservedIndex];
    if (pick?.start === index) {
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
    index = text.indexOf('@', next);
  }
  return tokens;
}

interface MentionInput {
  members: readonly BotGroupMentionMember[];
  allLabels: readonly string[];
  allBotLabels?: readonly string[];
  tracked?: readonly BotGroupTrackedMention[];
}

/**
 * Typed `@name` tokens that several members share and no pick settles, in text order. They
 * name nobody (see `resolveBotGroupMentions`); the composer asks to pick from the list.
 */
export function ambiguousBotGroupMentionLabels(text: string, input: MentionInput): string[] {
  const entries = buildLabelEntries(input.members, input.allLabels, input.allBotLabels);
  const labels: string[] = [];
  for (const token of scanMentionTokens(text, entries, input.tracked)) {
    if (token.picked || token.entry.all || token.entry.allBots || !typedTargets(token.entry).ambiguous) continue;
    if (!labels.includes(token.entry.label)) labels.push(token.entry.label);
  }
  return labels;
}

/**
 * Resolve who a group message addresses. Mentions are re-derived from the text
 * at send time; a tracked pick also preserves a stale target for host validation.
 * One `@` names one identity: a pick names what was picked, a typed name names its only
 * owner, and a typed name several members share names nobody (never all of them).
 */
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
  // 按正文里点名的先后输出：宿主直接按这个顺序轮流发言（bot-group-chat.md §4.1）。
  return { all, ...(allBots ? { allBots: true } : {}), botIds };
}

export interface BotGroupRelayStep {
  botId: string;
  task: string;
}

/** Words that join one step to the next (「，然后 @B」); they belong to neither step's task. */
const STEP_CONNECTOR = /(?:然后|接着|随后|之后|最后|再由|再|\b(?:and then|then|next))\s*$/i;
/** A later step starts on a new line or after sentence / list punctuation. */
const STEP_BOUNDARY = /(?:^|[\n，,。.;；、→>：:])\s*$/;
const STEP_EDGE = /^[\s，,。.;；、→>：:\-]+|[\s，,。.;；、→>：:\-]+$/g;

/**
 * Steps written out in a 分工 request: every `@name` names one teammate and the words after it,
 * up to the next step, are its task (「@A 出方案，@B 按方案实现，然后 @C 测一遍」).
 * Returns null unless the whole text reads that way, so anything else goes to the organizer:
 * a mention inside a sentence (「@A 和 @B 一起做」), an empty task, @所有人 or an ambiguous name
 * (bot-group-chat.md §7.0). Text before the first step is shared context, not a step.
 */
export function splitBotGroupRelaySteps(
  text: string,
  input: { members: readonly BotGroupMentionMember[]; allLabels: readonly string[]; allBotLabels?: readonly string[] },
): BotGroupRelayStep[] | null {
  const tokens = scanMentionTokens(text, buildLabelEntries(input.members, input.allLabels, input.allBotLabels));
  if (!tokens.length) return null;
  // An @ that is not a teammate (renamed since it was picked) would drop or garble a step.
  if (/@\S/.test(text.slice(0, tokens[0]!.start))) return null;
  const steps: BotGroupRelayStep[] = [];
  for (const [index, token] of tokens.entries()) {
    const [botId] = token.entry.all || token.entry.allBots ? [] : typedTargets(token.entry).botIds;
    if (!botId) return null;
    if (index > 0 && !STEP_BOUNDARY.test(text.slice(tokens[index - 1]!.end, token.start).replace(STEP_CONNECTOR, ''))) return null;
    // A connector only leads into the next step; the last step keeps its words.
    const span = text.slice(token.end, tokens[index + 1]?.start ?? text.length);
    const task = (index + 1 < tokens.length ? span.replace(STEP_CONNECTOR, '') : span).replace(STEP_EDGE, '');
    if (!task || /@\S/.test(task)) return null;
    steps.push({ botId, task });
  }
  return steps;
}

/** Move intact picked tokens with a text edit; forget tokens the edit replaces. */
export function retainBotGroupTrackedMentions(
  previousText: string,
  text: string,
  input: {
    members: readonly BotGroupMentionMember[];
    allLabels: readonly string[];
    allBotLabels?: readonly string[];
    tracked: readonly BotGroupTrackedMention[];
    /** Previous selection start (or new caret after deletion) disambiguates identical tokens. */
    editStart?: number;
    /** Selected text is replaced even when its characters also match the new suffix. */
    editEnd?: number;
  },
): BotGroupTrackedMention[] {
  const prefixLimit = Math.min(previousText.length, text.length, Math.max(0, input.editStart ?? previousText.length));
  let prefix = 0;
  while (prefix < prefixLimit && previousText[prefix] === text[prefix]) prefix++;
  let previousEnd = previousText.length, nextEnd = text.length;
  const suffixLimit = Math.max(prefix, input.editEnd ?? prefix);
  while (previousEnd > suffixLimit && nextEnd > prefix && previousText[previousEnd - 1] === text[nextEnd - 1]) {
    previousEnd--; nextEnd--;
  }
  const delta = text.length - previousText.length;
  const tracked = input.tracked.flatMap(mention => {
    if (mention.start + 1 + mention.label.trim().length <= prefix) return [mention];
    if (mention.start >= previousEnd) return [{ ...mention, start: mention.start + delta }];
    return []; // This particular token was edited or deleted, even if a namesake remains.
  });
  return tracked.filter(mention => validPickedLabel(text, mention));
}

/** The `@query` being typed right before the caret, if any. */
export function findBotGroupMentionQuery(
  text: string, caret: number,
  candidates: readonly { name: string }[] = [],
): BotGroupMentionQuery | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const at = Math.max(before.lastIndexOf('@'), before.lastIndexOf('＠'));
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

/** Case-insensitive match; names starting with the query come first. */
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

/** Replace `@query` (from `start` to `end`) with `@label ` and return the new caret. */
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

/** A quote tap edits only the automatic prefix. Manual picks keep their identity and position in the body. */
export function botGroupReplyMention(
  text: string, tracked: readonly BotGroupTrackedMention[], author: BotGroupMentionMember | undefined,
) {
  const previous = tracked.find(pick => pick.replyAuthor && pick.start === 0 && validPickedLabel(text, pick));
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

/**
 * Insert a manual `@member ` at the current selection/caret (preserving the draft and adding a
 * leading space when needed so the mention boundary stays valid). Skips inserting a duplicate
 * immediately after an identical mention of the same member, while still allowing sequential
 * mentions of distinct namesakes.
 */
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
    const endingPick = tracked.find(
      pick => pick.start + 1 + pick.label.trim().length === probeEnd && validPickedLabel(text, pick),
    );
    if (endingPick) {
      if (endingPick.botId === member.botId) {
        return { text, caret: start, tracked: [...tracked], duplicated: true };
      }
    } else {
      const tokenStart = probeEnd - 1 - label.length;
      if (
        tokenStart >= 0
        && isMentionStart(text, tokenStart)
        && text.slice(tokenStart, probeEnd) === `@${label}`
        && endsAtBoundary(label, text[probeEnd])
      ) {
        // The text is already present, but a typed namesake still needs the selected identity.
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
  const nextTracked = tracked
    .flatMap(pick => {
      const pickEnd = pick.start + 1 + pick.label.trim().length;
      if (pickEnd <= start) return [pick];
      if (pick.start >= end) return [{ ...pick, start: pick.start + delta }];
      return [];
    })
    .filter(pick => validPickedLabel(nextText, pick));
  nextTracked.push({ botId: member.botId, label, start: mentionStart });
  return { text: nextText, caret, tracked: nextTracked, duplicated: false };
}

export interface BotGroupTextSegment {
  text: string;
  mention: boolean;
}

/** Find every possible range for one label, including nested occurrences. */
export function botGroupMentionRanges(text: string, rawLabel: string): { start: number; end: number }[] {
  const label = rawLabel.trim();
  if (!label) return [];
  const ranges: { start: number; end: number }[] = [];
  const needle = `@${label}`;
  for (let start = text.indexOf(needle); start >= 0; start = text.indexOf(needle, start + 1)) {
    const end = start + needle.length;
    if (isMentionStart(text, start) && endsAtBoundary(label, text[end])) ranges.push({ start, end });
  }
  return ranges;
}

/** Localized broadcast mention labels the composer can insert on either client. */
const BOT_GROUP_LOCALIZED_BROADCAST_LABELS = [
  '所有人', '所有伙伴', '所有夥伴', '诸人', '诸同伴', '众人', '諸人', '諸同伴', '眾人',
  '全員', 'すべての仲間', '모두', '모든 동반자', 'Everyone', 'All buddies',
  'Alle', 'Alle Freunde', 'Todos', 'Todos los amigos', 'Todos os amigos',
  'Tout le monde', 'Tous les amis', 'Semua orang', 'Semua Rekan',
] as const;

/** Localized broadcast labels and common typed forms used when stripping task titles. */
export const BOT_GROUP_BROADCAST_MENTION_LABELS = [
  ...BOT_GROUP_LOCALIZED_BROADCAST_LABELS, 'all', 'all bots', 'bots',
] as const;

// Keep sent broadcasts intact across reader locales and the Buddy rename.
// The Desktop timeline and identity resolver recognize these complete labels.
export const BOT_GROUP_BOT_BROADCAST_LABELS = [
  '所有伙伴', '所有夥伴', 'すべての仲間', '모든 동반자', 'All buddies',
  'Alle Freunde', 'Tous les amis', 'Todos los amigos', 'Todos os amigos', '诸同伴', '諸同伴',
  'All teammates', '모든 동료', 'Alle Teammitglieder', 'Tous les coéquipiers',
  'Todos los compañeros', 'Todos os colegas', '诸同僚', '諸同僚', 'bots',
] as const;

/** The longest-match renderers may recognize these even when no member has that name. */
export const BOT_GROUP_RENDERED_BROADCAST_LABELS = [
  ...BOT_GROUP_LOCALIZED_BROADCAST_LABELS, ...BOT_GROUP_BOT_BROADCAST_LABELS,
] as const;

const LEADING_MENTION_SEPARATORS = /^[\s,，:：、]+/;
/**
 * Mention-terminating characters when checking a single known label without the full member roster:
 * whitespace or clear mention-terminating punctuation, never letters/digits or name-joining marks
 * (`_`, `-`, `.`, `/`, `(`), so prefix namesakes like `@小满满` or `@Alice2` are not misclassified.
 */
const SINGLE_MENTION_BOUNDARY = /^[\s,，:：、;；!！?？。~～—–]/;

/** True when `text` already opens with `@<label>` (or full-width `＠<label>`) at a safe boundary. */
export function hasLeadingBotGroupMention(text: string, rawLabel: string): boolean {
  const label = rawLabel.trim();
  if (!label) return false;
  const trimmed = text.trimStart();
  if (!(trimmed.startsWith('@') || trimmed.startsWith('＠')) || !trimmed.startsWith(label, 1)) return false;
  const after = trimmed.slice(1 + label.length);
  return after.length === 0 || SINGLE_MENTION_BOUNDARY.test(after);
}

/** Prepend `@<label> ` or normalize an existing leading mention for display.
 * Longer labels of other members or broadcasts take precedence, as in the display parser.
 */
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

/**
 * Strip leading `@member` / broadcast mentions from a group message before using it as a
 * task title seed (e.g. `@小助理 排查 429` -> `排查 429`), while leaving mid-sentence
 * mentions and arbitrary `@scope/pkg` or `@decorator` tokens untouched.
 */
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
  while (rest.startsWith('@') || rest.startsWith('＠')) {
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

/** Split message text so `@name` tokens can be shown as mention chips. */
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

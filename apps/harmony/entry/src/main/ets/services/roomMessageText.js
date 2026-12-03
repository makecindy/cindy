import { botGroupMemberMentionLabels, botGroupMentionDisplayName, botGroupMentionMember,
  LEGACY_BOT_GROUP_ALL_BOTS_LABELS, managementMessages, splitMobileBotGroupMentionSegments } from './protocol.generated';
import { managementText } from './homeManagement';
import { roomMemberView } from './roomMentions';
import { messageBlocks, messageSpans } from './taskModel';

// Historical messages retain the sender's language, including the previous names for all buddies.
const allLabels = [...new Set(Object.values(managementMessages).map(strings => strings.mentions.all))];
const allBotsLabels = [...new Set([...LEGACY_BOT_GROUP_ALL_BOTS_LABELS, ...Object.values(managementMessages).map(strings => strings.mentions.allBots)])];
const emptyMembers = [];
const rosters = new WeakMap();

function displayRoster(members = emptyMembers) {
  let roster = rosters.get(members);
  if (!roster) {
    const views = members.map(roomMemberView);
    roster = { members: views, allLabels, allBotsLabels,
      labels: [...new Set([...allLabels, ...allBotsLabels, ...views.flatMap(botGroupMemberMentionLabels)])] };
    rosters.set(members, roster);
  }
  return roster;
}

// Resolve the whole visible paragraph before splitting it back into native styled runs.
// A name can span a bold boundary. Code and links retain their own meaning and interaction.
function mentionSpans(runs, context) {
  const text = runs.map(run => run.text).join('');
  if (!text.includes('@')) return runs;
  let offset = 0;
  const ranges = runs.map(run => {
    const start = offset;
    offset += run.text.length;
    return { run, start, end: offset };
  });
  const parts = [];
  let start = 0, index = 0;
  for (const segment of splitMobileBotGroupMentionSegments(text, context.labels, context)) {
    const end = start + segment.text.length;
    const mention = segment.mention && !ranges.some(r => (r.run.code || r.run.url) && r.start < end && r.end > start);
    const memberId = mention ? botGroupMentionMember(segment.text, context)?.botId : undefined;
    while (index < ranges.length && ranges[index].start < end) {
      const r = ranges[index];
      parts.push({ ...r.run, text: text.slice(Math.max(r.start, start), Math.min(r.end, end)), mention, memberId });
      if (r.end > end) break;
      index++;
    }
    start = end;
  }
  return parts;
}

export function roomMessageBlocks(row, members, serverBacked) {
  if (!row.mentions) return undefined;
  const own = row.role === 'user';
  const hasMention = row.title.includes('@');
  if (!own && !hasMention) return undefined;
  const context = hasMention ? { ...displayRoster(members), serverBacked, mentions: row.mentions } : undefined;
  // Android renders the sender's own bubble verbatim, including Markdown punctuation.
  if (own) {
    const plain = [{ text: row.title }];
    return [{ kind: 'text', text: row.title, spans: context ? mentionSpans(plain, context) : plain }];
  }
  return messageBlocks(row.title).map(block => {
    if (!block.text.includes('@') || block.kind === 'code') return block;
    if (block.rows) return { ...block, cellSpans: block.rows.map(cells => cells.map(cell => mentionSpans(messageSpans(cell), context))) };
    return { ...block, spans: mentionSpans(messageSpans(block.text), context) };
  });
}

export function roomMentionIdentity(member, locale) {
  if (!member) return undefined;
  const bot = member.kind === 'bot' || (!member.kind && !member.role);
  const role = bot
    ? member.ownerName && managementText(locale, 'mentions.companionOf', { name: member.ownerName })
    : managementText(locale, 'mentions.' + (member.role || 'member'));
  const status = member.status && member.status !== 'active'
    ? managementText(locale, 'mentions.' + (member.status === 'paused' ? 'paused' : 'unavailable')) : '';
  return { member, name: botGroupMentionDisplayName(roomMemberView(member)),
    external: member.external === true ? managementText(locale, 'mentions.external') : '',
    displayName: member.nickname && member.displayName !== member.nickname ? member.displayName : '',
    orgDetail: !bot ? member.departmentPath || member.department || (member.nickname ? member.orgName : '') : '',
    caption: [role, status].filter(Boolean).join(' · ') };
}

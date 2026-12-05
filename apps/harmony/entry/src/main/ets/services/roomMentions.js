import { botGroupMentionOptions, chatGroupMentionRoster, createRoomMemberSearch, findBotGroupMentionQuery,
  insertBotGroupMention, isActiveBotGroupMember, retainBotGroupTrackedMentions, sortBotGroupMentionCandidates } from './protocol.generated';
import { managementText } from './homeManagement';

// Both the picker and send-time resolution use the same names, ownership and room assistant setting.
export function roomMemberView(member) {
  return {
    botId: member.id, name: member.title, displayName: member.displayName, nickname: member.nickname,
    actorKind: member.kind, ownerName: member.ownerName, isOwned: member.owned, assistant: member.assistant,
    orgName: member.orgName, showOrgName: member.showOrgName, role: member.role, status: member.status ?? 'active',
    portrait: member,
  };
}

export function roomMentionRoster(profile) {
  return chatGroupMentionRoster((profile?.members || []).map(roomMemberView), undefined, profile?.assistantEnabled === true);
}

export class RoomMentionPicker {
  constructor(profile, locale) {
    this.candidates = sortBotGroupMentionCandidates(roomMentionRoster(profile).filter(isActiveBotGroupMember));
    this.hints = {};
    for (const key of ['allHint', 'allBotsHint', 'assistant', 'buddy', 'owner', 'admin']) {
      this.hints[key] = managementText(locale, 'mentions.' + key);
    }
    this.broadcasts = {
      all: profile?.allowAll ? managementText(locale, 'mentions.all') : undefined,
      allBots: profile?.allowBots ? managementText(locale, 'mentions.allBots') : undefined,
    };
  }

  query(text, caret) { return findBotGroupMentionQuery(text, caret, this.candidates); }

  options(query) {
    if (!this.candidates.length) return [];
    if (!query && this.initialOptions) return this.initialOptions;
    let matches = this.candidates;
    if (query) {
      this.search ??= createRoomMemberSearch(this.candidates);
      matches = this.search(query);
    }
    const rows = botGroupMentionOptions(matches, query, this.broadcasts).map(option => {
      const member = option.member;
      const hint = member ? this.hints[option.badge] : this.hints[option.kind + 'Hint'];
      return { id: member?.botId ?? (option.kind === 'all' ? '@all' : '@bots'), label: option.label,
        member: member?.portrait, hint: hint || '', divider: option.dividerBefore === true };
    });
    if (!query) this.initialOptions = rows;
    return rows;
  }

  pick(text, caret, row, tracked) {
    const query = this.query(text, caret);
    if (!query) return undefined;
    const next = insertBotGroupMention(text, { start: query.start, end: caret }, row.label);
    const remaining = retainBotGroupTrackedMentions(text, next.text, {
      members: [], allLabels: [], tracked, editStart: query.start, editEnd: caret,
    });
    return { ...next, tracked: [...remaining, { botId: row.id, label: row.label, start: query.start }] };
  }
}

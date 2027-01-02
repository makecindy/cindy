import { describe, expect, it } from 'vitest';
import {
  canMemberUseBotGroupInvitePermission,
  normalizeBotGroupJoinNote,
  resolveBotGroupBotInvitePermission,
  resolveBotGroupMemberInvitePermission,
} from '../botGroupChat.js';
import { chatGroupCanInviteBots, chatGroupInvitationActor } from '../botGroupPresentation.js';

describe('botGroupJoinControl helpers', () => {
  it('resolves member and bot invite permissions with legacy and org defaults', () => {
    expect(resolveBotGroupMemberInvitePermission({ allowMemberInvites: false })).toBe('managers_only');
    expect(resolveBotGroupMemberInvitePermission({ allowMemberInvites: true })).toBe('all_members');
    expect(resolveBotGroupMemberInvitePermission({ memberInvitePermission: 'org_members', allowMemberInvites: true })).toBe('org_members');

    expect(resolveBotGroupBotInvitePermission({ isOrgGroup: false })).toBe('all_members');
    expect(resolveBotGroupBotInvitePermission({ isOrgGroup: true })).toBe('org_members');
    expect(resolveBotGroupBotInvitePermission({ botInvitePermission: 'managers_only', isOrgGroup: false })).toBe('managers_only');
  });

  it('enforces external member boundaries for member and bot invitations', () => {
    const owner = { id: 'u1', ownerActorId: 'u1', state: 'joined', role: 'owner', external: false };
    const orgMember = { id: 'u2', ownerActorId: 'u2', state: 'joined', role: 'member', external: false };
    const externalMember = { id: 'u3', ownerActorId: 'u3', state: 'joined', role: 'member', external: true };
    const roster = [owner, orgMember, externalMember];

    expect(canMemberUseBotGroupInvitePermission(owner, 'managers_only')).toBe(true);
    expect(canMemberUseBotGroupInvitePermission(orgMember, 'managers_only')).toBe(false);
    expect(canMemberUseBotGroupInvitePermission(orgMember, 'org_members')).toBe(true);
    expect(canMemberUseBotGroupInvitePermission(externalMember, 'org_members')).toBe(false);
    expect(canMemberUseBotGroupInvitePermission(externalMember, 'all_members')).toBe(true);

    expect(chatGroupInvitationActor(roster, 'u2', 'org_members')).toBe('u2');
    expect(chatGroupInvitationActor(roster, 'u3', 'org_members')).toBeUndefined();
    expect(chatGroupCanInviteBots(roster, 'u1', 'managers_only')).toBe(true);
    expect(chatGroupCanInviteBots(roster, 'u2', 'org_members')).toBe(true);
    expect(chatGroupCanInviteBots(roster, 'u3', 'org_members')).toBe(false);
  });

  it('normalizes and truncates join request notes safely', () => {
    expect(normalizeBotGroupJoinNote('   ')).toBeUndefined();
    expect(normalizeBotGroupJoinNote('  hello  ')).toBe('hello');
    expect(normalizeBotGroupJoinNote('a'.repeat(250), 200)).toHaveLength(200);
  });
});

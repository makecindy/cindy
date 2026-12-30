import {
  botGroupMentionDisplayName, chatGroupCanInviteBots, chatGroupInvitationActor, chatGroupMembership,
  chatGroupNotificationPreference, createBotGroupMemberSearch, normalizeBotGroupSlowmodeSeconds,
  resolveBotGroupBotInvitePermission, resolveBotGroupMemberInvitePermission, sortBotGroupMembers,
  BOT_GROUP_SLOWMODE_PRESET_SECONDS, BOT_GROUP_MIN_MEMBERS, BOT_GROUP_MAX_MEMBERS, BOT_GROUP_NAME_MAX_CHARS,
} from './protocol.generated';
import { managementText } from './homeManagement';
import { roomMemberView } from './roomMentions';
import { feedbackError } from './interfaceFeedback';

export function groupText(locale, key, values) {
  return managementText(locale, 'group.' + key, values);
}

const groupErrors = {
  JOIN_REQUEST_ALREADY_DECIDED: 'joinRequestAlreadyDecided',
  ORG_POLICY_LOCKED: 'orgPolicyLocked',
  PUBLIC_ADDRESS_CONFLICT: 'publicAddressConflict',
  BOT_INVITE_FORBIDDEN: 'botInviteForbidden',
  EXTERNAL_INVITE_FORBIDDEN: 'externalInviteForbidden',
  ROLE_REQUIRED: 'permissionDenied',
  PERMISSION_DENIED: 'permissionDenied',
};

export function groupProblem(locale, error, notification) {
  if (notification) return groupText(locale, 'settings.notifications.saveFailed');
  const key = groupErrors[error.code];
  if (key) return groupText(locale, 'errors.' + key);
  return groupText(locale, error.httpStatus === 409 ? 'settings.conflict' : 'saveFailed');
}

function memberView(member, self) {
  return { ...roomMemberView(member), actorId: member.id, isSelf: member.id === self, isOwned: member.owned === true,
    department: member.department, departmentPath: member.departmentPath };
}

export function groupDirectory(profile, locale) {
  const t = (key, values) => groupText(locale, key, values);
  const members = (profile?.members || []).map(m => memberView(m, profile.self));
  const search = createBotGroupMemberSearch(sortBotGroupMembers(members), botGroupMentionDisplayName);
  return query => search(query).map(view => {
    const m = view.portrait;
    const bot = m.kind === 'bot' || (!m.kind && !m.role);
    const status = m.status && m.status !== 'active' ? managementText(locale, 'mentions.' + (m.status === 'paused' ? 'paused' : 'unavailable')) : '';
    const access = m.guestAccess === 'tools' ? 'Tools' : m.guestAccess === 'none' ? 'None' : 'Chat';
    const owner = m.ownerName ? t('companionOf', { name: m.ownerName }) : t('teammateTag');
    const org = m.departmentPath || m.department || (m.nickname && m.orgName);
    const meta = m.assistant ? [status || t('assistantHint')] : bot
      ? [owner, status || (m.kind && t('access' + access))] : [t('settings.roles.' + (m.role || 'member')), org];
    const hint = m.owned ? (access === 'None' ? 'accessNoneHint' : 'ownedMemberAccess' + access + 'Hint') : 'memberAccess' + access + 'Hint';
    return { ...m, accessHint: !profile.local && bot && !m.assistant && !status ? t(hint, { name: m.title }) : '',
      title: botGroupMentionDisplayName(view), isSelf: view.isSelf, caption: meta.filter(Boolean).join(' · '),
      accessLabel: status || t('access' + access) };
  });
}

export function groupMembership(p) {
  return chatGroupMembership({ serverBacked: true, members: p.members.map(m => memberView(m, p.self)) });
}

export function serverGroupSettings(snapshot, me, members) {
  const { room, reads } = snapshot;
  const self = me.actor.id;
  const capabilities = me.capabilities || {};
  const isOrgGroup = !!(room.org_id || room.org_name);
  const join = capabilities.groupJoinControl === 1;
  const memberInvitePermission = resolveBotGroupMemberInvitePermission({
    memberInvitePermission: room.member_invite_permission,
    allowMemberInvites: room.allow_member_invites === true,
  });
  const botInvitePermission = resolveBotGroupBotInvitePermission({
    botInvitePermission: room.bot_invite_permission, isOrgGroup,
  });
  const publicAddress = typeof room.public_address === 'string' && /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(room.public_address)
    ? room.public_address : undefined;
  const actors = members.map(m => m.id === self ? { ...m, ownerActorId: self } : m);
  const prefs = Array.isArray(reads)
    ? chatGroupNotificationPreference(room, reads.find(read => read.thread_key === 'main')) : undefined;
  const invitationActor = chatGroupInvitationActor(actors, self, memberInvitePermission);
  return {
    supportsNotificationSettings: capabilities.groupNotificationSettings === 1,
    supportsMemberAvatar: capabilities.groupMemberAvatar === 1, supportsGroupAvatar: capabilities.groupAvatar === 1,
    supportsDissolve: capabilities.groupLifecycleVersion === 1, supportsTransferLeave: capabilities.groupOwnerTransferLeave === 1,
    supportsDissolveHide: capabilities.groupDissolveHide === 1, supportsHide: capabilities.conversationListStateVersion === 1,
    dissolved: !!room.dissolved_at, publicAddress,
    invitationActor, allowInvites: !!publicAddress || !!invitationActor,
    allowInviteBots: chatGroupCanInviteBots(actors, self, botInvitePermission),
    supportsJoinControl: join, isOrgGroup, memberInvitePermission, botInvitePermission,
    joinScope: room.join_scope === 'org_only' ? 'org_only' : 'any', joinVerification: room.join_verification ?? 'open',
    orgPolicyLocks: room.org_policy_locks, pendingCount: Math.max(0, Number(room.pending_join_request_count) || 0),
    assistantComputers: Array.isArray(snapshot.assistantComputers)
      ? snapshot.assistantComputers.filter(d => typeof d?.id === 'string' && d.id && typeof d.name === 'string') : undefined,
    assistantDevice: room.assistant_device_id, ...prefs,
    supportsTopicMode: capabilities.groupTopicMode === 1, supportsSlowmode: capabilities.groupSlowmode === 1,
    chatMode: room.chat_mode === 'topic' ? 'topic' : 'standard',
    topicPostPermission: room.topic_post_permission === 'managers' ? 'managers' : 'all',
    slowmodeSeconds: normalizeBotGroupSlowmodeSeconds(room.slowmode_seconds),
    topicPostSlowmodeSeconds: normalizeBotGroupSlowmodeSeconds(room.topic_post_slowmode_seconds),
    supportsMemberInvites: capabilities.groupMemberInvites === 1, allowMemberInvites: room.allow_member_invites === true,
    supportsMemberMentionAll: capabilities.groupMemberMentionAll === 1, allowMemberMentionAll: room.allow_member_mention_all === true,
    supportsBotReplyInThread: capabilities.groupBotReplyInThread === 1, botReplyInThread: room.bot_reply_in_thread === true,
    allowMentionAllBots: room.allow_mention_all_bots === true, singleSpeaker: capabilities.groupSingleSpeaker === 1,
    replyMode: room.response_mode, speakingMode: room.speaking_mode,
    personalMask: capabilities.personalMask === 1,
  };
}

export function groupChoices(p, memberId) {
  if (!p) return [];
  if (p.local) {
    if (!p.writable) return [];
    if (memberId) return p.members.length > BOT_GROUP_MIN_MEMBERS && p.members.some(m => m.id === memberId) ? ['remove'] : [];
    return ['rename', 'delete', ...(p.members.length < BOT_GROUP_MAX_MEMBERS ? ['inviteBot'] : [])];
  }
  if (memberId) {
    const m = p.members.find(m => m.id === memberId);
    if (!p.writable || !m || m.id === p.self || m.assistant) return [];
    const mine = m.kind === 'bot' && m.owned;
    const manager = p.managerId && m.id !== p.managerId && m.role !== 'owner';
    return [
      ...(mine && Number.isSafeInteger(m.accessRevision) && m.accessRevision > 0 ? ['access'] : []),
      ...(manager ? [m.role === 'admin' ? 'demote' : 'promote'] : []),
      ...(manager && p.managerRole === 'owner' && m.kind === 'human' ? ['transfer'] : []),
      ...(manager || (mine && m.role !== 'owner') ? ['remove'] : []),
    ];
  }
  const result = p.supportsHide ? ['hide'] : [];
  if (!p.writable) return result;
  const membership = groupMembership(p);
  if (p.managerId) {
    result.push('rename', 'topic', 'description', 'edit', 'manage', 'archive');
    if (p.supportsGroupAssistant) result.push('assistant');
    if (p.supportsGroupAvatar) result.push('picture');
    if (p.supportsJoinControl) result.push('requests');
  }
  if (p.self && p.supportsMemberAvatar !== false) result.push('avatar');
  if (membership.self) {
    result.push('nickname');
    if (membership.canLeave) result.push('leave');
    if (membership.mustTransferToLeave) result.push('transferLeave');
    if (p.personalMask && p.personalMentions) result.push('mentions');
  }
  if (membership.owner && p.supportsDissolve) result.push(membership.mustDissolveToLeave ? 'leaveAndDissolve' : 'dissolve');
  if (p.managerId || p.allowInvites) result.push('invite');
  if (p.allowInviteBots || (p.allowInviteBots === undefined && (p.managerId || p.allowInvites))) result.push('inviteBot');
  return result;
}

function duration(seconds, t) {
  if (!seconds) return t('settings.slowmodeOff');
  const unit = seconds % 3600 === 0 ? 'Hours' : seconds % 60 === 0 ? 'Minutes' : 'Seconds';
  return t('settings.slowmode' + unit, { count: seconds / ({ Hours: 3600, Minutes: 60, Seconds: 1 })[unit] });
}

export function groupControls(p, locale, personal = false) {
  if (!p?.writable) return [];
  const t = (key, values) => groupText(locale, key, values);
  const rows = [];
  const menu = (id, label, options, section = '', locked = false) => {
    const choices = options.map(([value, key, name]) => ({ id: String(value), title: name || t(key) }));
    const value = String(p[id] ?? '');
    const selected = choices.find(row => row.id === value);
    rows.push({ id, label: t(label), section: t(section), options: choices, value, locked,
      display: selected?.title ?? (id === 'assistantDevice' ? t('chooseComputer') : '') });
  };
  const toggle = (id, label, on, section = '') =>
    rows.push({ id, label: t(label), section: t(section), checked: !!on, value: String(!!on), options: [] });
  if (personal) {
    if (!p.members.some(m => m.id === p.self)) return [];
    if (p.assistantComputers) menu('assistantDevice', 'assistantComputer', p.assistantComputers.map(d => [d.id, '', d.name]), '', !p.assistantComputers.length);
    if (p.personalMask && p.personalMentions) rows.push({ id: 'mentions', label: t('mask.catchup.title'), section: '', value: '', options: [] });
    if (p.supportsNotificationSettings && p.notificationMode) menu('notificationMode', 'settings.notifications.title',
      ['all', 'mentions', 'none'].map(v => [v, 'settings.notifications.' + v]));
    return rows;
  }
  if (!p.managerId && !p.local) return [];
  if (p.supportsJoinControl) {
    const org = p.isOrgGroup;
    const minimum = p.orgPolicyLocks?.minExternalVerification;
    if (org) menu('joinScope', 'joinScope', [['any', 'joinScopeAny'], ['org_only', 'joinScopeOrgOnly']], '', p.orgPolicyLocks?.joinScope === 'org_only');
    menu('joinVerification', 'joinVerification', [
      ...(!minimum || p.joinScope === 'org_only' ? [['open', 'joinVerificationOpen']] : []),
      ...(org && p.joinScope === 'any' && minimum !== 'approval_required' ? [['external_approval', 'joinVerificationExternalApproval']] : []),
      ['approval_required', 'joinVerificationApprovalRequired'], ['closed', 'joinVerificationClosed'],
    ]);
    const permissions = [['managers_only', 'invitePermissionManagers'], ...(org ? [['org_members', 'invitePermissionOrgMembers']] : []),
      ['all_members', 'invitePermissionAllMembers']];
    menu('memberInvitePermission', 'memberInvitePermission', permissions);
    menu('botInvitePermission', 'botInvitePermission', permissions);
  }
  const topic = p.chatMode === 'topic';
  if (p.supportsTopicMode) {
    toggle('chatMode', 'settings.topicMode', topic, 'settings.topicModeSection');
    if (topic) menu('topicPostPermission', 'settings.topicPostPermission', [['all', 'settings.topicPostPermissionAll'], ['managers', 'settings.topicPostPermissionManagers']]);
  }
  if (p.supportsSlowmode) {
    const slow = (id, label, section) => menu(id, label, [...new Set([...BOT_GROUP_SLOWMODE_PRESET_SECONDS, p[id]])]
      .sort((a,b) => a-b).map(n => [n, '', duration(n, t)]), section);
    if (topic) slow('topicPostSlowmodeSeconds', 'settings.topicPostSlowmode', 'settings.slowmodeSection');
    slow('slowmodeSeconds', topic ? 'settings.topicReplySlowmode' : 'settings.messageSlowmode', topic ? '' : 'settings.slowmodeSection');
  }
  const inviteSwitch = p.supportsMemberInvites && !p.supportsJoinControl;
  if (inviteSwitch) toggle('allowMemberInvites', 'settings.allowMemberInvites', p.allowMemberInvites, 'memberPermissions');
  if (p.supportsMemberMentionAll) toggle('allowMemberMentionAll', 'settings.allowMemberMentionAll', p.allowMemberMentionAll, inviteSwitch ? '' : 'memberPermissions');
  menu('replyMode', 'settings.replyMode', [['mentioned', 'settings.replyModeMentioned'], ['all', 'settings.replyModeAll']], 'replies');
  if (p.supportsBotReplyInThread && !topic) toggle('botReplyInThread', 'settings.botReplyInThread', p.botReplyInThread);
  if (p.supportsGroupAssistant) toggle('assistant', 'assistant', p.assistantEnabled);
  if (p.audiences && p.managerRole === 'owner') toggle('allowMentionAllBots', 'settings.allowMentionAllBots', p.allowMentionAllBots);
  if (!p.singleSpeaker) menu('speakingMode', 'settings.speakingMode', [['auto', 'settings.speakingModeAuto'], ['sequential', 'settings.speakingModeSequential']]);
  return rows;
}

export function settingChange(p, action, value, locale) {
  const personal = action === 'notificationMode' || action === 'assistantDevice';
  const row = groupControls(p, locale, personal).find(item => item.id === action);
  if (!row || row.locked || !(row.checked === undefined ? row.options.some(o => o.id === value) : ['true', 'false'].includes(value))) {
    throw feedbackError('action_unavailable');
  }
  if (action === 'notificationMode') return { route: '/read', body: { readSeq: '0', notificationMode: value } };
  if (action === 'assistantDevice') return { route: '/assistant-device', body: { deviceId: value } };
  const body = {};
  if (action === 'chatMode') {
    body.chatMode = value === 'true' ? 'topic' : 'standard';
    if (body.chatMode === 'topic' && p.replyMode === 'all') body.responseMode = 'mentioned';
  } else if (action === 'joinScope') {
    body.joinScope = value;
    if (value === 'org_only' && p.joinVerification === 'external_approval') body.joinVerification = 'open';
    if (value === 'org_only' && p.publicAddress) body.disablePublicAddress = true;
  } else if (action === 'slowmodeSeconds' || action === 'topicPostSlowmodeSeconds') body[action] = Number(value);
  else if (action === 'replyMode' && !p.local) body.responseMode = value;
  else body[action] = row.checked === undefined ? value : value === 'true';
  return { body };
}

export function groupEdits(draft) {
  const name = draft.name.trim();
  if (!name || name.length > BOT_GROUP_NAME_MAX_CHARS || draft.topic.length > 250 || draft.description.length > 2000) throw feedbackError('action_unavailable');
  return { ...(name !== draft.baseName ? { name } : {}), ...(draft.topic !== draft.baseTopic ? { topic: draft.topic } : {}),
    ...(draft.description !== draft.baseDescription ? { description: draft.description } : {}) };
}

export function transferCandidates(profile) {
  return groupMembership(profile).transferCandidates.map(m => m.portrait);
}

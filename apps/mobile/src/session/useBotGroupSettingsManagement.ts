import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { randomUUID } from 'expo-crypto';
import type { BotGroupRemoteActionId, BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import { chatGroupMembership } from '@cindy/maker-shared/botGroupPresentation';
import { chatGroupView, type ChatActor, type ChatGroupSettingsAction } from '@/chat/chatServerClient';
import { useChatClient } from '@/chat/useChatServer';
import { canManageBotGroup } from './botGroupRemote';

export type GroupSettingsActionId = BotGroupRemoteActionId | 'set-member-role' | 'archive' | 'transfer' | 'nickname' | 'avatar' | 'group-avatar' | 'bot-access';
const SELF_ACTIONS = new Set<GroupSettingsActionId>(['nickname', 'avatar', 'bot-access', 'add-member', 'notifications', 'assistantDevice', 'withdraw-join-request']);
type Settings = { group: BotGroupRemoteChatData; managerId?: string };

export function useBotGroupSettingsManagement(source: BotGroupRemoteChatData, enabled: boolean) {
  const api = useChatClient();
  const groupId = source.id;
  const binding = useMemo(() => Symbol(), [api.owner, groupId, enabled]);
  const active = useRef<typeof binding | null>(binding); active.current = binding;
  useEffect(() => { active.current = binding; return () => { active.current = null; }; }, [binding]);
  const sequence = useRef(0);
  const verified = useRef<{ binding: typeof binding; settings: Settings } | null>(null);
  const writing = useRef<symbol | null>(null);
  const [state, setState] = useState<{ binding: typeof binding; settings?: Settings; loading: boolean; failed: boolean }>();
  const pending = useRef<{ binding: typeof binding; key: string; operationId: string; managerId: string | undefined; action: ChatGroupSettingsAction } | null>(null);
  const pendingInvite = useRef<{ binding: typeof binding; managerId: string; operationId: string } | null>(null);
  const valid = useCallback(() => enabled && api.enabled && api.current() && active.current === binding, [api, enabled, binding]);
  const refresh = useCallback(async () => {
    if (!valid()) return;
    const run = ++sequence.current;
    verified.current = null;
    setState(previous => ({ binding, settings: previous?.binding === binding ? previous.settings : undefined, loading: true, failed: false }));
    try {
      const { snapshot, self, manager } = await api.client.groupSettings(groupId);
      if (!valid() || sequence.current !== run) return;
      const settings = { group: { ...chatGroupView({ snapshot, messages: [], before: null }, self), ...api.client.lifecycleCapabilities(),
        ...api.client.groupAssistant(snapshot.room, self) }, managerId: manager?.id };
      verified.current = { binding, settings };
      setState({ binding, settings, loading: false, failed: false });
    } catch {
      if (valid() && sequence.current === run) setState({ binding, loading: false, failed: true });
    }
  }, [api, binding, groupId, valid]);
  const sourceVersion = JSON.stringify([source.revision, source.archived, source.dissolvedAt, source.notificationMode, source.notificationModeInherited, source.assistantDeviceId, source.chatMode, source.topicPostPermission, source.botReplyInThread, source.slowmodeSeconds, source.topicPostSlowmodeSeconds,
    source.joinScope, source.joinVerification, source.memberInvitePermission, source.botInvitePermission, source.pendingJoinRequestCount,
    source.members.map(member => [member.actorId, member.role, member.status])]);
  useEffect(() => { void refresh(); }, [refresh, sourceVersion]);

  const act = useCallback(async (actionId: GroupSettingsActionId, input: Record<string, unknown> = {}) => {
    const current = verified.current?.binding === binding ? verified.current.settings : undefined;
    const ownCompanion = actionId === 'remove-member' ? current?.group.members.find(member =>
      !!member.actorId && member.actorId === input.actorId && member.actorKind === 'bot' && member.isOwned === true && member.assistant !== true) : undefined;
    const asSelf = SELF_ACTIONS.has(actionId) || !!ownCompanion;
    const allowed = asSelf ? !current?.group.archived && (actionId !== 'notifications' || current?.group.supportsNotificationSettings === true) : actionId === 'archive'
      ? !!current?.managerId && chatGroupMembership(current.group).manager : !!current?.managerId && canManageBotGroup(current.group);
    if (!valid() || !current || !allowed || current.group.dissolvedAt || writing.current) throw new Error('PERMISSION_DENIED');
    const revision = (value: unknown) => {
      const expected = value ?? current.group.revision;
      if (!Number.isSafeInteger(expected) || Number(expected) < 1) throw new Error('REVISION_CONFLICT');
      return Number(expected);
    };
    const actor = () => { const id = String(input.actorId ?? ''); if (!id) throw new Error('INVALID_PARAMS'); return id; };
    let action: ChatGroupSettingsAction;
    if (actionId === 'assistantDevice') {
      if (!current.group.assistantComputers?.some(device => device.id === input.deviceId)) throw new Error('DEVICE_UNAVAILABLE');
      action = { type: 'assistantDevice', deviceId: String(input.deviceId) };
    } else if (actionId === 'notifications') {
      if (input.mode !== 'all' && input.mode !== 'mentions' && input.mode !== 'none') throw new Error('INVALID_PARAMS');
      action = { type: 'notifications', mode: input.mode };
    } else if (actionId === 'nickname') {
      action = { type: 'nickname', actorId: actor(), nickname: typeof input.nickname === 'string' && input.nickname.trim() ? input.nickname.trim() : null };
    } else if (actionId === 'avatar') {
      if (!current.group.supportsMemberAvatar) throw new Error('CHAT_UNAVAILABLE');
      action = { type: 'avatar', actorId: actor(), avatar: typeof input.avatar === 'string' ? input.avatar : null };
    } else if (actionId === 'group-avatar') {
      if (!current.group.supportsGroupAvatar) throw new Error('CHAT_UNAVAILABLE');
      action = { type: 'update', expectedRevision: revision(input.expectedRevision), avatar: typeof input.avatar === 'string' ? input.avatar : null };
    } else if (actionId === 'transfer') {
      action = { type: 'transfer', actorId: actor() };
    } else if (actionId === 'bot-access') {
      if (input.access !== 'none' && input.access !== 'chat' && input.access !== 'tools') throw new Error('INVALID_PARAMS');
      action = { type: 'botAccess', actorId: actor(), access: input.access, expectedRevision: revision(input.expectedRevision) };
    } else if (actionId === 'set-assistant') {
      if (!current.group.supportsGroupAssistant) throw new Error('CHAT_UNAVAILABLE');
      if (typeof input.assistant !== 'boolean') throw new Error('INVALID_PARAMS');
      action = { type: 'update', expectedRevision: revision(input.expectedRevision), assistant: input.assistant };
    } else if (actionId === 'update' || actionId === 'delete' || actionId === 'archive') {
      action = { type: 'update', expectedRevision: revision(input.expectedRevision) };
      if (actionId !== 'update') action.archived = actionId === 'delete' || input.archived !== false;
      else {
        if (typeof input.name === 'string') action.name = input.name;
        if (typeof input.topic === 'string') action.topic = input.topic;
        if (typeof input.description === 'string') action.description = input.description;
        if (typeof input.botReplyInThread === 'boolean') action.botReplyInThread = input.botReplyInThread;
        if (typeof input.allowMemberInvites === 'boolean') action.allowMemberInvites = input.allowMemberInvites;
        if (typeof input.allowMemberMentionAll === 'boolean') action.allowMemberMentionAll = input.allowMemberMentionAll;
        if (typeof input.allowMentionAllBots === 'boolean') action.allowMentionAllBots = input.allowMentionAllBots;
        if (input.chatMode === 'standard' || input.chatMode === 'topic') action.chatMode = input.chatMode;
        if (input.topicPostPermission === 'all' || input.topicPostPermission === 'managers') action.topicPostPermission = input.topicPostPermission;
        if (typeof input.slowmodeSeconds === 'number' && Number.isInteger(input.slowmodeSeconds) && input.slowmodeSeconds >= 0) action.slowmodeSeconds = input.slowmodeSeconds;
        if (typeof input.topicPostSlowmodeSeconds === 'number' && Number.isInteger(input.topicPostSlowmodeSeconds) && input.topicPostSlowmodeSeconds >= 0) action.topicPostSlowmodeSeconds = input.topicPostSlowmodeSeconds;
        if (input.joinScope === 'any' || input.joinScope === 'org_only') action.joinScope = input.joinScope;
        if (input.joinVerification === 'open' || input.joinVerification === 'external_approval' || input.joinVerification === 'approval_required' || input.joinVerification === 'closed') {
          action.joinVerification = input.joinVerification;
        }
        if (input.memberInvitePermission === 'managers_only' || input.memberInvitePermission === 'org_members' || input.memberInvitePermission === 'all_members') {
          action.memberInvitePermission = input.memberInvitePermission;
        }
        if (input.botInvitePermission === 'managers_only' || input.botInvitePermission === 'org_members' || input.botInvitePermission === 'all_members') {
          action.botInvitePermission = input.botInvitePermission;
        }
        if (typeof input.disablePublicAddress === 'boolean') action.disablePublicAddress = input.disablePublicAddress;
        if (input.replyMode === 'all' || input.replyMode === 'mentioned') action.responseMode = input.replyMode;
        if (input.speakingMode === 'auto' || input.speakingMode === 'sequential') action.speakingMode = input.speakingMode;
        if (typeof input.organizerBotId === 'string' || input.organizerBotId === null) action.organizerId = input.organizerBotId;
      }
    } else if (actionId === 'list-join-requests') {
      const listed = await api.client.manageGroup(groupId, current.managerId, {
        type: 'listJoinRequests',
        status: 'pending',
        ...(typeof input.before === 'string' && input.before ? { before: input.before } : {}),
        ...(typeof input.limit === 'number' && Number.isInteger(input.limit) ? { limit: input.limit } : {}),
      }, randomUUID());
      if (!valid()) throw new Error('OWNER_CHANGED');
      return { result: listed, effects: [] };
    } else if (actionId === 'withdraw-join-request') {
      action = { type: 'withdrawJoinRequest' };
    } else if (actionId === 'decide-join-request') {
      if (typeof input.requestId !== 'string' || !input.requestId
        || (input.decision !== 'approve' && input.decision !== 'reject' && input.decision !== 'reject_and_ban')) {
        throw new Error('INVALID_PARAMS');
      }
      action = {
        type: 'decideJoinRequest',
        requestId: input.requestId,
        decision: input.decision,
        ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
      };
    } else if (actionId === 'add-member' || actionId === 'remove-member' || actionId === 'set-member-role') {
      action = { type: 'member', actorId: String(input.actorId ?? input.botId ?? ''),
        action: actionId === 'add-member' ? 'invite' : actionId === 'remove-member' ? (ownCompanion ? 'leave' : 'remove') : 'role' };
      if (actionId === 'set-member-role') {
        if (input.role !== 'admin' && input.role !== 'member') throw new Error('INVALID_PARAMS');
        action.role = input.role;
      }
    } else throw new Error('UNSUPPORTED_CHAT_ACTION');
    const key = JSON.stringify(action.type === 'update' ? { ...action, expectedRevision: undefined } : action);
    const prior = pending.current;
    const operation = prior?.binding === binding && prior.key === key ? prior
      : { binding, key, operationId: randomUUID(), managerId: ownCompanion?.actorId ?? (asSelf ? undefined : current.managerId), action };
    pending.current = operation;
    const write = Symbol(); writing.current = write;
    ++sequence.current; verified.current = null;
    try {
      await api.client.manageGroup(groupId, operation.managerId, operation.action, operation.operationId);
      if (!valid()) throw new Error('OWNER_CHANGED');
      pending.current = null;
      return { effects: [] };
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (valid() && status && status >= 400 && status < 500) pending.current = null;
      throw error;
    } finally {
      if (writing.current === write) writing.current = null;
      if (valid()) await refresh();
    }
  }, [api, binding, groupId, refresh, valid]);
  const invite = useCallback(async (revoke?: string) => {
    const current = verified.current?.binding === binding ? verified.current.settings : undefined;
    const actorId = current?.managerId ?? (current?.group.canInvite ? chatGroupMembership(current.group).self?.actorId : undefined);
    if (!valid() || !actorId || current?.group.dissolvedAt || current?.group.archived) throw new Error('PERMISSION_DENIED');
    const address = current?.group.publicAddress;
    if (address && !revoke) return { link: api.client.publicAddressLink(address), expiresAt: null, reusable: true, publicAddress: true };
    if (revoke) { await api.client.revokeInvite(groupId, actorId, revoke, randomUUID()); return null; }
    const prior = pendingInvite.current;
    const operation = prior?.binding === binding && prior.managerId === actorId ? prior
      : { binding, managerId: actorId, operationId: randomUUID() };
    pendingInvite.current = operation;
    const link = await api.client.createInvite(groupId, operation.managerId, operation.operationId);
    if (!valid()) throw new Error('OWNER_CHANGED');
    if (pendingInvite.current === operation) pendingInvite.current = null;
    return link;
  }, [api, binding, groupId, valid]);
  const own = state?.binding === binding;
  const settings = own ? state.settings : undefined;
  const loading = enabled && (!own || state.loading);
  const known = useSyncExternalStore(api.client.subscribeGroupAssistant, () => api.client.knownGroupAssistant(groupId));
  const knownRevision = useSyncExternalStore(api.client.subscribeGroupAssistant, () => api.client.knownGroupAssistantRevision(groupId));
  const stale = !!settings && !loading && ((known !== undefined && (typeof known === 'boolean') !== (settings.group.supportsGroupAssistant === true))
    || (knownRevision !== undefined && settings.group.revision !== undefined && knownRevision > settings.group.revision));
  const staleRead = useRef<string | null>(null);
  useEffect(() => {
    const key = `${String(known)}:${String(knownRevision)}`;
    if (!stale || staleRead.current === key) return;
    staleRead.current = key; void refresh();
  }, [stale, known, knownRevision, refresh]);
  const editable = !loading && !stale && !!settings?.managerId && canManageBotGroup(settings.group) && !settings.group.dissolvedAt;
  const homes = new Map(source.members.flatMap(member => member.homeDeviceId && member.actorId ? [[member.actorId, member.homeDeviceId] as const] : []));
  const read = settings && homes.size ? { ...settings.group, members: settings.group.members.map(member =>
    member.homeDeviceId === null && member.actorId && homes.has(member.actorId) ? { ...member, homeDeviceId: homes.get(member.actorId) } : member) }
    : settings?.group;
  const withKnown = (data: BotGroupRemoteChatData) => known === null ? { ...data, supportsGroupAssistant: false }
    : known === undefined ? data : { ...data, supportsGroupAssistant: true, assistantEnabled: known };
  const group = read && withKnown(read);
  const shown = group ?? withKnown(source);
  return { group, shown, act, invite, refresh, loading, editable, ready: !loading && !!settings,
    reason: loading || stale ? null : own && state.failed ? 'unavailable' as const : editable ? null : 'permission' as const };
}

export function useCloudGroupCandidates(enabled: boolean) {
  const api = useChatClient();
  const [state, setState] = useState<{ owner: string; rows: ChatActor[]; loading: boolean; failed: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  useEffect(() => {
    if (!enabled || !api.enabled) return;
    let cancelled = false;
    setState({ owner: api.owner, rows: [], loading: true, failed: false });
    void api.client.actors().then(rows => {
      if (!cancelled && api.current()) setState({ owner: api.owner, rows: rows.filter(row => row.kind === 'bot'), loading: false, failed: false });
    }).catch(() => { if (!cancelled && api.current()) setState({ owner: api.owner, rows: [], loading: false, failed: true }); });
    return () => { cancelled = true; };
  }, [api, attempt, enabled]);
  return { ...(state?.owner === api.owner && enabled && api.enabled ? state : { rows: [], loading: enabled && api.enabled, failed: false }), retry };
}

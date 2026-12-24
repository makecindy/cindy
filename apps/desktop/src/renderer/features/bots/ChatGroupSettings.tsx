import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowUpRight, Camera, Check, ChevronDown, Folder, Reply, SlidersHorizontal, UserCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { ProfileEditDialog } from '@/components/settings/ProfileEditDialog';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { cn } from '@/lib/utils';
import { chatGroupHumanDisplayName } from '@cindy/maker-shared/botGroupPresentation';
import type { BotGroupInvitePermission, BotGroupJoinScope, BotGroupJoinVerification, BotGroupMemberView, BotGroupSummary, ChatGroupAction } from '../../../shared/botGroupChat';
import { groupRepositoryLabel, parseGroupRepository, resolveBotGroupBotInvitePermission, resolveBotGroupMemberInvitePermission } from '../../../shared/botGroupChat';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { ChatGroupJoinRequestsView } from './ChatGroupJoinRequestsView';
import { GroupMaskAvatar, useOpenGroupMask } from './GroupMaskControls';
import { useGroupMaskControls } from './groupMaskPresentation';
import { ChatBotAccessField } from './ChatBotAccessField';
import { ChatGroupBotControls, RemoteGroupBotControls } from './ChatGroupBotControls';
import { extractGroupBotProfileFallback, type GroupBotSettingsEntry } from '../../../shared/groupBotSettings';
import { ChatGroupNotificationSettings } from './ChatGroupNotificationSettings';
import { ChatGroupInviteMenu } from './ChatGroupInviteMenu';
import { ACCESS_LABELS, ChatGroupMembersTab, type MemberActions } from './ChatGroupMembersTab';
import { SETTINGS_HINT, SettingsCard, SettingsNotice, SettingsRow, SettingsRowIcon, SettingsSection } from '@/components/ui/settings-rows';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useBotProfiles } from './botStore';
import { withoutShadowedBots } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';
import { hostDeclaresBotSettings, invokeBotSettings, readBotSettingsCaps } from './remoteBotSettingsClient';
import { BotAvatar } from './BotAvatar';
import { BotGroupSidebarAvatar } from './BotGroupAvatars';
import { botGroupMemberDisplayName } from './BotGroupTimelineModel';
import { chatErrorKey } from './chatError';
import { buildBotGroupSlowmodeOptions } from './botGroupSlowmode';
import { refreshBotGroups } from './botGroupStore';
import { unpinBotGroup } from './teammatesSectionPrefs';
import { toast } from '@/lib/toast';
import { chatGroupMembership } from '@cindy/maker-shared/botGroupPresentation';
import { BOT_GROUP_SETTINGS_PAGE_PARAM, BOT_GROUP_SETTINGS_PARAM, botGroupPathBasename } from './botGroupPresentation';
import { useAssistantComputerOptions } from './useAssistantComputerOptions';

const key = (name: string) => `bots.groupChat.server.settings.${name}`;
const shared = (name: string) => `bots.groupChat.settings.${name}`;
const REPLY_MODE_LABELS = { all: shared('replyModeAll'), mentioned: shared('replyModeMentioned') } as const;
const SPEAKING_MODE_LABELS = { auto: shared('speakingModeAuto'), sequential: shared('speakingModeSequential') } as const;
const api = () => window.electronAPI.maker.chatServer;
const COMPANION_PAGE = 'companion:';
type GroupSwitch = 'botReplyInThread' | 'allowMemberInvites' | 'allowMemberMentionAll' | 'assistantEnabled' | 'allowMentionAllBots';

export type ChatGroupSettingsPage =
  | { kind: 'manage' | 'edit' | 'profile' | 'joinRequests' }
  | { kind: 'companion'; member: BotGroupMemberView };

export function resolveChatGroupSettingsPage(group: BotGroupSummary, value: string | null): ChatGroupSettingsPage | null {
  if (!value || !group.serverBacked || group.dissolvedAt) return null;
  const { self, manager } = chatGroupMembership(group);
  if (value === 'manage' || value === 'edit') return manager ? { kind: value } : null;
  if (value === 'joinRequests') return manager && group.supportsJoinControl === true ? { kind: 'joinRequests' } : null;
  if (value === 'profile') return self?.actorId ? { kind: 'profile' } : null;
  if (!value.startsWith(COMPANION_PAGE)) return null;
  const actorId = value.slice(COMPANION_PAGE.length);
  const member = group.members.find(candidate => candidate.actorId === actorId && candidate.actorKind === 'bot' && candidate.isOwned === true && candidate.assistant !== true);
  return member ? { kind: 'companion', member } : null;
}

export function chatGroupSettingsPageTitle(page: ChatGroupSettingsPage, t: TFunction): string {
  if (page.kind === 'companion') return t(key('companionTitle'), { name: page.member.name });
  if (page.kind === 'joinRequests') return t(key('joinRequestsTitle'));
  return t(key(page.kind === 'manage' ? 'manage' : page.kind === 'edit' ? 'editTitle' : 'myProfile'));
}

export function ChatGroupSettings({ group, onMentionMember }: { group: BotGroupSummary; onMentionMember?: (member: BotGroupMemberView) => void }) {
  const { t } = useTranslation();
  const { computers, selectOptions: computerOptions, triggerAdornmentFor: computerTriggerAdornmentFor } = useAssistantComputerOptions(group);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { confirm } = useConfirmDialog();
  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();
  const devices = useDeviceLinkDeviceList();
  const localProfiles = useMemo(() => new Map(withoutShadowedBots(profiles, cloud).map(bot => [bot.id, bot])), [profiles, cloud]);
  const authDeviceId = useCurrentAuthDeviceId();
  const selfDeviceId = cloud.selfDeviceId ?? group.assistantSelfDeviceId ?? authDeviceId;
  const profileForMember = useCallback((member: BotGroupMemberView) =>
    !member.homeDeviceId || member.homeDeviceId === selfDeviceId ? localProfiles.get(member.botId) : undefined, [localProfiles, selfDeviceId]);
  const cloudActorForMember = useCallback((member: BotGroupMemberView) => {
    if (!cloud.enabled) return undefined;
    return cloud.actors.find(candidate =>
      (member.actorId && candidate.id === member.actorId) || candidate.externalId === member.botId,
    );
  }, [cloud.actors, cloud.enabled]);
  const remoteBotIdForMember = useCallback((member: BotGroupMemberView): string =>
    cloudActorForMember(member)?.externalId || member.botId, [cloudActorForMember]);
  const remoteDeviceIdForMember = useCallback((member: BotGroupMemberView): string | null => {
    if (profileForMember(member)) return null;
    if (member.homeDeviceId && member.homeDeviceId !== selfDeviceId) return member.homeDeviceId;
    const actor = cloudActorForMember(member);
    if (actor?.homeDeviceId && actor.homeDeviceId !== selfDeviceId) return actor.homeDeviceId;
    return null;
  }, [cloudActorForMember, profileForMember, selfDeviceId]);
  const remoteDeviceMeta = useCallback((member: BotGroupMemberView, deviceId: string) => {
    const live = devices?.find(device => device.deviceId === deviceId);
    const actor = cloudActorForMember(member);
    const matchedActor = actor?.homeDeviceId === deviceId ? actor : undefined;
    const deviceName = live?.name?.trim() || matchedActor?.homeDevice?.name?.trim() || '';
    const online = live ? live.online : matchedActor?.homeDevice?.online === true;
    const controlOff = live
      ? (live.online && live.remoteControlEnabled === false)
      : (matchedActor?.homeDevice?.online === true && matchedActor?.homeDevice?.remoteControlEnabled === false);
    return { deviceName, online, controlOff };
  }, [cloudActorForMember, devices]);
  const settingsMapKey = (deviceId: string | null, botId: string) => (deviceId ? `remote:${deviceId}:${botId}` : `local:${botId}`);
  const mask = useGroupMaskControls(group.id);
  const openMask = useOpenGroupMask();
  const companions = group.members.filter(member => member.actorKind === 'bot' && member.assistant !== true);
  const ownBots = companions.filter(member => member.isOwned === true && !!member.actorId);
  const membership = chatGroupMembership(group);
  const { self: me } = membership;
  const dissolved = !!group.dissolvedAt;
  const owner = membership.owner && !dissolved;
  const manager = membership.manager && !dissolved;
  const canLeave = membership.canLeave && !dissolved;
  const transferCandidates = dissolved ? [] : membership.transferCandidates;
  const mustTransferToLeave = membership.mustTransferToLeave && !dissolved;
  const mustDissolveToLeave = membership.mustDissolveToLeave && !dissolved;
  const rawPage = searchParams.get(BOT_GROUP_SETTINGS_PAGE_PARAM);
  const page = resolveChatGroupSettingsPage(group, rawPage);
  const pageKey = page ? (page.kind === 'companion' ? `companion:${page.member.actorId}` : page.kind) : 'home';
  const [tab, setTab] = useState<'settings' | 'members'>('settings');
  const [transferLeaveOpen, setTransferLeaveOpen] = useState(false);
  const [transferTargetId, setTransferTargetId] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!transferLeaveOpen) return;
    if (!mustTransferToLeave) { setTransferLeaveOpen(false); return; }
    if (!transferCandidates.some(candidate => candidate.actorId === transferTargetId)) {
      setTransferTargetId(transferCandidates[0]?.actorId ?? '');
    }
  }, [transferLeaveOpen, mustTransferToLeave, transferCandidates, transferTargetId]);
  const [botSettingsMap, setBotSettingsMap] = useState<Record<string, GroupBotSettingsEntry>>({});
  const showOwnBotsOverview = pageKey === 'home' && tab === 'settings' && !dissolved && !group.archived && ownBots.length > 0;
  useEffect(() => { setBotSettingsMap({}); }, [group.id]);
  const onlineRemoteDeviceIdsKey = useMemo(() => {
    const ids = new Set<string>();
    for (const member of ownBots) {
      const deviceId = remoteDeviceIdForMember(member);
      if (!deviceId) continue;
      const meta = remoteDeviceMeta(member, deviceId);
      if (meta.online && !meta.controlOff) ids.add(deviceId);
    }
    return [...ids].sort().join('\0');
  }, [ownBots, remoteDeviceIdForMember, remoteDeviceMeta]);
  useEffect(() => {
    if (!showOwnBotsOverview) return;
    const ownerGen = getDataOwnerGeneration();
    let cancelled = false;
    const isActive = () => !cancelled && mounted.current && isDataOwnerGenerationCurrent(ownerGen);
    const readAll = window.electronAPI.maker?.groupBotSettingsList;
    if (typeof readAll === 'function') {
      void readAll(group.id)
        .then((map) => {
          if (!isActive()) return;
          setBotSettingsMap((current) => {
            const next = { ...current };
            for (const key of Object.keys(next)) {
              if (key.startsWith('local:')) delete next[key];
            }
            for (const [botId, entry] of Object.entries(map ?? {})) {
              next[settingsMapKey(null, botId)] = entry;
            }
            return next;
          });
        })
        .catch(() => {});
    }
    const remoteDeviceIds = onlineRemoteDeviceIdsKey ? onlineRemoteDeviceIdsKey.split('\0') : [];
    if (remoteDeviceIds.length > 0 && typeof window.electronAPI.deviceLink?.invoke === 'function') {
      for (const deviceId of remoteDeviceIds) {
        void (async () => {
          if (!(await hostDeclaresBotSettings(deviceId)) || !isActive()) return;
          const caps = await readBotSettingsCaps(deviceId);
          if (!isActive() || !caps.ops.includes('groupSettings.list')) return;
          const map = await invokeBotSettings<Record<string, GroupBotSettingsEntry>>(
            deviceId,
            'groupSettings.list',
            null,
            { groupId: group.id },
          );
          if (!isActive()) return;
          setBotSettingsMap((current) => {
            const next = { ...current };
            const prefix = `remote:${deviceId}:`;
            for (const key of Object.keys(next)) {
              if (key.startsWith(prefix)) delete next[key];
            }
            for (const [botId, entry] of Object.entries(map ?? {})) {
              next[settingsMapKey(deviceId, botId)] = entry;
            }
            return next;
          });
        })().catch(() => {});
      }
    }
    return () => { cancelled = true; };
  }, [group.id, showOwnBotsOverview, onlineRemoteDeviceIdsKey]);
  const groupValues = { name: group.name, topic: group.topic ?? '', description: group.description ?? '',
    replyMode: group.replyMode, speakingMode: group.speakingMode, expectedRevision: group.revision! };
  const [draft, setDraft] = useState<(typeof groupValues & { saved?: boolean }) | null>(null);
  const awaitingSnapshot = !!draft?.saved && group.revision! <= draft.expectedRevision;
  const editing = draft && (!draft.saved || awaitingSnapshot) ? draft : groupValues;
  const shown = draft?.saved && awaitingSnapshot ? draft : groupValues;
  const editGroup = (change: Partial<Pick<typeof groupValues, 'name' | 'topic' | 'description'>>) => {
    setDraft(current => ({ ...((current?.saved ? null : current) ?? groupValues), ...change }));
  };
  useEffect(() => {
    if (draft?.saved && group.revision! > draft.expectedRevision) {
      setDraft(current => current === draft ? null : current);
    }
  }, [draft, group.revision]);
  useEffect(() => { if (page?.kind !== 'edit') setDraft(current => current && !current.saved ? null : current); }, [page?.kind]);
  const [rules, setRules] = useState<{
    replyMode: BotGroupSummary['replyMode'];
    speakingMode: BotGroupSummary['speakingMode'];
    chatMode: NonNullable<BotGroupSummary['chatMode']>;
    topicPostPermission: NonNullable<BotGroupSummary['topicPostPermission']>;
    slowmodeSeconds: number;
    topicPostSlowmodeSeconds: number;
    joinScope: BotGroupJoinScope;
    joinVerification: BotGroupJoinVerification;
    memberInvitePermission: BotGroupInvitePermission;
    botInvitePermission: BotGroupInvitePermission;
    revision: number;
  } | null>(null);
  const isOrgGroup = Boolean(group.orgName);
  const rulesPending = !!rules && group.revision! <= rules.revision;
  useEffect(() => { if (rules && group.revision! > rules.revision) setRules(current => current === rules ? null : current); }, [rules, group.revision]);
  const replyMode = rulesPending ? rules.replyMode : group.replyMode;
  const speakingMode = rulesPending ? rules.speakingMode : group.speakingMode;
  const chatMode = rulesPending ? rules.chatMode : (group.chatMode ?? 'standard');
  const topicPostPermission = rulesPending ? rules.topicPostPermission : (group.topicPostPermission ?? 'all');
  const slowmodeSeconds = rulesPending ? rules.slowmodeSeconds : (group.slowmodeSeconds ?? 0);
  const topicPostSlowmodeSeconds = rulesPending ? rules.topicPostSlowmodeSeconds : (group.topicPostSlowmodeSeconds ?? 0);
  const joinScope: BotGroupJoinScope = rulesPending ? rules.joinScope : (group.joinScope ?? 'any');
  const joinVerification: BotGroupJoinVerification = rulesPending ? rules.joinVerification : (group.joinVerification ?? 'open');
  const memberInvitePermission: BotGroupInvitePermission = rulesPending
    ? rules.memberInvitePermission
    : resolveBotGroupMemberInvitePermission({ memberInvitePermission: group.memberInvitePermission, allowMemberInvites: group.allowMemberInvites });
  const botInvitePermission: BotGroupInvitePermission = rulesPending
    ? rules.botInvitePermission
    : resolveBotGroupBotInvitePermission({ botInvitePermission: group.botInvitePermission, isOrgGroup });
  const [switches, setSwitches] = useState<(Partial<Record<GroupSwitch, boolean>> & { revision: number }) | null>(null);
  const switchesPending = !!switches && group.revision! <= switches.revision;
  useEffect(() => { if (switches && group.revision! > switches.revision) setSwitches(current => current === switches ? null : current); }, [switches, group.revision]);
  const switchOn = (name: GroupSwitch) => (switchesPending ? switches[name] : undefined) ?? group[name] === true;
  const [roles, setRoles] = useState<Readonly<Record<string, 'admin' | 'member'>>>({});
  useEffect(() => {
    setRoles(current => {
      const kept = Object.entries(current).filter(([actorId, role]) => group.members.some(m => m.actorId === actorId && m.role !== role));
      return kept.length === Object.keys(current).length ? current : Object.fromEntries(kept);
    });
  }, [group.members]);
  const shownGroup = useMemo(() => Object.keys(roles).length ? { ...group, members: group.members.map(m => m.actorId && roles[m.actorId] ? { ...m, role: roles[m.actorId] } : m) } : group, [group, roles]);
  const [nickname, setNickname] = useState(me?.nickname ?? '');
  const [editingProfile, setEditingProfile] = useState(false);
  const [editingPicture, setEditingPicture] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState('');
  const [projectNotice, setProjectNotice] = useState('');
  const nicknameDirty = useRef(false);
  useEffect(() => { if (!nicknameDirty.current) setNickname(me?.nickname ?? ''); }, [me?.nickname]);

  const scroller = useRef<HTMLDivElement>(null);
  const homeScroll = useRef(0);
  const go = useCallback((value: string | null) => {
    if (!page && scroller.current) homeScroll.current = scroller.current.scrollTop;
    setSearchParams(current => {
      const next = new URLSearchParams(current);
      if (value) next.set(BOT_GROUP_SETTINGS_PAGE_PARAM, value); else next.delete(BOT_GROUP_SETTINGS_PAGE_PARAM);
      return next;
    }, { replace: true });
  }, [page, setSearchParams]);
  useLayoutEffect(() => { if (scroller.current) scroller.current.scrollTop = pageKey === 'home' ? homeScroll.current : 0; }, [pageKey]);
  useEffect(() => { if (rawPage && !page) go(null); }, [rawPage, page, go]);

  async function mutate(action: ChatGroupAction, exit = false) {
    if (busyRef.current) return false;
    busyRef.current = true; setBusy(true); setError(''); setProjectNotice('');
    const owner = getDataOwnerGeneration();
    try {
      const result = await api().manage({ groupId: group.id, action });
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      if (result.ok && (
        (action.type === 'archive' && action.archived)
        || action.type === 'dissolve'
        || action.type === 'hide'
        || (action.type === 'member' && action.action === 'leave' && action.actorId === me?.actorId)
      )) {
        if (!unpinBotGroup(owner.dataOwnerId, group.id) && action.type === 'archive') {
          toast.error(t('bots.list.pinFailed'));
        }
      }
      if (!mounted.current) return false;
      if (!result.ok) { setError(t(chatErrorKey(result.errorCode))); if (result.errorCode === 'REVISION_CONFLICT' && action.type !== 'hide') refreshBotGroups(); return false; }
      refreshBotGroups();
      if (exit) navigate('/bots');
      return true;
    } catch { if (mounted.current && isDataOwnerGenerationCurrent(owner)) setError(t(chatErrorKey('REQUEST_FAILED'))); return false; }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }
  async function confirmed(action: ChatGroupAction, title: string, note: string, exit = false, confirmText = t(key('confirm'))) {
    const owner = getDataOwnerGeneration();
    if (await confirm({ title, description: note, confirmText,
      cancelText: t('bots.cancel'), confirmVariant: 'destructive' }) && mounted.current && isDataOwnerGenerationCurrent(owner)) await mutate(action, exit);
  }
  async function saveRules(change: {
    replyMode?: BotGroupSummary['replyMode'];
    speakingMode?: BotGroupSummary['speakingMode'];
    chatMode?: NonNullable<BotGroupSummary['chatMode']>;
    topicPostPermission?: NonNullable<BotGroupSummary['topicPostPermission']>;
    slowmodeSeconds?: number;
    topicPostSlowmodeSeconds?: number;
    joinScope?: BotGroupJoinScope;
    joinVerification?: BotGroupJoinVerification;
    memberInvitePermission?: BotGroupInvitePermission;
    botInvitePermission?: BotGroupInvitePermission;
    disablePublicAddress?: boolean;
  }) {
    if (busyRef.current || group.revision === undefined) return;
    const next = {
      replyMode: change.replyMode ?? replyMode,
      speakingMode: change.speakingMode ?? speakingMode,
      chatMode: change.chatMode ?? chatMode,
      topicPostPermission: change.topicPostPermission ?? topicPostPermission,
      slowmodeSeconds: change.slowmodeSeconds ?? slowmodeSeconds,
      topicPostSlowmodeSeconds: change.topicPostSlowmodeSeconds ?? topicPostSlowmodeSeconds,
      joinScope: change.joinScope ?? joinScope,
      joinVerification: change.joinVerification ?? joinVerification,
      memberInvitePermission: change.memberInvitePermission ?? memberInvitePermission,
      botInvitePermission: change.botInvitePermission ?? botInvitePermission,
      revision: group.revision,
    };
    setRules(next);
    const ok = await mutate({
      type: 'update', name: group.name, topic: group.topic ?? '', description: group.description ?? '',
      responseMode: next.replyMode, speakingMode: next.speakingMode,
      ...(change.chatMode !== undefined ? { chatMode: next.chatMode } : {}),
      ...(change.topicPostPermission !== undefined ? { topicPostPermission: next.topicPostPermission } : {}),
      ...(change.slowmodeSeconds !== undefined ? { slowmodeSeconds: next.slowmodeSeconds } : {}),
      ...(change.topicPostSlowmodeSeconds !== undefined ? { topicPostSlowmodeSeconds: next.topicPostSlowmodeSeconds } : {}),
      ...(change.joinScope !== undefined ? { joinScope: next.joinScope } : {}),
      ...(change.joinVerification !== undefined ? { joinVerification: next.joinVerification } : {}),
      ...(change.memberInvitePermission !== undefined ? { memberInvitePermission: next.memberInvitePermission } : {}),
      ...(change.botInvitePermission !== undefined ? { botInvitePermission: next.botInvitePermission } : {}),
      ...(change.disablePublicAddress !== undefined ? { disablePublicAddress: change.disablePublicAddress } : {}),
      expectedRevision: group.revision,
    });
    if (!ok && mounted.current) setRules(current => current === next ? null : current);
  }
  async function changeJoinScope(nextScope: BotGroupJoinScope) {
    if (busyRef.current || group.revision === undefined || nextScope === joinScope) return;
    const nextVerification = nextScope === 'org_only' && joinVerification === 'external_approval' ? 'open' : undefined;
    if (nextScope === 'org_only') {
      const externalCount = group.members.filter(member => member.actorKind === 'human' && member.external === true).length;
      const hasPublicAddress = Boolean(group.publicAddress);
      if (externalCount > 0 || hasPublicAddress) {
        const ownerGen = getDataOwnerGeneration();
        const notes = [
          externalCount > 0 ? t(key('joinScopeOrgOnlyExistingExternal'), { count: externalCount }) : '',
          hasPublicAddress ? t(key('joinScopeOrgOnlyDisablePublicAddress')) : '',
        ].filter(Boolean).join('\n\n');
        const accepted = await confirm({
          title: t(key('joinScopeOrgOnlyConfirmTitle')),
          description: notes,
          confirmText: t(key('confirm')),
          cancelText: t('bots.cancel'),
        });
        if (!accepted || !mounted.current || !isDataOwnerGenerationCurrent(ownerGen)) return;
        await saveRules({
          joinScope: nextScope,
          ...(nextVerification ? { joinVerification: nextVerification } : {}),
          ...(hasPublicAddress ? { disablePublicAddress: true } : {}),
        });
        return;
      }
    }
    await saveRules({
      joinScope: nextScope,
      ...(nextVerification ? { joinVerification: nextVerification } : {}),
    });
  }
  async function toggleTopicMode(on: boolean) {
    if (busyRef.current || group.revision === undefined) return;
    if (on && replyMode === 'all') {
      const ownerGen = getDataOwnerGeneration();
      const accepted = await confirm({
        title: t(key('topicModeSwitchTitle')),
        description: t(key('topicModeSwitchHint')),
        confirmText: t(key('topicModeSwitchConfirm')),
        cancelText: t('bots.cancel'),
      });
      if (!accepted || !mounted.current || !isDataOwnerGenerationCurrent(ownerGen)) return;
      await saveRules({ chatMode: 'topic', replyMode: 'mentioned' });
      return;
    }
    await saveRules({ chatMode: on ? 'topic' : 'standard' });
  }
  async function saveSwitch(name: GroupSwitch, on: boolean) {
    if (busyRef.current || group.revision === undefined) return;
    const next = { ...(switchesPending ? switches : null), [name]: on, revision: group.revision };
    setSwitches(next);
    const field = name === 'assistantEnabled' ? { assistant: on } : { [name]: on };
    const ok = await mutate({ type: 'update', name: group.name, topic: group.topic ?? '', description: group.description ?? '',
      expectedRevision: group.revision, ...field });
    if (!ok && mounted.current) setSwitches(current => current === next ? null : current);
  }
  const profileOpenChange = useCallback((open: boolean) => setEditingProfile(open), []);
  const avatarEditor = useMemo(() => ({
    title: t(key('groupAvatar')),
    hint: t(key('groupAvatarHint')),
    getState: async () => ({ name: me?.name ?? '', avatarUrl: me?.groupAvatar ?? null, defaultAvatarUrl: me?.defaultAvatarUrl ?? null }),
    save: async (avatar: Parameters<Window['electronAPI']['profileUpdate']>[0]['avatar']) => {
      if (!me?.actorId) throw new Error('MEMBER_NOT_FOUND');
      const generation = getDataOwnerGeneration();
      const result = await api().manage({ groupId: group.id, action: { type: 'avatar', actorId: me.actorId, avatar } });
      if (!mounted.current || !isDataOwnerGenerationCurrent(generation)) throw new Error('OWNER_CHANGED');
      if (!result.ok) throw new Error(result.errorCode);
      refreshBotGroups();
    },
  }), [group.id, me?.actorId, me?.name, me?.groupAvatar, me?.defaultAvatarUrl, t]);
  const pictureOpenChange = useCallback((open: boolean) => setEditingPicture(open), []);
  const pictureEditor = useMemo(() => ({
    title: t(key('groupPicture')),
    hint: t(key('groupPictureHint')),
    saveLabel: t(key('save')),
    placeholder: <BotGroupSidebarAvatar members={group.members} />,
    getState: async () => ({ name: group.name, avatarUrl: group.avatarUrl ?? null, defaultAvatarUrl: null }),
    save: async (avatar: Parameters<Window['electronAPI']['profileUpdate']>[0]['avatar']) => {
      if (avatar.type === 'keep') return;
      const generation = getDataOwnerGeneration();
      const result = await api().manage({ groupId: group.id, action: { type: 'groupAvatar', avatar } });
      if (!mounted.current || !isDataOwnerGenerationCurrent(generation)) throw new Error('OWNER_CHANGED');
      if (!result.ok) throw new Error(result.errorCode);
      refreshBotGroups();
    },
  }), [group.id, group.name, group.avatarUrl, group.members, t]);
  async function updateWorkSettings(input: { projectDir?: string | null; repository?: string | null }) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setProjectNotice('');
    const generation = getDataOwnerGeneration();
    try {
      const result = await window.electronAPI.maker.updateBotGroup({ groupId: group.id, ...input });
      if (!isDataOwnerGenerationCurrent(generation)) return;
      if (!result.ok) {
        const folderHint = result.errorCode === 'PROJECT_NOT_REGISTERED' ? 'projectDirNotRegistered' : 'projectDirSaveFailed';
        setError(t('repository' in input ? key('githubRepoSaveFailed') : shared(folderHint)));
      } else {
        if (result.folderRepository) setProjectNotice(t(key(result.folderRepository.filled ? 'folderRepoFilled' : 'folderRepoDiffers'), { repo: result.folderRepository.repo }));
        refreshBotGroups();
      }
    } catch { if (isDataOwnerGenerationCurrent(generation)) setError(t(chatErrorKey('REQUEST_FAILED'))); }
    finally { busyRef.current = false; if (mounted.current) setBusy(false); }
  }
  async function chooseProjectDir() {
    const generation = getDataOwnerGeneration();
    try {
      const result = await window.electronAPI.dialog.showOpenDirectory(group.projectDir ? { defaultPath: group.projectDir } : undefined);
      if (result.success && result.path && isDataOwnerGenerationCurrent(generation)) await updateWorkSettings({ projectDir: result.path });
    } catch { if (isDataOwnerGenerationCurrent(generation)) setError(t('bots.groupChat.settings.projectDirSaveFailed')); }
  }
  function saveEdit(event: FormEvent) {
    event.preventDefault();
    if (awaitingSnapshot) { refreshBotGroups(); go(null); return; }
    const { name, topic, description, replyMode, speakingMode, expectedRevision } = editing;
    void mutate({ type: 'update', name, topic, description, responseMode: replyMode, speakingMode, expectedRevision }).then(ok => {
      if (!ok) return;
      setDraft({ name, topic, description, replyMode, speakingMode, expectedRevision, saved: true });
      go(null);
    });
  }
  function saveNickname(event: FormEvent) {
    event.preventDefault();
    if (!me?.actorId) return;
    void mutate({ type: 'nickname', actorId: me.actorId, nickname: nickname.trim() || null }).then(ok => {
      if (!ok) return;
      nicknameDirty.current = false;
      go(null);
    });
  }
  function openCapabilities(member: BotGroupMemberView, remoteDeviceId?: string | null, remoteBotId?: string) {
    const next = new URLSearchParams(searchParams);
    next.delete(BOT_GROUP_SETTINGS_PARAM);
    next.delete(BOT_GROUP_SETTINGS_PAGE_PARAM);
    next.set('settings', '1');
    next.set('settingsPage', 'capabilities');
    next.set('settingsBot', remoteDeviceId && remoteBotId ? remoteBotId : member.botId);
    if (remoteDeviceId) next.set('settingsDevice', remoteDeviceId);
    else next.delete('settingsDevice');
    setSearchParams(next);
  }
  const removing = useRef(false);
  async function removeMember(member: BotGroupMemberView) {
    if (removing.current || busyRef.current) return;
    removing.current = true;
    try {
      const mine = member.actorKind === 'bot' && member.isOwned === true && member.assistant !== true;
      const active = group.round?.speakers.some(speaker => speaker.botId === member.botId);
      const note = mine ? t(key('removeOwnHint'), { name: member.name, group: group.name })
        + (active ? `\n\n${t(key('removeOwnActiveHint'))}` : '') : t(key('removeHint'));
      const generation = getDataOwnerGeneration();
      if (!await confirm({ title: t(key('removeTitle'), { name: member.name }), description: note,
        confirmText: t(key(mine && active ? 'stopAndRemove' : 'removeOwn')), cancelText: t('bots.cancel'), confirmVariant: 'destructive' })
        || !mounted.current || !isDataOwnerGenerationCurrent(generation)) return;
      if (await mutate({ type: 'member', actorId: member.actorId!, action: 'remove' }) && mine) go(null);
    } finally { removing.current = false; }
  }
  const memberActions: MemberActions = {
    mention: onMentionMember,
    access: member => go(`${COMPANION_PAGE}${member.actorId}`),
    role: member => {
      const actorId = member.actorId!, role = member.role === 'admin' ? 'member' : 'admin';
      if (busyRef.current) return;
      setRoles(current => ({ ...current, [actorId]: role }));
      void mutate({ type: 'member', actorId, action: 'role', role }).then(ok => {
        if (!ok && mounted.current) setRoles(current => current[actorId] !== role ? current
          : Object.fromEntries(Object.entries(current).filter(([id]) => id !== actorId)));
      });
    },
    transfer: member => void confirmed({ type: 'transfer', actorId: member.actorId! }, t(key('transferTitle'), { name: member.name }), t(key('transferHint'))),
    remove: member => void removeMember(member),
  };

  let body: ReactNode;
  let footer: ReactNode = null;
  if (page?.kind === 'joinRequests') {
    body = <ChatGroupJoinRequestsView groupId={group.id} disabled={busy || group.archived} />;
  } else if (page?.kind === 'manage') {
    const assistantAnswers = group.supportsGroupAssistant === true && switchOn('assistantEnabled');
    const joinScopeLocked = group.orgPolicyLocks?.joinScope === 'org_only';
    const minExternalVerification = group.orgPolicyLocks?.minExternalVerification;
    const verificationOptions: Array<{ value: BotGroupJoinVerification; label: string }> = [
      ...(!minExternalVerification || joinScope === 'org_only' ? [{ value: 'open' as const, label: t(key('joinVerificationOpen')) }] : []),
      ...(isOrgGroup && joinScope === 'any' && minExternalVerification !== 'approval_required'
        ? [{ value: 'external_approval' as const, label: t(key('joinVerificationExternalApproval')) }]
        : []),
      { value: 'approval_required' as const, label: t(key('joinVerificationApprovalRequired')) },
      { value: 'closed' as const, label: t(key('joinVerificationClosed')) },
    ];
    const invitePermissionOptions: Array<{ value: BotGroupInvitePermission; label: string }> = [
      { value: 'managers_only', label: t(key('invitePermissionManagers')) },
      ...(isOrgGroup ? [{ value: 'org_members' as const, label: t(key('invitePermissionOrgMembers')) }] : []),
      { value: 'all_members', label: t(key('invitePermissionAllMembers')) },
    ];
    const pendingCount = group.pendingJoinRequestCount ?? 0;
    const selectContentClassName = 'w-max min-w-[var(--radix-select-trigger-width)] max-w-[min(18rem,var(--radix-select-content-available-width))] whitespace-nowrap';
    body = <>
      {group.archived && <SettingsNotice>{t(key('archived'))}</SettingsNotice>}
      {group.supportsJoinControl && <SettingsSection title={t(key('joinControlSection'))}>
        <SettingsCard>
          <SettingsRow wrap title={t(key('joinRequestsTitle'))} hint={t(key('joinRequestsHint'))}
            value={pendingCount > 0 ? String(pendingCount) : undefined}
            chevron onClick={() => go('joinRequests')} />
          {isOrgGroup && <SettingsRow wrap title={t(key('joinScope'))}
            hint={joinScopeLocked ? t(key('orgPolicyLockedHint')) : t(key(joinScope === 'org_only' ? 'joinScopeOrgOnlyHint' : 'joinScopeAnyHint'))}
            trailing={<Select data-testid="bot-group-join-scope" label={t(key('joinScope'))} value={joinScope}
              disabled={busy || group.revision === undefined || group.archived || joinScopeLocked} size="compact"
              contentClassName={selectContentClassName}
              options={[
                { value: 'any', label: t(key('joinScopeAny')) },
                { value: 'org_only', label: t(key('joinScopeOrgOnly')) },
              ]}
              onValueChange={value => void changeJoinScope(value as BotGroupJoinScope)} />} />}
          <SettingsRow wrap title={t(key('joinVerification'))}
            hint={t(key(
              joinVerification === 'closed' ? 'joinVerificationClosedHint'
                : joinVerification === 'approval_required' ? 'joinVerificationApprovalRequiredHint'
                : joinVerification === 'external_approval' ? 'joinVerificationExternalApprovalHint'
                : 'joinVerificationOpenHint',
            ))}
            trailing={<Select data-testid="bot-group-join-verification" label={t(key('joinVerification'))} value={joinVerification}
              disabled={busy || group.revision === undefined || group.archived} size="compact"
              contentClassName={selectContentClassName}
              options={verificationOptions}
              onValueChange={value => void saveRules({ joinVerification: value as BotGroupJoinVerification })} />} />
          <SettingsRow wrap title={t(key('memberInvitePermission'))}
            hint={t(key(
              memberInvitePermission === 'all_members' ? 'memberInvitePermissionAllHint'
                : memberInvitePermission === 'org_members' ? 'memberInvitePermissionOrgHint'
                : 'memberInvitePermissionManagersHint',
            ))}
            trailing={<Select data-testid="bot-group-member-invite-permission" label={t(key('memberInvitePermission'))} value={memberInvitePermission}
              disabled={busy || group.revision === undefined || group.archived} size="compact"
              contentClassName={selectContentClassName}
              options={invitePermissionOptions}
              onValueChange={value => void saveRules({ memberInvitePermission: value as BotGroupInvitePermission })} />} />
          <SettingsRow wrap title={t(key('botInvitePermission'))}
            hint={t(key(
              botInvitePermission === 'all_members' ? 'botInvitePermissionAllHint'
                : botInvitePermission === 'org_members' ? 'botInvitePermissionOrgHint'
                : 'botInvitePermissionManagersHint',
            ))}
            trailing={<Select data-testid="bot-group-bot-invite-permission" label={t(key('botInvitePermission'))} value={botInvitePermission}
              disabled={busy || group.revision === undefined || group.archived} size="compact"
              contentClassName={selectContentClassName}
              options={invitePermissionOptions}
              onValueChange={value => void saveRules({ botInvitePermission: value as BotGroupInvitePermission })} />} />
        </SettingsCard>
      </SettingsSection>}
      {group.supportsTopicMode && <SettingsSection title={t(key('topicModeSection'))}>
        <SettingsCard>
          <SettingsRow wrap title={t(key('topicMode'))} hint={t(key('topicModeHint'))}
            trailing={<Switch data-testid="bot-group-topic-mode" aria-label={t(key('topicMode'))} checked={chatMode === 'topic'}
              disabled={busy || group.revision === undefined || group.archived} onCheckedChange={on => void toggleTopicMode(on)} />} />
          {chatMode === 'topic' && <SettingsRow wrap title={t(key('topicPostPermission'))}
            hint={t(key(topicPostPermission === 'managers' ? 'topicPostPermissionManagersHint' : 'topicPostPermissionAllHint'))}
            trailing={<Select label={t(key('topicPostPermission'))} value={topicPostPermission} disabled={busy || group.archived} size="compact"
              options={[
                { value: 'all', label: t(key('topicPostPermissionAll')) },
                { value: 'managers', label: t(key('topicPostPermissionManagers')) },
              ]}
              onValueChange={value => void saveRules({ topicPostPermission: value as typeof topicPostPermission })} />} />}
          {chatMode === 'topic' && group.supportsSlowmode && <SettingsRow wrap title={t(key('topicPostSlowmode'))}
            hint={t(key('topicPostSlowmodeHint'))}
            trailing={<Select data-testid="bot-group-topic-post-slowmode" label={t(key('topicPostSlowmode'))} value={String(topicPostSlowmodeSeconds)} disabled={busy || group.archived} size="compact"
              options={buildBotGroupSlowmodeOptions(topicPostSlowmodeSeconds, t)}
              onValueChange={value => void saveRules({ topicPostSlowmodeSeconds: Number(value) })} />} />}
          {chatMode === 'topic' && group.supportsSlowmode && <SettingsRow wrap title={t(key('topicReplySlowmode'))}
            hint={t(key('topicReplySlowmodeHint'))}
            trailing={<Select data-testid="bot-group-reply-slowmode" label={t(key('topicReplySlowmode'))} value={String(slowmodeSeconds)} disabled={busy || group.archived} size="compact"
              options={buildBotGroupSlowmodeOptions(slowmodeSeconds, t)}
              onValueChange={value => void saveRules({ slowmodeSeconds: Number(value) })} />} />}
        </SettingsCard>
      </SettingsSection>}
      {((group.supportsMemberInvites && !group.supportsJoinControl) || group.supportsMemberMentionAll || (group.supportsSlowmode && chatMode !== 'topic')) && <SettingsSection title={t(key('memberPermissions'))}>
        <SettingsCard>
          {group.supportsSlowmode && chatMode !== 'topic' && <SettingsRow wrap title={t(key('messageSlowmode'))}
            hint={t(key('messageSlowmodeHint'))}
            trailing={<Select data-testid="bot-group-message-slowmode" label={t(key('messageSlowmode'))} value={String(slowmodeSeconds)} disabled={busy || group.archived} size="compact"
              options={buildBotGroupSlowmodeOptions(slowmodeSeconds, t)}
              onValueChange={value => void saveRules({ slowmodeSeconds: Number(value) })} />} />}
          {group.supportsMemberInvites && !group.supportsJoinControl && <SettingsRow wrap title={t(shared('allowMemberInvites'))} hint={t(shared('allowMemberInvitesHint'))}
            trailing={<Switch aria-label={t(shared('allowMemberInvites'))} checked={switchOn('allowMemberInvites')}
              disabled={busy || group.revision === undefined || group.archived} onCheckedChange={on => void saveSwitch('allowMemberInvites', on)} />} />}
          {group.supportsMemberMentionAll && <SettingsRow wrap title={t(shared('allowMemberMentionAll'))} hint={t(shared('allowMemberMentionAllHint'))}
            trailing={<Switch aria-label={t(shared('allowMemberMentionAll'))} checked={switchOn('allowMemberMentionAll')}
              disabled={busy || group.revision === undefined || group.archived} onCheckedChange={on => void saveSwitch('allowMemberMentionAll', on)} />} />}
        </SettingsCard>
      </SettingsSection>}
      <SettingsSection title={t(key('replies'))}>
        <SettingsCard>
          {group.supportsGroupAssistant && <SettingsRow wrap title={t(key('assistant'))} hint={t(key('assistantHint'))}
            trailing={<Switch data-testid="bot-group-assistant" aria-label={t(key('assistant'))} checked={switchOn('assistantEnabled')}
              disabled={busy || group.revision === undefined} onCheckedChange={on => void saveSwitch('assistantEnabled', on)} />} />}
          <SettingsRow wrap title={t(shared('replyMode'))}
            hint={t(replyMode === 'mentioned' ? key('replyModeMentionedNote') : chatMode === 'topic' ? key('replyModeTopicAllNote') : assistantAnswers ? key('replyModeAssistantNote') : shared('replyModeNote'))}
            trailing={<Select label={t(shared('replyMode'))} value={replyMode} disabled={busy} size="compact"
              options={(['mentioned', 'all'] as const).map(value => ({ value,
                label: t(value === 'all' && assistantAnswers ? key('replyModeAssistant') : REPLY_MODE_LABELS[value]) }))}
              onValueChange={value => void saveRules({ replyMode: value as typeof replyMode })} />} />
          {group.supportsBotReplyInThread && chatMode !== 'topic' && <SettingsRow wrap title={t(key('botReplyInThread'))} hint={t(key('botReplyInThreadHint'))}
            trailing={<Switch data-testid="bot-group-reply-in-thread" aria-label={t(key('botReplyInThread'))} checked={switchOn('botReplyInThread')}
              disabled={busy || group.revision === undefined || group.archived} onCheckedChange={on => void saveSwitch('botReplyInThread', on)} />} />}
          {group.supportsMentionAudiences && owner && <SettingsRow wrap title={t(shared('allowMentionAllBots'))} hint={t(shared('allowMentionAllBotsHint'))}
            trailing={<Switch aria-label={t(shared('allowMentionAllBots'))} checked={switchOn('allowMentionAllBots')}
              disabled={busy || group.revision === undefined} onCheckedChange={on => void saveSwitch('allowMentionAllBots', on)} />} />}
          {!group.singleSpeaker && <SettingsRow wrap title={t(shared('speakingMode'))}
            hint={t(shared(speakingMode === 'auto' ? 'speakingModeAutoNote' : 'speakingModeSequentialNote'))}
            trailing={<Select label={t(shared('speakingMode'))} value={speakingMode} disabled={busy} size="compact"
              options={(['auto', 'sequential'] as const).map(value => ({ value, label: t(SPEAKING_MODE_LABELS[value]) }))}
              onValueChange={value => void saveRules({ speakingMode: value as typeof speakingMode })} />} />}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t(key('project'))} caption={t(key('projectCaption'))}>
        <SettingsCard>
          {group.supportsGroupProject && <SettingsRow wrap title={t(key(group.supportsGroupProjectGit ? 'repository' : 'githubRepo'))} hint={t(key(group.supportsGroupProjectGit ? 'repositoryHint' : 'githubRepoHint'))}
            trailing={<RepositoryField repo={group.project ? groupRepositoryLabel(group.project) : ''} anyHost={group.supportsGroupProjectGit === true} busy={busy}
              onSave={repository => void updateWorkSettings({ repository })} />} />}
          <SettingsRow wrap title={t(key('projectFolder'))} hint={t(group.projectDirAuto ? key('projectDirAutoHint') : 'bots.groupChat.settings.projectDirNote')}
            trailing={<ProjectFolder dir={group.projectDir} auto={group.projectDirAuto === true} busy={busy} onChoose={() => void chooseProjectDir()} onClear={() => void updateWorkSettings({ projectDir: null })} />} />
        </SettingsCard>
        {projectNotice && <div className="mt-2"><SettingsNotice>{projectNotice}</SettingsNotice></div>}
      </SettingsSection>
      <SettingsSection>
        <SettingsCard>
          <SettingsRow title={t(key(group.archived ? 'unarchive' : 'archive'))} hint={t(key(group.archived ? 'unarchiveRowHint' : 'archiveRowHint'))} disabled={busy}
            onClick={() => void confirmed({ type: 'archive', archived: !group.archived, expectedRevision: group.revision! }, t(key(group.archived ? 'unarchive' : 'archive')),
              t(key(group.archived ? 'unarchiveHint' : 'archiveHint')), false, t(key(group.archived ? 'unarchive' : 'archive')))} />
        </SettingsCard>
      </SettingsSection>
      <p className={cn('-mt-3', SETTINGS_HINT)}>{t(key('manageCaption'))}</p>
    </>;
  } else if (page?.kind === 'edit') {
    body = <form id="chat-group-edit" className="flex flex-col gap-5" onSubmit={saveEdit}>
      <FormField label={t(key('name'))}>{props => <Input {...props} size="md" value={editing.name} maxLength={40} required disabled={busy || awaitingSnapshot}
        onChange={name => editGroup({ name })} />}</FormField>
      <FormField label={t(key('topic'))} hint={t(key('topicHint'))}>{props => <Input {...props} size="md" value={editing.topic} maxLength={250} disabled={busy || awaitingSnapshot}
        onChange={topic => editGroup({ topic })} />}</FormField>
      <FormField label={t(key('description'))} hint={<span className="flex justify-between gap-3"><span>{t(key('descriptionHint'))}</span>
        <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">{editing.description.length}/2000</span></span>}>{props =>
        <Textarea {...props} rows={6} value={editing.description} maxLength={2000} disabled={busy || awaitingSnapshot} className="resize-none leading-[1.54]"
          onChange={description => editGroup({ description })} />}</FormField>
    </form>;
    footer = <>
      <Button variant="secondary" size="md" onClick={() => go(null)}>{t('bots.cancel')}</Button>
      <Button variant="cta" size="md" type="submit" form="chat-group-edit" disabled={busy || !editing.name.trim()}>{t(key('save'))}</Button>
    </>;
  } else if (page?.kind === 'profile' && me) {
    body = <>
      <div className="flex flex-col items-center pt-1 text-center">
        {group.supportsMemberAvatar
          ? <button type="button" aria-label={t(key('groupAvatar'))} disabled={busy} onClick={() => setEditingProfile(true)}
            className="relative rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface)]">
            <BotAvatar bot={me} size="xl" />
            <span aria-hidden className="absolute bottom-0 right-0 flex h-6 w-6 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)]"><Camera size={12} /></span>
          </button>
          : <BotAvatar bot={me} size="xl" />}
        <p className="mt-3 max-w-full text-16 font-medium leading-[1.375] text-[var(--text-primary)] [overflow-wrap:anywhere]">{me.name}</p>
        {group.supportsMemberAvatar && <p className="mt-1 max-w-[320px] text-13 leading-[1.54] text-[var(--text-secondary)] [text-wrap:pretty]">{t(key('groupAvatarHint'))}</p>}
      </div>
      <form id="chat-group-profile" onSubmit={saveNickname}>
        <FormField label={t(key('nickname'))} hint={t(key('nicknameHint'))}>{props =>
          <Input {...props} size="md" value={nickname} maxLength={40} placeholder={chatGroupHumanDisplayName({ ...me, nickname: null, name: me.displayName ?? me.name })} disabled={busy}
            onChange={value => { nicknameDirty.current = true; setNickname(value); }} />}</FormField>
      </form>
    </>;
    footer = <Button variant="cta" size="md" type="submit" form="chat-group-profile" disabled={busy}>{t(key('save'))}</Button>;
  } else if (page?.kind === 'companion') {
    const member = page.member;
    const localProfile = profileForMember(member);
    const remoteDeviceId = remoteDeviceIdForMember(member);
    const remoteBotId = remoteBotIdForMember(member);
    const remoteMeta = remoteDeviceId ? remoteDeviceMeta(member, remoteDeviceId) : null;
    const botProfileFallback = localProfile ? extractGroupBotProfileFallback(localProfile.capabilities) : undefined;
    body = <>
      <div className="flex items-center gap-3">
        <BotAvatar bot={member} size="md" />
        <div className="min-w-0">
          <p className="text-16 font-medium leading-[1.375] text-[var(--text-primary)] [overflow-wrap:anywhere]">{member.name}</p>
          <p className="mt-0.5 text-13 leading-[1.38] text-[var(--text-secondary)]">{t(key('yourTeammate'))}</p>
        </div>
      </div>
      {localProfile && typeof window.electronAPI.maker?.groupBotSettingsGet === 'function'
        ? <ChatGroupBotControls
            group={group}
            member={member}
            botProfile={botProfileFallback}
            disabled={busy}
            onSettingsChanged={(entry) => setBotSettingsMap(current => ({ ...current, [settingsMapKey(null, member.botId)]: entry }))}
          />
        : remoteDeviceId && remoteMeta
          ? <RemoteGroupBotControls
              group={group}
              member={member}
              deviceId={remoteDeviceId}
              remoteBotId={remoteBotId}
              deviceName={remoteMeta.deviceName}
              online={remoteMeta.online}
              controlOff={remoteMeta.controlOff}
              disabled={busy}
              onSettingsChanged={(entry) => setBotSettingsMap(current => ({ ...current, [settingsMapKey(remoteDeviceId, remoteBotId)]: entry }))}
            />
          : <ChatBotAccessField groupId={group.id} member={member} disabled={busy} />}
      <SettingsSection caption={t(key('removeOwnScope'))}><SettingsCard>
        <SettingsRow danger title={t(key('removeOwn'))} disabled={busy} onClick={() => void removeMember(member)} />
      </SettingsCard></SettingsSection>
      {(localProfile || remoteDeviceId) && <SettingsSection caption={t(key('capabilityScope'), { name: member.name })}>
        <SettingsCard>
          <SettingsRow title={t(key('capabilitiesRow'), { name: member.name })} onClick={() => openCapabilities(member, localProfile ? null : remoteDeviceId, remoteBotId)}
            trailing={<ArrowUpRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />} />
        </SettingsCard>
      </SettingsSection>}
    </>;
  } else {
    body = <>
      <Hero group={group} name={shown.name} me={me} invite={!dissolved && !group.archived && !!me?.actorId}
        onEditPicture={manager && !group.archived && group.supportsGroupAvatar === true ? () => setEditingPicture(true) : undefined} />
      <SegmentedControl role="tablist" fullWidth value={tab} aria-label={t('bots.groupChat.settings.title')} onValueChange={setTab}
        options={[
          { value: 'settings', label: t(key('tabSettings')), id: 'chat-group-tab-settings', 'aria-controls': 'chat-group-tabpanel' },
          { value: 'members', label: <>{t(shared('members'))} <span className="tabular-nums">{group.members.length}</span></>, id: 'chat-group-tab-members', 'aria-controls': 'chat-group-tabpanel' },
        ]} />
      <div key={tab} id="chat-group-tabpanel" role="tabpanel" aria-labelledby={`chat-group-tab-${tab}`} className="flex animate-fade-in flex-col gap-6">
        {tab === 'members'
          ? <ChatGroupMembersTab group={shownGroup} owner={owner} manager={manager} busy={busy} actions={memberActions} />
          : <>
            {dissolved && <SettingsNotice>{t('bots.groupChat.lifecycle.dissolved')}</SettingsNotice>}
            {group.archived && !dissolved && <SettingsNotice>{t(key('archived'))}</SettingsNotice>}
            <About topic={shown.topic} description={shown.description} canEdit={manager} onEdit={() => go('edit')} />
            {!dissolved && me?.actorId && <SettingsSection title={t(key('me'))}>
              <SettingsCard>
                <SettingsRow media lead={<BotAvatar bot={me} size="sm" className="h-8 w-8" />} title={me.name} hint={t(key('profileHint'))} chevron onClick={() => go('profile')} />
                {mask && !group.archived && <SettingsRow media data-testid="group-mask-settings-entry"
                  lead={mask.settings.companionId
                    ? <GroupMaskAvatar self={mask.self} companion={mask.companions.find(companion => companion.id === mask.settings.companionId)} />
                    : <SettingsRowIcon><Reply size={16} aria-hidden /></SettingsRowIcon>}
                  title={t('bots.groupChat.mask.title')} hint={t(key('maskHint'))} value={t(`bots.groupChat.mask.status.${mask.status}`)} chevron
                  onClick={() => { if (scroller.current) homeScroll.current = scroller.current.scrollTop; openMask(); }} />}
                {computers && <SettingsRow wrap title={t(key('assistantComputer'))} trailing={
                  <Select size="compact" width="sm" label={t(key('assistantComputer'))} placeholder={t(key('chooseComputer'))} value={group.assistantDeviceId ?? ''}
                    truncateOptions
                    disabled={busy || !!group.archived || !computers.length}
                    triggerAdornment={computerTriggerAdornmentFor(group.assistantDeviceId)}
                    options={computerOptions}
                    onValueChange={deviceId => void mutate({ type: 'assistantDevice', deviceId })} />} />}
                {group.supportsNotificationSettings && group.notificationMode && <ChatGroupNotificationSettings key={group.id}
                  groupId={group.id} mode={group.notificationMode} inherited={group.notificationModeInherited} disabled={busy || !!group.archived} />}
              </SettingsCard>
            </SettingsSection>}
            {!dissolved && !group.archived && ownBots.length > 0 && <SettingsSection title={t(key('myTeammates'))} caption={t(key('myTeammatesCaption'))}>
              <SettingsCard>
                {ownBots.map(member => {
                  const localEntry = profileForMember(member)
                    ? botSettingsMap[settingsMapKey(null, member.botId)]
                    : (() => {
                        const remoteDeviceId = remoteDeviceIdForMember(member);
                        return remoteDeviceId ? botSettingsMap[settingsMapKey(remoteDeviceId, remoteBotIdForMember(member))] : undefined;
                      })();
                  const guestAccess = member.guestAccess ?? 'chat';
                  const statusValue = localEntry?.runtime.guestPaused && guestAccess !== 'none'
                    ? t(key('botControls.statusPaused'))
                    : guestAccess === 'tools' && localEntry?.settings.guestPermission === 'read-only-project'
                      ? t(key('botControls.statusReadOnly'))
                      : guestAccess === 'tools' && localEntry?.settings.guestPermission === 'auto'
                        ? t(key('botControls.statusAuto'))
                        : guestAccess === 'tools' && localEntry?.settings.guestPermission === 'same-as-owner'
                          ? t(key('botControls.statusSameAsOwner'))
                          : t(ACCESS_LABELS[guestAccess]);
                  const hasCustom = Boolean(
                    localEntry && (
                      localEntry.settings.projectMode !== 'follow'
                      || localEntry.settings.modelRoute !== null
                      || localEntry.settings.systemPrompt.trim().length > 0
                      || localEntry.settings.allowGuestMemory
                      || localEntry.settings.whoCanAsk === 'trusted'
                      || localEntry.settings.idleGuestLimitEnabled
                    ),
                  );
                  const displayValue = hasCustom && !(localEntry?.runtime.guestPaused && guestAccess !== 'none')
                    ? `${statusValue} · ${t(key('botControls.statusCustom'))}`
                    : statusValue;
                  return <SettingsRow key={member.actorId} lead={<BotAvatar bot={member} size="sm" className={member.status === 'paused' ? 'opacity-60' : undefined} />}
                    title={member.name} value={displayValue} chevron onClick={() => go(`${COMPANION_PAGE}${member.actorId}`)} />;
                })}
              </SettingsCard>
            </SettingsSection>}
            {manager && <SettingsCard>
              <SettingsRow media lead={<SettingsRowIcon><SlidersHorizontal size={16} aria-hidden /></SettingsRowIcon>} title={t(key('manage'))}
                hint={t(key('manageHintAdmin'))} chevron onClick={() => go('manage')} />
              {group.supportsJoinControl && <SettingsRow media data-testid="chat-group-join-requests-entry"
                lead={<SettingsRowIcon><UserCheck size={16} aria-hidden /></SettingsRowIcon>}
                title={t(key('joinRequestsTitle'))}
                hint={t(key('joinRequestsHint'))}
                value={(group.pendingJoinRequestCount ?? 0) > 0 ? String(group.pendingJoinRequestCount) : undefined}
                chevron onClick={() => go('joinRequests')} />}
            </SettingsCard>}
            {!dissolved && (canLeave || mustTransferToLeave || mustDissolveToLeave || owner) && (
              <SettingsSection caption={owner && group.supportsDissolve !== true ? t('bots.groupChat.lifecycle.unavailable') : undefined}>
                <SettingsCard>
                  {canLeave && <SettingsRow danger title={t('bots.groupChat.lifecycle.leave')} hint={t(key(ownBots.length ? 'leaveRowHint' : 'leaveRowHintAlone'))} disabled={busy}
                    onClick={() => void confirmed({ type: 'member', actorId: me!.actorId!, action: 'leave' }, t('bots.groupChat.lifecycle.leave'), t(key('leaveHint')), true, t('bots.groupChat.lifecycle.leave'))} />}
                  {mustTransferToLeave && <SettingsRow danger title={t('bots.groupChat.lifecycle.leave')} hint={t(key('transferLeaveRowHint'))} disabled={busy}
                    onClick={() => { setTransferTargetId(transferCandidates[0]?.actorId ?? ''); setTransferLeaveOpen(true); }} />}
                  {mustDissolveToLeave && <SettingsRow danger title={t('bots.groupChat.lifecycle.leaveAndDissolve')} hint={t(key('leaveAndDissolveHint'))} disabled={busy || group.supportsDissolve !== true}
                    onClick={() => void confirmed({ type: 'dissolve', expectedRevision: group.revision! }, t('bots.groupChat.lifecycle.leaveAndDissolve'), t('bots.groupChat.lifecycle.leaveAndDissolveNote'), true, t('bots.groupChat.lifecycle.leaveAndDissolve'))} />}
                  {owner && !mustDissolveToLeave && <SettingsRow danger title={t('bots.groupChat.lifecycle.dissolve')} hint={t(key('dissolveRowHint'))} disabled={busy || group.supportsDissolve !== true}
                    onClick={() => void confirmed({ type: 'dissolve', expectedRevision: group.revision! }, t('bots.groupChat.lifecycle.dissolve'), t('bots.groupChat.lifecycle.dissolveNote'), true, t('bots.groupChat.lifecycle.dissolve'))} />}
                </SettingsCard>
              </SettingsSection>
            )}
            {(dissolved || group.archived) && (
              <SettingsSection caption={group.supportsListRemoval !== true ? t('bots.groupChat.lifecycle.unavailable') : undefined}>
                <SettingsCard>
                  <SettingsRow title={t('bots.groupChat.lifecycle.hide')} hint={t(key('hideHint'))} disabled={busy || group.supportsListRemoval !== true}
                    onClick={() => void confirmed({ type: 'hide' }, t('bots.groupChat.lifecycle.hide'), t('bots.groupChat.lifecycle.hideNote'), true, t('bots.groupChat.lifecycle.hide'))} />
                </SettingsCard>
              </SettingsSection>
            )}
          </>}
      </div>
    </>;
  }

  return <div className="flex min-h-0 flex-1 flex-col">
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <div key={pageKey} className="flex animate-fade-in flex-col gap-6 px-5 pb-8 pt-5">
        {error && <SettingsNotice tone="error">{error}</SettingsNotice>}
        {body}
      </div>
    </div>
    {footer && <div className="flex shrink-0 justify-end gap-2 border-t border-[var(--border-default)] px-5 py-3">{footer}</div>}
    <ProfileEditDialog key={group.id} open={editingProfile} onOpenChange={profileOpenChange} avatarEditor={avatarEditor} />
    <ProfileEditDialog key={`${group.id}:picture`} open={editingPicture} onOpenChange={pictureOpenChange} avatarEditor={pictureEditor} />
    {transferLeaveOpen && mustTransferToLeave && (
      <TransferLeaveDialog
        candidates={transferCandidates}
        selectedId={transferTargetId || transferCandidates[0]?.actorId || ''}
        busy={busy}
        onSelect={setTransferTargetId}
        onClose={() => { if (!busy) setTransferLeaveOpen(false); }}
        onConfirm={actorId => {
          void mutate({ type: 'member', actorId: me!.actorId!, action: 'leave', transferToActorId: actorId }, true).then(ok => {
            if (ok && mounted.current) setTransferLeaveOpen(false);
          });
        }}
      />
    )}
  </div>;
}

function TransferLeaveDialog({ candidates, selectedId, busy, onSelect, onClose, onConfirm }: {
  candidates: readonly BotGroupMemberView[];
  selectedId: string;
  busy: boolean;
  onSelect: (actorId: string) => void;
  onClose: () => void;
  onConfirm: (actorId: string) => void;
}) {
  const { t } = useTranslation();
  const activeId = candidates.some(candidate => candidate.actorId === selectedId) ? selectedId : (candidates[0]?.actorId ?? '');
  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          data-testid="chat-group-transfer-leave-dialog"
          onPointerDownOutside={event => event.preventDefault()}
          onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(440px,calc(100vw-32px))] flex-col gap-4 p-5 outline-none"
        >
          <div className="flex flex-col gap-1.5">
            <Dialog.Title className="text-18 font-medium leading-[1.3] text-[var(--confirm-title)]">
              {t(key('transferLeaveTitle'))}
            </Dialog.Title>
            <Dialog.Description className="text-13 leading-[1.54] text-[var(--confirm-desc)]">
              {t(key('transferLeaveDescription'))}
            </Dialog.Description>
          </div>
          <div className="flex min-h-0 flex-col gap-2">
            <p className="text-12 font-medium text-[var(--text-secondary)]">{t(key('transferLeaveLabel'))}</p>
            <div role="radiogroup" aria-label={t(key('transferLeaveLabel'))} className="max-h-[260px] overflow-y-auto rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
              {candidates.map((member, index) => {
                const actorId = member.actorId!;
                const name = botGroupMemberDisplayName(member);
                const selected = actorId === activeId;
                const roleLabel = t(key(member.role ?? 'member'));
                return (
                  <button
                    key={actorId}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={busy}
                    data-testid={`chat-group-transfer-candidate-${actorId}`}
                    onClick={() => onSelect(actorId)}
                    className={cn(
                      'flex min-h-12 w-full items-center gap-3 px-3.5 py-2.5 text-left outline-none transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover-soft)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:opacity-60',
                      index > 0 && 'border-t border-[var(--border-default)]',
                      selected && 'bg-[var(--surface-chip-alt)]',
                    )}
                  >
                    <BotAvatar bot={member} size="sm" className="h-8 w-8 shrink-0" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-13 font-medium leading-[1.38] text-[var(--text-primary)]">{name}</span>
                      <span className="truncate text-12 leading-[1.33] text-[var(--text-secondary)]">{roleLabel}</span>
                    </span>
                    {selected && <Check size={16} aria-hidden className="shrink-0 text-[var(--text-primary)]" />}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" size="md" disabled={busy} onClick={onClose}>
              {t('bots.cancel')}
            </Button>
            <Button tone="danger-solid" size="md" loading={busy} disabled={busy || !activeId}
              data-testid="chat-group-transfer-leave-confirm"
              onClick={() => { if (activeId) onConfirm(activeId); }}>
              {t(key('transferLeaveConfirm'))}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Hero({ group, name, me, invite, onEditPicture }: { group: BotGroupSummary; name: string; me?: BotGroupMemberView; invite: boolean; onEditPicture?: () => void }) {
  const { t } = useTranslation();
  const role = me?.role === 'owner' ? t(key('youAreOwner')) : me?.role === 'admin' ? t(key('youAreAdmin')) : null;
  const picture = <BotGroupSidebarAvatar members={group.members} group={group} compact />;
  return <div className="flex items-center gap-3">
    {onEditPicture
      ? <button type="button" aria-label={t(key('changeGroupPicture'))} title={t(key('changeGroupPicture'))} onClick={onEditPicture}
        className="group/picture relative flex shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--surface)]">
        {picture}
        <span aria-hidden className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)] transition-colors group-hover/picture:text-[var(--text-primary)]"><Camera size={10} /></span>
      </button>
      : picture}
    <div className="min-w-0 flex-1">
      <p className="flex flex-wrap items-center gap-1.5 text-16 font-medium leading-[1.375] text-[var(--text-primary)] [overflow-wrap:anywhere]">
        <span>{name}</span>
        {group.external === true && <BotGroupExternalBadge />}
      </p>
      <p className="mt-0.5 text-13 leading-[1.38] tabular-nums text-[var(--text-secondary)]">
        {t('bots.groupChat.memberCount', { count: group.members.length })}{role && ` · ${role}`}
      </p>
    </div>
    {invite && <ChatGroupInviteMenu group={group} variant="pill" />}
  </div>;
}

function About({ topic, description, canEdit, onEdit }: { topic: string; description: string; canEdit: boolean; onEdit: () => void }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const text = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => {
    const element = text.current;
    if (!element || expanded) return;
    setOverflows(element.scrollHeight > element.clientHeight + 1);
  }, [description, expanded]);
  if (!topic && !description) {
    if (!canEdit) return null;
    return <SettingsSection title={t(key('about'))}>
      <SettingsCard className="flex items-center gap-3 px-4 py-3.5">
        <p className="min-w-0 flex-1 text-13 leading-[1.54] text-[var(--text-secondary)] [text-wrap:pretty]">{t(key('aboutEmpty'))}</p>
        <Button variant="secondary" size="sm" onClick={onEdit}>{t(key('add'))}</Button>
      </SettingsCard>
    </SettingsSection>;
  }
  return <SettingsSection title={t(key('about'))} action={canEdit
    ? <Button variant="secondary" tone="quiet" size="xs" compact className="-mr-2" onClick={onEdit}>{t(key('edit'))}</Button> : undefined}>
    <SettingsCard className="px-4 py-3.5">
      {topic && <p className="text-14 font-medium leading-[1.43] text-[var(--text-primary)] [overflow-wrap:anywhere]">{topic}</p>}
      {description && <p ref={text} className={cn('whitespace-pre-wrap text-13 leading-[1.54] text-[var(--text-secondary)] [overflow-wrap:anywhere]', topic && 'mt-1', !expanded && 'line-clamp-4')}>{description}</p>}
      {description && (overflows || expanded) && <button type="button" onClick={() => setExpanded(value => !value)}
        className="mt-1.5 rounded-lg text-13 font-medium leading-[1.38] text-[var(--text-primary)] outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
        {t(key(expanded ? 'showLess' : 'showMore'))}</button>}
    </SettingsCard>
  </SettingsSection>;
}

function RepositoryField({ repo, anyHost, busy, onSave }: { repo: string; anyHost: boolean; busy: boolean; onSave: (repo: string | null) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(repo);
  const focused = useRef(false);
  useEffect(() => { if (!focused.current) setDraft(repo); }, [repo]);
  const parsed = draft.trim() ? parseGroupRepository(draft) : null;
  const usable = parsed && (anyHost || parsed.kind === 'github') ? parsed : null;
  const value = usable ? groupRepositoryLabel(usable) : '';
  const invalid = !!draft.trim() && !usable;
  const save = () => {
    focused.current = false;
    if (invalid) return;
    if (value !== repo) onSave(value || null);
    setDraft(value);
  };
  return <Input size="md" className="w-[280px] max-w-full" mono value={draft} disabled={busy} error={invalid}
    placeholder={anyHost ? t(key('repositoryPlaceholder')) : 'owner/name'} aria-label={t(key(anyHost ? 'repository' : 'githubRepo'))} spellCheck={false} autoComplete="off"
    onFocus={() => { focused.current = true; }} onChange={setDraft} onBlur={save}
    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); (event.target as HTMLInputElement).blur(); } }} />;
}

function ProjectFolder({ dir, auto = false, busy, onChoose, onClear }: { dir: string | null; auto?: boolean; busy: boolean; onChoose: () => void; onClear: () => void }) {
  const { t } = useTranslation();
  const face = (label: string, muted: boolean) => <>
    <Folder size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
    <span className={cn('min-w-0 truncate', muted && 'text-[var(--text-secondary)]')}>{label}</span>
    <ChevronDown size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
  </>;
  const pill = 'max-w-[220px] gap-1.5 px-3 font-normal';
  if (!dir) return <Button variant="secondary" size="md" className={pill} disabled={busy} onClick={onChoose}>{face(t(key('ownFolder')), true)}</Button>;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="secondary" size="md" className={pill} disabled={busy} title={dir}>{face(botGroupPathBasename(dir), false)}</Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-64">
      <DropdownMenuLabel className="break-all font-normal">{dir}</DropdownMenuLabel>
      <DropdownMenuItem onSelect={onChoose}>{t(shared('projectDirChange'))}</DropdownMenuItem>
      {!auto && <DropdownMenuItem className="items-start" onSelect={onClear}>
        <span className="flex min-w-0 flex-col">
          <span>{t(shared('projectDirClear'))}</span>
          <span className="text-12 font-normal leading-[1.42] text-[var(--text-secondary)]">{t(key('projectDirClearHint'))}</span>
        </span>
      </DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>;
}

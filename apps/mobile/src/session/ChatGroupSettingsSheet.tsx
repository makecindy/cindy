import { useEffect, useRef, useMemo, useState, type ReactNode } from 'react';
import { createBotGroupMemberSearch } from '@cindy/maker-shared/botGroupMemberSearch';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import { AtSign, Camera, Check, Ellipsis, Plus, Reply, SlidersHorizontal, UserCheck, UserPlus } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import { resolveRemoteText } from '@cindy/device-link';
import {
  BOT_GROUP_NAME_MAX_CHARS, normalizeBotGroupSlowmodeSeconds,
  resolveBotGroupBotInvitePermission, resolveBotGroupMemberInvitePermission,
  type BotGroupInvitePermission, type BotGroupJoinScope, type BotGroupJoinVerification,
  type BotGroupMemberView, type BotGroupRemoteActionId, type BotGroupRemoteChatData,
  type ChatJoinRequestDecision, type ChatJoinRequestItem, type ChatJoinRequestPage,
} from '@cindy/maker-shared/botGroupChat';
import { buildMobileBotGroupSlowmodeChoices } from './botGroupSlowmode';
import { chatGroupHumanDisplayName, chatGroupMembership, isActiveBotGroupMember, sortBotGroupMembers } from '@cindy/maker-shared/botGroupPresentation';
import { BotGroupExternalBadge } from './BotGroupExternalBadge';
import { botGroupMentionDisplayName } from './botGroupMentions';
import { useAuth } from '@/auth/AuthContext';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { chatMemberAvatar } from '@/chat/chatServerClient';
import { useChatClient } from '@/chat/useChatServer';
import { readRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import type { RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { showConfirm } from '@/platform/chrome';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, lineHeight, radius, spacing, typeScale } from '@/theme/tokens';
import { BOT_GROUP_ROW_AVATAR_SIZE, BotGroupAvatar, BotGroupDuoAvatar, type BotGroupIdentity } from './BotGroupAvatars';
import type { BotGroupIdentityLookup } from './BotGroupPlan';
import { BotGroupMenu } from './BotGroupMenu';
import { botGroupActionErrorText } from './botGroupCopy';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { BOT_GROUP_TEAMMATES_COLLECTION_ID, botGroupMemberAvatar } from './botGroupRemote';
import { useAssistantComputerOptions } from './useAssistantComputerOptions';
import { CompanionSheet } from './CompanionSheet';
import { FileBrowserSegmentedControl } from './FileBrowserSegmentedControl';
import { GroupMaskAvatar } from './GroupMaskControls';
import { GroupNotificationSettings } from './GroupNotificationSettings';
import { pickGroupAvatar } from './groupAvatarPicker';
import { ActionInfoRow, SettingsGroup, SettingsSwitchRow } from './SettingsGroupRows';
import { useHostTeammates } from './useHostTeammates';
import { useCloudGroupCandidates, type GroupSettingsActionId, type useBotGroupSettingsManagement } from './useBotGroupSettingsManagement';
import type { GroupPersonalMask } from './useGroupPersonalMask';
import { useTeammateNavigation } from './useTeammateNavigation';
import { homeNavigationOwner } from './useHomeMode';
import { unpinMobileBotGroup } from './teammatePinStore';

type Access = 'none' | 'chat' | 'tools';
const ACCESS: readonly Access[] = ['none', 'chat', 'tools'];
const ACCESS_LABEL = { none: 'accessNone', chat: 'accessChat', tools: 'accessTools' } as const;
const ACCESS_TITLE = { none: 'accessNoneTitle', chat: 'accessChatTitle', tools: 'accessToolsTitle' } as const;
const ACCESS_HINT = { none: 'accessNoneHint', chat: 'accessChatHint', tools: 'accessToolsHint' } as const;
const OWNED_MEMBER_ACCESS_HINT = {
  none: 'accessNoneHint',
  chat: 'ownedMemberAccessChatHint',
  tools: 'ownedMemberAccessToolsHint',
} as const;
const MEMBER_ACCESS_HINT = {
  none: 'memberAccessNoneHint',
  chat: 'memberAccessChatHint',
  tools: 'memberAccessToolsHint',
} as const;
const AVATAR_LARGE = 72;

type Page = { kind: 'home' | 'manage' | 'edit' | 'profile' | 'inviteBots' | 'transferLeave' | 'joinRequests' } | { kind: 'companion'; actorId: string };
type Act = (actionId: BotGroupRemoteActionId, input?: Record<string, unknown>) => Promise<unknown>;
type Translate = (name: string, values?: Record<string, unknown>) => string;

export interface ChatGroupSettingsSheetProps {
  visible: boolean;
  group: BotGroupRemoteChatData;
  host: RemoteResourceHostTarget;
  identityFor: BotGroupIdentityLookup;
  online: boolean;
  act: Act;
  management?: ReturnType<typeof useBotGroupSettingsManagement>;
  mask?: GroupPersonalMask;
  onMask?(): void;
  onMentionHistory?(): void;
  onClose(): void;
  onClosed?(): void;
}

export function ChatGroupSettingsSheet({ visible, group, host, identityFor, online, act, management, mask, onMask, onMentionHistory, onClose, onClosed }: ChatGroupSettingsSheetProps) {
  const { t, i18n } = useTranslation();
  const k: Translate = (name, values) => t(`groupChat.groupSettings.${name}`, values);
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { user, accountGeneration } = useAuth();
  const chat = useChatClient();
  const navigation = useTeammateNavigation();
  const { computers, menuOptionsFor: computerMenuOptionsFor, formatTriggerLabel: formatComputerLabel } = useAssistantComputerOptions(group);
  const direct = !!management;
  const membership = chatGroupMembership(group);
  const me = membership.self;
  const dissolved = !!group.dissolvedAt;
  const archived = !!group.archived;
  const owner = membership.owner && !dissolved;
  const hostDecides = !direct && group.supportsSettingsManagement !== true;
  const manager = (membership.manager || hostDecides) && !dissolved;
  const canLeave = membership.canLeave && !dissolved;
  const transferCandidates = dissolved ? [] : membership.transferCandidates;
  const mustTransferToLeave = membership.mustTransferToLeave && !dissolved;
  const mustDissolveToLeave = membership.mustDissolveToLeave && !dissolved;
  const ownBots = group.members.filter(member => member.actorKind === 'bot' && member.isOwned === true && member.assistant !== true && !!member.actorId);
  const writable = manager && online && !archived && (!direct || management.editable);
  const selfWritable = direct && online && !archived && !dissolved && management.ready;

  const [page, setPage] = useState<Page>({ kind: 'home' });
  const [tab, setTab] = useState<'settings' | 'members'>('settings');
  const [transferTargetId, setTransferTargetId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [draft, setDraft] = useState({ name: '', topic: '', description: '', base: { name: '', topic: '', description: '' }, revision: group.revision, failed: false });
  const draftRef = useRef(draft);
  const updateDraft = (next: typeof draft) => {
    draftRef.current = next;
    setDraft(next);
  };
  const [nickname, setNickname] = useState('');
  const [opening, setOpening] = useState(0);
  useEffect(() => { if (visible) setOpening(count => count + 1); }, [visible]);
  const scope = `${accountGeneration}:${group.id}:${visible}:${opening}`;
  const live = useRef(scope); live.current = scope;
  useEffect(() => () => { live.current = ''; }, []);
  useEffect(() => { busyRef.current = false; setBusy(false); }, [scope]);
  useEffect(() => { if (!visible) { setPage({ kind: 'home' }); setTab('settings'); setError(''); setNotice(''); } }, [visible]);
  useEffect(() => { setError(''); }, [page]);
  const companion = page.kind === 'companion' ? ownBots.find(member => member.actorId === page.actorId) : undefined;
  useEffect(() => {
    if ((page.kind === 'companion' && !companion) || ((page.kind === 'manage' || page.kind === 'edit') && !manager)
      || (page.kind === 'joinRequests' && (!manager || !group.supportsJoinControl))
      || (page.kind === 'transferLeave' && !mustTransferToLeave)
      || ((page.kind === 'profile' || page.kind === 'inviteBots') && dissolved)) setPage({ kind: 'home' });
  }, [page.kind, companion, manager, group.supportsJoinControl, mustTransferToLeave, dissolved]);
  useEffect(() => {
    if (page.kind !== 'transferLeave') return;
    if (!transferCandidates.some(candidate => candidate.actorId === transferTargetId)) {
      setTransferTargetId(transferCandidates[0]?.actorId ?? '');
    }
  }, [page.kind, transferCandidates, transferTargetId]);

  async function run(write: () => Promise<unknown>, fallbackKey = 'groupChat.groupSettings.saveFailed') {
    if (busyRef.current) return false;
    const captured = live.current;
    busyRef.current = true; setBusy(true); setError(''); setNotice('');
    try { await write(); return live.current === captured; }
    catch (failure) { if (live.current === captured) setError(botGroupActionErrorText(t, failure, fallbackKey)); return false; }
    finally { if (live.current === captured) { busyRef.current = false; setBusy(false); } }
  }
  const throughComputer = (input: Record<string, unknown>) => group.supportsSettingsManagement ? { expectedRevision: group.revision, ...input } : input;
  const settings = (actionId: GroupSettingsActionId, input: Record<string, unknown> = {}) => run(() => management
    ? management.act(actionId, input) : act(actionId as BotGroupRemoteActionId, throughComputer(input)));
  async function confirmed(title: string, message: string, confirmLabel: string, write: () => Promise<unknown>) {
    const captured = live.current;
    if (!await showConfirm({ title, message, cancelLabel: t('devices.common.cancel'), confirmLabel, destructive: true }) || live.current !== captured) return;
    await run(write, 'groupChat.lifecycle.failed');
  }
  const lifecycle = (action: 'dissolve' | 'leave' | 'hide' | 'leaveAndDissolve') => {
    const serverAction = action === 'leaveAndDissolve' ? 'dissolve' : action;
    const labelKey = action === 'hide' ? 'groupChat.lifecycle.hideOnAllDevices' : `groupChat.lifecycle.${action}`;
    void confirmed(
      t(labelKey),
      t(`groupChat.lifecycle.${action}Note`),
      t(labelKey),
      async () => {
        await act(serverAction, serverAction === 'dissolve' ? { expectedRevision: group.revision } : undefined);
        void unpinMobileBotGroup(homeNavigationOwner(user), group.id);
      },
    );
  };
  const openTransferLeave = () => {
    setTransferTargetId(transferCandidates[0]?.actorId ?? '');
    setPage({ kind: 'transferLeave' });
  };
  const removing = useRef<string | null>(null);
  async function removeMember(member: BotGroupMemberView) {
    const captured = live.current;
    if (removing.current === captured || busyRef.current) return;
    removing.current = captured;
    try {
      const mine = member.actorKind === 'bot' && member.isOwned === true && member.assistant !== true;
      const active = group.round?.speakers.some(speaker => speaker.botId === member.botId);
      const message = mine ? k('removeOwnHint', { name: member.name, group: group.name })
        + (active ? `\n\n${k('removeOwnActiveHint')}` : '') : k('removeHint');
      if (!await showConfirm({ title: k('removeTitle', { name: member.name }), message, cancelLabel: t('devices.common.cancel'),
        confirmLabel: mine ? k(active ? 'stopAndRemove' : 'removeOwn') : t('groupChat.settings.remove'), destructive: true }) || live.current !== captured) return;
      if (await run(() => management ? management.act('remove-member', { actorId: member.actorId })
        : act('remove-member', throughComputer({ actorId: member.actorId })), 'groupChat.lifecycle.failed') && mine) home();
    } finally { if (removing.current === captured) removing.current = null; }
  }
  const home = () => setPage({ kind: 'home' });
  const openEdit = () => {
    const base = { name: group.name, topic: group.topic ?? '', description: group.description ?? '' };
    updateDraft({ ...base, base, revision: group.revision, failed: false });
    setPage({ kind: 'edit' });
  };

  const identityOf = (member: BotGroupMemberView) => identityFor(member.botId, member.name);
  const heroAvatar = <BotGroupDuoAvatar deviceId={host.deviceId} members={group.members.map(identityOf)} online={online}
    picture={{ name: group.name, url: group.avatarUrl ?? null }} />;
  const canChangePicture = writable && direct && group.conversationKind !== 'direct' && group.supportsGroupAvatar === true;
  const changePicture = (reset: boolean) => void run(async () => {
    if (reset) { await management!.act('group-avatar', { avatar: null }); return; }
    const picked = await pickGroupAvatar();
    if (!picked) return;
    try { await management!.act('group-avatar', { avatar: await chat.uploadAvatar(picked) }); }
    finally { picked.release(); }
  }, 'groupChat.groupSettings.groupPictureFailed');
  const avatar = (identity: BotGroupIdentity, size = BOT_GROUP_ROW_AVATAR_SIZE) =>
    <BotGroupAvatar deviceId={host.deviceId} identity={identity} size={size} online={online} />;

  async function inviteFriends() {
    if (!management) return;
    let invite: { link: string; expiresAt: string | null; reusable?: boolean; publicAddress?: boolean } | null = null;
    if (!await run(async () => { invite = await management.invite(); }) || !invite) return;
    const { link, expiresAt, reusable, publicAddress } = invite as { link: string; expiresAt: string | null; reusable?: boolean; publicAddress?: boolean };
    const validity = reusable ? k('reusableLink') : k('singleUseUntil', { date: expiresAt ? new Date(expiresAt).toLocaleString(i18n.language) : '' });
    const note = publicAddress ? k('publicAddressHint') : `${k('inviteLinkNote')} ${validity}`;
    const captured = live.current;
    if (!await showConfirm({ title: k('inviteTitle'), message: `${note}\n\n${link}`,
      cancelLabel: k('close'), confirmLabel: k('copy') }) || live.current !== captured) return;
    try {
      const Clipboard = await import('expo-clipboard');
      await Clipboard.setStringAsync(link);
      if (live.current === captured) setNotice(k('copied'));
    }
    catch { if (live.current === captured) setError(k('copyFailed')); }
  }

  let title = t('groupChat.settings.title');
  let content: ReactNode;
  let trailing: { label: string; onPress(): void; disabled?: boolean; busy?: boolean; testID?: string; tone?: 'primary' | 'danger-solid' } | undefined;
  let dirty = false;
  if (page.kind === 'joinRequests') {
    title = k('joinRequestsTitle');
    content = <JoinRequestsPage
      groupId={group.id}
      k={k}
      disabled={!writable || busy}
      load={async () => {
        const res = management
          ? await management.act('list-join-requests', { limit: 50 })
          : await act('list-join-requests', throughComputer({ limit: 50 }));
        const pageData = (res as { result?: ChatJoinRequestPage } | null)?.result;
        return pageData?.requests ?? [];
      }}
      decide={async (requestId, decision) => {
        await (management
          ? management.act('decide-join-request', { requestId, decision })
          : act('decide-join-request', throughComputer({ requestId, decision })));
      }}
    />;
  } else if (page.kind === 'manage') {
    title = k('manage');
    content = <ManagePage k={k} group={group} owner={owner} writable={writable} online={online} busy={busy} direct={direct}
      settings={settings} rename={direct ? undefined : openEdit}
      openJoinRequests={() => setPage({ kind: 'joinRequests' })}
      archive={archive => void confirmed(k(archive ? 'archive' : 'unarchive'), k(archive ? 'archiveHint' : 'unarchiveHint'), k(archive ? 'archive' : 'unarchive'),
        async () => {
          await (management ? management.act('archive', { archived: archive }) : act('delete', throughComputer({})));
          if (archive) void unpinMobileBotGroup(homeNavigationOwner(user), group.id);
        })} />;
  } else if (page.kind === 'transferLeave') {
    title = k('transferLeaveTitle');
    const selectedTarget = transferCandidates.find(candidate => candidate.actorId === transferTargetId)?.actorId ?? transferCandidates[0]?.actorId ?? '';
    content = <TransferLeavePage k={k} candidates={transferCandidates} selectedId={selectedTarget} busy={busy}
      identityOf={identityOf} avatar={avatar} onSelect={setTransferTargetId} />;
    trailing = {
      label: k('transferLeaveConfirm'),
      tone: 'danger-solid',
      busy,
      disabled: !online || !selectedTarget,
      testID: 'botGroup.settings.transferLeaveConfirm',
      onPress: () => {
        if (!selectedTarget) return;
        void run(async () => {
          await act('leave', { transferToActorId: selectedTarget });
          void unpinMobileBotGroup(homeNavigationOwner(user), group.id);
        }, 'groupChat.lifecycle.failed');
      },
    };
  } else if (page.kind === 'edit') {
    title = k('editTitle');
    const changesFor = (value: typeof draft) => {
      const name = value.name.trim();
      return { ...(name !== value.base.name ? { name } : {}),
        ...(direct && value.topic !== value.base.topic ? { topic: value.topic } : {}),
        ...(direct && value.description !== value.base.description ? { description: value.description } : {}) };
    };
    dirty = Object.keys(changesFor(draft)).length > 0;
    content = <EditPage k={k} draft={draft} full={direct} editable={writable && !busy}
      onChange={change => updateDraft({ ...draftRef.current, ...change })} />;
    trailing = { label: k('save'), busy, disabled: !writable || !draft.name.trim(), testID: 'botGroup.settings.editSave',
      onPress: () => {
        const latest = draftRef.current;
        if (live.current !== scope || !writable || busyRef.current || !latest.name.trim()) return;
        const changes = changesFor(latest);
        if (!Object.keys(changes).length) { home(); return; }
        void settings('update', { ...changes, expectedRevision: latest.failed ? group.revision : latest.revision })
          .then(ok => {
            if (live.current !== scope || draftRef.current !== latest) return;
            if (ok) home();
            else updateDraft({ ...latest, failed: true });
          });
      } };
  } else if (page.kind === 'profile' && me?.actorId) {
    title = k('myProfile');
    dirty = nickname.trim() !== (me.nickname ?? '');
    content = <ProfilePage k={k} me={me} identity={identityOf(me)} avatar={avatar} nickname={nickname} onNickname={setNickname}
      editable={selfWritable && !busy} canChangeAvatar={selfWritable && group.supportsMemberAvatar === true}
      changeAvatar={reset => void run(async () => {
        if (reset) { await management!.act('avatar', { actorId: me.actorId, avatar: null }); return; }
        const picked = await pickGroupAvatar();
        if (!picked) return;
        try { await management!.act('avatar', { actorId: me.actorId, avatar: await chat.uploadAvatar(picked) }); }
        finally { picked.release(); }
      }, 'groupChat.groupSettings.avatarFailed')} />;
    trailing = { label: k('save'), busy, disabled: !selfWritable, testID: 'botGroup.settings.profileSave',
      onPress: () => void settings('nickname', { actorId: me.actorId, nickname }).then(ok => { if (ok) home(); }) };
  } else if (page.kind === 'companion' && companion) {
    title = k('companionTitle', { name: companion.name });
    const hosted = companion.homeDeviceId ? readRemoteCollectionCache(`${user?.id ?? ''}:${accountGeneration}`, BOT_GROUP_TEAMMATES_COLLECTION_ID)
      .find(row => row.host.deviceId === companion.homeDeviceId && row.item.ref.id === companion.botId) : undefined;
    content = <CompanionPage k={k} member={companion} identity={identityOf(companion)} avatar={avatar} editable={selfWritable && !busy}
      choose={access => void (async () => {
        const captured = live.current;
        if (access === 'tools' && (!await showConfirm({ title: k('authorizeTitle', { name: companion.name }), message: k('toolsHint'),
          cancelLabel: t('devices.common.cancel'), confirmLabel: k('confirm'), destructive: true }) || live.current !== captured)) return;
        await settings('bot-access', { actorId: companion.actorId, access, expectedRevision: companion.accessRevision });
      })()}
      remove={(direct ? selfWritable : online && !archived && !dissolved && group.supportsOwnBotRemoval === true) ? () => void removeMember(companion) : undefined} busy={busy}
      openCapabilities={hosted ? () => { onClose(); void navigation.openTeammate(hosted, { settings: 'capabilities' }); } : undefined} />;
  } else if (page.kind === 'inviteBots') {
    title = k('inviteBotsItem');
    content = <InviteBotsPage k={k} group={group} host={host} direct={direct} visible={visible} online={online} busy={busy} avatar={avatar}
      add={(id, name) => void settings('add-member', direct ? { actorId: id } : { botId: id }).then(ok => {
        if (ok) { home(); setNotice(k('inviteBotsAdded', { name })); }
      })} />;
  } else {
    const count = group.members.length;
    const roleLabel = me?.role === 'owner' ? k('youAreOwner') : me?.role === 'admin' ? k('youAreAdmin') : '';
    const maskRow = !!onMask && !!mask?.state && !archived && !dissolved;
    const maskCompanion = mask?.state?.companions.find(item => item.id === mask.state?.settings.companionId);
    const canInviteBots = (direct ? selfWritable : writable) && group.canInviteBots !== false;
    const showBotsInviteItem = direct ? selfWritable : writable;
    const selfExternal = me?.external === true;
    content = <>
      {management && (management.loading || management.reason === 'unavailable') ? <View style={styles.status} testID="botGroup.settings.management">
        {management.loading ? <ActivityIndicator size="small" color={colors.textSecondary} testID="botGroup.settings.connecting" /> : null}
        <Text style={[styles.statusText, styles.flex]} testID="botGroup.settings.managementStatus">
          {t(`groupChat.settings.cloudStatus.${management.loading ? 'loading' : 'unavailable'}`)}</Text>
        {!management.loading ? <Pressable accessibilityRole="button" onPress={() => void management.refresh()} style={styles.retry} testID="botGroup.settings.retry">
          <Text style={styles.retryText}>{t('groupChat.settings.retry')}</Text></Pressable> : null}
      </View> : null}
      <View style={styles.hero} testID="botGroup.settings.hero">
        {canChangePicture ? <BotGroupMenu title={k('changeGroupPicture')} accessibilityLabel={k('changeGroupPicture')} disabled={busy} testID="botGroup.settings.groupPicture"
          sections={[{ id: 'picture', options: [{ id: 'pick', title: k('changeGroupPicture') }, ...(group.avatarUrl ? [{ id: 'reset', title: k('resetGroupPicture') }] : [])] }]}
          onSelect={id => changePicture(id === 'reset')}>
          {open => <Pressable accessibilityRole="button" accessibilityLabel={k('changeGroupPicture')} onPress={open} disabled={busy} hitSlop={8}
            testID="botGroup.settings.groupPictureButton" style={({ pressed }) => pressed && mobileInteractionStyles.pressed}>
            {heroAvatar}
            <View style={styles.pictureBadge}><Camera size={iconSize.xs} color={colors.textSecondary} /></View>
          </Pressable>}
        </BotGroupMenu> : heroAvatar}
        <View style={styles.flex}>
          <Text accessibilityRole="header" style={styles.heroName}>{group.name}</Text>
          <Text style={styles.heroMeta}>{[t('groupChat.memberCount', { count }), roleLabel].filter(Boolean).join(' · ')}</Text>
        </View>
        {!dissolved && !archived && me?.actorId && (direct || showBotsInviteItem) ? <BotGroupMenu title={k('inviteEntry')} accessibilityLabel={k('inviteEntry')}
          disabled={!online || busy} testID="botGroup.settings.invite"
          sections={[{ id: 'invite', options: [
            ...(direct ? [{ id: 'friends', title: k('inviteFriendsItem'), subtitle: k(group.canInvite ? 'inviteFriendsItemHint' : 'inviteFriendsLocked'), disabled: !group.canInvite }] : []),
            ...(showBotsInviteItem ? [{ id: 'bots', title: k('inviteBotsItem'), subtitle: k(canInviteBots ? 'inviteBotsItemHint' : selfExternal ? 'inviteBotsLockedExternal' : 'inviteBotsLocked'), disabled: !canInviteBots }] : []),
          ] }]}
          onSelect={id => { if (id === 'friends') void inviteFriends(); else if (canInviteBots) setPage({ kind: 'inviteBots' }); }}>
          {open => <Pressable accessibilityRole="button" accessibilityLabel={k('inviteEntry')} onPress={open} disabled={!online || busy}
            style={({ pressed }) => [styles.invite, pressed && mobileInteractionStyles.pressed, (!online || busy) && styles.inactive]} testID="botGroup.settings.inviteButton">
            <UserPlus size={iconSize.md} color={colors.textPrimary} />
            <Text style={styles.inviteLabel}>{k('inviteEntry')}</Text>
          </Pressable>}
        </BotGroupMenu> : null}
      </View>
      <FileBrowserSegmentedControl accessibilityLabel={t('groupChat.settings.title')} value={tab} onChange={next => setTab(next as typeof tab)} testID="botGroup.settings.tabs"
        options={[{ value: 'settings', label: k('tabSettings'), testID: 'botGroup.settings.tab.settings' },
          { value: 'members', label: `${t('groupChat.settings.members')} ${count}`, testID: 'botGroup.settings.tab.members' }]} />
      {tab === 'members'
        ? <MembersTab k={k} group={group} owner={owner} manager={writable} direct={direct} busy={busy} ownRemoval={direct ? selfWritable : online && !archived && !dissolved && group.supportsOwnBotRemoval === true} identityOf={identityOf} avatar={avatar}
          access={actorId => setPage({ kind: 'companion', actorId })}
          role={member => void settings('set-member-role', { actorId: member.actorId, role: member.role === 'admin' ? 'member' : 'admin' })}
          transfer={member => void confirmed(k('transferTitle', { name: member.name }), k('transferHint'), k('transfer'),
            () => management!.act('transfer', { actorId: member.actorId }))}
          remove={member => void removeMember(member)} />
        : <>
          {dissolved ? <Notice>{t('groupChat.lifecycle.dissolved')}</Notice> : null}
          {archived && !dissolved ? <Notice>{k('archived')}</Notice> : null}
          <About k={k} group={group} canEdit={writable} canFill={direct} onEdit={openEdit} />
          {!dissolved && me?.actorId && (direct || maskRow || onMentionHistory || group.assistantComputers) ? <SettingsGroup title={k('me')} footer={maskRow ? k('maskHint') : null} testID="botGroup.settings.me">
            {direct ? <ActionInfoRow key="profile" lead={avatar(identityOf(me))} label={k('myProfile')} value={me.name} accessibilityLabel={k('myProfile')}
              onPress={() => { setNickname(me.nickname ?? ''); setPage({ kind: 'profile' }); }} testID="botGroup.settings.profile" /> : null}
            {computers ? <BotGroupMenu testID="botGroup.settings.assistantComputer" title={k('assistantComputer')} accessibilityLabel={k('assistantComputer')}
              disabled={!online || archived || busy || (direct && !management?.ready) || !computers.length}
              sections={[{ id: 'computer', options: computerMenuOptionsFor(group.assistantDeviceId) }]}
              onSelect={deviceId => { if (deviceId !== group.assistantDeviceId) void settings('assistantDevice', { deviceId }); }}>
              {open => {
                const selectedComputer = computers.find(device => device.id === group.assistantDeviceId);
                return <ActionInfoRow label={k('assistantComputer')} accessibilityLabel={k('assistantComputer')}
                  value={selectedComputer ? formatComputerLabel(selectedComputer) : k('chooseComputer')} onPress={open} />;
              }}
            </BotGroupMenu> : null}
            {onMentionHistory ? <ActionInfoRow testID="botGroup.settings.mentions" lead={<RowIcon><AtSign size={iconSize.md} color={colors.textSecondary} /></RowIcon>}
              label={t('groupChat.mask.catchup.title')} accessibilityLabel={t('groupChat.mask.catchup.title')} onPress={onMentionHistory} /> : null}
            {maskRow ? <ActionInfoRow key="mask" testID="botGroup.settings.mask"
              lead={maskCompanion ? <GroupMaskAvatar self={mask!.state!.self} companion={maskCompanion} deviceId={host.deviceId} />
                : <RowIcon><Reply size={iconSize.md} color={colors.textSecondary} /></RowIcon>}
              label={t('groupChat.mask.title')} value={t(`groupChat.mask.status.${mask!.state!.status}`)} accessibilityLabel={t('groupChat.mask.title')} onPress={onMask} /> : null}
          </SettingsGroup> : null}
          {!dissolved && me?.actorId && group.supportsNotificationSettings && group.notificationMode ? <GroupNotificationSettings key={scope}
            title={direct || maskRow || onMentionHistory || group.assistantComputers ? undefined : k('me')} mode={group.notificationMode} inherited={group.notificationModeInherited}
            disabled={!visible || !online || archived || busy || (direct && !management.ready)}
            save={mode => management ? management.act('notifications', { mode }) : act('notifications', { mode })} /> : null}
          {(direct || group.supportsOwnBotRemoval === true) && !dissolved && !archived && ownBots.length ? <SettingsGroup title={k('myTeammates')} footer={k('myTeammatesCaption')} testID="botGroup.settings.myTeammates">
            {ownBots.map(member => <ActionInfoRow key={member.actorId} lead={avatar(identityOf(member))} label={member.name}
              value={k(member.status === 'paused' ? 'paused' : ACCESS_LABEL[member.guestAccess ?? 'chat'])} accessibilityLabel={member.name}
              onPress={() => setPage({ kind: 'companion', actorId: member.actorId! })} testID={`botGroup.settings.teammate.${member.botId}`} />)}
          </SettingsGroup> : null}
          {manager ? <SettingsGroup footer={k('manageHintAdmin')} testID="botGroup.settings.manageGroup">
            <ActionInfoRow lead={<RowIcon><SlidersHorizontal size={iconSize.md} color={colors.textSecondary} /></RowIcon>} label={k('manage')}
              accessibilityLabel={k('manage')} onPress={() => setPage({ kind: 'manage' })} testID="botGroup.settings.manage" />
            {group.supportsJoinControl ? <ActionInfoRow
              lead={<RowIcon><UserCheck size={iconSize.md} color={colors.textSecondary} /></RowIcon>}
              label={k('joinRequestsTitle')}
              value={(group.pendingJoinRequestCount ?? 0) > 0 ? String(group.pendingJoinRequestCount) : undefined}
              accessibilityLabel={k('joinRequestsTitle')}
              onPress={() => setPage({ kind: 'joinRequests' })}
              testID="botGroup.settings.joinRequests"
            /> : null}
          </SettingsGroup> : null}
          {!dissolved && (canLeave || mustTransferToLeave || mustDissolveToLeave || owner) ? <SettingsGroup
            footer={mustDissolveToLeave ? k('leaveAndDissolveHint') : mustTransferToLeave ? k('transferLeaveRowHint') : k(ownBots.length ? 'leaveRowHint' : 'leaveRowHintAlone')}
            testID="botGroup.settings.leaveGroup">
            {canLeave && group.supportsGroupLeave ? <ActionInfoRow chevron={false} destructive label={t('groupChat.lifecycle.leave')} accessibilityLabel={t('groupChat.lifecycle.leave')}
              disabled={!online || busy} onPress={() => lifecycle('leave')} testID="botGroup.settings.leave" /> : null}
            {mustTransferToLeave && group.supportsGroupLeave ? <ActionInfoRow destructive label={t('groupChat.lifecycle.leave')} accessibilityLabel={t('groupChat.lifecycle.leave')}
              disabled={!online || busy} onPress={openTransferLeave} testID="botGroup.settings.leave" /> : null}
            {mustDissolveToLeave ? <ActionInfoRow chevron={false} destructive label={t('groupChat.lifecycle.leaveAndDissolve')} accessibilityLabel={t('groupChat.lifecycle.leaveAndDissolve')}
              disabled={!online || busy || !group.supportsDissolve} onPress={() => lifecycle('leaveAndDissolve')} testID="botGroup.settings.leaveAndDissolve" /> : null}
            {owner && !mustDissolveToLeave ? <ActionInfoRow chevron={false} destructive label={t('groupChat.lifecycle.dissolve')} accessibilityLabel={t('groupChat.lifecycle.dissolve')}
              disabled={!online || busy || !group.supportsDissolve} onPress={() => lifecycle('dissolve')} testID="botGroup.settings.dissolve" /> : null}
          </SettingsGroup> : null}
          {group.supportsListRemoval && (dissolved || archived) ? <SettingsGroup footer={k('hideHint')} testID="botGroup.settings.hideGroup">
            <ActionInfoRow chevron={false} label={t('groupChat.lifecycle.hideOnAllDevices')} accessibilityLabel={t('groupChat.lifecycle.hideOnAllDevices')}
              disabled={!online || busy} onPress={() => lifecycle('hide')} testID="botGroup.settings.hide" />
          </SettingsGroup> : null}
          {group.supportsListRemoval && !dissolved && !archived ? <Pressable accessibilityRole="button" accessibilityLabel={t('groupChat.lifecycle.hideOnAllDevices')}
            disabled={!online || busy} onPress={() => lifecycle('hide')} testID="botGroup.settings.hide"
            style={({ pressed }) => [styles.quietAction, pressed && mobileInteractionStyles.pressed, (!online || busy) && styles.inactive]}>
            <Text style={styles.quietActionText}>{t('groupChat.lifecycle.hideOnAllDevices')}</Text>
          </Pressable> : null}
          {!group.supportsListRemoval || ((canLeave || mustTransferToLeave) && !group.supportsGroupLeave) || (owner && !group.supportsDissolve)
            ? <Text style={styles.note}>{t('groupChat.lifecycle.unavailable')}</Text> : null}
        </>}
    </>;
  }

  const footer = trailing ? <View style={styles.footer}>
    <MainWindowActionButton action={{ label: t('devices.common.cancel'), disabled: busy, onPress: home, testID: 'botGroup.settings.cancel' }} />
    <MainWindowActionButton action={{ ...trailing, tone: trailing.tone ?? 'primary' }} />
  </View> : undefined;
  return <CompanionSheet visible={visible} title={title} onClose={() => { if (!dirty) onClose(); }} onClosed={onClosed} testID="botGroup.settings"
    preventDismiss={busy || dirty} onBack={page.kind !== 'home' ? home : undefined} footer={footer}>
    <View style={styles.content}>
      {error ? <Text accessibilityRole="alert" style={styles.error} testID="botGroup.settings.error">{error}</Text> : null}
      {notice ? <Text accessibilityLiveRegion="polite" style={styles.note} testID="botGroup.settings.notice">{notice}</Text> : null}
      {content}
    </View>
  </CompanionSheet>;
}

function About({ k, group, canEdit, canFill, onEdit }: { k: Translate; group: BotGroupRemoteChatData; canEdit: boolean; canFill: boolean; onEdit(): void }) {
  const styles = useThemedStyles(makeStyles);
  const topic = group.topic?.trim() ?? '';
  const description = group.description?.trim() ?? '';
  if (!topic && !description && !(canEdit && canFill)) return null;
  const action = canEdit ? <Pressable accessibilityRole="button" accessibilityLabel={k('edit')} onPress={onEdit}
    hitSlop={12} testID="botGroup.settings.editAbout"><Text style={styles.groupAction}>{k('edit')}</Text></Pressable> : undefined;
  return <View style={styles.section} testID="botGroup.settings.about">
    <View style={styles.sectionHead}><Text accessibilityRole="header" style={styles.sectionTitle}>{k(canFill ? 'info' : 'about')}</Text>{action}</View>
    <View style={styles.card}>
      {topic || description ? <>
        {topic ? <Text selectable style={styles.aboutTopic}>{topic}</Text> : null}
        {description ? <Text selectable style={styles.aboutText}>{description}</Text> : null}
      </> : <Text style={styles.aboutText}>{k('infoEmpty')}</Text>}
    </View>
  </View>;
}

function MembersTab({ k, group, owner, manager, direct, busy, ownRemoval, identityOf, avatar, access, role, transfer, remove }: {
  k: Translate; group: BotGroupRemoteChatData; owner: boolean; manager: boolean; direct: boolean; busy: boolean; ownRemoval: boolean;
  identityOf(member: BotGroupMemberView): BotGroupIdentity; avatar(identity: BotGroupIdentity): ReactNode;
  access(actorId: string): void; role(member: BotGroupMemberView): void; transfer(member: BotGroupMemberView): void; remove(member: BotGroupMemberView): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [query, setQuery] = useState('');
  const orderedMembers = useMemo(() => sortBotGroupMembers(group.members), [group.members]);
  const searchMembers = useMemo(() => createBotGroupMemberSearch(orderedMembers, botGroupMentionDisplayName), [orderedMembers]);
  const shown = useMemo(() => searchMembers(query), [searchMembers, query]);
  return <>
    <TextInput value={query} onChangeText={setQuery} accessibilityLabel={k('searchMembers')} placeholder={k('searchMembers')}
      placeholderTextColor={colors.textPlaceholder} autoCorrect={false} returnKeyType="search" style={styles.search} testID="botGroup.settings.memberSearch" />
    {shown.length ? <View style={styles.card} testID="botGroup.settings.members">
      {shown.map((member, index) => {
        const displayName = botGroupMentionDisplayName(member);
        const bot = member.actorKind === 'bot';
        const mine = bot && member.isOwned === true && member.assistant !== true && !!member.actorId;
        const manageable = manager && member.assistant !== true && !member.isSelf && !!member.actorId && (owner || member.role !== 'owner');
        const transferable = direct && owner && manager && !!member.actorId && member.actorKind === 'human' && member.role !== 'owner';
        const options = [
          ...(mine && (direct || group.supportsOwnBotRemoval === true) ? [{ id: 'access', title: k('accessMenu') }] : []),
          ...(manageable && direct ? [{ id: 'role', title: t(member.role === 'admin' ? 'groupChat.settings.removeAdmin' : 'groupChat.settings.makeAdmin') }] : []),
          ...(transferable ? [{ id: 'transfer', title: k('transfer') }] : []),
          ...((manageable && (direct || group.supportsMemberRemoval) || mine && ownRemoval) ? [{ id: 'remove', title: t('groupChat.settings.remove'), destructive: true }] : []),
        ];
        const paused = !isActiveBotGroupMember(member);
        const owned = bot && member.isOwned === true && member.assistant !== true;
        const guestAccess = member.guestAccess ?? 'chat';
        const orgInfo = !bot ? (member.departmentPath || member.department || (member.nickname && member.orgName ? member.orgName : null)) : null;
        const botOwner = bot && member.assistant !== true ? member.ownerName?.trim() : '';
        const meta = bot && member.assistant === true ? k(paused ? 'paused' : 'assistantHint') : bot
          ? `${botOwner ? k('companionOf', { name: botOwner }) : k('teammateTag')} · ${k(paused ? 'paused' : ACCESS_LABEL[member.guestAccess ?? 'chat'])}`
          : [t(`groupChat.settings.roles.${member.role ?? 'member'}`), orgInfo].filter(Boolean).join(' · ');
        const accessHint = bot && member.assistant !== true && !paused
          ? (owned ? k(OWNED_MEMBER_ACCESS_HINT[guestAccess], { name: member.name }) : k(MEMBER_ACCESS_HINT[guestAccess]))
          : null;
        const rowLabel = [displayName, member.external ? t('groupChat.externalBadge') : '', meta].filter(Boolean).join(', ');
        const row = (menu: boolean, open?: () => void) => <Pressable accessibilityRole={menu ? 'button' : undefined} accessibilityLabel={rowLabel}
          accessibilityHint={accessHint ?? undefined}
          disabled={!menu || busy} onPress={open} style={({ pressed }) => [styles.memberRow, pressed && menu && mobileInteractionStyles.pressed]}
          testID={`botGroup.settings.member.${member.botId}`}>
          <View style={paused ? styles.inactive : undefined}>{avatar(identityOf(member))}</View>
          <View style={styles.flex}>
            <View style={styles.nameLine}>
              <Text numberOfLines={1} style={styles.rowTitle}>{displayName}</Text>
              {member.external === true ? <BotGroupExternalBadge /> : null}
              {member.isSelf ? <Text style={styles.tag}>{k('you')}</Text> : null}
            </View>
            <Text numberOfLines={1} style={styles.rowMeta}>{meta}</Text>
            {accessHint ? <Text style={styles.rowHint}>{accessHint}</Text> : null}
          </View>
          {menu ? <Ellipsis size={iconSize.lg} color={colors.textTertiary} /> : null}
          {index < shown.length - 1 ? <View style={styles.memberDivider} /> : null}
        </Pressable>;
        if (!options.length || group.dissolvedAt) return <View key={member.botId}>{row(false)}</View>;
        return <BotGroupMenu key={member.botId} title={displayName} disabled={busy} accessibilityLabel={[displayName, member.external ? t('groupChat.externalBadge') : ''].filter(Boolean).join(', ')}
          testID={`botGroup.settings.memberMenu.${member.botId}`} sections={[{ id: 'member', options }]}
          onSelect={id => { if (id === 'access') access(member.actorId!); else if (id === 'role') role(member); else if (id === 'transfer') transfer(member); else remove(member); }}>
          {open => row(true, open)}
        </BotGroupMenu>;
      })}
    </View> : <Text style={styles.empty}>{k('membersNoMatch', { query: query.trim() })}</Text>}
  </>;
}

function ManagePage({ k, group, owner, writable, online, busy, direct, settings, archive, rename, openJoinRequests }: {
  k: Translate; group: BotGroupRemoteChatData; owner: boolean; writable: boolean; online: boolean; busy: boolean; direct: boolean;
  settings(actionId: GroupSettingsActionId, input: Record<string, unknown>): Promise<boolean>;
  archive(archive: boolean): void;
  rename?(): void;
  openJoinRequests(): void;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const choice = <T extends string>(label: string, value: T, options: Array<{ id: T; title: string }>, field: string, testID: string) =>
    <BotGroupMenu title={label} accessibilityLabel={label} disabled={!writable || busy} testID={testID}
      sections={[{ id: field, options: options.map(option => ({ ...option, selected: option.id === value })) }]}
      onSelect={id => { if (id !== value) void settings('update', { [field]: id }); }}>
      {open => <ActionInfoRow label={label} value={options.find(option => option.id === value)?.title ?? ''} accessibilityLabel={label}
        disabled={!writable || busy} onPress={open} testID={`${testID}.row`} />}
    </BotGroupMenu>;
  const slowmodeChoice = (label: string, currentSeconds: number | undefined, field: 'slowmodeSeconds' | 'topicPostSlowmodeSeconds', testID: string) => {
    const normalized = normalizeBotGroupSlowmodeSeconds(currentSeconds);
    const value = String(normalized);
    const options = buildMobileBotGroupSlowmodeChoices(normalized, t);
    return <BotGroupMenu title={label} accessibilityLabel={label} disabled={!writable || busy} testID={testID}
      sections={[{ id: field, options: options.map(option => ({ ...option, selected: option.id === value })) }]}
      onSelect={id => {
        const next = normalizeBotGroupSlowmodeSeconds(Number(id));
        if (next !== normalized) void settings('update', { [field]: next });
      }}>
      {open => <ActionInfoRow label={label} value={options.find(option => option.id === value)?.title ?? ''} accessibilityLabel={label}
        disabled={!writable || busy} onPress={open} testID={`${testID}.row`} />}
    </BotGroupMenu>;
  };
  if (group.archived) return <>
    <Notice>{k('archived')}</Notice>
    {online && direct ? <SettingsGroup footer={k('unarchiveRowHint')}>
      <ActionInfoRow chevron={false} label={k('unarchive')} accessibilityLabel={k('unarchive')} disabled={busy} onPress={() => archive(false)} testID="botGroup.settings.unarchive" />
    </SettingsGroup> : null}
  </>;
  const topicMode = group.chatMode === 'topic';
  const toggleTopicMode = (enabled: boolean) => {
    if (!enabled) {
      void settings('update', { chatMode: 'standard' });
      return;
    }
    if (group.replyMode === 'all') {
      void (async () => {
        if (!await showConfirm({
          title: t('groupChat.settings.topicModeSwitchTitle'),
          message: t('groupChat.settings.topicModeSwitchMessage'),
          cancelLabel: t('devices.common.cancel'),
          confirmLabel: t('groupChat.settings.topicModeSwitchConfirm'),
        })) return;
        await settings('update', { chatMode: 'topic', replyMode: 'mentioned' });
      })();
      return;
    }
    void settings('update', { chatMode: 'topic' });
  };
  const isOrgGroup = Boolean(group.orgName);
  const joinScope: BotGroupJoinScope = group.joinScope === 'org_only' ? 'org_only' : 'any';
  const joinVerification: BotGroupJoinVerification = group.joinVerification ?? 'open';
  const memberInvitePermission = resolveBotGroupMemberInvitePermission({
    memberInvitePermission: group.memberInvitePermission,
    allowMemberInvites: group.allowMemberInvites,
  });
  const botInvitePermission = resolveBotGroupBotInvitePermission({
    botInvitePermission: group.botInvitePermission,
    isOrgGroup,
  });
  const joinScopeLocked = group.orgPolicyLocks?.joinScope === 'org_only';
  const minExternalVerification = group.orgPolicyLocks?.minExternalVerification;
  const verificationOptions: Array<{ id: BotGroupJoinVerification; title: string }> = [
    ...(!minExternalVerification || joinScope === 'org_only' ? [{ id: 'open' as const, title: k('joinVerificationOpen') }] : []),
    ...(isOrgGroup && joinScope === 'any' && minExternalVerification !== 'approval_required'
      ? [{ id: 'external_approval' as const, title: k('joinVerificationExternalApproval') }]
      : []),
    { id: 'approval_required', title: k('joinVerificationApprovalRequired') },
    { id: 'closed', title: k('joinVerificationClosed') },
  ];
  const invitePermissionOptions: Array<{ id: BotGroupInvitePermission; title: string }> = [
    { id: 'managers_only', title: k('invitePermissionManagers') },
    ...(isOrgGroup ? [{ id: 'org_members' as const, title: k('invitePermissionOrgMembers') }] : []),
    { id: 'all_members', title: k('invitePermissionAllMembers') },
  ];
  const changeJoinScope = (nextScope: BotGroupJoinScope) => {
    if (nextScope === joinScope) return;
    const nextVerification = nextScope === 'org_only' && joinVerification === 'external_approval' ? 'open' : undefined;
    if (nextScope === 'org_only') {
      const externalCount = group.members.filter(member => member.actorKind === 'human' && member.external === true).length;
      const hasPublicAddress = Boolean(group.publicAddress);
      if (externalCount > 0 || hasPublicAddress) {
        void (async () => {
          const message = [
            externalCount > 0 ? k('joinScopeOrgOnlyExistingExternal', { count: externalCount }) : '',
            hasPublicAddress ? k('joinScopeOrgOnlyDisablePublicAddress') : '',
          ].filter(Boolean).join('\n\n');
          if (!await showConfirm({
            title: k('joinScopeOrgOnlyConfirmTitle'),
            message,
            cancelLabel: t('devices.common.cancel'),
            confirmLabel: k('confirm'),
          })) return;
          await settings('update', {
            joinScope: nextScope,
            ...(nextVerification ? { joinVerification: nextVerification } : {}),
            ...(hasPublicAddress ? { disablePublicAddress: true } : {}),
          });
        })();
        return;
      }
    }
    void settings('update', {
      joinScope: nextScope,
      ...(nextVerification ? { joinVerification: nextVerification } : {}),
    });
  };
  return <>
    {rename ? <SettingsGroup>
      <ActionInfoRow label={k('name')} value={group.name} accessibilityLabel={k('name')} disabled={!writable || busy} onPress={rename} testID="botGroup.settings.rename" />
    </SettingsGroup> : null}
    {group.supportsJoinControl ? <SettingsGroup
      title={k('joinControlSection')}
      footer={joinScopeLocked ? k('orgPolicyLockedHint') : k(
        joinVerification === 'closed' ? 'joinVerificationClosedHint'
          : joinVerification === 'approval_required' ? 'joinVerificationApprovalRequiredHint'
          : joinVerification === 'external_approval' ? 'joinVerificationExternalApprovalHint'
          : 'joinVerificationOpenHint',
      )}
    >
      <ActionInfoRow
        label={k('joinRequestsTitle')}
        value={(group.pendingJoinRequestCount ?? 0) > 0 ? String(group.pendingJoinRequestCount) : undefined}
        accessibilityLabel={k('joinRequestsTitle')}
        disabled={busy}
        onPress={openJoinRequests}
        testID="botGroup.settings.manageJoinRequests"
      />
      {isOrgGroup ? <BotGroupMenu
        title={k('joinScope')}
        accessibilityLabel={k('joinScope')}
        disabled={!writable || busy || joinScopeLocked}
        testID="botGroup.settings.joinScope"
        sections={[{
          id: 'joinScope',
          options: [
            { id: 'any', title: k('joinScopeAny'), selected: joinScope === 'any' },
            { id: 'org_only', title: k('joinScopeOrgOnly'), selected: joinScope === 'org_only' },
          ],
        }]}
        onSelect={id => changeJoinScope(id as BotGroupJoinScope)}
      >
        {open => <ActionInfoRow
          label={k('joinScope')}
          value={k(joinScope === 'org_only' ? 'joinScopeOrgOnly' : 'joinScopeAny')}
          accessibilityLabel={k('joinScope')}
          disabled={!writable || busy || joinScopeLocked}
          onPress={open}
          testID="botGroup.settings.joinScope.row"
        />}
      </BotGroupMenu> : null}
      {choice(k('joinVerification'), joinVerification, verificationOptions, 'joinVerification', 'botGroup.settings.joinVerification')}
      {choice(k('memberInvitePermission'), memberInvitePermission, invitePermissionOptions, 'memberInvitePermission', 'botGroup.settings.memberInvitePermission')}
      {choice(k('botInvitePermission'), botInvitePermission, invitePermissionOptions, 'botInvitePermission', 'botGroup.settings.botInvitePermission')}
    </SettingsGroup> : null}
    {group.supportsTopicMode ? <SettingsGroup title={t('groupChat.settings.topicModeSection')} footer={t('groupChat.settings.topicModeHint')}>
      <SettingsSwitchRow label={t('groupChat.settings.topicMode')} value={topicMode}
        disabled={!writable || busy} switchTestID="botGroup.settings.topicMode"
        onValueChange={toggleTopicMode} />
      {topicMode ? choice(t('groupChat.settings.topicPostPermission'), group.topicPostPermission ?? 'all', [
        { id: 'all', title: t('groupChat.settings.topicPostPermissionAll') },
        { id: 'managers', title: t('groupChat.settings.topicPostPermissionManagers') },
      ], 'topicPostPermission', 'botGroup.settings.topicPostPermission') : null}
    </SettingsGroup> : null}
    {group.supportsSlowmode ? <SettingsGroup
      title={t('groupChat.settings.slowmodeSection')}
      footer={t(topicMode ? 'groupChat.settings.topicPostSlowmodeHint' : 'groupChat.settings.messageSlowmodeHint')}
    >
      {topicMode ? <>
        {slowmodeChoice(t('groupChat.settings.topicPostSlowmode'), group.topicPostSlowmodeSeconds, 'topicPostSlowmodeSeconds', 'botGroup.settings.topicPostSlowmode')}
        {slowmodeChoice(t('groupChat.settings.topicReplySlowmode'), group.slowmodeSeconds, 'slowmodeSeconds', 'botGroup.settings.topicReplySlowmode')}
      </> : slowmodeChoice(t('groupChat.settings.messageSlowmode'), group.slowmodeSeconds, 'slowmodeSeconds', 'botGroup.settings.messageSlowmode')}
    </SettingsGroup> : null}
    {group.supportsMemberInvites && !group.supportsJoinControl ? <SettingsGroup title={k('memberPermissions')} footer={t('groupChat.settings.allowMemberInvitesHint')}>
      <SettingsSwitchRow label={t('groupChat.settings.allowMemberInvites')} value={group.allowMemberInvites === true}
        disabled={!writable || busy} switchTestID="botGroup.settings.allowMemberInvites"
        onValueChange={allowMemberInvites => { void settings('update', { allowMemberInvites }); }} />
    </SettingsGroup> : null}
    {group.supportsMemberMentionAll ? <SettingsGroup title={(group.supportsMemberInvites && !group.supportsJoinControl) ? undefined : k('memberPermissions')} footer={t('groupChat.settings.allowMemberMentionAllHint')}>
      <SettingsSwitchRow label={t('groupChat.settings.allowMemberMentionAll')} value={group.allowMemberMentionAll === true}
        disabled={!writable || busy} switchTestID="botGroup.settings.allowMemberMentionAll"
        onValueChange={allowMemberMentionAll => { void settings('update', { allowMemberMentionAll }); }} />
    </SettingsGroup> : null}
    <SettingsGroup title={k('replies')} footer={group.replyMode === 'all'
      ? t(topicMode ? 'groupChat.settings.replyModeTopicAllNote' : group.singleSpeaker ? 'groupChat.settings.replyModeNoteQueue' : 'groupChat.settings.replyModeNote') : k('replyModeMentionedNote')}>
      {choice(t('groupChat.settings.replyMode'), group.replyMode, [
        { id: 'mentioned', title: t('groupChat.settings.replyModeMentioned') }, { id: 'all', title: t('groupChat.settings.replyModeAll') },
      ], 'replyMode', 'botGroup.settings.replyMode')}
    </SettingsGroup>
    {group.supportsBotReplyInThread && !topicMode ? <SettingsGroup footer={t('groupChat.settings.botReplyInThreadHint')}>
      <SettingsSwitchRow label={t('groupChat.settings.botReplyInThread')} value={group.botReplyInThread === true}
        disabled={!writable || busy || group.revision === undefined} switchTestID="botGroup.settings.botReplyInThread"
        onValueChange={botReplyInThread => { void settings('update', { botReplyInThread }); }} />
    </SettingsGroup> : null}
    {group.supportsGroupAssistant && typeof group.assistantEnabled === 'boolean' ? <SettingsGroup footer={k('assistantHint')}>
      <SettingsSwitchRow label={k('assistant')} value={group.assistantEnabled}
        disabled={!writable || busy || (!direct && !group.supportsAssistantManagement) || group.revision === undefined} switchTestID="botGroup.settings.assistant"
        onValueChange={assistant => { void settings('set-assistant', { assistant, expectedRevision: group.revision }); }} />
    </SettingsGroup> : null}
    {group.supportsMentionAudiences && owner ? <SettingsGroup footer={t('groupChat.settings.allowMentionAllBotsHint')}>
      <SettingsSwitchRow label={t('groupChat.settings.allowMentionAllBots')} value={group.allowMentionAllBots === true}
        disabled={!writable || busy} switchTestID="botGroup.settings.allowMentionAllBots"
        onValueChange={allowMentionAllBots => { void settings('update', { allowMentionAllBots }); }} />
    </SettingsGroup> : null}
    {group.singleSpeaker ? null : <SettingsGroup footer={t(group.speakingMode === 'sequential' ? 'groupChat.settings.speakingModeSequentialNote' : 'groupChat.settings.speakingModeAutoNote')}>
      {choice(t('groupChat.settings.speakingMode'), group.speakingMode, [
        { id: 'auto', title: t('groupChat.settings.speakingModeAuto') }, { id: 'sequential', title: t('groupChat.settings.speakingModeSequential') },
      ], 'speakingMode', 'botGroup.settings.speakingMode')}
    </SettingsGroup>}
    {group.projectDirName !== undefined && !direct ? <SettingsGroup footer={k('projectDirOnComputer')}>
      <ActionInfoRow chevron={false} label={t('groupChat.settings.projectDir')}
        value={group.projectDirName ?? k('ownFolder')} accessibilityLabel={t('groupChat.settings.projectDir')} testID="botGroup.settings.projectDir" />
    </SettingsGroup> : null}
    <SettingsGroup footer={k('archiveRowHint')}>
      <ActionInfoRow chevron={false} label={k('archive')} accessibilityLabel={k('archive')} disabled={!writable || busy} onPress={() => archive(true)} testID="botGroup.settings.archive" />
    </SettingsGroup>
    <Text style={[styles.note, styles.centered]}>{k('manageCaption')}</Text>
  </>;
}

function JoinRequestsPage({ groupId, k, disabled, load, decide }: {
  groupId: string;
  k: Translate;
  disabled: boolean;
  load(): Promise<ChatJoinRequestItem[]>;
  decide(requestId: string, decision: ChatJoinRequestDecision): Promise<void>;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [requests, setRequests] = useState<ChatJoinRequestItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorValue, setErrorValue] = useState<unknown>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const mounted = useRef(true);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    mounted.current = true;
    setLoading(true);
    setLoadFailed(false);
    setErrorValue(null);
    void loadRef.current().then(
      items => { if (mounted.current) { setRequests(items); setLoading(false); } },
      err => { if (mounted.current) { setErrorValue(err); setLoadFailed(true); setLoading(false); } },
    );
    return () => { mounted.current = false; };
  }, [groupId, attempt]);

  const handle = async (request: ChatJoinRequestItem, decision: ChatJoinRequestDecision) => {
    if (decidingId || disabled) return;
    setDecidingId(request.id);
    setErrorValue(null);
    try {
      await decide(request.id, decision);
      if (mounted.current) setRequests(current => current.filter(item => item.id !== request.id));
    } catch (err) {
      if (mounted.current) {
        if (/\bJOIN_REQUEST_ALREADY_DECIDED\b/.test(formatRemoteError(err))) {
          setRequests(current => current.filter(item => item.id !== request.id));
        }
        setErrorValue(err);
      }
    } finally {
      if (mounted.current) setDecidingId(null);
    }
  };

  const error = errorValue ? botGroupActionErrorText(t, errorValue, loadFailed ? 'groupChat.server.loadFailed' : 'groupChat.groupSettings.saveFailed') : '';

  if (loading) return <ActivityIndicator size="small" color={colors.textSecondary} style={styles.spinner} testID="botGroup.joinRequests.loading" />;
  if (loadFailed) return <View style={styles.status}>
    <Text accessibilityRole="alert" style={[styles.error, styles.flex]}>{error}</Text>
    <Pressable accessibilityRole="button" onPress={() => setAttempt(value => value + 1)} style={styles.retry} testID="botGroup.joinRequests.retry">
      <Text style={styles.retryText}>{t('groupChat.settings.retry')}</Text>
    </Pressable>
  </View>;
  return <>
    {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
    {requests.length === 0
      ? <Text style={styles.empty} testID="botGroup.joinRequests.empty">{k('joinRequestsEmpty')}</Text>
      : <SettingsGroup title={k('joinRequestsTitle')} testID="botGroup.joinRequests.list">
        {requests.map(request => {
          const itemBusy = decidingId === request.id || disabled;
          const meta = [
            request.department || request.orgName || '',
            request.sourceKind === 'public_address'
              ? t('groupChat.invitation.publicGroup')
              : request.inviterName
                ? t('groupChat.invitation.invitedBy', { name: request.inviterName })
                : '',
            Number.isFinite(Date.parse(request.createdAt)) ? new Date(request.createdAt).toLocaleString(i18n.language) : '',
          ].filter(Boolean).join(' · ');
          return <View key={request.id} style={styles.requestRow} testID={`botGroup.joinRequest.${request.id}`}>
            <View style={styles.nameLine}>
              <Text numberOfLines={1} style={styles.rowTitle}>{request.displayName}</Text>
              {request.external ? <BotGroupExternalBadge /> : null}
            </View>
            {meta ? <Text style={styles.rowMeta}>{meta}</Text> : null}
            {request.note ? <Text style={styles.aboutText}>{request.note}</Text> : null}
            <View style={styles.requestActions}>
              <Pressable accessibilityRole="button" disabled={itemBusy} onPress={() => void handle(request, 'reject_and_ban')}
                style={({ pressed }) => [styles.requestSecondaryBtn, pressed && mobileInteractionStyles.pressed, itemBusy && styles.inactive]}
                testID={`botGroup.joinRequest.${request.id}.ban`}>
                <Text style={styles.requestSecondaryText}>{k('joinRequestRejectAndBan')}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={itemBusy} onPress={() => void handle(request, 'reject')}
                style={({ pressed }) => [styles.requestSecondaryBtn, pressed && mobileInteractionStyles.pressed, itemBusy && styles.inactive]}
                testID={`botGroup.joinRequest.${request.id}.reject`}>
                <Text style={styles.requestSecondaryText}>{k('joinRequestReject')}</Text>
              </Pressable>
              <Pressable accessibilityRole="button" disabled={itemBusy} onPress={() => void handle(request, 'approve')}
                style={({ pressed }) => [styles.requestPrimaryBtn, pressed && mobileInteractionStyles.pressed, itemBusy && styles.inactive]}
                testID={`botGroup.joinRequest.${request.id}.approve`}>
                <Text style={styles.requestPrimaryText}>{k('joinRequestApprove')}</Text>
              </Pressable>
            </View>
          </View>;
        })}
      </SettingsGroup>}
  </>;
}

function TransferLeavePage({ k, candidates, selectedId, busy, identityOf, avatar, onSelect }: {
  k: Translate; candidates: readonly BotGroupMemberView[]; selectedId: string; busy: boolean;
  identityOf(member: BotGroupMemberView): BotGroupIdentity; avatar(identity: BotGroupIdentity): ReactNode;
  onSelect(actorId: string): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return <>
    <Notice>{k('transferLeaveDescription')}</Notice>
    <SettingsGroup title={k('transferLeaveLabel')} testID="botGroup.settings.transferLeaveList">
      {candidates.map(member => {
        const displayName = botGroupMentionDisplayName(member);
        const actorId = member.actorId!;
        const selected = actorId === selectedId;
        const roleLabel = t(`groupChat.settings.roles.${member.role ?? 'member'}`);
        return <Pressable key={actorId} accessibilityRole="radio" accessibilityState={{ checked: selected, disabled: busy }}
          accessibilityLabel={`${displayName}, ${roleLabel}`} disabled={busy} onPress={() => onSelect(actorId)}
          testID={`botGroup.settings.transferCandidate.${actorId}`}
          style={({ pressed }) => [styles.choiceRow, pressed && mobileInteractionStyles.pressed, busy && styles.inactive]}>
          {avatar(identityOf(member))}
          <View style={styles.flex}>
            <Text numberOfLines={1} style={styles.rowTitle}>{displayName}</Text>
            <Text numberOfLines={1} style={styles.rowMeta}>{roleLabel}</Text>
          </View>
          {selected ? <Check size={iconSize.lg} color={colors.textPrimary} /> : null}
        </Pressable>;
      })}
    </SettingsGroup>
  </>;
}

function EditPage({ k, draft, full, editable, onChange }: {
  k: Translate; draft: { name: string; topic: string; description: string }; full: boolean; editable: boolean;
  onChange(change: Partial<{ name: string; topic: string; description: string }>): void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const field = (label: string, input: ReactNode, hint?: string) => <View style={styles.section}>
    <Text style={styles.sectionTitle}>{label}</Text>{input}{hint ? <Text style={styles.note}>{hint}</Text> : null}
  </View>;
  return <>
    {field(k('name'), <TextInput accessibilityLabel={k('name')} value={draft.name} maxLength={BOT_GROUP_NAME_MAX_CHARS} editable={editable}
      onChangeText={name => onChange({ name })} placeholderTextColor={colors.textPlaceholder} style={styles.input} testID="botGroup.settings.name" />)}
    {full ? field(k('topic'), <TextInput accessibilityLabel={k('topic')} value={draft.topic} maxLength={250} editable={editable}
      onChangeText={value => onChange({ topic: value })} placeholderTextColor={colors.textPlaceholder} style={styles.input} testID="botGroup.settings.topic" />, k('infoTopicHint')) : null}
    {full ? field(k('description'), <TextInput accessibilityLabel={k('description')} value={draft.description} maxLength={2000} multiline editable={editable}
      onChangeText={description => onChange({ description })} style={[styles.input, styles.multiline]} testID="botGroup.settings.description" />, k('descriptionHint')) : null}
  </>;
}

function ProfilePage({ k, me, identity, avatar, nickname, onNickname, editable, canChangeAvatar, changeAvatar }: {
  k: Translate; me: BotGroupMemberView; identity: BotGroupIdentity; avatar(identity: BotGroupIdentity, size?: number): ReactNode;
  nickname: string; onNickname(value: string): void; editable: boolean; canChangeAvatar: boolean; changeAvatar(reset: boolean): void;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  return <>
    <View style={styles.profileHead}>
      {avatar(identity, AVATAR_LARGE)}
      {canChangeAvatar ? <BotGroupMenu title={k('changeAvatar')} accessibilityLabel={k('changeAvatar')} disabled={!editable} testID="botGroup.settings.avatar"
        sections={[{ id: 'avatar', options: [{ id: 'pick', title: k('changeAvatar') }, ...(me.groupAvatar ? [{ id: 'reset', title: k('resetAvatar') }] : [])] }]}
        onSelect={id => changeAvatar(id === 'reset')}>
        {open => <Pressable accessibilityRole="button" accessibilityLabel={k('changeAvatar')} onPress={open} disabled={!editable} hitSlop={8}
          testID="botGroup.settings.avatarButton"><Text style={[styles.linkLabel, !editable && styles.inactive]}>{k('changeAvatar')}</Text></Pressable>}
      </BotGroupMenu> : null}
      {canChangeAvatar ? <Text style={[styles.note, styles.centered]}>{k('groupAvatarHint')}</Text> : null}
    </View>
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{k('nickname')}</Text>
      <TextInput accessibilityLabel={k('nickname')} value={nickname} maxLength={40} editable={editable} placeholder={chatGroupHumanDisplayName({ ...me, nickname: null, name: me.displayName ?? me.name })}
        onChangeText={onNickname} placeholderTextColor={colors.textPlaceholder} style={styles.input} testID="botGroup.settings.nickname" />
      <Text style={styles.note}>{k('nicknameHint')}</Text>
    </View>
  </>;
}

function CompanionPage({ k, member, identity, avatar, editable, choose, openCapabilities, remove, busy }: {
  k: Translate; member: BotGroupMemberView; identity: BotGroupIdentity; avatar(identity: BotGroupIdentity): ReactNode;
  editable: boolean; choose(access: Access): void; openCapabilities?(): void; remove?(): void; busy: boolean;
}) {
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const current = member.guestAccess ?? 'chat';
  const locked = !editable || member.accessRevision === undefined;
  return <>
    <View style={styles.hero}>
      {avatar(identity)}
      <View style={styles.flex}>
        <Text style={styles.rowTitle}>{member.name}</Text>
        <Text style={styles.rowMeta}>{k('yourTeammate')}</Text>
      </View>
    </View>
    <SettingsGroup title={k('accessQuestion', { name: member.name })} footer={k(ACCESS_HINT[current], { name: member.name })} testID="botGroup.settings.access">
      {ACCESS.map(access => <Pressable key={access} accessibilityRole="radio" accessibilityState={{ checked: access === current, disabled: locked }}
        disabled={locked} onPress={() => { if (access !== current) choose(access); }} testID={`botGroup.settings.access.${access}`}
        style={({ pressed }) => [styles.choiceRow, pressed && mobileInteractionStyles.pressed, locked && styles.inactive]}>
        <Text style={[styles.rowTitle, styles.flex]}>{k(ACCESS_TITLE[access])}</Text>
        {access === current ? <Check size={iconSize.lg} color={colors.textPrimary} /> : null}
      </Pressable>)}
    </SettingsGroup>
    {remove ? <SettingsGroup footer={k('removeOwnScope')}>
      <ActionInfoRow chevron={false} destructive label={k('removeOwn')} accessibilityLabel={k('removeOwn')}
        disabled={busy} onPress={remove} testID="botGroup.settings.removeOwn" />
    </SettingsGroup> : null}
    {openCapabilities ? <SettingsGroup footer={k('capabilityScope', { name: member.name })}>
      <ActionInfoRow label={k('capabilitiesRow', { name: member.name })} accessibilityLabel={k('capabilitiesRow', { name: member.name })}
        onPress={openCapabilities} testID="botGroup.settings.capabilities" />
    </SettingsGroup> : null}
  </>;
}

function InviteBotsPage({ k, group, host, direct, visible, online, busy, avatar, add }: {
  k: Translate; group: BotGroupRemoteChatData; host: RemoteResourceHostTarget; direct: boolean; visible: boolean; online: boolean; busy: boolean;
  avatar(identity: BotGroupIdentity): ReactNode; add(id: string, name: string): void;
}) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const [query, setQuery] = useState('');
  const cloud = useCloudGroupCandidates(visible);
  const computer = useHostTeammates(host, !direct && visible, query);
  const local = direct ? [] : computer.rows.map(row => ({ id: row.item.ref.id, actorId: undefined as string | undefined,
    name: resolveRemoteText(row.item.display.title, i18n.language), avatar: row.item.display.avatar, avatarUrl: undefined as string | undefined }));
  const remote = cloud.rows.filter(row => direct || (row.externalId && row.homeDeviceId && row.homeDeviceId !== host.deviceId
    && !local.some(item => item.id === row.externalId))).map(row => {
    const image = chatMemberAvatar(row.avatar);
    return { id: direct ? row.id : row.externalId, actorId: row.id as string | undefined, name: row.name,
      avatar: botGroupMemberAvatar({ ...image, name: row.name, avatarColor: '' }), avatarUrl: image.avatarUrl };
  });
  const rows = [...local, ...remote];
  const inGroup = new Set(group.members.flatMap(member => [member.actorId, member.botId]));
  const addable = rows.filter(row => !inGroup.has(row.id) && !(row.actorId && inGroup.has(row.actorId)));
  const needle = query.trim().toLocaleLowerCase();
  const shown = needle ? addable.filter(row => row.name.toLocaleLowerCase().includes(needle)) : addable;
  const loading = cloud.loading || (!direct && computer.loading);
  const failed = cloud.failed || (!direct && computer.readFailed);
  const [retryRequested, setRetryRequested] = useState(false);
  useEffect(() => { if (!loading) setRetryRequested(false); }, [loading]);
  const retrying = retryRequested && loading;
  const retry = () => {
    setRetryRequested(true);
    if (cloud.failed) cloud.retry();
    if (!direct && computer.readFailed) computer.retry();
  };
  return <>
    <TextInput value={query} onChangeText={setQuery} accessibilityLabel={k('searchTeammates')} placeholder={k('searchTeammates')}
      placeholderTextColor={colors.textPlaceholder} autoCorrect={false} returnKeyType="search" style={styles.search} testID="botGroup.settings.inviteSearch" />
    {retrying || (failed && (!loading || rows.length > 0)) ? <View style={styles.status} accessibilityLiveRegion="polite">
      <Text style={[styles.statusText, styles.flex]}>{t(rows.length ? 'session.recovery.partial' : 'session.recovery.listFailed')}</Text>
      {retrying ? <ActivityIndicator size="small" color={colors.textSecondary} /> : <Pressable accessibilityRole="button" onPress={retry} style={styles.retry} testID="botGroup.settings.inviteRetry">
        <Text style={styles.retryText}>{t('groupChat.settings.retry')}</Text></Pressable>}
    </View> : loading && !addable.length ? <ActivityIndicator color={colors.textSecondary} style={styles.spinner} /> : null}
    {!loading && !failed && !shown.length ? <Text style={styles.empty}>{needle && addable.length ? k('inviteBotsNoMatch', { query: query.trim() }) : rows.length ? k('inviteBotsAllIn') : k('noTeammates')}</Text> : null}
    {shown.length ? <View style={styles.card} testID="botGroup.settings.inviteBots">
      {shown.map((row, index) => <Pressable key={row.id} accessibilityRole="button" accessibilityLabel={row.name} disabled={!online || busy}
        onPress={() => add(row.id, row.name)} style={({ pressed }) => [styles.memberRow, pressed && mobileInteractionStyles.pressed]}
        testID={`botGroup.settings.inviteBot.${row.id}`}>
        {avatar({ botId: row.id, name: row.name, avatar: row.avatar, avatarUrl: row.avatarUrl })}
        <Text numberOfLines={1} style={[styles.rowTitle, styles.flex]}>{row.name}</Text>
        <Plus size={iconSize.lg} color={colors.textTertiary} />
        {index < shown.length - 1 ? <View style={styles.memberDivider} /> : null}
      </Pressable>)}
    </View> : null}
  </>;
}

function Notice({ children }: { children: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  return <View style={styles.card} accessibilityLiveRegion="polite"><Text style={styles.aboutText}>{children}</Text></View>;
}

function RowIcon({ children }: { children: ReactNode }) {
  const styles = useThemedStyles(makeStyles);
  return <View style={styles.rowIcon}>{children}</View>;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  content: { gap: spacing.xl, paddingTop: spacing.sm, paddingBottom: spacing.xl },
  footer: { flexDirection: 'row', justifyContent: 'flex-end', gap: spacing.sm },
  flex: { flex: 1, minWidth: 0 },
  inactive: { opacity: 0.6 },
  centered: { textAlign: 'center' },
  status: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  statusText: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  retry: { minHeight: 44, minWidth: 44, justifyContent: 'center', alignItems: 'center' },
  retryText: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  hero: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  pictureBadge: { position: 'absolute', right: -2, bottom: -2, width: iconSize.xs + spacing.sm, height: iconSize.xs + spacing.sm, alignItems: 'center', justifyContent: 'center',
    borderRadius: radius.pill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.surfaceElevated },
  heroName: { color: colors.textPrimary, fontSize: typeScale.subtitle, lineHeight: lineHeight.subtitle, fontWeight: fontWeight.medium },
  heroMeta: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  invite: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: spacing.xs, paddingHorizontal: spacing.md,
    borderRadius: radius.pill, backgroundColor: colors.surfaceChip },
  inviteLabel: { color: colors.textPrimary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium },
  section: { gap: spacing.sm },
  sectionHead: { minHeight: spacing.xl, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.md },
  sectionTitle: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.semibold, paddingHorizontal: spacing.md },
  groupAction: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  card: { backgroundColor: colors.surfaceElevated, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.container,
    overflow: 'hidden', paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.xs },
  aboutTopic: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  aboutText: { color: colors.textSecondary, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall },
  search: { minHeight: 44, borderRadius: radius.pill, backgroundColor: colors.surfaceChip, paddingHorizontal: spacing.lg,
    color: colors.textPrimary, fontSize: typeScale.bodySmall },
  memberRow: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingVertical: spacing.sm, marginHorizontal: -spacing.lg, paddingHorizontal: spacing.lg },
  memberDivider: { position: 'absolute', left: spacing.lg + BOT_GROUP_ROW_AVATAR_SIZE + spacing.md, right: 0, bottom: 0,
    height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  nameLine: { flexDirection: 'row', alignItems: 'baseline', gap: spacing.sm, minWidth: 0 },
  rowTitle: { flexShrink: 1, color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  tag: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  rowMeta: { color: colors.textTertiary, fontSize: typeScale.caption, lineHeight: lineHeight.caption },
  rowHint: { color: colors.textSecondary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, marginTop: spacing.xs },
  rowIcon: { width: BOT_GROUP_ROW_AVATAR_SIZE, height: BOT_GROUP_ROW_AVATAR_SIZE, borderRadius: radius.pill, backgroundColor: colors.surfaceChip,
    alignItems: 'center', justifyContent: 'center' },
  choiceRow: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.lg, paddingVertical: spacing.md },
  input: { minHeight: 44, borderRadius: radius.pill, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: spacing.lg,
    color: colors.textPrimary, backgroundColor: colors.surfaceElevated, fontSize: typeScale.body },
  multiline: { minHeight: 120, borderRadius: radius.container, paddingVertical: spacing.md, textAlignVertical: 'top', lineHeight: lineHeight.body },
  profileHead: { alignItems: 'center', gap: spacing.sm },
  linkLabel: { color: colors.textPrimary, fontSize: typeScale.body, lineHeight: lineHeight.body, fontWeight: fontWeight.medium },
  spinner: { paddingVertical: spacing.md },
  empty: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, textAlign: 'center', paddingVertical: spacing.lg },
  note: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, paddingHorizontal: spacing.md },
  quietAction: { minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing.md },
  quietActionText: { color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  error: { color: colors.errorText, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, paddingHorizontal: spacing.md },
  requestRow: { paddingHorizontal: spacing.lg, paddingVertical: spacing.md, gap: spacing.xs, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  requestActions: { flexDirection: 'row', justifyContent: 'flex-end', flexWrap: 'wrap', gap: spacing.sm, paddingTop: spacing.xs },
  requestSecondaryBtn: { minHeight: 34, paddingHorizontal: spacing.md, borderRadius: radius.pill, backgroundColor: colors.surfaceChip, alignItems: 'center', justifyContent: 'center' },
  requestSecondaryText: { color: colors.textPrimary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  requestPrimaryBtn: { minHeight: 34, paddingHorizontal: spacing.md, borderRadius: radius.pill, backgroundColor: colors.cta, alignItems: 'center', justifyContent: 'center' },
  requestPrimaryText: { color: colors.ctaText, fontSize: typeScale.footnote, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
});

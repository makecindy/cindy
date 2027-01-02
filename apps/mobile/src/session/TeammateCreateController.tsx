import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { RemoteResourceRef } from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import type { RemoteResourceHostTarget } from '@/device-link/remoteResources';
import { NativePullDownMenu, usesNativePullDownMenu, type NativePullDownAction } from '@/platform/chrome/NativePullDownMenu';
import { BotGroupCreateSheet } from './BotGroupCreateSheet';
import { CompanionCreateSheet } from './CompanionProfileSheet';
import { CompanionSettingsRow } from './CompanionSettingsRow';
import { CompanionSheet } from './CompanionSheet';
import { useHomePopupState } from './homePopupState';
import { TEAMMATE_COLLECTION_ID } from './useTeammateRoster';

type CreateKind = 'bot' | 'group';
type Choice = { kind: CreateKind; host: RemoteResourceHostTarget; sessionId: number };
type CreateMenuItem = { id: CreateKind | 'invite'; title: string; image: string };

type CreateOptions = {
  targets: readonly RemoteResourceHostTarget[];
  groupTargets?: readonly RemoteResourceHostTarget[];
  preferredDeviceId?: string;
  isOnline?(kind: CreateKind, host: RemoteResourceHostTarget): boolean;
  onInvite?(): void;
  onCreated(host: RemoteResourceHostTarget, ref: RemoteResourceRef): void;
  onGroupCreated?(host: RemoteResourceHostTarget, groupId: string): void;
};

export function useTeammateCreateController({ targets, groupTargets = [], preferredDeviceId, isOnline, onCreated, onGroupCreated, onInvite }: CreateOptions) {
  const { t } = useTranslation();
  const { accountGeneration } = useAuth();
  const [account, setAccount] = useState(accountGeneration);
  const currentAccount = useRef(accountGeneration); currentAccount.current = accountGeneration;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [open, setOpen] = useState<Choice | null>(null);
  const [visible, setVisible] = useHomePopupState(false);
  const sheetVisible = useRef(visible); sheetVisible.current = visible;
  const [kindChoosing, setKindChoosing] = useHomePopupState(false);
  const pendingKind = useRef<CreateKind | 'invite' | null>(null);
  const receipt = useRef<RemoteResourceRef | null>(null);
  const groupReceipt = useRef<string | null>(null);
  const nextFormSession = useRef(0);
  const activeSession = useRef(0);
  if (account !== accountGeneration) {
    activeSession.current = 0;
    setAccount(accountGeneration); setOpen(null); setVisible(false); setKindChoosing(false);
  }
  useEffect(() => { activeSession.current = 0; pendingKind.current = null; receipt.current = null; groupReceipt.current = null; }, [accountGeneration]);
  const withGroups = groupTargets.length > 0 && !!onGroupCreated;
  const order = (hosts: readonly RemoteResourceHostTarget[]) => [...hosts]
    .sort((a, b) => Number(b.deviceId === preferredDeviceId) - Number(a.deviceId === preferredDeviceId));
  const ordered = order(targets);
  const orderedGroups = order(groupTargets);
  const hostIsOnline = (kind: CreateKind, host: RemoteResourceHostTarget) => isOnline?.(kind, host)
    ?? (kind === 'bot' ? targets : groupTargets).some((item) => item.deviceId === host.deviceId);
  const formHosts = (kind: CreateKind, currentHost: RemoteResourceHostTarget | null) => {
    const source = kind === 'bot' ? targets : groupTargets;
    const available = source.filter((host) => hostIsOnline(kind, host));
    const current = currentHost && !available.some((host) => host.deviceId === currentHost.deviceId) ? currentHost : null;
    return order(current ? [current, ...available.filter((host) => host.deviceId !== current.deviceId)] : available);
  };
  const start = (kind: CreateKind, deviceId: string) => {
    const target = (kind === 'bot' ? targets : groupTargets).find((item) => item.deviceId === deviceId);
    if (!mounted.current || currentAccount.current !== account || !target) return;
    const sessionId = ++nextFormSession.current;
    activeSession.current = sessionId; receipt.current = null; groupReceipt.current = null;
    sheetVisible.current = true;
    setOpen({ kind, host: target, sessionId }); setVisible(true);
  };
  const closeForm = (sessionId: number) => {
    if (!sessionId || activeSession.current !== sessionId) return;
    sheetVisible.current = false;
    setVisible(false);
  };
  const botLabel = t('devices.companions.createTeammate');
  const groupLabel = t('groupChat.create.title');
  const menuItems: CreateMenuItem[] = [
    ...(ordered.length ? [{
      id: 'bot' as const,
      title: botLabel,
      image: 'person.crop.circle.badge.plus',
    }] : []),
    ...(withGroups ? [{
      id: 'group' as const,
      title: groupLabel,
      image: 'person.2',
    }] : []),
    ...(onInvite ? [{
      id: 'invite' as const,
      title: t('groupChat.invitation.entry'),
      image: 'link',
    }] : []),
  ];
  const menuActions: NativePullDownAction[] = menuItems;
  const availableHosts = (kind: CreateKind) => kind === 'bot' ? ordered : orderedGroups;
  const chooseKind = (kind: CreateKind) => {
    const hosts = availableHosts(kind);
    if (!hosts.length) {
      if (kind === 'bot') Alert.alert(botLabel, t('devices.companions.noCreateHosts'));
      return;
    }
    start(kind, (hosts.find((host) => hostIsOnline(kind, host)) ?? hosts[0]!).deviceId);
  };
  const onMenu = (id: string) => {
    if (!mounted.current || currentAccount.current !== account) return;
    if (id === 'invite') { onInvite?.(); return; }
    if (id === 'bot' || id === 'group') chooseKind(id);
  };
  const label = t('devices.companions.createMenu');
  const hasMenu = menuActions.length > 0;
  const press = () => {
    if (!hasMenu) {
      Alert.alert(label, t('devices.companions.noCreateHosts'));
      return;
    }
    if (!usesNativePullDownMenu()) setKindChoosing(true);
  };
  const kindChoices = menuItems.map(({ id, title }) => ({ id, title }));
  const onKindChoice = (kind: CreateKind | 'invite') => {
    pendingKind.current = kind;
    setKindChoosing(false);
  };
  const renderTrigger = (button: ReactElement) => hasMenu
    ? <NativePullDownMenu actions={menuActions} onAction={onMenu} testID="teammates.createMenu">{button}</NativePullDownMenu>
    : button;
  const botOpen = open?.kind === 'bot' ? open : null;
  const groupOpen = open?.kind === 'group' ? open : null;
  const groupSessionId = groupOpen?.sessionId ?? 0;
  const changeDevice = (kind: CreateKind, deviceId: string) => {
    const target = (kind === 'bot' ? targets : groupTargets).find((item) => item.deviceId === deviceId);
    if (!mounted.current || currentAccount.current !== account || !target) return;
    setOpen((current) => current && current.kind === kind ? { ...current, host: target } : { kind, host: target, sessionId: activeSession.current });
  };
  const sheets = <>
    <CompanionSheet visible={kindChoosing} title={label} testID="teammates.kindChooser" onClose={() => { pendingKind.current = null; setKindChoosing(false); }}
      onClosed={() => {
        if (!mounted.current || currentAccount.current !== account) return;
        const kind = pendingKind.current; pendingKind.current = null;
        if (kind === 'invite') onInvite?.();
        else if (kind) chooseKind(kind);
      }}>
      {kindChoices.map((choice) => <CompanionSettingsRow key={choice.id} icon={null} label={choice.title}
        testID={`teammates.kindChooser.${choice.id}`}
        onPress={() => onKindChoice(choice.id)} />)}
    </CompanionSheet>
    {botOpen ? <CompanionCreateSheet key={botOpen.sessionId} visible={visible} deviceId={botOpen.host.deviceId} deviceName={botOpen.host.deviceName}
      collectionId={TEAMMATE_COLLECTION_ID} online={hostIsOnline('bot', botOpen.host)} deviceOptions={formHosts('bot', botOpen.host)}
      onDeviceChange={(deviceId) => changeDevice('bot', deviceId)}
      onClose={() => closeForm(botOpen.sessionId)} onCreated={(ref) => { if (sheetVisible.current && activeSession.current === botOpen.sessionId) receipt.current = ref; }}
      onClosed={() => {
        if (sheetVisible.current || activeSession.current !== botOpen.sessionId) return;
        activeSession.current = 0;
        const ref = receipt.current; receipt.current = null;
        if (ref && mounted.current && currentAccount.current === account) onCreated(botOpen.host, ref);
      }} /> : null}
    {withGroups ? <BotGroupCreateSheet visible={visible && !!groupOpen} host={groupOpen?.host ?? null}
      online={!!groupOpen && hostIsOnline('group', groupOpen.host)} deviceOptions={groupOpen ? formHosts('group', groupOpen.host) : orderedGroups}
      onDeviceChange={(deviceId) => changeDevice('group', deviceId)}
      onClose={() => closeForm(groupSessionId)}
      onCreated={(groupId) => { if (sheetVisible.current && groupSessionId && activeSession.current === groupSessionId) groupReceipt.current = groupId; }}
      onClosed={() => {
        if (sheetVisible.current || !groupSessionId || activeSession.current !== groupSessionId) return;
        activeSession.current = 0;
        const groupId = groupReceipt.current; groupReceipt.current = null;
        if (groupId && groupOpen && mounted.current && currentAccount.current === account) onGroupCreated?.(groupOpen.host, groupId);
      }} /> : null}
  </>;
  const startBot = (deviceId: string) => start('bot', deviceId);
  const startGroup = (deviceId: string) => start('group', deviceId);
  return {
    press,
    label,
    botLabel,
    groupLabel,
    orderedTargets: ordered,
    orderedGroupTargets: withGroups ? orderedGroups : [],
    startBot,
    startGroup,
    renderTrigger,
    sheets,
  };
}

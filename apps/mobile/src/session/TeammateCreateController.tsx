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
import { TEAMMATE_COLLECTION_ID } from './useTeammateRoster';
import { mobileBuddySetCopy } from './buddySetCopy';

type CreateKind = 'bot' | 'group';
type Choice = { kind: CreateKind; host: RemoteResourceHostTarget };

type DeferredAction =
  | { kind: 'create'; choice: Choice }
  | { kind: 'invite' }
  | { kind: 'buddySet' };

type DeferredSlot = { current: DeferredAction | null };
function setDeferred(slot: DeferredSlot, action: DeferredAction) { slot.current = action; }
function clearDeferred(slot: DeferredSlot) { slot.current = null; }
function takeDeferred(slot: DeferredSlot): DeferredAction | null {
  const action = slot.current;
  clearDeferred(slot);
  return action;
}

type CreateOptions = {
  targets: readonly RemoteResourceHostTarget[];
  groupTargets?: readonly RemoteResourceHostTarget[];
  preferredDeviceId?: string;
  onInvite?(): void;
  onNewBuddySet?(): void;
  onCreated(host: RemoteResourceHostTarget, ref: RemoteResourceRef): void;
  onGroupCreated?(host: RemoteResourceHostTarget, groupId: string): void;
};

export function useTeammateCreateController({ targets, groupTargets = [], preferredDeviceId, onCreated, onGroupCreated, onInvite, onNewBuddySet }: CreateOptions) {
  const { t } = useTranslation();
  const { accountGeneration } = useAuth();
  const [account, setAccount] = useState(accountGeneration);
  const currentAccount = useRef(accountGeneration); currentAccount.current = accountGeneration;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [open, setOpen] = useState<Choice | null>(null);
  const [visible, setVisible] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const pendingAction = useRef<DeferredAction | null>(null);
  const receipt = useRef<RemoteResourceRef | null>(null);
  const groupReceipt = useRef<string | null>(null);
  const isCurrent = () => mounted.current && currentAccount.current === account;
  if (account !== accountGeneration) {
    setAccount(accountGeneration); setOpen(null); setVisible(false); setChoosing(false);
  }
  useEffect(() => { clearDeferred(pendingAction); receipt.current = null; groupReceipt.current = null; }, [accountGeneration]);
  const withGroups = groupTargets.length > 0 && !!onGroupCreated;
  const order = (hosts: readonly RemoteResourceHostTarget[]) => [...hosts]
    .sort((a, b) => Number(b.deviceId === preferredDeviceId) - Number(a.deviceId === preferredDeviceId));
  const ordered = order(targets);
  const orderedGroups = order(groupTargets);
  const start = (kind: CreateKind, deviceId: string) => {
    const target = (kind === 'bot' ? targets : groupTargets).find((item) => item.deviceId === deviceId);
    if (!isCurrent() || !target) return;
    setOpen({ kind, host: target }); setVisible(true);
  };
  const botLabel = t(withGroups ? 'devices.companions.createTeammate' : 'devices.companionProfile.create');
  const groupLabel = t('groupChat.create.title');
  const entry = (kind: CreateKind, hosts: readonly RemoteResourceHostTarget[]): NativePullDownAction => ({
    id: hosts.length === 1 ? `${kind}:${hosts[0]!.deviceId}` : kind,
    title: kind === 'bot' ? botLabel : groupLabel,
    image: kind === 'bot' ? 'person.crop.circle.badge.plus' : 'person.2',
    ...(hosts.length > 1 ? { subactions: hosts.map((host) => ({ id: `${kind}:${host.deviceId}`, title: host.deviceName })) } : {}),
  });
  const withMenu = withGroups || !!onInvite || !!onNewBuddySet;
  const menuActions: NativePullDownAction[] = withMenu
    ? [...(ordered.length ? [entry('bot', ordered)] : []), ...(withGroups ? [entry('group', orderedGroups)] : [])]
    : ordered.map((target) => ({ id: target.deviceId, title: target.deviceName }));
  if (onNewBuddySet) menuActions.push({ id: 'buddy-set', title: mobileBuddySetCopy(t).new });
  if (onInvite) menuActions.push({ id: 'invitation-section', title: '', displayInline: true,
    subactions: [{ id: 'invite', title: t('groupChat.invitation.entry'), image: 'link' }] });
  const onMenu = (id: string) => {
    if (!isCurrent()) return;
    if (id === 'buddy-set') { onNewBuddySet?.(); return; }
    if (id === 'invite') { onInvite?.(); return; }
    if (!withMenu) { start('bot', id); return; }
    const split = id.indexOf(':');
    if (split > 0) start(id.slice(0, split) as CreateKind, id.slice(split + 1));
  };
  const label = withMenu ? t('devices.companions.createMenu') : botLabel;
  const needsMenu = withMenu || targets.length > 1;
  const press = () => {
    if (!withMenu && !targets.length) Alert.alert(label, t('devices.companions.noCreateHosts'));
    else if (!needsMenu) start('bot', targets[0]!.deviceId);
    else if (!usesNativePullDownMenu()) setChoosing(true);
  };
  const fallbackChoices: Choice[] = [
    ...ordered.map((host) => ({ kind: 'bot' as const, host })),
    ...(withGroups ? orderedGroups.map((host) => ({ kind: 'group' as const, host })) : []),
  ];
  const choiceLabel = (choice: Choice) => {
    if (!withMenu) return choice.host.deviceName;
    const verb = choice.kind === 'bot' ? botLabel : groupLabel;
    return (choice.kind === 'bot' ? ordered : orderedGroups).length > 1 ? `${verb} · ${choice.host.deviceName}` : verb;
  };
  const groupOpen = open?.kind === 'group' ? open : null;
  const menu = needsMenu && menuActions.length > 0;
  const renderTrigger = (button: ReactElement) => menu
    ? <NativePullDownMenu actions={menuActions} onAction={onMenu} testID="teammates.createMenu">{button}</NativePullDownMenu>
    : button;
  const sheets = <>
    <CompanionSheet visible={choosing} title={label} testID="teammates.createChooser"
      onClose={() => { clearDeferred(pendingAction); setChoosing(false); }}
      onClosed={() => {
        const action = takeDeferred(pendingAction);
        if (!action || !isCurrent()) return;
        if (action.kind === 'create') start(action.choice.kind, action.choice.host.deviceId);
        else if (action.kind === 'invite') onInvite?.();
        else onNewBuddySet?.();
      }}>
      {fallbackChoices.map((choice) => <CompanionSettingsRow key={`${choice.kind}:${choice.host.deviceId}`} icon={null} label={choiceLabel(choice)}
        testID={`teammates.createChooser.${choice.kind}.${choice.host.deviceId}`}
        onPress={() => { setDeferred(pendingAction, { kind: 'create', choice }); setChoosing(false); }} />)}
      {onNewBuddySet ? <CompanionSettingsRow icon={null} label={mobileBuddySetCopy(t).new} testID="teammates.createChooser.buddySet"
        onPress={() => { setDeferred(pendingAction, { kind: 'buddySet' }); setChoosing(false); }} /> : null}
      {onInvite ? <CompanionSettingsRow icon={null} label={t('groupChat.invitation.entry')} testID="teammates.invite"
        onPress={() => { if (isCurrent()) { setDeferred(pendingAction, { kind: 'invite' }); setChoosing(false); } }} /> : null}
    </CompanionSheet>
    {open?.kind === 'bot' ? <CompanionCreateSheet visible={visible} deviceId={open.host.deviceId} deviceName={open.host.deviceName}
      collectionId={TEAMMATE_COLLECTION_ID} online={targets.some((target) => target.deviceId === open.host.deviceId)}
      onClose={() => setVisible(false)} onCreated={(ref) => { receipt.current = ref; }}
      onClosed={() => {
        const ref = receipt.current; receipt.current = null;
        if (ref && mounted.current && currentAccount.current === account) onCreated(open.host, ref);
      }} /> : null}
    {withGroups ? <BotGroupCreateSheet visible={visible && !!groupOpen} host={groupOpen?.host ?? null}
      online={!!groupOpen && groupTargets.some((target) => target.deviceId === groupOpen.host.deviceId)}
      onClose={() => setVisible(false)}
      onCreated={(groupId) => { groupReceipt.current = groupId; }}
      onClosed={() => {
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

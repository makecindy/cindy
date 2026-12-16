import { Alert } from 'react-native';
import type { TFunction } from 'i18next';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';

type ForkCapabilities = Awaited<ReturnType<MobileMakerTransport['getForkCapabilities']>>;

export function showForkConfirmation(options: {
  t: TFunction;
  title: string;
  ordinaryDescription: string;
  isLead: boolean;
  capabilities?: ForkCapabilities;
  onSelect: (team?: true | 'handoff') => void | Promise<void>;
}) {
  const { t, isLead, capabilities, onSelect } = options;
  const team = capabilities?.forkTeamContext;
  const members = capabilities?.handoffMembers;
  const description = team ? t('session.screen.forkTeamDescription')
    : isLead ? t('session.screen.forkTeamPreviewUnavailable') : options.ordinaryDescription;
  const handoff = members?.length
    ? t('session.screen.forkTeamHandoff', { members: members.join(t('message.pluginInvocation.listSeparator')) }) : '';
  let selected = false;
  const select = (choice?: true | 'handoff') => {
    if (selected) return;
    selected = true;
    return onSelect(choice);
  };
  Alert.alert(options.title, handoff ? description + '\n\n' + handoff : description, [
    { text: t('session.screen.forkCancel'), style: 'cancel' },
    { text: t(isLead ? 'session.screen.forkOrdinary' : 'session.screen.forkConfirm'), onPress: () => select() },
    ...(team ? [{ text: t('session.screen.forkTeam'), onPress: () => select(handoff ? 'handoff' : true) }] : []),
  ]);
}

import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { BotGroupRemoteChatData } from '@cindy/maker-shared/botGroupChat';
import {
  groupAssistantComputerOptions,
  type GroupAssistantComputerOption,
} from '@cindy/maker-shared/botGroupPresentation';
import type { BotGroupMenuOption } from './BotGroupMenu';
import { useRemoteDeviceDirectory, useRemoteDeviceIdentity } from './remoteSessionStore';

type AssistantComputerGroup = Pick<
  BotGroupRemoteChatData,
  'assistantComputers' | 'assistantDeviceId'
>;

export function useAssistantComputerOptions(group: AssistantComputerGroup): {
  computers: GroupAssistantComputerOption[] | undefined;
  menuOptionsFor: (selectedId: string | null | undefined) => BotGroupMenuOption[];
  formatTriggerLabel: (computer: GroupAssistantComputerOption) => string;
} {
  const { t } = useTranslation();
  // Guard against unit test mocks that only stub `useRemoteDeviceIdentity`.
  const directorySnapshot = typeof useRemoteDeviceDirectory === 'function' ? useRemoteDeviceDirectory() : null;
  const fallbackIdentity = useRemoteDeviceIdentity();
  const directory = directorySnapshot?.devices ?? fallbackIdentity;
  const registeredIds = useMemo(
    () =>
      directorySnapshot?.authoritative
        ? new Set(directorySnapshot.devices.map((device) => device.deviceId))
        : null,
    [directorySnapshot],
  );
  const unnamed = t('devices.cloudCompanion.unknownDevice');
  const thisComputer = t('groupChat.groupSettings.thisComputer');

  const computers = useMemo(
    () =>
      groupAssistantComputerOptions(group.assistantComputers, directory, unnamed, {
        registeredIds,
        selectedId: group.assistantDeviceId,
      }),
    [group.assistantComputers, group.assistantDeviceId, directory, registeredIds, unnamed],
  );

  const menuOptionsFor = (selectedId: string | null | undefined): BotGroupMenuOption[] =>
    (computers ?? []).map((computer) => ({
      id: computer.id,
      title: computer.name,
      ...(computer.isSelf ? { subtitle: thisComputer } : {}),
      selected: computer.id === selectedId,
    }));

  const formatTriggerLabel = (computer: GroupAssistantComputerOption): string =>
    computer.isSelf ? `${computer.name} · ${thisComputer}` : computer.name;

  return { computers, menuOptionsFor, formatTriggerLabel };
}

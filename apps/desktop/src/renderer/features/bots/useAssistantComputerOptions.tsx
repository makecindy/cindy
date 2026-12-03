import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  groupAssistantComputerOptions,
  type GroupAssistantComputerOption,
} from '@cindy/maker-shared/botGroupPresentation';
import { Badge } from '@/components/ui/badge';
import type { SelectOption } from '@/components/ui/select';
import {
  useDeviceLinkDeviceList,
  useRegisteredDeviceIds,
} from '@/features/device-link/useDeviceLinkDeviceList';
import type { BotGroupSummary } from '../../../shared/botGroupChat';

type AssistantComputerGroup = Pick<
  BotGroupSummary,
  'assistantComputers' | 'assistantDeviceId' | 'assistantSelfDeviceId'
>;

export function useAssistantComputerOptions(group: AssistantComputerGroup): {
  computers: GroupAssistantComputerOption[] | undefined;
  selectOptions: SelectOption[];
  triggerAdornmentFor: (deviceId: string | null | undefined) => ReactNode;
} {
  const { t } = useTranslation();
  const directory = useDeviceLinkDeviceList();
  // Guard against unit test mocks that only stub `useDeviceLinkDeviceList`.
  const registeredIds = typeof useRegisteredDeviceIds === 'function' ? useRegisteredDeviceIds() : null;
  const unnamed = t('bots.cloud.unknownDevice');
  const thisComputer = t('bots.groupChat.server.settings.thisComputer');

  const computers = useMemo(
    () =>
      groupAssistantComputerOptions(group.assistantComputers, directory, unnamed, {
        registeredIds,
        selectedId: group.assistantDeviceId,
        selfDeviceId: group.assistantSelfDeviceId,
      }),
    [
      group.assistantComputers,
      group.assistantDeviceId,
      group.assistantSelfDeviceId,
      directory,
      registeredIds,
      unnamed,
    ],
  );

  const selectOptions = useMemo<SelectOption[]>(
    () =>
      (computers ?? []).map(computer => ({
        value: computer.id,
        label: computer.name,
        title: computer.isSelf ? `${computer.name} · ${thisComputer}` : computer.name,
        endAdornment: computer.isSelf ? <Badge size="xs">{thisComputer}</Badge> : undefined,
      })),
    [computers, thisComputer],
  );

  const triggerAdornmentFor = (deviceId: string | null | undefined) => {
    if (!deviceId || !computers) return undefined;
    return computers.find(computer => computer.id === deviceId)?.isSelf ? (
      <Badge size="xs">{thisComputer}</Badge>
    ) : undefined;
  };

  return { computers, selectOptions, triggerAdornmentFor };
}

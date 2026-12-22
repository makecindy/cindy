import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import {
  cloudComputerActions,
  openCloudComputerPage,
  useCloudComputerEntry,
  type CloudComputerEntry,
} from '@/features/device-link/cloudComputerEntry';
import { toast } from '@/lib/toast';
import { remoteControlSettings } from './RemoteControlSection.settings-search';

export function CloudComputerRow({
  entry: providedEntry,
  hasMachines = false,
}: {
  entry?: CloudComputerEntry | null;
  hasMachines?: boolean;
} = {}) {
  const { t } = useTranslation();
  const fetchedEntry = useCloudComputerEntry(providedEntry === undefined);
  const entry = providedEntry !== undefined ? providedEntry : fetchedEntry;
  if (!entry) return null;
  const actions = hasMachines
    ? 'canAdd' in entry && entry.canAdd
      ? (['addCloud'] as const)
      : []
    : cloudComputerActions(entry);
  if (actions.length === 0) return null;
  return (
    <SettingsCard>
      <SettingsRow
        title={t(remoteControlSettings.cloudComputer.titleKey)}
        hint={t(
          hasMachines
            ? 'settings.remoteControl.cloudComputer.hint.add'
            : `settings.remoteControl.cloudComputer.hint.${entry.action}`,
        )}
        wrap
        trailing={
          <div className="flex shrink-0 flex-wrap gap-2">
            {actions.map((action) => (
              <Button
                key={action}
                data-setting-id={remoteControlSettings.cloudComputer.id}
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  void openCloudComputerPage(entry, action).catch(() =>
                    toast.error(t('settings.remoteControl.cloudComputer.openFailed')),
                  );
                }}
              >
                {t(`settings.remoteControl.cloudComputer.actions.${action}`)}
              </Button>
            ))}
          </div>
        }
      />
    </SettingsCard>
  );
}

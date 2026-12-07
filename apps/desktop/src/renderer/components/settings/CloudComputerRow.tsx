/**
 * CloudComputerRow —— 「远程连接 → 我的设备」里的「云主机」一行。
 * ---------------------------------------------------------------------------
 * 用户裁决(2026-11-25,2026-11-27 纠正):云主机的添加和管理放在设备管理里,侧栏机器范围菜单
 * 不再放云主机入口。开通、进度以及开关机、续费、重装和删除都在网页上完成;通过
 * features/device-link/cloudComputerEntry 读取入口,没有入口的账号整行不显示。开好的云主机
 * 作为普通设备出现在设备列表里。
 */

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
  /** Optional shared entry read by parent so RemoteControlSection does not fetch twice. */
  entry?: CloudComputerEntry | null;
  /** True once Cloud Computer cards are already rendered above; suppresses redundant 「管理云主机」 row. */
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

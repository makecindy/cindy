import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AppFrame, mountPage, subscription } from '../../ui-page/harness';
import { Button } from '../../../src/renderer/components/ui/button';
import { DeviceSwitcherPill } from '../../../src/renderer/components/new-chat/DeviceSwitcherPill';
import { MachineSwitcherMenu } from '../../../src/renderer/features/cc-agent/sidebar/MachineSwitcherMenu';
import { DeviceManagementCards } from '../../../src/renderer/features/remote-device/DeviceManagementCards';
import { DeviceStatusModal } from '../../../src/renderer/features/remote-device/DeviceStatusModal';
import { openDeviceStatusModal } from '../../../src/renderer/features/remote-device/deviceStatusModalStore';
import { useDeviceLinkSettings } from '../../../src/renderer/hooks/useDeviceLinkSettings';
import { usePeerLinks } from '../../../src/renderer/features/remote-connection-v2/usePeerLinks';

function DeviceInstancePage() {
  const { t } = useTranslation();
  const settings = useDeviceLinkSettings();
  const peerLinks = usePeerLinks();
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const selectable = (settings.devices ?? []).filter((device) => !device.isSelf && device.remoteControlEnabled);
  return (
    <AppFrame sidebar={<div className="px-4 py-3"><MachineSwitcherMenu /></div>}>
      <div className="min-w-0 flex-1 p-6" data-ui-page-subject data-testid="device-list">
        <div className="mb-4 flex justify-end gap-3">
          <DeviceSwitcherPill devices={selectable} value={selectable[0]?.deviceId ?? null}
            onChange={() => {}} open={switcherOpen} onOpenChange={setSwitcherOpen} />
          <Button onClick={() => openDeviceStatusModal({ tab: 'devices' })} data-testid="open-status">
            {t('remoteDevice.menu.devicesStatus')}
          </Button>
        </div>
        <DeviceManagementCards s={settings} peerLinks={peerLinks} relayName="Official" />
      </div>
      <DeviceStatusModal onOpenReleaseNotes={() => {}} />
    </AppFrame>
  );
}

void mountPage({
  route: '/cc-agent/new',
  host: {
    appVersion: '0.1.190',
    clientEndpoints: { websiteUrl: 'https://cindy.example.test' },
    getAutoUpdateSettings: async () => ({ autoRelaunchOnIdle: true }),
    localNetwork: { status: async () => ({ access: 'granted' }), onChanged: subscription('localNetwork') },
    remoteDesktop: {
      state: async () => ({ enabled: true }),
      permissions: async () => ({ screenRecording: 'granted', accessibility: 'granted' }),
    },
    unattendedService: { active: false },
  },
  render: () => <DeviceInstancePage />,
});

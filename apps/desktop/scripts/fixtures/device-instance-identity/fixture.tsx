import { useTranslation } from 'react-i18next';
import { AppFrame, mountPage } from '../../ui-page/harness';
import { Button } from '../../../src/renderer/components/ui/button';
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
  return (
    <AppFrame sidebar={<div className="px-4 py-3"><MachineSwitcherMenu /></div>}>
      <main className="min-w-0 flex-1 p-6" data-ui-page-subject>
        <div className="mb-4 flex justify-end">
          <Button onClick={() => openDeviceStatusModal({ tab: 'devices' })} data-testid="open-status">
            {t('remoteDevice.statusModal.title')}
          </Button>
        </div>
        <DeviceManagementCards s={settings} peerLinks={peerLinks} relayName="Official" presentation="settings" />
      </main>
      <DeviceStatusModal />
    </AppFrame>
  );
}

void mountPage({ route: '/cc-agent/new', render: () => <DeviceInstancePage /> });

import { forbid, mountPage, subscription } from '../../ui-page/harness';
import { UpdateBanner } from '../../../src/renderer/components/sidebar/UpdateBanner';

void mountPage({
  host: {
    appVersion: '1.3.0',
    getUpdateStatus: async () => ({ status: 'ready', version: '1.4.0' }),
    onUpdateStatus: subscription('onUpdateStatus'),
    anyActivityBlockingRelaunch: async () => false,
    relaunchToUpdate: forbid('relaunchToUpdate'),
  },
  render: () => (
    <aside className="flex h-screen flex-col justify-end bg-sidebar">
      <UpdateBanner isCollapsed={false} />
    </aside>
  ),
});

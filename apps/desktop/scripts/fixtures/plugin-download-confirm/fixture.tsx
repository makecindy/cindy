import { mountPage, subscription } from '../../ui-page/harness';
import { GhostConfirmDialogHost } from '../../../src/renderer/cindy-brain/GhostConfirmDialogHost';

void mountPage({
  host: { ghosts: { onConfirmRequest: subscription('download-confirm'), resolveConfirm: async () => ({ handled: true }) } },
  render: () => <GhostConfirmDialogHost />,
});

/**
 * Organization plugin author IPC: colleague / department picker for the visibility audience and
 * the author's own plugin management (#1541). Desktop-only: these screens live in desktop
 * dialogs and pages, so the channels are not on the device-link allowlist.
 */
import { ipcMain } from 'electron';
import { z } from 'zod';

import { PluginProtocolError } from '@cindy/plugin-protocol';

import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { organizationReviewUpdates } from '../plugin-contributions/reviewUpdates.js';
import { createPluginAuthorApi } from './host.js';
import { createPluginAuthorManagementHandlers, createPluginAuthorPickerHandlers, mapPluginAuthorError } from './handlersCore.js';

export { createPluginAuthorManagementHandlers, createPluginAuthorPickerHandlers, mapPluginAuthorError } from './handlersCore.js';

let registered = false;

export function registerPluginAuthorIpc(): void {
  if (registered) return;
  registered = true;
  const handlers = createPluginAuthorPickerHandlers(createPluginAuthorApi);
  const management = createPluginAuthorManagementHandlers(createPluginAuthorApi);
  const handle = (name: string, action: (raw: unknown) => unknown) => {
    ipcMain.handle(`plugin-author:${name}`, async (event, raw: unknown) => {
      assertTrustedAppRendererEvent(event);
      try {
        return await action(raw);
      } catch (error) {
        if (error instanceof z.ZodError || error instanceof PluginProtocolError) {
          throwIpcError('INVALID_PARAMS', 'Invalid plugin author request');
        }
        mapPluginAuthorError(error);
      }
    });
  };
  handle('departments', () => handlers.departments());
  handle('department-members', handlers.departmentMembers);
  handle('search-colleagues', handlers.searchColleagues);
  handle('lookup-colleagues', handlers.lookupColleagues);
  handle('list-plugins', management.listPlugins);
  handle('review-updates', () => organizationReviewUpdates());
  handle('plugin', management.plugin);
  handle('update-plugin', management.updatePlugin);
  handle('cancel-review', management.cancelReview);
  handle('releases', management.releases);
  handle('maintainers', management.maintainers);
  handle('add-maintainer', management.addMaintainer);
  handle('remove-maintainer', management.removeMaintainer);
}

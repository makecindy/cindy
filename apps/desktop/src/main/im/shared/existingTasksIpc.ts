import { ipcMain } from 'electron';

import {
  parseImExistingTaskIds,
  type ImExistingTasksFollowResult,
  type ImExistingTasksView,
} from '../../../shared/imExistingTasks.js';
import { activeOwnerScopeKey } from '../../appSessionState.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { assertOwnerScopeSettledForWrite } from '../ownerScopedStorage.js';
import { followImDefaultsForTasks, listImExistingTasks } from './existingTasksCore.js';

export function registerImExistingTasksIpc(): void {
  ipcMain.handle(MAKER_INVOKE.IM_EXISTING_TASKS_LIST, async (event): Promise<ImExistingTasksView> => {
    assertTrustedAppRendererEvent(event);
    return listImExistingTasks();
  });
  ipcMain.handle(
    MAKER_INVOKE.IM_EXISTING_TASKS_FOLLOW_DEFAULT,
    async (event, payload: unknown): Promise<ImExistingTasksFollowResult> => {
      assertTrustedAppRendererEvent(event);
      const ownerScopeKey = activeOwnerScopeKey();
      let ids: string[];
      try {
        ids = parseImExistingTaskIds(payload);
      } catch {
        throwIpcError('INVALID_PARAMS', 'invalid IM task ids');
      }
      return followImDefaultsForTasks(ids, () => assertOwnerScopeSettledForWrite(ownerScopeKey));
    },
  );
}

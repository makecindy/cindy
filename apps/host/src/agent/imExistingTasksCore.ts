import {
  followImDefaultsForTasks,
  listImExistingTasks,
} from '../../../desktop/src/main/im/shared/existingTasksCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  parseImExistingTaskIds,
  type ImExistingTasksFollowResult,
  type ImExistingTasksView,
} from '../../../desktop/src/shared/imExistingTasks.js';
import type { ImColdSettingsScope } from './imColdSettingsCore.js';

type Scope = Pick<ImColdSettingsScope, 'assertCurrent' | 'readDbSnapshot' | 'owner'>;

function captureCheck(scope: Scope): () => void {
  const db = scope.readDbSnapshot();
  const check = () => {
    scope.assertCurrent();
    if (!db || db.userId !== scope.owner.dataOwnerId || scope.readDbSnapshot() !== db) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };
  check();
  return check;
}

export function createImExistingTasksCore() {
  return {
    async list(scope: Scope): Promise<ImExistingTasksView> {
      const check = captureCheck(scope);
      const view = await listImExistingTasks();
      check();
      return view;
    },
    async followDefault(scope: Scope, payload: unknown): Promise<ImExistingTasksFollowResult> {
      let ids: string[];
      try {
        ids = parseImExistingTaskIds(payload);
      } catch {
        throwIpcError('INVALID_PARAMS', 'invalid IM task ids');
      }
      const check = captureCheck(scope);
      const result = await followImDefaultsForTasks(ids, check);
      check();
      return result;
    },
  };
}

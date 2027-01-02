import type { ConfirmOptions, useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

export type BulkSessionConfirm = ReturnType<typeof useConfirmDialog>['confirm'];

export function beginBulkSessionAction(confirmDialog: BulkSessionConfirm) {
  const owner = getDataOwnerGeneration();
  const isCurrent = () => isDataOwnerGenerationCurrent(owner);

  async function confirm(options: ConfirmOptions) {
    if (!isCurrent()) return false;
    const controller = new AbortController();
    const unsubscribe = subscribeDataOwnerGeneration(() => controller.abort());
    try {
      return await confirmDialog(options, controller.signal);
    } finally {
      unsubscribe();
    }
  }

  return { confirm, isCurrent };
}

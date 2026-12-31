import { useLayoutEffect, useRef, useState } from 'react';
import {
  cancelActiveSortable,
  isSortableCancellationRequested,
  SortableList,
  type SortableListProps,
} from '@/components/sidebar/SortableList';
import type { WorkerInfo } from '../hooks/useWorkers';

export const WORKER_MENU_SORT_SCOPE = 'orca-worker-menu';
export const WORKER_TAB_SORT_SCOPE = 'orca-worker-tabs';

export function cancelWorkerSort(scope: string) {
  cancelActiveSortable(`[data-sortable-scope="${scope}"]`);
}

export function WorkerSortableList({
  items,
  sortScope,
  onDragActiveChange,
  ...props
}: Omit<SortableListProps<WorkerInfo>, 'getId'> & { sortScope: string }) {
  const [dragItems, setDragItems] = useState<readonly WorkerInfo[] | null>(null);
  const dragging = useRef(false);

  useLayoutEffect(() => {
    if (!dragItems) return;
    if (dragItems.length !== items.length ||
        dragItems.some((worker, index) => worker.workerId !== items[index]?.workerId)) {
      cancelWorkerSort(sortScope);
    }
  }, [dragItems, items, sortScope]);

  useLayoutEffect(() => {
    const cancelPointer = () => {
      if (dragging.current && !isSortableCancellationRequested()) cancelWorkerSort(sortScope);
    };
    document.addEventListener('pointercancel', cancelPointer, true);
    return () => {
      document.removeEventListener('pointercancel', cancelPointer, true);
      if (dragging.current) cancelWorkerSort(sortScope);
    };
  }, [sortScope]);

  return (
    <SortableList
      {...props}
      items={dragItems ?? items}
      getId={(worker) => worker.workerId}
      sortScope={sortScope}
      onDragActiveChange={(active) => {
        dragging.current = active;
        setDragItems(active ? items : null);
        onDragActiveChange?.(active);
      }}
    />
  );
}

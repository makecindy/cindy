import { useCallback, useRef, useState } from 'react';
import type { TaskTagsPage } from './TaskTags';

export const TAG_SWATCH = { row: 22, picker: 28 } as const;

export function useTaskTagsNativePage() {
  const [page, setPage] = useState<TaskTagsPage | null>(null);
  const [backDisabled, setBackDisabled] = useState(false);
  const [sorting, setSorting] = useState(false);
  const backRef = useRef<() => void>(() => {});
  const onPageChange = useCallback(
    (next: TaskTagsPage | null, back: () => void, blocked = false) => {
      backRef.current = back;
      setPage(next);
      setBackDisabled(blocked);
    },
    [],
  );
  const back = useCallback(() => backRef.current(), []);
  return { page, back, backDisabled, onPageChange, sorting, onSortingChange: setSorting };
}

export function taskTagsPageTitle(page: TaskTagsPage, t: (key: string) => string) {
  return t(
    page === 'add'
      ? 'taskTags.add'
      : page === 'edit'
        ? 'taskTags.editTitle'
        : page === 'delete'
          ? 'taskTags.delete'
          : 'taskTags.title',
  );
}

export function taskTagMoveTarget(from: number, destination: number) {
  return destination > from ? destination - 1 : destination;
}

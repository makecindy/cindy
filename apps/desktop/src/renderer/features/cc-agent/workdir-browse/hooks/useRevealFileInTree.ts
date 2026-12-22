import { useCallback, type RefObject } from 'react';

import type { FileTreeViewHandle } from '../FileTreeView';
import type { UseFileTreeReturn } from './useFileTree';

export function useRevealFileInTree(
  tree: UseFileTreeReturn,
  fileTreeRef: RefObject<FileTreeViewHandle | null>,
): (relPath: string) => Promise<void> {
  return useCallback(
    async (relPath: string) => {
      if (!relPath) return;
      await tree.expandToPath(relPath);
      await new Promise<void>((resolve) =>
        window.requestAnimationFrame(() =>
          window.requestAnimationFrame(() => resolve()),
        ),
      );
      fileTreeRef.current?.scrollToPath(relPath);
    },
    [tree, fileTreeRef],
  );
}

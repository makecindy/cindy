import { lazy } from 'react';
import { pickFileIcon } from '@/components/ui/file-type-icon';
import { FolderTree } from 'lucide-react';
import type { TFunction } from 'i18next';

import { registerTabKind } from '../../registry';
import type { TabKindPlugin } from '../../types';

const FileBrowserBody = lazy(() =>
  import('./FileBrowserBody').then((module) => ({ default: module.FileBrowserBody })),
);

export interface FileBrowserState {
  selectedFilePath: string | null;
  previewHtmlPath?: string | null;
  currentDirectory?: string;
  revealDirPath?: string | null;
  revealDirNonce?: number;
  revealFilePath?: string | null;
  revealFileNonce?: number;
  externalFilePath?: string | null;
  externalFileNonce?: number;
}

const DEFAULT_STATE: FileBrowserState = {
  selectedFilePath: null,
};

function FileBrowserTabPillTitle({
  state,
  t,
}: {
  state: FileBrowserState;
  t: TFunction;
}) {
  if (!state.selectedFilePath) {
    return <>{t('rightSidebar.tabs.kinds.fileBrowser')}</>;
  }
  const slash = state.selectedFilePath.lastIndexOf('/');
  const basename = slash < 0 ? state.selectedFilePath : state.selectedFilePath.slice(slash + 1);
  return <>{basename}</>;
}

function FileBrowserTabPillIcon({ state }: { state: FileBrowserState }) {
  const Icon = state.selectedFilePath ? pickFileIcon(state.selectedFilePath) : FolderTree;
  return <Icon size={13} />;
}

const plugin: TabKindPlugin<FileBrowserState> = {
  kind: 'file-browser',
  menu: {
    kind: 'file-browser',
    labelKey: 'rightSidebar.tabs.kinds.fileBrowser',
    descriptionKey: 'rightSidebar.tabs.descriptions.fileBrowser',
    icon: FolderTree,
    order: 10,
    enabled: true,
  },
  TabPillTitle: FileBrowserTabPillTitle,
  TabPillIcon: FileBrowserTabPillIcon,
  TabBody: FileBrowserBody,
  defaultState: () => ({ ...DEFAULT_STATE }),
  hydrateState: (raw): FileBrowserState => {
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_STATE };
    const obj = raw as Record<string, unknown>;
    const path = obj.selectedFilePath;
    return {
      selectedFilePath: typeof path === 'string' ? path : null,
      ...(typeof path === 'string' && obj.previewHtmlPath === path ? { previewHtmlPath: path } : {}),
      ...(typeof obj.currentDirectory === 'string' ? { currentDirectory: obj.currentDirectory } : {}),
      ...(typeof obj.revealDirPath === 'string' && obj.revealDirPath
        ? { revealDirPath: obj.revealDirPath }
        : {}),
      ...(typeof obj.revealDirNonce === 'number' ? { revealDirNonce: obj.revealDirNonce } : {}),
      ...(typeof obj.revealFilePath === 'string' && obj.revealFilePath
        ? { revealFilePath: obj.revealFilePath }
        : {}),
      ...(typeof obj.revealFileNonce === 'number' ? { revealFileNonce: obj.revealFileNonce } : {}),
      ...(typeof obj.externalFilePath === 'string' && obj.externalFilePath
        ? { externalFilePath: obj.externalFilePath }
        : {}),
      ...(typeof obj.externalFileNonce === 'number'
        ? { externalFileNonce: obj.externalFileNonce }
        : {}),
    };
  },
};

registerTabKind(plugin as unknown as TabKindPlugin, import.meta.hot);

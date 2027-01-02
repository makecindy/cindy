import { lazy } from 'react';
import { pickFileIcon } from '@/components/ui/file-type-icon';
import { FolderTree } from 'lucide-react';
import { basename, dirname } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { isPdfPath } from '@/features/cc-agent/workdir-browse/lib/pdfExt';

import { registerTabKind } from '../../registry';
import { getBucket } from '../../store';
import { useTabGroupHost } from '../../tabGroupHost';
import type { TabKindPlugin, TabPillRenderProps } from '../../types';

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

function FileBrowserTabPillTitle({ state, sessionId, active, t }: TabPillRenderProps<FileBrowserState>) {
  const host = useTabGroupHost();
  const path = state.selectedFilePath;
  if (!path) return <>{t('rightSidebar.tabs.kinds.fileBrowser')}</>;
  const name = basename(path);
  if (
    !sessionId || host?.sessionId !== sessionId || !host.workdir || host.remoteHostId ||
    host.deviceLinkDeviceId || state.externalFilePath || !isPdfPath(name)
  ) return <>{name}</>;

  const directory = dirname(path);
  const duplicate = directory && getBucket(sessionId).tabs.some((tab) => {
    if (tab.kind !== 'file-browser') return false;
    const other = tab.state as FileBrowserState | null;
    const candidate = other?.selectedFilePath;
    return !other?.externalFilePath && typeof candidate === 'string' && candidate !== path && basename(candidate) === name;
  });
  if (!duplicate) return <span data-keep-tab-visible={active || undefined}>{name}</span>;
  return (
    <span data-keep-tab-visible={active || undefined} title={path} className="flex min-w-0 items-center gap-1.5">
      <span className="truncate">{name}</span>
      <span className="max-w-[40%] shrink-0 truncate text-[var(--text-tertiary)]">{directory}</span>
    </span>
  );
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

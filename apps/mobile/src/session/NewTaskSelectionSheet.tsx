import type { ReactElement } from 'react';
export interface NewTaskSelectionSheetProps {
  page: 'device' | 'workspace' | 'directory' | null;
  workspaceTitle?: string;
  browseLabel?: string;
  directoryInput?: ReactElement;
  directoryInputValue?: string;
  directoryInputPlaceholder?: string;
  onDirectoryInputChange?(value: string): void;
  onDirectoryInputSubmit?(): void;
  workspaceLoading?: boolean;
  workspaceListIncomplete?: boolean;
  workspaceListRefreshing?: boolean;
  onRetryWorkspaceList?(): void;
  busy: boolean;
  devices: readonly { deviceId: string; name?: string }[];
  selectedDeviceId: string;
  workspaces: readonly { title: string; workingDir: string; disabled?: boolean; exists?: boolean; removable?: boolean }[];
  onRemoveWorkspace?(path: string): void;
  workspaces: readonly { title: string; workingDir: string; disabled?: boolean }[];
  workspaceQuery?: string;
  workspaceSearchPlaceholder?: string;
  onWorkspaceSearchChange?(query: string): void;
  workspaceKind: string;
  workingDir: string;
  path: string;
  parent: string | null;
  drives: readonly { name: string; path: string; current: boolean }[];
  entries: readonly { name: string; path: string }[];
  loading: boolean;
  error: string | null;
  actionError?: string | null;
  showHidden: boolean;
  onClose(): void;
  onClosed?(): void;
  onBack(): void;
  onDevice(id: string): void;
  onDialogue(): void;
  onProject(path: string): void;
  onBrowse(): void;
  onEnter(path: string): void;
  onChoose(path: string): void;
  onShowHidden(value: boolean): void;
}

export function NewTaskSelectionSheet(_props: NewTaskSelectionSheetProps) {
  return null;
}

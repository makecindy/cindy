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
  /** Host capability loading for workspace choices; directory reads use loading. */
  workspaceLoading?: boolean;
  /**
   * The host project catalog is still being read. The candidate list is incomplete
   * until then, so an empty search result is not a conclusion the user should see.
   */
  workspaceCatalogPending?: boolean;
  busy: boolean;
  devices: readonly { deviceId: string; name?: string }[];
  selectedDeviceId: string;
  workspaces: readonly { title: string; workingDir: string; disabled?: boolean; exists?: boolean; removable?: boolean }[];
  onRemoveWorkspace?(path: string): void;
  /** Searchable projects; callers may omit the search props for directory-only pickers. */
  workspaceQuery?: string;
  workspaceSearchPlaceholder?: string;
  onWorkspaceSearchChange?(query: string): void;
  workspaceKind: string;
  workingDir: string;
  path: string;
  parent: string | null;
  /** Windows 被控端的盘符切换项;少于两个时为空,不显示。 */
  drives: readonly { name: string; path: string; current: boolean }[];
  entries: readonly { name: string; path: string }[];
  loading: boolean;
  error: string | null;
  /** A failed action leaves an already loaded directory selectable. */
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

// Native platforms resolve their platform-specific sheet; web retains inline controls.
export function NewTaskSelectionSheet(_props: NewTaskSelectionSheetProps) {
  return null;
}

export interface SidebarProjectFolder {
  id: string;
  name: string;
  collapsed: boolean;
  projectKeys: readonly string[];
}

export const PROJECT_FOLDER_NAME_LIMIT = 80;

export type SidebarProjectFolderChange =
  | { kind: 'create'; id: string; name: string; projectKey: string }
  | { kind: 'rename'; id: string; name: string }
  | { kind: 'remove'; id: string }
  | { kind: 'move'; id: string | null; projectKey: string }
  | { kind: 'collapse'; ids: readonly string[]; collapsed: boolean };

export function readProjectFolders(raw: string | null): SidebarProjectFolder[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const ids = new Set<string>();
    const projects = new Set<string>();
    return value.flatMap((folder: Partial<SidebarProjectFolder> | null) => {
      if (!folder || typeof folder.id !== 'string' || !folder.id || ids.has(folder.id)
        || typeof folder.name !== 'string' || !folder.name.trim() || !Array.isArray(folder.projectKeys)) {
        return [];
      }
      ids.add(folder.id);
      const projectKeys = folder.projectKeys.filter((key): key is string => {
        if (typeof key !== 'string' || !key || projects.has(key)) return false;
        projects.add(key);
        return true;
      });
      return [{
        id: folder.id,
        name: folder.name.trim().slice(0, PROJECT_FOLDER_NAME_LIMIT),
        collapsed: folder.collapsed === true,
        projectKeys,
      }];
    });
  } catch {
    return [];
  }
}

export function changeProjectFolders(
  folders: readonly SidebarProjectFolder[],
  change: SidebarProjectFolderChange,
): readonly SidebarProjectFolder[] {
  switch (change.kind) {
    case 'create': {
      const name = change.name.trim().slice(0, PROJECT_FOLDER_NAME_LIMIT);
      if (!name || folders.some((folder) => folder.id === change.id)) return folders;
      return [...changeProjectFolders(folders, { kind: 'move', id: null, projectKey: change.projectKey }), {
        id: change.id, name, collapsed: false, projectKeys: [change.projectKey],
      }];
    }
    case 'rename': {
      const name = change.name.trim().slice(0, PROJECT_FOLDER_NAME_LIMIT);
      return name ? updateFolder(folders, change.id, (folder) =>
        folder.name === name ? folder : { ...folder, name },
      ) : folders;
    }
    case 'remove':
      return folders.some((folder) => folder.id === change.id)
        ? folders.filter((folder) => folder.id !== change.id)
        : folders;
    case 'move': {
      const from = folders.find((folder) => folder.projectKeys.includes(change.projectKey));
      const to = change.id === null ? null : folders.find((folder) => folder.id === change.id);
      if ((change.id !== null && !to) || (from?.id ?? null) === (to?.id ?? null)) return folders;
      return folders.map((folder) => {
        if (folder.id === from?.id) {
          return { ...folder, projectKeys: folder.projectKeys.filter((key) => key !== change.projectKey) };
        }
        if (folder.id === to?.id) {
          return { ...folder, collapsed: false, projectKeys: [...folder.projectKeys, change.projectKey] };
        }
        return folder;
      });
    }
    case 'collapse': {
      const ids = new Set(change.ids);
      const needsChange = (folder: SidebarProjectFolder) => ids.has(folder.id) && folder.collapsed !== change.collapsed;
      return folders.some(needsChange)
        ? folders.map((folder) => needsChange(folder) ? { ...folder, collapsed: change.collapsed } : folder)
        : folders;
    }
  }
}

function updateFolder(
  folders: readonly SidebarProjectFolder[],
  id: string,
  update: (folder: SidebarProjectFolder) => SidebarProjectFolder,
): readonly SidebarProjectFolder[] {
  const folder = folders.find((item) => item.id === id);
  if (!folder) return folders;
  const next = update(folder);
  return next === folder ? folders : folders.map((item) => item === folder ? next : item);
}

export function projectFolderByProjectKey(folders: readonly SidebarProjectFolder[]): ReadonlyMap<string, SidebarProjectFolder> {
  return new Map(folders.flatMap((folder) => folder.projectKeys.map((key) => [key, folder] as const)));
}

export type ProjectFolderRow<T> =
  | { kind: 'item'; item: T }
  | { kind: 'folder'; folder: SidebarProjectFolder; items: T[] };

export function groupProjectFolderRows<T>(
  items: readonly T[],
  folderForItem: (item: T) => SidebarProjectFolder | undefined,
): ProjectFolderRow<T>[] {
  const rows: ProjectFolderRow<T>[] = [];
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const folder = folderForItem(item);
    if (!folder) {
      rows.push({ kind: 'item', item });
      continue;
    }
    const group = groups.get(folder.id);
    if (group) {
      group.push(item);
    } else {
      const items = [item];
      groups.set(folder.id, items);
      rows.push({ kind: 'folder', folder, items });
    }
  }
  return rows;
}

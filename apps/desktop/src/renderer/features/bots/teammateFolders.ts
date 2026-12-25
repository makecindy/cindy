import { useEffect, useState } from 'react';
import { readSidebarOwnerStorage, sidebarOwnerStorageKey, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';

const KEY = 'sidebar.teammateFolders.v1';

export interface TeammateFolder {
  id: string;
  name: string;
  members: string[];
  collapsed: boolean;
}

export type FolderChange =
  | { type: 'create'; name: string; member: string }
  | { type: 'move'; id: string | null; member: string }
  | { type: 'rename'; id: string; name: string }
  | { type: 'toggle' | 'remove'; id: string };

function readFolders(ownerId: string | null): TeammateFolder[] {
  const raw = readSidebarOwnerStorage(KEY, ownerId);
  if (!raw) return [];
  try {
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    const ids = new Set<string>();
    const assigned = new Set<string>();
    const folders: TeammateFolder[] = [];
    for (const item of data) {
      if (!item || typeof item.id !== 'string' || !item.id || ids.has(item.id)
        || typeof item.name !== 'string' || !item.name.trim() || !Array.isArray(item.members)) continue;
      ids.add(item.id);
      const members = item.members.filter((key: unknown) => {
        if (typeof key !== 'string' || !key || assigned.has(key)) return false;
        assigned.add(key);
        return true;
      });
      folders.push({ id: item.id, name: item.name.trim(), members, collapsed: item.collapsed === true });
    }
    return folders;
  } catch {
    return [];
  }
}

export function folderNameTaken(folders: TeammateFolder[], name: string, exceptId?: string) {
  return folders.some(folder => folder.id !== exceptId && folder.name.toLowerCase() === name.trim().toLowerCase());
}

export function changeFolders(folders: TeammateFolder[], change: FolderChange): TeammateFolder[] | null {
  if ('id' in change && change.id !== null && !folders.some(folder => folder.id === change.id)) return null;
  if ('name' in change && (!change.name.trim() || folderNameTaken(folders, change.name,
    change.type === 'rename' ? change.id : undefined))) return null;
  switch (change.type) {
    case 'remove':
      return folders.filter(folder => folder.id !== change.id);
    case 'toggle':
      return folders.map(folder => folder.id === change.id ? { ...folder, collapsed: !folder.collapsed } : folder);
    case 'rename':
      return folders.map(folder => folder.id === change.id ? { ...folder, name: change.name.trim() } : folder);
    case 'create':
    case 'move': {
      const next = folders.map(folder => {
        const members = folder.members.filter(key => key !== change.member);
        if (change.type === 'move' && folder.id === change.id) {
          return { ...folder, members: [...members, change.member], collapsed: false };
        }
        return { ...folder, members };
      });
      if (change.type === 'create') {
        next.push({ id: crypto.randomUUID(), name: change.name.trim(), members: [change.member], collapsed: false });
      }
      return next;
    }
  }
}

export function useTeammateFolders(ownerId: string | null) {
  const [state, setState] = useState(() => ({ ownerId, folders: readFolders(ownerId) }));
  useEffect(() => {
    const refresh = () => setState({ ownerId, folders: readFolders(ownerId) });
    refresh();
    if (!ownerId) return;
    const key = sidebarOwnerStorageKey(KEY, ownerId);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === key) refresh();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [ownerId]);

  function save(change: FolderChange) {
    if (!ownerId) return false;
    const next = changeFolders(readFolders(ownerId), change);
    if (!next || !writeSidebarOwnerStorage(KEY, ownerId, JSON.stringify(next))) return false;
    window.dispatchEvent(new StorageEvent('storage', { key: sidebarOwnerStorageKey(KEY, ownerId) }));
    return true;
  }
  return { folders: state.ownerId === ownerId ? state.folders : [], save };
}

export function partitionTeammates<T>(entries: T[], folders: TeammateFolder[], memberKey: (entry: T) => string | null) {
  const sections = folders.map(folder => ({ folder, entries: [] as T[] }));
  if (!sections.length) return { sections, ungrouped: entries };
  const byMember = new Map<string, T[]>();
  for (const section of sections) {
    for (const member of section.folder.members) byMember.set(member, section.entries);
  }
  const ungrouped: T[] = [];
  for (const entry of entries) {
    const key = memberKey(entry);
    const target = key ? byMember.get(key) : undefined;
    (target ?? ungrouped).push(entry);
  }
  return { sections, ungrouped };
}

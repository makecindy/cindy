import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
import { cloudCompanionAt } from './companionCloudPresentation';
import { isCindyDeviceBot } from './cindyDeviceRoster';
import { taskBotKey } from './remoteBotRoster';

export interface TeammateFolder {
  id: string;
  name: string;
  parentId: string | null;
  collapsed: boolean;
}

export interface TeammateOrganization {
  folders: TeammateFolder[];
  membership: Record<string, string>;
  pins: string[];
  legacyUnpinned: string[];
}

export const emptyTeammateOrganization: TeammateOrganization = {
  folders: [], membership: {}, pins: [], legacyUnpinned: [],
};

export type TeammateOrganizationAction =
  | { type: 'create'; folder: TeammateFolder }
  | { type: 'rename'; id: string; name: string }
  | { type: 'move-folder'; id: string; parentId: string | null }
  | { type: 'delete'; id: string }
  | { type: 'toggle'; id: string }
  | { type: 'reveal'; id: string }
  | { type: 'move-buddy'; key: string; folderId: string | null }
  | { type: 'pin'; key: string; pinned: boolean; legacy: readonly string[] }
  | { type: 'reorder'; key: string; adjacent: string; legacy: readonly string[] };

export function teammateOrganizationKey(
  bot: { id: string; deviceId?: string; templateId?: string },
  cloud: CompanionCloudSnapshot,
): string {
  if (isCindyDeviceBot(bot)) return JSON.stringify(['cindy']);
  const actor = cloudCompanionAt(cloud, bot.deviceId ?? cloud.selfDeviceId ?? undefined, bot.id);
  if (actor) return JSON.stringify(['cloud', actor.id, null]);
  return taskBotKey(bot);
}

export function teammateFolderPath(folders: readonly TeammateFolder[], id: string | null | undefined): TeammateFolder[] {
  const path: TeammateFolder[] = [];
  const seen = new Set<string>();
  while (id) {
    const folder = folders.find(item => item.id === id);
    if (!folder || seen.has(id)) return [];
    path.push(folder);
    seen.add(id);
    id = folder.parentId;
  }
  return path.reverse();
}

export function teammatePinnedKeys(state: TeammateOrganization, legacy: readonly string[]): string[] {
  return [...new Set([...state.pins, ...legacy.filter(key => !state.legacyUnpinned.includes(key))])];
}

export function teammateCanMoveFolder(folders: readonly TeammateFolder[], id: string, parentId: string | null): boolean {
  if (parentId === null) return true;
  const path = teammateFolderPath(folders, parentId);
  return path.length > 0 && !path.some(folder => folder.id === id);
}

function availableName(folders: readonly TeammateFolder[], id: string, parentId: string | null, name: string): boolean {
  const normalized = name.trim().toLocaleLowerCase();
  return normalized.length > 0 && name.trim().length <= 40 && !folders.some(folder =>
    folder.id !== id && folder.parentId === parentId && folder.name.toLocaleLowerCase() === normalized);
}

export function reduceTeammateOrganization(state: TeammateOrganization, action: TeammateOrganizationAction): TeammateOrganization {
  const { folders } = state;
  if (action.type === 'move-buddy') {
    if (action.folderId !== null && !folders.some(folder => folder.id === action.folderId)) return state;
    const membership = { ...state.membership };
    if (action.folderId === null) delete membership[action.key];
    else membership[action.key] = action.folderId;
    return { ...state, membership };
  }
  if (action.type === 'pin' || action.type === 'reorder') {
    const pins = teammatePinnedKeys(state, action.legacy);
    if (action.type === 'pin') {
      if (pins.includes(action.key) === action.pinned) return state;
      return {
        ...state,
        pins: action.pinned ? [...pins, action.key] : pins.filter(key => key !== action.key),
        legacyUnpinned: action.pinned
          ? state.legacyUnpinned.filter(key => key !== action.key)
          : [...new Set([...state.legacyUnpinned, action.key])],
      };
    }
    const from = pins.indexOf(action.key);
    const to = pins.indexOf(action.adjacent);
    if (from < 0 || to < 0 || from === to) return state;
    pins[from] = action.adjacent;
    pins[to] = action.key;
    return { ...state, pins };
  }
  if (action.type === 'create') {
    const { folder } = action;
    if (folders.some(item => item.id === folder.id) ||
      !teammateCanMoveFolder(folders, folder.id, folder.parentId) ||
      !availableName(folders, folder.id, folder.parentId, folder.name)) return state;
    return { ...state, folders: [...folders, { ...folder, name: folder.name.trim() }] };
  }
  const folder = folders.find(item => item.id === action.id);
  if (!folder) return state;
  if (action.type === 'delete') {
    return {
      ...state,
      folders: folders.filter(item => item.id !== folder.id)
        .map(item => item.parentId === folder.id ? { ...item, parentId: folder.parentId } : item),
      membership: Object.fromEntries(Object.entries(state.membership).filter(([, id]) => id !== folder.id)),
    };
  }
  if (action.type === 'reveal') {
    const path = new Set(teammateFolderPath(folders, action.id).map(item => item.id));
    return { ...state, folders: folders.map(item => path.has(item.id) ? { ...item, collapsed: false } : item) };
  }
  let next: TeammateFolder;
  switch (action.type) {
    case 'toggle': next = { ...folder, collapsed: !folder.collapsed }; break;
    case 'rename':
      if (!availableName(folders, folder.id, folder.parentId, action.name)) return state;
      next = { ...folder, name: action.name.trim() };
      break;
    case 'move-folder':
      if (!teammateCanMoveFolder(folders, folder.id, action.parentId) ||
        !availableName(folders, folder.id, action.parentId, folder.name)) return state;
      next = { ...folder, parentId: action.parentId };
      break;
  }
  return { ...state, folders: folders.map(item => item.id === folder.id ? next : item) };
}

/** Reject corrupt or newer records so a user action cannot overwrite them. */
export function parseTeammateOrganization(raw: string | null): TeammateOrganization | null {
  if (raw === null) return emptyTeammateOrganization;
  try {
    const { folders, membership, pins, legacyUnpinned }: TeammateOrganization = JSON.parse(raw);
    if (!Array.isArray(folders) || !Array.isArray(pins) || !Array.isArray(legacyUnpinned) ||
        !membership || typeof membership !== 'object' || Array.isArray(membership)) return null;
    if (!folders.every(folder => folder && typeof folder.id === 'string' && folder.id &&
      typeof folder.name === 'string' && folder.name.trim() &&
      (folder.parentId === null || typeof folder.parentId === 'string') && typeof folder.collapsed === 'boolean')) return null;
    const ids = new Set(folders.map(folder => folder.id));
    if (ids.size !== folders.length || folders.some(folder => !teammateFolderPath(folders, folder.id).length) ||
      Object.values(membership).some(id => !ids.has(id)) ||
      [...pins, ...legacyUnpinned].some(key => typeof key !== 'string' || !key)) return null;
    return { folders, membership, pins, legacyUnpinned };
  } catch { return null; }
}

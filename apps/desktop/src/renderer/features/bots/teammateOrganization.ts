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

const MAX_TEAMMATE_FOLDER_DEPTH = 3;
const MAX_TEAMMATE_FOLDER_NAME_LENGTH = 40;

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
  const actor = cloudCompanionAt(cloud, bot.deviceId ?? cloud.selfDeviceId ?? undefined, bot.id);
  if (actor) return JSON.stringify(['cloud', actor.id, null]);
  if (isCindyDeviceBot(bot)) return JSON.stringify(['cindy']);
  return taskBotKey(bot);
}

/** Only the verified home and the exact roster ID can claim a device-scoped record. */
export function teammateCloudOrganizationAliases(cloud: CompanionCloudSnapshot): ReadonlyMap<string, string> {
  const aliases = new Map<string, string>();
  const ambiguous = new Set<string>();
  if (!cloud.enabled) return aliases;
  for (const actor of cloud.actors) {
    const deviceId = actor.homeDeviceId;
    if (!deviceId || !actor.id || !actor.externalId) continue;
    const canonical = JSON.stringify(['cloud', actor.id, null]);
    const sources = [taskBotKey({ id: actor.externalId, deviceId })];
    if (deviceId === cloud.selfDeviceId) sources.unshift(taskBotKey({ id: actor.externalId }));
    for (const source of sources) {
      if (aliases.has(source) && aliases.get(source) !== canonical) ambiguous.add(source);
      aliases.set(source, canonical);
    }
  }
  for (const source of ambiguous) aliases.delete(source);
  return aliases;
}

export function migrateTeammateOrganizationKeys(
  state: TeammateOrganization,
  aliases: ReadonlyMap<string, string>,
): TeammateOrganization {
  if (!aliases.size) return state;
  const activeAliases = [...aliases].filter(([key]) => Object.hasOwn(state.membership, key) ||
    state.pins.includes(key) || state.legacyUnpinned.includes(key));
  if (!activeAliases.length) return state;
  const membership = { ...state.membership };
  const explicitPins = new Set([...state.pins, ...state.legacyUnpinned].filter(key => !aliases.has(key)));
  const pins = new Set(state.pins.filter(key => !aliases.has(key)));
  const unpinned = new Set(state.legacyUnpinned.filter(key => !aliases.has(key)));
  for (const [source, target] of activeAliases) {
    if (Object.hasOwn(membership, source)) {
      membership[target] ??= membership[source]!;
      delete membership[source];
    }
    if (explicitPins.has(target)) continue;
    if (state.pins.includes(source)) pins.add(target);
    else if (state.legacyUnpinned.includes(source)) unpinned.add(target);
  }
  const keepPinOrder = (keys: readonly string[], accepted: Set<string>) => [...new Set(keys.flatMap(key => {
    const target = aliases.get(key);
    if (target && explicitPins.has(target)) return [];
    const resolved = target ?? key;
    return accepted.has(resolved) ? [resolved] : [];
  }))];
  for (const key of pins) unpinned.delete(key);
  return { ...state, membership, pins: keepPinOrder(state.pins, pins),
    legacyUnpinned: keepPinOrder(state.legacyUnpinned, unpinned) };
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
  return [...new Set([...state.pins, ...legacy.filter(key => !state.legacyUnpinned.includes(key))])]
    .filter(key => !key.startsWith('["chat-group",'));
}

export function teammateCanMoveFolder(folders: readonly TeammateFolder[], id: string | null, parentId: string | null): boolean {
  const path = teammateFolderPath(folders, parentId);
  if ((parentId !== null && !path.length) || path.some(folder => folder.id === id)) return false;
  const remainingLevels = MAX_TEAMMATE_FOLDER_DEPTH - path.length;
  if (remainingLevels < 1) return false;
  if (id === null) return true;

  let layer = new Set([id]);
  for (let depth = 0; depth < remainingLevels && layer.size; depth += 1) {
    const parents = layer;
    layer = new Set(folders.filter(folder => folder.parentId !== null && parents.has(folder.parentId)).map(folder => folder.id));
  }
  return layer.size === 0;
}

function normalizedFolderName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function availableName(folders: readonly TeammateFolder[], id: string, parentId: string | null, name: string): boolean {
  const normalized = normalizedFolderName(name);
  return normalized.length > 0 && name.trim().length <= MAX_TEAMMATE_FOLDER_NAME_LENGTH && !folders.some(folder =>
    folder.id !== id && folder.parentId === parentId && normalizedFolderName(folder.name) === normalized);
}

function promoteTeammateFolders(
  folders: readonly TeammateFolder[],
  parentId: string | null,
  shouldPromote: (folder: TeammateFolder) => boolean,
): TeammateFolder[] {
  const taken = new Set(folders.filter(folder => folder.parentId === parentId)
    .map(folder => normalizedFolderName(folder.name)));
  // Reserve the children's original names before assigning suffixes in folder order.
  const childNames = new Set(folders.filter(shouldPromote)
    .map(folder => normalizedFolderName(folder.name)));
  return folders.map(folder => {
    if (!shouldPromote(folder)) return folder;
    const originalName = folder.name.trim();
    let name = originalName;
    if (taken.has(normalizedFolderName(name)) || name.length > MAX_TEAMMATE_FOLDER_NAME_LENGTH) {
      for (let number = 2; ; number += 1) {
        const suffix = ' (' + number + ')';
        const stem = originalName.slice(0, MAX_TEAMMATE_FOLDER_NAME_LENGTH - suffix.length)
          .replace(/[\uD800-\uDBFF]$/, '').trimEnd();
        name = stem + suffix;
        const candidate = normalizedFolderName(name);
        if (!taken.has(candidate) && !childNames.has(candidate)) break;
      }
    }
    taken.add(normalizedFolderName(name));
    return { ...folder, parentId, name };
  });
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
      !teammateCanMoveFolder(folders, null, folder.parentId) ||
      !availableName(folders, folder.id, folder.parentId, folder.name)) return state;
    return { ...state, folders: [...folders, { ...folder, name: folder.name.trim() }] };
  }
  const folder = folders.find(item => item.id === action.id);
  if (!folder) return state;
  if (action.type === 'delete') {
    return {
      ...state,
      folders: promoteTeammateFolders(folders.filter(item => item.id !== folder.id), folder.parentId,
        item => item.parentId === folder.id),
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
    if (ids.size !== folders.length ||
      Object.values(membership).some(id => !ids.has(id)) ||
      [...pins, ...legacyUnpinned].some(key => typeof key !== 'string' || !key)) return null;
    const liftedIds = new Set<string>();
    for (const folder of folders) {
      const depth = teammateFolderPath(folders, folder.id).length;
      if (!depth) return null;
      // Older builds allowed deeper trees. Lift each overflowing branch intact, preserving all IDs and memberships.
      if (depth > 1 && (depth - 1) % MAX_TEAMMATE_FOLDER_DEPTH === 0) liftedIds.add(folder.id);
    }
    const normalizedFolders = liftedIds.size ? promoteTeammateFolders(folders, null, folder => liftedIds.has(folder.id)) : folders;
    return { folders: normalizedFolders, membership, pins, legacyUnpinned };
  } catch { return null; }
}

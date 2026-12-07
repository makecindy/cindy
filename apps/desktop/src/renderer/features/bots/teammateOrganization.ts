import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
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
  folderEdits?: Record<string, number>;
  pinEdits?: Record<string, number>;
  pinOrderEdits?: Record<string, number>;
  verifiedAliases?: Record<string, string>;
  singletonCindyDeviceKey?: string;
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
  | { type: 'reorder'; key: string; adjacent: string; legacy: readonly string[]; visiblePins?: readonly string[] };

type OrganizationBuddy = { id: string; deviceId?: string; templateId?: string };
export const LEGACY_CINDY_ORGANIZATION_KEY = JSON.stringify(['cindy']);

/** A merged row can reuse one member's settings without copying them to its other devices. */
export function mergedCindyOrganizationKey(state: TeammateOrganization, memberKeys: readonly string[]): string {
  const hasOrganization = (key: string) => Object.hasOwn(state.membership, key) || Object.hasOwn(state.folderEdits ?? {}, key) ||
    state.pins.includes(key) || state.legacyUnpinned.includes(key);
  if (hasOrganization(LEGACY_CINDY_ORGANIZATION_KEY)) return LEGACY_CINDY_ORGANIZATION_KEY;
  const organized = [...new Set(memberKeys)].filter(hasOrganization);
  return organized.length === 1 ? organized[0]! : LEGACY_CINDY_ORGANIZATION_KEY;
}

export function singletonCindyKey(local: readonly OrganizationBuddy[], remote: readonly OrganizationBuddy[]): string | undefined {
  const candidates = new Set([...local, ...remote].filter(isCindyDeviceBot).map(taskBotKey));
  return candidates.size === 1 ? candidates.values().next().value : undefined;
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
  const { membership, pins, legacyUnpinned, folderEdits = {}, pinEdits = {} } = state;
  const pinned = new Map(pins.map((key, index) => [key, index]));
  const unpinned = new Set(legacyUnpinned);
  const folderSources = new Map<string, string>();
  const pinSources = new Map<string, string>();
  const nextMembership = { ...membership };
  const nextFolderEdits = { ...folderEdits };
  const nextPinEdits = { ...pinEdits };

  for (const [source, target] of aliases) {
    if (Object.hasOwn(membership, source) || Object.hasOwn(folderEdits, source)) {
      const current = folderSources.get(target) ?? target;
      const hasCurrent = Object.hasOwn(membership, current) || Object.hasOwn(folderEdits, current);
      const newer = (folderEdits[source] ?? 0) > (folderEdits[current] ?? 0);
      folderSources.set(target, !hasCurrent || newer ? source : current);
      delete nextMembership[source];
      delete nextFolderEdits[source];
    }
    if (pinned.has(source) || unpinned.has(source)) {
      const current = pinSources.get(target) ?? target;
      const hasCurrent = pinned.has(current) || unpinned.has(current);
      const newer = (pinEdits[source] ?? 0) > (pinEdits[current] ?? 0);
      // Keep the old pin order when only unversioned device records conflict.
      const legacyPinWins = current !== target && !pinEdits[source] && !pinEdits[current] &&
        (pinned.get(source) ?? Infinity) < (pinned.get(current) ?? Infinity);
      pinSources.set(target, !hasCurrent || newer || legacyPinWins ? source : current);
      delete nextPinEdits[source];
    }
  }
  if (!folderSources.size && !pinSources.size) return state;

  for (const [target, source] of folderSources) {
    if (Object.hasOwn(membership, source)) nextMembership[target] = membership[source]!;
    else delete nextMembership[target];
    if (Object.hasOwn(folderEdits, source)) nextFolderEdits[target] = folderEdits[source]!;
  }
  for (const [target, source] of pinSources) {
    if (Object.hasOwn(pinEdits, source)) nextPinEdits[target] = pinEdits[source]!;
  }
  const remapPins = (keys: readonly string[]) => [...new Set(keys.flatMap(key => {
    const target = aliases.get(key) ?? key;
    const winner = pinSources.get(target);
    return winner === undefined || winner === key ? [target] : [];
  }))];
  const nextPins = remapPins(pins);
  const nextPinned = new Set(nextPins);
  const pinOrderEdits = reconcileTeammatePinOrder(state, aliases, pinSources, nextPins);
  return { ...state, membership: nextMembership, pins: nextPins,
    legacyUnpinned: remapPins(legacyUnpinned).filter(key => !nextPinned.has(key)),
    ...(Object.keys(nextFolderEdits).length ? { folderEdits: nextFolderEdits } : {}),
    ...(Object.keys(nextPinEdits).length ? { pinEdits: nextPinEdits } : {}),
    ...(pinOrderEdits ? { pinOrderEdits } : {}),
  };
}

function reconcileTeammatePinOrder(
  state: TeammateOrganization,
  aliases: ReadonlyMap<string, string>,
  pinSources: ReadonlyMap<string, string>,
  pins: string[],
): Record<string, number> | undefined {
  if (!state.pinOrderEdits) return undefined;
  const pinned = new Set(pins);
  const edits = new Map<string, { source: string; revision: number; index: number }>();
  state.pins.forEach((source, index) => {
    const revision = state.pinOrderEdits?.[source];
    const target = aliases.get(source) ?? source;
    if (!revision || !pinned.has(target) || revision <= (state.pinEdits?.[pinSources.get(target) ?? target] ?? 0)) return;
    const previous = edits.get(target);
    if (!previous || revision > previous.revision || (revision === previous.revision && source === target)) {
      edits.set(target, { source, revision, index });
    }
  });

  // Replay the newer relative order in the canonical slots, keeping other pins in place.
  const deviceRevisions = new Set([...edits].flatMap(([target, edit]) => edit.source === target ? [] : [edit.revision]));
  const moved = new Map([...edits].filter(([, edit]) => deviceRevisions.has(edit.revision)));
  const ordered = [...moved].sort(([, a], [, b]) => a.index - b.index).map(([key]) => key);
  let slot = 0;
  pins.forEach((key, index) => {
    if (moved.has(key)) pins[index] = ordered[slot++]!;
  });
  return Object.fromEntries([...edits].map(([key, edit]) => [key, edit.revision]));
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

function nextOrganizationEdit(state: TeammateOrganization): number {
  return [...Object.values(state.folderEdits ?? {}), ...Object.values(state.pinEdits ?? {}), ...Object.values(state.pinOrderEdits ?? {})]
    .reduce((latest, edit) => Math.max(latest, edit), 0) + 1;
}

export function reduceTeammateOrganization(state: TeammateOrganization, action: TeammateOrganizationAction): TeammateOrganization {
  const { folders } = state;
  if (action.type === 'move-buddy') {
    if (action.folderId !== null && !folders.some(folder => folder.id === action.folderId)) return state;
    const membership = { ...state.membership };
    // The edit number records an explicit move to Ungrouped after membership is removed.
    if (action.folderId === null) delete membership[action.key];
    else membership[action.key] = action.folderId;
    return { ...state, membership, folderEdits: { ...state.folderEdits, [action.key]: nextOrganizationEdit(state) } };
  }
  if (action.type === 'pin' || action.type === 'reorder') {
    const pins = teammatePinnedKeys(state, action.legacy);
    if (action.type === 'pin') {
      if (pins.includes(action.key) === action.pinned) return state;
      return {
        ...state,
        pins: action.pinned ? [...pins, action.key] : pins.filter(key => key !== action.key),
        pinEdits: { ...state.pinEdits, [action.key]: nextOrganizationEdit(state) },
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
    const edit = nextOrganizationEdit(state);
    // Unverified device entries can still share slots with their stored cloud entries.
    // Record the visible peers so verification can recover their relative order too.
    const pinOrderEdits = { ...state.pinOrderEdits, [action.key]: edit, [action.adjacent]: edit };
    const pinned = new Set(pins);
    for (const key of action.visiblePins ?? []) {
      if (pinned.has(key)) pinOrderEdits[key] = edit;
    }
    return { ...state, pins, pinOrderEdits };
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
    const removedMembers = Object.keys(state.membership).filter(key => state.membership[key] === folder.id);
    const edit = nextOrganizationEdit(state);
    return {
      ...state,
      folders: promoteTeammateFolders(folders.filter(item => item.id !== folder.id), folder.parentId,
        item => item.parentId === folder.id),
      membership: Object.fromEntries(Object.entries(state.membership).filter(([, id]) => id !== folder.id)),
      ...(removedMembers.length ? { folderEdits: { ...state.folderEdits, ...Object.fromEntries(removedMembers.map(key => [key, edit])) } } : {}),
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

function validOrganizationEdits(edits: unknown): edits is Record<string, number> | undefined {
  return edits === undefined || (edits !== null && typeof edits === 'object' && !Array.isArray(edits) &&
    Object.values(edits).every(edit => Number.isSafeInteger(edit) && edit > 0));
}

/** Reject corrupt or newer records so a user action cannot overwrite them. */
export function parseTeammateOrganization(raw: string | null): TeammateOrganization | null {
  if (raw === null) return emptyTeammateOrganization;
  try {
    const { folders, membership, pins, legacyUnpinned, folderEdits, pinEdits, pinOrderEdits, verifiedAliases,
      singletonCindyDeviceKey }: TeammateOrganization = JSON.parse(raw);
    if (!validOrganizationEdits(folderEdits) || !validOrganizationEdits(pinEdits) || !validOrganizationEdits(pinOrderEdits) ||
        !Array.isArray(folders) || !Array.isArray(pins) || !Array.isArray(legacyUnpinned) ||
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
    const savedAliases = verifiedAliases && typeof verifiedAliases === 'object' && !Array.isArray(verifiedAliases) &&
      Object.values(verifiedAliases).every(value => typeof value === 'string' && value.startsWith('["cloud",')) ? verifiedAliases : undefined;
    return { folders: normalizedFolders, membership, pins, legacyUnpinned,
      ...(savedAliases ? { verifiedAliases: savedAliases } : {}),
      ...(typeof singletonCindyDeviceKey === 'string' ? { singletonCindyDeviceKey } : {}),
      ...(pinOrderEdits ? { pinOrderEdits } : {}),
      ...(folderEdits ? { folderEdits } : {}), ...(pinEdits ? { pinEdits } : {}) };
  } catch { return null; }
}

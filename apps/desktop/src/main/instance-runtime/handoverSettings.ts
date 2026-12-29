import fs from 'node:fs';
import path from 'node:path';

import { splitSettingsValues } from '../setup-migration/plan.js';
import { SETUP_SETTINGS_GROUPS, type SetupSettingsGroup } from '../setup-migration/settingsGroups.js';

export const HANDOVER_SETTINGS_FILE = 'portable-settings.v1.json';
export const HANDOVER_SETTINGS_DIRECTORY = 'handover';
export const HANDOVER_INBOX_DIRECTORY = 'handover-inbox';
const MAX_BYTES = 256 * 1024;
const NOT_FOR_HANDOVER: ReadonlySet<string> = new Set(['autoUpdate', 'updateChannel']);

export interface HandoverSettingsSnapshot {
  version: 1;
  groups: Record<string, Record<string, unknown>>;
}

const portableGroups = (groups: readonly SetupSettingsGroup[], platform: NodeJS.Platform) =>
  groups.filter((group) => !NOT_FOR_HANDOVER.has(group.id) && (!group.platforms || group.platforms.includes(platform)));

export function collectHandoverSettings(
  groups: readonly SetupSettingsGroup[] = SETUP_SETTINGS_GROUPS,
  platform: NodeJS.Platform = process.platform,
): HandoverSettingsSnapshot {
  const out: HandoverSettingsSnapshot['groups'] = {};
  for (const group of portableGroups(groups, platform)) {
    let values: Record<string, unknown>;
    try {
      values = group.settings.readCustomized();
    } catch {
      continue;
    }
    if (Object.keys(values).length > 0) out[group.id] = values;
  }
  return { version: 1, groups: out };
}

function collectHandoverSettingsStrict(
  groups: readonly SetupSettingsGroup[],
  platform: NodeJS.Platform,
): HandoverSettingsSnapshot {
  const out: HandoverSettingsSnapshot['groups'] = {};
  for (const group of portableGroups(groups, platform)) {
    const values = group.settings.readCustomized();
    if (Object.keys(values).length > 0) out[group.id] = values;
  }
  return { version: 1, groups: out };
}

export function writeHandoverSettings(
  ownerDirectory: string,
  groups: readonly SetupSettingsGroup[] = SETUP_SETTINGS_GROUPS,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const body = JSON.stringify(collectHandoverSettingsStrict(groups, platform));
  if (Buffer.byteLength(body) > MAX_BYTES) return false;
  const directory = path.join(ownerDirectory, HANDOVER_SETTINGS_DIRECTORY);
  const file = path.join(directory, HANDOVER_SETTINGS_FILE);
  try {
    if (fs.readFileSync(file, 'utf8') === body) return false;
  } catch {
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, body, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
    }
    throw error;
  }
  return true;
}

function parseSnapshot(raw: string): HandoverSettingsSnapshot | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const snapshot = value as Partial<HandoverSettingsSnapshot> | null;
  if (!snapshot || snapshot.version !== 1 || !snapshot.groups || typeof snapshot.groups !== 'object' || Array.isArray(snapshot.groups)) return null;
  for (const values of Object.values(snapshot.groups)) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) return null;
  }
  return snapshot as HandoverSettingsSnapshot;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined;
}

function isMissingPathError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function removeEntryBestEffort(directory: string): void {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch {
  }
}

function persistRemainingSnapshot(file: string, groups: HandoverSettingsSnapshot['groups']): void {
  const body = JSON.stringify({ version: 1, groups });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, body, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
    }
  }
}

interface ApplyHandoverInboxResult {
  applied: string[];
  complete: boolean;
}

async function applyHandoverInboxDetailed(
  userDataDirectory: string,
  groups: readonly SetupSettingsGroup[] = SETUP_SETTINGS_GROUPS,
  platform: NodeJS.Platform = process.platform,
  isCurrent?: () => boolean,
): Promise<ApplyHandoverInboxResult> {
  if (isCurrent && !isCurrent()) return { applied: [], complete: false };
  const inbox = path.join(userDataDirectory, HANDOVER_INBOX_DIRECTORY);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(inbox, { withFileTypes: true });
  } catch (error) {
    return { applied: [], complete: isMissingPathError(error) };
  }
  const known = new Map(portableGroups(groups, platform).map((group) => [group.id, group]));
  const assertWritable = isCurrent
    ? () => {
        if (!isCurrent()) throw new Error('Handover owner changed');
      }
    : undefined;
  const applied = new Set<string>();
  let complete = true;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (isCurrent && !isCurrent()) {
      complete = false;
      break;
    }
    const directory = path.join(inbox, entry.name);
    if (!entry.isDirectory()) {
      removeEntryBestEffort(directory);
      continue;
    }
    const file = path.join(directory, HANDOVER_SETTINGS_FILE);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (isMissingPathError(error)) removeEntryBestEffort(directory);
      else complete = false;
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_BYTES) {
      removeEntryBestEffort(directory);
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (isMissingPathError(error)) removeEntryBestEffort(directory);
      else complete = false;
      continue;
    }
    const snapshot = parseSnapshot(raw);
    if (!snapshot) {
      removeEntryBestEffort(directory);
      continue;
    }
    const groupEntries = Object.entries(snapshot.groups);
    const remaining: HandoverSettingsSnapshot['groups'] = {};
    let entryFailed = false;
    let ownerChanged = false;
    for (const [id, values] of groupEntries) {
      const group = known.get(id);
      if (!group) continue;
      if (isCurrent && !isCurrent()) {
        ownerChanged = true;
        break;
      }
      try {
        if (
          await group.settings.applyPatch(
            (customizedHere) => splitSettingsValues(values, customizedHere).apply,
            assertWritable,
          )
        ) {
          applied.add(id);
        }
      } catch {
        if (isCurrent && !isCurrent()) {
          ownerChanged = true;
          break;
        }
        entryFailed = true;
        remaining[id] = values;
      }
      if (isCurrent && !isCurrent()) {
        ownerChanged = true;
        break;
      }
    }
    if (ownerChanged) {
      complete = false;
      break;
    }
    if (entryFailed) {
      complete = false;
      if (Object.keys(remaining).length < groupEntries.length) {
        persistRemainingSnapshot(file, remaining);
      }
      continue;
    }
    try {
      fs.rmSync(directory, { recursive: true, force: true });
    } catch {
      complete = false;
    }
  }
  return { applied: [...applied], complete };
}

export async function applyHandoverInbox(
  userDataDirectory: string,
  groups: readonly SetupSettingsGroup[] = SETUP_SETTINGS_GROUPS,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  return (await applyHandoverInboxDetailed(userDataDirectory, groups, platform)).applied;
}

export function startCloudHandoverSettings(deps: {
  membershipId: string;
  activeOwnerId: () => string | null;
  ownerDirectory: () => string;
  userDataDirectory: () => string;
  warn: (message: string) => void;
  intervalMs?: number;
  groups?: readonly SetupSettingsGroup[];
  platform?: NodeJS.Platform;
}): () => void {
  let applied = false;
  let published = false;
  let running = false;
  let stopped = false;
  const isCurrent = () => !stopped && deps.activeOwnerId() === deps.membershipId;
  const groups = deps.groups ?? SETUP_SETTINGS_GROUPS;
  const platform = deps.platform ?? process.platform;
  const pass = async (): Promise<void> => {
    if (running || !isCurrent()) return;
    running = true;
    try {
      if (!applied) {
        const result = await applyHandoverInboxDetailed(deps.userDataDirectory(), groups, platform, isCurrent);
        if (!isCurrent()) return;
        if (!result.complete) {
          deps.warn('handover settings unavailable');
          return;
        }
        applied = true;
      }
      if (!isCurrent()) return;
      writeHandoverSettings(deps.ownerDirectory(), groups, platform);
      published = true;
    } catch {
      if (isCurrent()) deps.warn('handover settings unavailable');
    } finally {
      running = false;
    }
  };
  const early = setInterval(() => {
    if (applied && published) clearInterval(early);
    else void pass();
  }, 5_000);
  const steady = setInterval(() => void pass(), deps.intervalMs ?? 10 * 60_000);
  early.unref?.();
  steady.unref?.();
  void pass();
  return () => {
    stopped = true;
    clearInterval(early);
    clearInterval(steady);
    if (applied && deps.activeOwnerId() === deps.membershipId) {
      try {
        writeHandoverSettings(deps.ownerDirectory(), groups, platform);
      } catch {
        deps.warn('handover settings unavailable');
      }
    }
  };
}

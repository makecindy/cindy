/**
 * Whether a folder is the project of one of this account's teammates, and that teammate's state.
 * The path shape alone (@cindy/maker-shared/teammate-project) only labels a folder for display;
 * trusting a folder (no import prompt, runs skipped) needs it to be a real teammate project here.
 */
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { BotModelRoute } from '../../shared/botModelChain.js';

import { teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import { ownerScopedUserDataPath } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { botProfiles, botProfileVersions } from '../localDb/schema.js';
import { teammateWorkspaceDir } from '../maker-ipc/botProjectMemory.js';

/** `stopped`: the teammate is paused, archived or being deleted; `deleted`: it no longer exists. */
export type TeammateProjectState = 'active' | 'stopped' | 'deleted';

type OwnTeammateProject =
  | { botId: string; state: 'active' | 'stopped' }
  | { botId: null; state: 'deleted' };

function sameDir(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** null: not a teammate project of this account (an ordinary folder, whatever its path looks like). */
export async function readOwnTeammateProject(workingDir: string | null | undefined): Promise<OwnTeammateProject | null> {
  if (!workingDir || !teammateFolderOfProjectPath(workingDir)) return null;
  const root = ownerScopedUserDataPath();
  const rows = await getDbClient().drizzle
    .select({ id: botProfiles.id, status: botProfiles.status }).from(botProfiles);
  const row = rows.find(profile => sameDir(teammateWorkspaceDir(root, profile.id), workingDir));
  if (row) return { botId: row.id, state: row.status === 'active' || row.status === 'error' ? 'active' : 'stopped' };
  // Still in this account's teammates folder, but its teammate is gone.
  return sameDir(path.dirname(path.dirname(workingDir)), path.join(root, 'bots'))
    ? { botId: null, state: 'deleted' } : null;
}

export async function ownTeammateProjectState(workingDir: string | null | undefined): Promise<TeammateProjectState | null> {
  return (await readOwnTeammateProject(workingDir))?.state ?? null;
}

/** Read the current profile, never a schedule's creation-time model snapshot. */
export async function ownTeammateProjectPrimaryModel(workingDir: string,
  readModelChain: (config: Record<string, unknown>) => Promise<BotModelRoute[]>) {
  const root = ownerScopedUserDataPath();
  const db = getDbClient().drizzle;
  const rows = await db.select().from(botProfiles);
  const profile = rows.find(row => sameDir(teammateWorkspaceDir(root, row.id), workingDir));
  if (!profile || (profile.status !== 'active' && profile.status !== 'error'))
    throw new Error('schedule route unavailable: buddy is not active on this account');
  const [version] = await db.select().from(botProfileVersions).where(and(
    eq(botProfileVersions.botId, profile.id), eq(botProfileVersions.version, profile.currentVersion),
  )).limit(1);
  if (!version) throw new Error('schedule route unavailable: buddy profile is missing');
  const chain = await readModelChain(JSON.parse(version.capabilitiesJson));
  const route = chain[0];
  if (!route) throw new Error('schedule route unavailable: buddy has no primary model');
  return route;
}

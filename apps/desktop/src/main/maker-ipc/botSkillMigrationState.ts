import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger.js';

export const BOT_SKILL_SLOTS = ['disabled-skills', 'workspace/.agents/skills', 'skills'] as const;
const log = createLogger('maker-ipc:legacy-skills');
const metadataDirectory = '.cindy-skill-touches-v1';
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });

function checkedDirectory(directory: string, create = false): boolean {
  const existing = stat(directory);
  if (!existing && !create) return false;
  if (!existing) mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!stat(directory)?.isDirectory()) throw new Error('Invalid skill migration metadata directory');
  return true;
}

function touchDirectory(slot: string, slug: string, create = false): string | undefined {
  const metadata = path.join(slot, metadataDirectory);
  if (!checkedDirectory(metadata, create)) return undefined;
  const lower = slug.toLowerCase();
  if (slug.startsWith('.')) return undefined;
  const key = /^[a-z0-9][a-z0-9-]*$/.test(lower) ? lower : 'legacy_' + createHash('sha256').update(lower).digest('hex');
  const touch = path.join(metadata, key);
  return checkedDirectory(touch, create) ? touch : undefined;
}

export function botSkillSlot(home: string, slot: string, workspace?: string): [string, string] {
  return workspace && slot.startsWith('workspace/') ? [workspace, slot.slice('workspace/'.length)] : [home, slot];
}

export function isBotSkillTouched(home: string, slug: string, workspace?: string): boolean {
  return BOT_SKILL_SLOTS.some(slot => {
    let [directory, relative] = botSkillSlot(home, slot, workspace);
    for (const segment of relative.split('/')) {
      directory = path.join(directory, segment);
      if (!stat(directory)?.isDirectory()) return false;
    }
    const touch = touchDirectory(directory, slug);
    return !!touch && readdirSync(touch).length > 0;
  });
}

function recordTouch(directory: string) {
  try { writeFileSync(path.join(directory, 'touched'), '', { flag: 'wx', flush: true, mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

export function recordBotSkillTouch(slot: string, slug: string, deleted?: string): void {
  const touch = touchDirectory(slot, slug, true);
  if (!touch) throw new Error('Skill migration marker is unavailable');
  if (!deleted) { recordTouch(touch); return; }
  const tombstone = path.join(touch, 'deleted-' + randomUUID());
  renameSync(deleted, tombstone);
  try {
    recordTouch(touch);
    rmSync(tombstone, { recursive: true, force: true });
  } catch {
    log.warn('Skill deleted; retaining committed migration tombstone');
  }
}

export function logBotSkillMigrationConflict(source: string, slug: string): void {
  log.warn('Legacy skill conflict: retained current state and legacy source', { source, slug });
}

import fs from 'node:fs/promises';
import path from 'node:path';
import type { IdleSkill, IdleSkillsResult } from '../../shared/idleSkills.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { createLogger } from '../logger.js';
import { piSessionRoots } from '../session-import/piSessionRoots.js';
import { getUserDataDir } from '../userDataPath.js';
import { readSkillLastUse, skillNameKey, type SkillLastUse } from './idleSkillEvidence.js';
import type { Skill } from './scanner.js';
import { localSkillUsageCompletedAt } from './usageIndexer.js';
import { RECENT_USAGE_WINDOW_DAYS, recentWindowStartMs } from './usageWindow.js';

const log = createLogger('skillhub:idleSkills');
const reportedFailures = new WeakSet<DbClient>();
const DAY_MS = 86_400_000;
const MAX_STATISTICS_AGE_MS = 10 * 60 * 1000;
const MIN_ACTIVE_DAYS = 7;

export interface IdleSkillRecord {
  skill: Skill;
  target: unknown;
  pluginSnapshot?: unknown;
}

export interface FindIdleSkillsInput {
  client: DbClient;
  records: readonly IdleSkillRecord[];
  refreshing: boolean;
  check: () => void;
  nowMs?: number;
  sessionRoots?: readonly string[];
}

function canClose({ skill, target, pluginSnapshot }: IdleSkillRecord): boolean {
  return skill.kind === 'skill' && skill.scope === 'global' && skill.cindyEnabled !== false
    && skill.builtIn !== true && skill.managedByPlugin !== true && skill.canUninstall === true
    && target !== null && !pluginSnapshot;
}

function skillNameKeys(skill: Skill): string[] {
  const declared = skill.frontmatter?.name;
  return [skill.name, skill.registrySkillName, typeof declared === 'string' ? declared : undefined,
    ...[skill.absolutePath, ...(skill.discoveryPaths ?? [skill.discoveredPath])].map(source => path.basename(source))]
    .filter((name): name is string => !!name)
    .map(skillNameKey);
}

function lastUseOf(skill: Skill, uses: SkillLastUse): number | null {
  const seen = skillNameKeys(skill).flatMap(name => uses.get(name) ?? []);
  return seen.length ? Math.max(...seen) : null;
}

async function changedSince(skill: Skill, sinceMs: number): Promise<boolean> {
  const { registryEntry } = skill;
  if (registryEntry && Math.max(registryEntry.installedAt, registryEntry.updatedAt) * 1000 >= sinceMs) return true;
  try {
    const stats = await Promise.all([
      fs.stat(skill.absolutePath),
      fs.stat(skill.mdPath),
      ...(skill.discoveryPaths ?? [skill.discoveredPath]).map(source => fs.lstat(source)),
    ]);
    return stats.some(stat => Math.max(stat.birthtimeMs, stat.mtimeMs, stat.ctimeMs) >= sinceMs);
  } catch {
    return true;
  }
}

async function hasEnoughHistory(client: DbClient, windowStartMs: number): Promise<boolean> {
  const first = await client.queryOne<{ createdAt: number | null }>('SELECT MIN(created_at) AS createdAt FROM sessions');
  if (!first?.createdAt || first.createdAt > windowStartMs) return false;
  const days = await client.query<{ day: number }>(`
    SELECT CAST(user_send_at / ${DAY_MS} AS INTEGER) AS day FROM sessions WHERE user_send_at >= ?
    UNION
    SELECT CAST(mtime_ms / ${DAY_MS} AS INTEGER) AS day FROM skill_usage_sources WHERE mtime_ms >= ? AND status = 'ok'
  `, [windowStartMs, windowStartMs]);
  return days.length >= MIN_ACTIVE_DAYS;
}

const windowDays = RECENT_USAGE_WINDOW_DAYS;

function empty(status: 'pending' | 'unavailable'): IdleSkillsResult {
  return { status, windowDays, skills: [] };
}

function ready(skills: IdleSkill[]): IdleSkillsResult {
  return { status: 'ready', windowDays, skills };
}

export async function findIdleSkills(input: FindIdleSkillsInput): Promise<IdleSkillsResult> {
  try {
    return await collectIdleSkills(input);
  } catch (error) {
    input.check();
    if (!reportedFailures.has(input.client)) {
      reportedFailures.add(input.client);
      log.warn('idle Skill evidence is unavailable', { code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' });
    }
    return empty('unavailable');
  }
}

async function collectIdleSkills(input: FindIdleSkillsInput): Promise<IdleSkillsResult> {
  const { client, check } = input;
  const nowMs = input.nowMs ?? Date.now();
  if (input.refreshing) return empty('pending');
  const completedAt = localSkillUsageCompletedAt(client);
  if (completedAt === null || Math.abs(nowMs - completedAt) > MAX_STATISTICS_AGE_MS) return empty('unavailable');

  const windowStartMs = recentWindowStartMs(nowMs);
  if (!await hasEnoughHistory(client, windowStartMs)) return empty('unavailable');
  const candidates: Skill[] = [];
  for (const record of input.records) {
    check();
    if (canClose(record) && !await changedSince(record.skill, windowStartMs)) candidates.push(record.skill);
  }
  if (candidates.length === 0) return ready([]);

  const uses = await readSkillLastUse({
    client, nowMs, windowStartMs, check,
    piSessionRoots: input.sessionRoots
      ?? [...piSessionRoots(), path.join(getUserDataDir(), 'pi-agent-home', 'sessions')],
  });
  check();
  const skills = candidates.flatMap((skill): IdleSkill[] => {
    const lastUsedAt = lastUseOf(skill, uses);
    return lastUsedAt !== null && lastUsedAt >= windowStartMs ? []
      : [{ id: skill.id, absolutePath: skill.absolutePath, lastUsedAt }];
  });
  return ready(skills);
}

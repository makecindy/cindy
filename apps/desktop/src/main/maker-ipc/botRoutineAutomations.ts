import path from 'node:path';

import { app } from 'electron';
import type { Routine, Schedule } from '@cindy/maker-scheduler';

import type { BotModelRoute } from '../../shared/botModelChain.js';
import { readBotSettingsProfile } from '../localDb/ipc/bots.js';
import { readEffectiveBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { ensureBotWorkspaceDir } from './botProfileFolder.js';
import { convertRoutine, migratedAutomationId } from './botV2Carryover.js';

const schedulerHost = () => import('../scheduler-host/index.desktop.js');

const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function sameDir(a: string | undefined, b: string): boolean {
  return !!a && path.resolve(a) === path.resolve(b);
}

export function isRoutineAutomationId(configId: string | undefined, routineId: string): boolean {
  if (!configId) return false;
  const base = migratedAutomationId(routineId, 0);
  return configId === base || (configId.startsWith(`${base}-`) && /^\d+$/.test(configId.slice(base.length + 1)));
}

export async function findRoutineAutomations(workingDir: string, routineId: string): Promise<Schedule[]> {
  return (await (await schedulerHost()).getScheduler().list()).filter((schedule) => schedule.source === 'project'
    && sameDir(schedule.workingDir, workingDir) && isRoutineAutomationId(schedule.projectConfigId, routineId));
}

async function pauseProjectAutomation(workingDir: string, configId: string): Promise<void> {
  const scheduler = (await schedulerHost()).getScheduler();
  const target = (await scheduler.list()).find((schedule) => schedule.source === 'project'
    && schedule.projectConfigId === configId && sameDir(schedule.workingDir, workingDir));
  if (target && target.status === 'active') await scheduler.pause(target.id);
}

export async function writeRoutineAutomations(workingDir: string, routine: Routine, options: {
  route: BotModelRoute | null; paused?: boolean; now?: number; timezone?: string;
  next?: Record<string, number>;
}): Promise<{ configIds: string[]; note: string | null }> {
  const converted = convertRoutine(routine, options.route,
    { now: options.now ?? Date.now(), timezone: options.timezone ?? localTimezone(), next: options.next });
  const loader = (await schedulerHost()).getProjectAutomationLoader();
  for (const automation of converted.automations) {
    await loader.upsertSchedule(workingDir, automation.config, { keepUnreadable: true });
    if (options.paused || !automation.enabled) await pauseProjectAutomation(workingDir, automation.config.id);
  }
  return { configIds: converted.automations.map((automation) => automation.config.id), note: converted.note };
}

export async function setRoutineAutomationsRunning(workingDir: string, routineId: string, running: boolean): Promise<Schedule[]> {
  const scheduler = (await schedulerHost()).getScheduler();
  const found = await findRoutineAutomations(workingDir, routineId);
  for (const schedule of found) {
    if (running && schedule.status === 'paused') await scheduler.resume(schedule.id);
    else if (!running && schedule.status === 'active') await scheduler.pause(schedule.id);
  }
  return found;
}

export async function prepareTeammateRoutineProject(botId: string, ownerRoot: string,
  assertCurrent: () => void = () => {}): Promise<{ workingDir: string; route: BotModelRoute | null }> {
  const { migrateTeammateToV2 } = await import('./botV2Migration.js');
  await migrateTeammateToV2(botId, ownerRoot, assertCurrent);
  assertCurrent();
  const workingDir = await ensureBotWorkspaceDir(ownerRoot, botId, app.getPath('userData'));
  const profile = await readBotSettingsProfile(botId);
  assertCurrent();
  const [route] = await readEffectiveBotModelChain(profile.capabilities as unknown as Record<string, unknown>).catch(() => []);
  return { workingDir, route: route ?? null };
}

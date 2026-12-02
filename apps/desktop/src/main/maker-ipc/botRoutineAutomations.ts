/**
 * A V1 routine definition becomes ordinary automations of a teammate's project. Shared by the V2
 * upgrade (the teammate's own routines), agent import (Hermes / OpenClaw jobs and bundled packages)
 * and companion cloud (routines uploaded by a computer that still runs V1).
 *
 * The automations of one routine are found again by their stable config ids
 * (`migratedAutomationId`: `routine-<base>`, `routine-<base>-2`, …), so the callers stay idempotent
 * and can pause or resume them later.
 */
import { app } from 'electron';
import type { Routine, Schedule } from '@cindy/maker-scheduler';

import type { BotModelRoute } from '../../shared/botModelChain.js';
import { readBotSettingsProfile } from '../localDb/ipc/bots.js';
import { readEffectiveBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { listProjectSchedulesIn } from '../scheduler-host/project-automation-loader.js';
import { ensureBotWorkspaceDir } from './botProfileFolder.js';
import { convertRoutine, migratedAutomationId } from './botV2Carryover.js';

// Loaded lazily: the scheduler host pulls in Electron-only services that import paths must not.
const schedulerHost = () => import('../scheduler-host/index.desktop.js');

const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** Whether a project automation config id was written for this routine. */
export function isRoutineAutomationId(configId: string | undefined, routineId: string): boolean {
  if (!configId) return false;
  const base = migratedAutomationId(routineId, 0);
  return configId === base || (configId.startsWith(`${base}-`) && /^\d+$/.test(configId.slice(base.length + 1)));
}

/** The scheduled automations this routine became in the project at `workingDir`. */
export async function findRoutineAutomations(workingDir: string, routineId: string): Promise<Schedule[]> {
  return (await listProjectSchedulesIn(workingDir, await (await schedulerHost()).getScheduler().list()))
    .filter((schedule) => isRoutineAutomationId(schedule.projectConfigId, routineId));
}

/** Pause the project automation saved from `configId` (project files carry no paused flag). */
async function pauseProjectAutomation(workingDir: string, configId: string): Promise<void> {
  const scheduler = (await schedulerHost()).getScheduler();
  const target = (await listProjectSchedulesIn(workingDir, await scheduler.list()))
    .find((schedule) => schedule.projectConfigId === configId);
  if (target && (target.status === 'active'
    || (target.status === 'expired' && (target.recurring || target.lastFiredAt === undefined)))) {
    await scheduler.pause(target.id);
  }
}

async function pauseProjectAutomationGuarded(workingDir: string, configId: string, assertCurrent?: () => void): Promise<void> {
  assertCurrent?.();
  const scheduler = (await schedulerHost()).getScheduler();
  assertCurrent?.();
  const target = (await listProjectSchedulesIn(workingDir, await scheduler.list()))
    .find((schedule) => schedule.projectConfigId === configId);
  assertCurrent?.();
  if (target && (target.status === 'active'
    || (target.status === 'expired' && (target.recurring || target.lastFiredAt === undefined)))) {
    await scheduler.pause(target.id);
  }
}

/**
 * Write one routine as automations of the project at `workingDir`. Those that must not run (the
 * routine was paused, lost a check it relied on, or `paused` is asked) are paused right away.
 */
export async function writeRoutineAutomations(workingDir: string, routine: Routine, options: {
  route: BotModelRoute | null; paused?: boolean; now?: number; timezone?: string;
  /** V1 timers (`<routine>:<trigger>` → when it was due next), keeping an interval's beat. */
  next?: Record<string, number>;
  assertCurrent?: () => void;
}): Promise<{ configIds: string[]; note: string | null }> {
  options.assertCurrent?.();
  const converted = convertRoutine(routine, options.route,
    { now: options.now ?? Date.now(), timezone: options.timezone ?? localTimezone(), next: options.next });
  const loader = (await schedulerHost()).getProjectAutomationLoader();
  options.assertCurrent?.();
  for (const automation of converted.automations) {
    options.assertCurrent?.();
    const shouldPause = Boolean(options.paused || !automation.enabled);
    await loader.upsertSchedule(workingDir, automation.config, {
      keepUnreadable: true,
      ...(shouldPause ? { paused: true } : {}),
      ...(options.assertCurrent ? { assertCurrent: options.assertCurrent } : {}),
    });
    if (shouldPause) {
      await (options.assertCurrent
        ? pauseProjectAutomationGuarded(workingDir, automation.config.id, options.assertCurrent)
        : pauseProjectAutomation(workingDir, automation.config.id));
    }
  }
  return { configIds: converted.automations.map((automation) => automation.config.id), note: converted.note };
}

/** Resume or pause every automation of one routine; returns those found (none: nothing changed). */
export async function setRoutineAutomationsRunning(workingDir: string, routineId: string, running: boolean): Promise<Schedule[]> {
  const scheduler = (await schedulerHost()).getScheduler();
  const found = await findRoutineAutomations(workingDir, routineId);
  for (const schedule of found) {
    if (running && schedule.status === 'paused') await scheduler.resume(schedule.id);
    else if (!running && schedule.status === 'active') await scheduler.pause(schedule.id);
  }
  return found;
}

/**
 * The teammate's project, ready for routine automations: a teammate not upgraded yet (created
 * since the last start, or arriving from another computer) becomes V2 first. The upgrade is
 * idempotent through its receipt and takes no teammate lock, so a caller may hold one.
 */
export async function prepareTeammateRoutineProject(botId: string, ownerRoot: string,
  assertCurrent: () => void = () => {}): Promise<{ workingDir: string; route: BotModelRoute | null }> {
  // Loaded lazily: the upgrade itself writes routines through this module.
  const { migrateTeammateToV2 } = await import('./botV2Migration.js');
  await migrateTeammateToV2(botId, ownerRoot, assertCurrent);
  assertCurrent();
  const workingDir = await ensureBotWorkspaceDir(ownerRoot, botId, app.getPath('userData'));
  const profile = await readBotSettingsProfile(botId);
  assertCurrent();
  const [route] = await readEffectiveBotModelChain(profile.capabilities as unknown as Record<string, unknown>).catch(() => []);
  return { workingDir, route: route ?? null };
}

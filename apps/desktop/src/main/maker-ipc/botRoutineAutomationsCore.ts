import path from 'node:path';

import type { Routine, Schedule } from '@cindy/maker-scheduler';

import type { BotModelRoute } from '../../shared/botModelChain.js';
import type { ProjectAutomationLoader } from '../scheduler-host/project-automation-loader.js';
import { convertRoutine, migratedAutomationId } from './botV2Carryover.js';

const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

function sameDir(a: string | undefined, b: string): boolean {
  return !!a && path.resolve(a) === path.resolve(b);
}

export function isRoutineAutomationId(configId: string | undefined, routineId: string): boolean {
  if (!configId) return false;
  const base = migratedAutomationId(routineId, 0);
  return configId === base || (configId.startsWith(`${base}-`) && /^\d+$/.test(configId.slice(base.length + 1)));
}

export interface RoutineAutomationPorts {
  loader(): Promise<Pick<ProjectAutomationLoader, 'upsertSchedule'>>;
  scheduler(): Promise<{ list(): Promise<Schedule[]>; pause(id: string): Promise<unknown>; resume(id: string): Promise<unknown> }>;
}

export function createRoutineAutomations(ports: RoutineAutomationPorts) {
  async function findRoutineAutomations(workingDir: string, routineId: string): Promise<Schedule[]> {
    return (await (await ports.scheduler()).list()).filter((schedule) => schedule.source === 'project'
      && sameDir(schedule.workingDir, workingDir) && isRoutineAutomationId(schedule.projectConfigId, routineId));
  }

  async function pauseProjectAutomation(workingDir: string, configId: string): Promise<void> {
    const scheduler = await ports.scheduler();
    const target = (await scheduler.list()).find((schedule) => schedule.source === 'project'
      && schedule.projectConfigId === configId && sameDir(schedule.workingDir, workingDir));
    if (target && target.status === 'active') await scheduler.pause(target.id);
  }

  async function writeRoutineAutomations(workingDir: string, routine: Routine, options: {
    route: BotModelRoute | null; paused?: boolean; now?: number; timezone?: string;
    next?: Record<string, number>;
  }): Promise<{ configIds: string[]; note: string | null }> {
    const converted = convertRoutine(routine, options.route,
      { now: options.now ?? Date.now(), timezone: options.timezone ?? localTimezone(), next: options.next });
    const loader = await ports.loader();
    for (const automation of converted.automations) {
      await loader.upsertSchedule(workingDir, automation.config, { keepUnreadable: true });
      if (options.paused || !automation.enabled) await pauseProjectAutomation(workingDir, automation.config.id);
    }
    return { configIds: converted.automations.map((automation) => automation.config.id), note: converted.note };
  }

  async function setRoutineAutomationsRunning(workingDir: string, routineId: string, running: boolean): Promise<Schedule[]> {
    const scheduler = await ports.scheduler();
    const found = await findRoutineAutomations(workingDir, routineId);
    for (const schedule of found) {
      if (running && schedule.status === 'paused') await scheduler.resume(schedule.id);
      else if (!running && schedule.status === 'active') await scheduler.pause(schedule.id);
    }
    return found;
  }

  return { findRoutineAutomations, writeRoutineAutomations, setRoutineAutomationsRunning };
}

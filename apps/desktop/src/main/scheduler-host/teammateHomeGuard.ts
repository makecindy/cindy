/**
 * Only a teammate's main computer runs it (cloud-companions.md §2.1). Its project and that
 * project's automations stay on a computer it was handed away from: there they are skipped, not
 * run and not deleted, until the teammate comes back (its local copy is no longer demoted).
 * A paused or deleted teammate does not run its project's automations either.
 */
import type { Schedule, ScheduleRunner } from '@cindy/maker-scheduler';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import type { TeammateProjectState } from './ownTeammateProject.js';

/** No proof (`null`) is retryable. Only an authoritative other home consumes the slot. */
export type TeammateProjectHomeCheck = TeammateProjectHome | 'elsewhere' | 'inactive' | null;

export interface TeammateProjectHome {
  canDispatch(): boolean;
  confirmDispatch(): Promise<boolean>;
}

/** The teammate whose project `workingDir` is runs on another computer now. */
export function isTeammateProjectElsewhere(workingDir: string | null | undefined, demotedBotIds: readonly string[]): boolean {
  const folder = teammateFolderOfProjectPath(workingDir);
  return !!folder && demotedBotIds.some(botId => teammateFolderName(botId) === folder);
}

/** Every scheduled run (agent or script) in such a project is recorded as skipped. */
export function withTeammateHomeGuard(runner: ScheduleRunner, demotedBotIds: () => readonly string[],
  teammateState: (workingDir: string | null | undefined) => Promise<TeammateProjectState | null> = async () => null,
  captureProjectHome?: (workingDir: string) => Promise<TeammateProjectHomeCheck>): ScheduleRunner {
  const skip = (resultText: string) => ({ sessionId: '', skipped: true, resultText });
  const guarded: ScheduleRunner = {
    fire: async (schedule, ctx) => {
      if (isTeammateProjectElsewhere(schedule.workingDir, demotedBotIds())) {
        return skip('Skipped: this buddy runs on another computer now');
      }
      const state = teammateFolderOfProjectPath(schedule.workingDir) ? await teammateState(schedule.workingDir) : null;
      if (state === 'stopped') return skip('Skipped: this buddy is paused');
      if (state === 'deleted') return skip('Skipped: this buddy was deleted');
      if (captureProjectHome && schedule.source === 'project') {
        if (state !== 'active' || !schedule.workingDir) return skip('Skipped: this is not an active buddy project');
        const home = await captureProjectHome(schedule.workingDir);
        if (home === 'elsewhere') return skip('Skipped: this buddy runs on another computer now');
        if (home === 'inactive') return skip('Skipped: this is not an active buddy project');
        if (!home?.canDispatch()) {
          if (ctx.timed || ctx.deferToCaller) {
            return { sessionId: '', deferred: true, deferRetryMs: 60_000, deferReason: 'buddy-home-unconfirmed' };
          }
          // An explicit Run now must not create a scheduled retry.
          throw new Error('Could not verify this buddy’s main computer. Try again later.');
        }
        return runner.fire(schedule, {
          ...ctx,
          confirmDispatch: async () => (await ctx.confirmDispatch?.()) !== false && home.confirmDispatch(),
          canDispatch: () => ctx.canDispatch?.() !== false && home.canDispatch(),
        });
      }
      return runner.fire(schedule, ctx);
    },
  };
  const ensure = runner.ensureResidentExecutor;
  const release = runner.releaseResidentExecutor;
  if (ensure) {
    // 伙伴项目只在主电脑续跑：这里先判断归属，避免在让位机/暂停态拉起执行体；
    // 已经跑起来的执行体在归属失效时同样要放掉，否则让位机上会残留旧脚本。
    const eligible = async (schedule: Schedule): Promise<boolean> => {
      if (isTeammateProjectElsewhere(schedule.workingDir, demotedBotIds())) return false;
      const state = teammateFolderOfProjectPath(schedule.workingDir) ? await teammateState(schedule.workingDir) : null;
      if (state === 'stopped' || state === 'deleted') return false;
      if (captureProjectHome && schedule.source === 'project') {
        if (state !== 'active' || !schedule.workingDir) return false;
        const home = await captureProjectHome(schedule.workingDir);
        if (home === 'elsewhere' || home === 'inactive' || !home?.canDispatch()) return false;
      }
      return true;
    };
    guarded.ensureResidentExecutor = async input => {
      if (!(await eligible(input.schedule))) {
        await release?.({ schedule: input.schedule, signal: input.signal });
        return;
      }
      return ensure(input);
    };
  }
  if (runner.releaseResidentExecutor) guarded.releaseResidentExecutor = input => runner.releaseResidentExecutor!(input);
  return guarded;
}

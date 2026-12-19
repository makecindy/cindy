import type { ScheduleRunner } from '@cindy/maker-scheduler';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';

import type { TeammateProjectState } from './ownTeammateProject.js';

export type TeammateProjectHomeCheck = TeammateProjectHome | 'elsewhere' | 'inactive' | null;

export interface TeammateProjectHome {
  canDispatch(): boolean;
  confirmDispatch(): Promise<boolean>;
}

export function isTeammateProjectElsewhere(workingDir: string | null | undefined, demotedBotIds: readonly string[]): boolean {
  const folder = teammateFolderOfProjectPath(workingDir);
  return !!folder && demotedBotIds.some(botId => teammateFolderName(botId) === folder);
}

export function withTeammateHomeGuard(runner: ScheduleRunner, demotedBotIds: () => readonly string[],
  teammateState: (workingDir: string | null | undefined) => Promise<TeammateProjectState | null> = async () => null,
  captureProjectHome?: (workingDir: string) => Promise<TeammateProjectHomeCheck>): ScheduleRunner {
  const skip = (resultText: string) => ({ sessionId: '', skipped: true, resultText });
  return {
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
}

import type { Scheduler, ScheduleRunner } from '@cindy/maker-scheduler';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import type { ProjectOperationResource } from '../../../desktop/src/main/utils/importProjectOperationLease.js';

type CaptureProject = (directory: string) => ProjectOperationResource;
const grants = new WeakMap<Scheduler, CaptureProject>();

export function bindProjectDispatch(scheduler: Scheduler, capture: CaptureProject) {
  grants.set(scheduler, capture);
  return () => { if (grants.get(scheduler) === capture) grants.delete(scheduler); };
}

export function runRegisteredProject(scheduler: Scheduler | null, runner: ScheduleRunner,
  schedule: Parameters<ScheduleRunner['fire']>[0], ctx: Parameters<ScheduleRunner['fire']>[1]) {
  if (!scheduler) return null;
  const capture = grants.get(scheduler);
  if (!capture) return null;
  const directory = schedule.workingDir;
  if (directory && isTeammateProjectPath(directory.toLowerCase())) return null;
  const skipped = { sessionId: '', skipped: true, resultText: 'Skipped: project authorization changed' };
  if (!directory) return Promise.resolve(skipped);
  return (async () => {
    ctx.assertFireContext?.();
    let resource: ProjectOperationResource;
    try { resource = capture(directory); } catch { return skipped; }
    const current = () => {
      try {
        resource.assertCurrent();
        return grants.get(scheduler) === capture && !ctx.signal.aborted && ctx.canDispatch?.() !== false;
      } catch { return false; }
    };
    const expired = new Error('Project automation authorization expired');
    const assertFireContext = () => {
      ctx.assertFireContext?.();
      if (!current()) throw expired;
    };
    try {
      assertFireContext();
      return await runner.fire(schedule, { ...ctx, assertFireContext, canDispatch: current,
        confirmDispatch: async () => (await ctx.confirmDispatch?.()) !== false && current() });
    } catch (error) {
      if (error !== expired) throw error;
      return skipped;
    } finally { resource.close(); }
  })();
}

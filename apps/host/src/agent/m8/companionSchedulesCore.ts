import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostScheduler } from '../scheduler.js';

export type CompanionScheduleSource = Partial<Pick<ReturnType<typeof createHostScheduler>,
  'supportsProjectAutomation' | 'deleteCompanionProjectSchedules' | 'migrateCompanionProjectSchedules' |
  'assertCompanionProjectSchedulesMovable'>>;

type Check = () => void;

export function captureCompanionSchedules(source: CompanionScheduleSource, checkScheduler: Check,
  track: <T>(work: Promise<T>) => Promise<T>) {
  const { deleteCompanionProjectSchedules: remove, migrateCompanionProjectSchedules: migrate,
    assertCompanionProjectSchedulesMovable: movable } = source;
  const assertCurrent = () => {
    checkScheduler();
    if (!source.supportsProjectAutomation?.())
      throwIpcError('PRECONDITION_FAILED', 'Companion schedules unavailable');
  };
  assertCurrent();
  if (!remove || !migrate) throwIpcError('PRECONDITION_FAILED', 'Companion schedules unavailable');
  function guarded(check: Check) {
    return () => { assertCurrent(); check(); };
  }
  return {
    assertCurrent,
    async remove(dir: string, cleanup: {
      assertCurrent: Check;
      finish(check: Check): Promise<void>;
      removedSessionIds?: ReadonlySet<string>;
    }) {
      const check = guarded(cleanup.assertCurrent);
      check();
      await track(remove(dir, {
        assertCurrent: check,
        async finish() {
          check();
          await cleanup.finish(check);
          check();
        },
      }, { removedSessionIds: cleanup.removedSessionIds }));
      check();
    },
    async assertMovable(dir: string) {
      assertCurrent();
      if (!movable) throwIpcError('PRECONDITION_FAILED', 'Companion schedules unavailable');
      await movable(dir);
      assertCurrent();
    },
    async migrate(from: string, to: string, assertOwner: Check) {
      const check = guarded(assertOwner);
      check();
      const moved = await track(migrate(from, to, check));
      check();
      return moved;
    },
  };
}

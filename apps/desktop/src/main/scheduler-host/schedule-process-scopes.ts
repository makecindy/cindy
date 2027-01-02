import { SchedulerProcessScope } from './proc-util';

type ScopeReference = WeakRef<SchedulerProcessScope>;

export class ScheduleProcessScopes {
  private readonly runs = new Map<string, Map<string, ScopeReference>>();
  private readonly occupied = new Set<SchedulerProcessScope>();
  private readonly finalized = new FinalizationRegistry<{ scheduleId: string; runId: string; reference: ScopeReference }>(
    ({ scheduleId, runId, reference }) => {
      const runs = this.runs.get(scheduleId);
      if (runs?.get(runId) !== reference) return;
      runs.delete(runId);
      if (!runs.size) this.runs.delete(scheduleId);
    },
  );

  constructor(private readonly parent: SchedulerProcessScope) {}

  run<T>(scheduleId: string, runId: string, work: () => T): T {
    this.parent.assertOpen();
    let runs = this.runs.get(scheduleId);
    if (!runs) this.runs.set(scheduleId, runs = new Map());
    let scope = runs.get(runId)?.deref();
    if (!scope) {
      scope = new SchedulerProcessScope(undefined, this.parent, current => {
        if (current.hasChildren) this.occupied.add(current);
        else this.occupied.delete(current);
      });
      const reference = new WeakRef(scope);
      runs.set(runId, reference);
      this.finalized.register(scope, { scheduleId, runId, reference });
    }
    return scope.run(work);
  }

  async release(scheduleId: string, exempt: ReadonlySet<string>): Promise<void> {
    const runs = this.runs.get(scheduleId);
    if (!runs) return;
    const scopes = [...runs].flatMap(([runId, reference]) => {
      const scope = reference.deref();
      return scope && !exempt.has(runId) ? [scope] : [];
    });
    const released = await Promise.all(scopes.map(scope => scope.shutdown()));
    if (released.some(ok => !ok)) throw new Error(`Scheduler process release was not confirmed for schedule ${scheduleId}`);
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.runs.values()].flatMap(runs => [...runs.values()].flatMap(reference => {
      const scope = reference.deref();
      return scope ? [scope.shutdown()] : [];
    })));
  }
}

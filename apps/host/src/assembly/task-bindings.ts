import type { TaskBindingOwners } from '../agent/wave4/taskBindingsCore.js';

export interface TaskBindingSources {
  readonly hostGoal?: { readonly taskMoveBindings?: TaskBindingOwners['goals'] };
  readonly captureMaintenance?: () => { readonly taskMoveBindings?: TaskBindingOwners['schedules'] | null } | null;
}

export function taskBindingOwners(s: TaskBindingSources, check: () => void): () => TaskBindingOwners | null {
  return () => {
    check();
    const goals = s.hostGoal?.taskMoveBindings;
    const schedules = s.captureMaintenance?.()?.taskMoveBindings;
    return goals && schedules ? { goals, schedules } : null;
  };
}

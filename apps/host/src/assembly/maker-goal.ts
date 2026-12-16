import { MAKER_GOAL_RESULT_FIELDS, makerGoalIpcBindings, type MakerGoalDeps } from '../ipc-bindings/maker-goal.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly goal: MakerGoalDeps['goal']; }
}

export const makerGoalAssembly = {
  ports: { goal: 'eager' },
  family: 'maker-goal',
  resultFields: MAKER_GOAL_RESULT_FIELDS,
  bind: ctx => makerGoalIpcBindings({ goal: ctx.goal }),
} satisfies HostFamilyAssembly;

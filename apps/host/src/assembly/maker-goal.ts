import { MAKER_GOAL_RESULT_FIELDS, makerGoalIpcBindings } from '../ipc-bindings/maker-goal.js';
import type { HostFamilyAssembly } from './context.js';

export const makerGoalAssembly = {
  family: 'maker-goal',
  resultFields: MAKER_GOAL_RESULT_FIELDS,
  bind: ctx => makerGoalIpcBindings({ goal: ctx.goal }),
} satisfies HostFamilyAssembly;

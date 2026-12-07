import { IM_BINDINGS_RESULT_FIELDS, imBindingsIpcBindings } from '../ipc-bindings/im-bindings.js';
import type { HostFamilyAssembly } from './context.js';

export const imBindingsAssembly = {
  family: 'im-bindings',
  resultFields: IM_BINDINGS_RESULT_FIELDS,
  bind: ctx => imBindingsIpcBindings(ctx.imBindings),
} satisfies HostFamilyAssembly;

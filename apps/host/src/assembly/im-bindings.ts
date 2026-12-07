import { IM_BINDING_LIST, IM_BINDING_RESOLVE } from '../../../desktop/src/shared/imClientControl.js';
import { IM_BINDINGS_RESULT_FIELDS, imBindingsIpcBindings } from '../ipc-bindings/im-bindings.js';
import type { HostFamilyAssembly } from './context.js';

export const imBindingsAssembly = {
  family: 'im-bindings',
  resultFields: IM_BINDINGS_RESULT_FIELDS,
  bind: ctx => imBindingsIpcBindings(ctx.imBindings),
  replyChannels: [IM_BINDING_LIST, IM_BINDING_RESOLVE],
  replyScope: ctx => ctx.imBindings.getImBindingReads?.()?.captureReplyScope() ?? (() => true),
} satisfies HostFamilyAssembly;

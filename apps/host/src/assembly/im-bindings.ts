import { IM_BINDING_CHANGED, IM_BINDING_LIST, IM_BINDING_RESOLVE } from '../../../desktop/src/shared/imClientControl.js';
import { createHostImBindingReads, IM_BINDINGS_RESULT_FIELDS, imBindingsIpcBindings } from '../ipc-bindings/im-bindings.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

export type HostImBindingAssemblyPorts = Parameters<typeof createHostImBindingReads>[0];

type HostImBindingReads = ReturnType<typeof createHostImBindingReads>;
const reads = new WeakMap<HostAssemblyContext, HostImBindingReads>();

function imBindingReadsFor(ctx: HostAssemblyContext): HostImBindingReads | undefined {
  const ports = ctx.imBindings;
  if (!ports) return undefined;
  let existing = reads.get(ctx);
  if (!existing) {
    existing = createHostImBindingReads(ports);
    reads.set(ctx, existing);
  }
  return existing;
}

export const imBindingsAssembly = {
  family: 'im-bindings',
  resultFields: IM_BINDINGS_RESULT_FIELDS,
  bind: ctx => imBindingsIpcBindings({ getImBindingReads: () => imBindingReadsFor(ctx) }),
  replyChannels: [IM_BINDING_LIST, IM_BINDING_RESOLVE],
  replyScope: ctx => imBindingReadsFor(ctx)?.captureReplyScope() ?? (() => true),
  nativeOwnerPushChannels: [IM_BINDING_CHANGED],
} satisfies HostFamilyAssembly;

import { IM_BINDING_CHANGED, IM_BINDING_LIST, IM_BINDING_RESOLVE, IM_BINDING_REVOKE } from '../../../desktop/src/shared/imClientControl.js';
import { createHostImBindingReads, IM_BINDINGS_RESULT_FIELDS, imBindingsIpcBindings, type ImBindingsDeps } from '../ipc-bindings/im-bindings.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';

export type HostImBindingAssemblyPorts = Parameters<typeof createHostImBindingReads>[0]
  & Pick<ImBindingsDeps, 'getImBindingWrites'>;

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

declare module './family-ports.js' {
  interface HostFamilySources { readonly imBindings?: HostImBindingAssemblyPorts; }
  interface HostFamilyPorts { readonly imBindings: HostImBindingAssemblyPorts | undefined; }
}

export const imBindingsAssembly = {
  ports: { imBindings: 'eager' },
  family: 'im-bindings',
  resultFields: IM_BINDINGS_RESULT_FIELDS,
  bind: ctx => imBindingsIpcBindings({
    getImBindingReads: () => imBindingReadsFor(ctx),
    getImBindingWrites: () => ctx.imBindings?.getImBindingWrites?.(),
  }),
  replyChannels: [IM_BINDING_LIST, IM_BINDING_RESOLVE, IM_BINDING_REVOKE],
  replyScope: ctx => imBindingReadsFor(ctx)?.captureReplyScope() ?? (() => true),
  nativeOwnerPushChannels: [IM_BINDING_CHANGED],
} satisfies HostFamilyAssembly;

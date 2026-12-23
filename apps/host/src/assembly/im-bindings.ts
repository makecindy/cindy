import type { FeishuReplySettingInput } from '../../../desktop/src/shared/botImConnection.js';
import { setBotImConnectionFeishuReplySetting } from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import { readImTaskDefaultsSnapshot } from '../../../desktop/src/shared/imTaskDefaultsCore.js';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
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

export function createImTaskDefaultsReader(ports: {
  owner(): HostIpcOwnerStamp | null;
  holdGeneration(): number;
  assertCurrent(): void;
  read(signal: AbortSignal, register: (check: () => void) => void): Promise<unknown> | undefined;
}) {
  return async (register?: (check: () => void) => void) => {
    ports.assertCurrent();
    const owner = ports.owner();
    const hold = ports.holdGeneration();
    if (!owner?.dataOwnerId) return;
    const check = () => {
      ports.assertCurrent();
      if (!matchesHostIpcOwnerStamp(ports.owner(), owner) || hold !== ports.holdGeneration())
        throwIpcError('PRECONDITION_FAILED', 'IM task defaults changed');
    };
    register?.(check);
    const timeout = AbortSignal.timeout(2500);
    const timedOut = Promise.withResolvers<never>();
    const expire = () => timedOut.reject(timeout.reason);
    timeout.addEventListener('abort', expire, { once: true });
    try {
      const snapshot = await Promise.race([ports.read(timeout, guard => register?.(guard)), timedOut.promise]);
      check();
      if (snapshot == null) return;
      return readImTaskDefaultsSnapshot(snapshot, owner)?.prefs
        ?? throwIpcError('PRECONDITION_FAILED', 'IM task defaults are no longer current');
    } finally {
      timeout.removeEventListener('abort', expire);
    }
  };
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly imBindings?: HostImBindingAssemblyPorts; }
  interface HostFamilyPorts { readonly imBindings: HostImBindingAssemblyPorts | undefined; }
}

export const imBindingsAssembly = {
  ports: { imBindings: 'eager' },
  family: 'im-bindings',
  resultFields: {
    ...IM_BINDINGS_RESULT_FIELDS,
    'botImConnection:set-feishu-reply-setting': { result: { enabled: 'required' } },
  },
  bind: ctx => ({
    ...imBindingsIpcBindings({
      getImBindingReads: () => imBindingReadsFor(ctx),
      getImBindingWrites: () => ctx.imBindings?.getImBindingWrites?.(),
    }),
    'botImConnection:set-feishu-reply-setting': async ([payload], request) => {
      const hold = ctx.profileHoldGeneration();
      const check = () => {
        request.signal.throwIfAborted();
        ctx.assertWritable();
        const owner = ctx.imBindings?.readOwner();
        if (!owner?.dataOwnerId || !matchesHostIpcOwnerStamp(owner, request.owner)
          || ctx.ownerId() !== owner.dataOwnerId || ctx.localDbAdmission.isOwnerBoundaryPending()
          || ctx.profileHoldGeneration() !== hold) throwIpcError('OWNER_CHANGED', 'Active account changed');
      };
      check();
      const input = payload as FeishuReplySettingInput;
      const updated = await setBotImConnectionFeishuReplySetting(input, check);
      check();
      if (!updated) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      return { enabled: input.enabled };
    },
  }),
  replyChannels: [IM_BINDING_LIST, IM_BINDING_RESOLVE, IM_BINDING_REVOKE, 'botImConnection:set-feishu-reply-setting'],
  replyScope: ctx => imBindingReadsFor(ctx)?.captureReplyScope() ?? (() => true),
  nativeOwnerPushChannels: [IM_BINDING_CHANGED],
} satisfies HostFamilyAssembly;

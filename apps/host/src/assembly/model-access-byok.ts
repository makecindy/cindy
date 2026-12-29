import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { runByokAction } from '../../../desktop/src/main/model-access/byokAction.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostByokSurface } from '../agent/byok-runtime.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

type Projection = Pick<HostByokSurface, 'identity' | 'getStatus' | 'sync'>;
declare module './family-ports.js' {
  interface HostFamilySources { readonly byok: () => Projection | null; }
}
const status = 'model-access:byok-status';
const retry = 'model-access:byok-retry';
const groupQuota = 'model-access:byok-group-quota';
const fields = { result: { state: 'required', providers: 'required' },
  'result.providers[]': { providerId: 'required', state: 'required' } } as const;
const quotaFields = {
  result: { organizationId: 'required', currency: 'required', consoleUsageUrl: 'required', groups: 'required' },
  'result.groups[]': { accessGroupId: 'required', name: 'required', models: 'required', modelIds: 'required',
    limit: 'required', spend: 'required', resetAt: 'required' },
} as const;

export const modelAccessByokFamily = {
  ports: { byok: 'lazy' },
  family: 'model-access-byok',
  resultFields: { [status]: fields, [retry]: fields, [groupQuota]: quotaFields },
  replyChannels: [status, retry],
  replyScope: ctx => captureReplyIdentity(() => ctx.byok()?.identity),
  bind: ctx => {
    const bindAction = (write: boolean): HostIpcBinding => async (_args, request) => {
      const get = ctx.byok;
      const runtime = get();
      if (!runtime || !ctx.ownerIngress.isOwnerCurrent(request.owner)) throwIpcError('OWNER_CHANGED', 'Active account unavailable');
      const current = captureReplyIdentity(() => get()?.identity);
      request.registerReplyCheck?.(current);
      if (write) ctx.assertWritable();
      const value = await runByokAction(runtime, write ? 'retry' : 'status', request.signal);
      request.signal.throwIfAborted();
      if (write) ctx.assertWritable();
      if (!current() || !ctx.ownerIngress.isOwnerCurrent(request.owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
      return value;
    };
    return { [status]: bindAction(false), [retry]: bindAction(true), [groupQuota]: () => null };
  },
} satisfies HostFamilyAssembly;

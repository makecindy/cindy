import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields } from './index.js';

export interface MakerBotGroupOutboxDeps {
  botGroupOutbox?: {
    access(input: unknown, ctx: HostIpcHandlerContext): Promise<unknown>;
    command(input: unknown, ctx: HostIpcHandlerContext): Promise<unknown>;
    send(input: unknown, execution: unknown, ctx: HostIpcHandlerContext): Promise<unknown>;
  };
}

export const MAKER_BOT_GROUP_OUTBOX_RESULT_FIELDS = {
  'maker:bot-group:outbox': {
    'result|1': {
      ok: 'required', owner: 'required', instanceId: 'required', revision: 'required', entries: 'required',
      removed: 'optional', entry: 'optional', execution: 'optional', legacyNeedsExplicitSubmit: 'optional',
      accepted: 'optional', unchanged: 'optional',
    },
    'result|1.owner': { dataOwnerId: 'required', generation: 'required' },
    'result|1.removed[]': { groupId: 'required', clientId: 'required' },
    'result|1.execution': { owner: 'required', instanceId: 'required', groupId: 'required', clientId: 'required', entryRevision: 'required', claimToken: 'required' },
    'result|1.execution.owner': { dataOwnerId: 'required', generation: 'required' },
  },
  'maker:bot-group:outbox-command': {
    'result|1': {
      ok: 'required', owner: 'required', instanceId: 'required', revision: 'required', entries: 'required',
      removed: 'optional', entry: 'optional', execution: 'optional', legacyNeedsExplicitSubmit: 'optional',
      accepted: 'optional', unchanged: 'optional',
    },
    'result|1.owner': { dataOwnerId: 'required', generation: 'required' },
    'result|1.removed[]': { groupId: 'required', clientId: 'required' },
    'result|1.execution': { owner: 'required', instanceId: 'required', groupId: 'required', clientId: 'required', entryRevision: 'required', claimToken: 'required' },
    'result|1.execution.owner': { dataOwnerId: 'required', generation: 'required' },
  },
  'maker:bot-group:send': {
    'result|0': { ok: 'required', messageId: 'required' },
    'result|1': { ok: 'required', errorCode: 'required', message: 'required', retryAt: 'optional', postRateLimited: 'optional' },
  },
  'maker:bot-group:send:v2': {
    'result|0': { ok: 'required', messageId: 'required' },
    'result|1': { ok: 'required', errorCode: 'required', message: 'required', retryAt: 'optional', postRateLimited: 'optional' },
  },
} as const satisfies HostIpcResultFields;

export type MakerBotGroupOutboxFamilyDeps = Partial<MakerBotGroupOutboxDeps>;

export function makerBotGroupOutboxIpcBindings(deps: MakerBotGroupOutboxFamilyDeps): Record<string, HostIpcBinding> {
  const unavailable = () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Host bot-group outbox is unavailable');
  return {
    'maker:bot-group:outbox': (args, ctx) => deps.botGroupOutbox?.access(args[0], ctx) ?? unavailable(),
    'maker:bot-group:outbox-command': (args, ctx) => deps.botGroupOutbox?.command(args[0], ctx) ?? unavailable(),
    'maker:bot-group:send': (args, ctx) => deps.botGroupOutbox?.send(args[0], args[1], ctx) ?? unavailable(),
    'maker:bot-group:send:v2': (args, ctx) => deps.botGroupOutbox?.send(args[0], args[1], ctx) ?? unavailable(),
  };
}

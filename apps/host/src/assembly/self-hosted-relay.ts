import {
  SELF_HOSTED_RELAY_HOST_COMMAND,
  SELF_HOSTED_RELAY_HOST_HANDOVER,
} from '../../../../packages/maker-shared/src/hostIpcEntries/selfHostedRelay.js';
import { SELF_HOSTED_RELAY_CHANGED } from '../device-link/selfHostedRelayStateCore.js';
import type { HostRelayHandBackReply } from '../device-link/selfHostedRelayCommandCore.js';
import type { ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireSelfHostedRelay } from './wiring/self-hosted-relay.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly selfHostedRelay: ReturnType<typeof wireSelfHostedRelay>['selfHostedRelay'];
  }
}

type HandoverReplyFields = {
  status: string;
  handoverId?: string;
  generation?: number;
  returned?: HostRelayHandBackReply;
  code?: string;
};

const required = 'required', optional = 'optional';

export const selfHostedRelayAssembly = {
  family: 'self-hosted-relay',
  ports: { selfHostedRelay: 'lazy' },
  nativeOwnerPushChannels: [{ channel: SELF_HOSTED_RELAY_CHANGED, stampedOnly: true }],
  resultFields: {
    [SELF_HOSTED_RELAY_HOST_HANDOVER]: {
      result: {
        status: required, handoverId: optional, generation: optional, returned: optional, code: optional,
      } satisfies ResultFields<HandoverReplyFields>,
      'result.returned': { status: required, handoverId: optional } satisfies ResultFields<HostRelayHandBackReply>,
    },
  },
  bind: ctx => ({
    [SELF_HOSTED_RELAY_HOST_COMMAND]: (args, request) => ctx.selfHostedRelay.command(request, args[0]),
    [SELF_HOSTED_RELAY_HOST_HANDOVER]: (args, request) => ctx.selfHostedRelay.handover(request, args[0]),
  }),
} satisfies HostFamilyAssembly;

import {
  PROVIDER_SHARE_HOST_COMMAND, PROVIDER_SHARE_HOST_EXPORT_ROSTER,
} from '@cindy/maker-shared/provider-share-host-contract';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { PROVIDER_SHARE_IPC as PUSH } from '../../../desktop/src/shared/providerShare.js';
import type { ProviderShareIpcRosterRow, ProviderShareIpcRosterSnapshot } from '../agent/wave4/providerShareIpcCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

export const HOST_PROVIDER_SHARE_FAMILY_NOTES = {
  dormant: 'Host 侧的 provider-share 通道组，两条通道的绑定、回包字段和私密推送都备齐，但不进 domains 汇总、不进装配清单，生产不加载。合同登记的那张切换单再把它加进清单。',
  entry: '入口由分享域启动后给出，没给出前两条通道都明确报 PRECONDITION_FAILED，不回落旧处理，也不给默认值。',
  pushes: '五条分享推送带来宾名字和成员变动，必须按属主只发给本机原生窗口；漏声明时网页和换号后的订阅也会收到。received-notes-changed 已由 wave4-model-providers 声明，这里再写会重复。',
} as const;

export type HostProviderShareEntryPort = () => {
  readonly bindings: Readonly<Record<typeof PROVIDER_SHARE_HOST_COMMAND | typeof PROVIDER_SHARE_HOST_EXPORT_ROSTER, HostIpcBinding>>;
} | null;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly providerShareEntry: HostProviderShareEntryPort;
  }
}

function shareBindings(entry: HostProviderShareEntryPort) {
  const bindings = () => entry()?.bindings ?? throwIpcError('PRECONDITION_FAILED', 'Provider sharing is not ready on this computer');
  return {
    [PROVIDER_SHARE_HOST_COMMAND]: async (args, caller) => bindings()[PROVIDER_SHARE_HOST_COMMAND](args, caller),
    [PROVIDER_SHARE_HOST_EXPORT_ROSTER]: async (args, caller) => bindings()[PROVIDER_SHARE_HOST_EXPORT_ROSTER](args, caller),
  } satisfies Record<string, HostIpcBinding>;
}

export const providerShareFamily = {
  family: 'provider-share',
  nativeOwnerPushChannels: [PUSH.OWNED_CHANGED, PUSH.RECEIVED_CHANGED, PUSH.REQUESTED, PUSH.SETTLED, PUSH.RESHARE_REQUESTED],
  resultFields: {
    [PROVIDER_SHARE_HOST_EXPORT_ROSTER]: { result: {
      providerId: 'required', generation: 'required', rows: 'required', membership: 'required',
    } satisfies ResultFields<ProviderShareIpcRosterSnapshot>,
    'result.rows[]': {
      shareId: 'required', memberId: 'required', displayName: 'required', note: 'required', status: 'required',
    } satisfies ResultFields<ProviderShareIpcRosterRow> },
  },
  ports: { providerShareEntry: 'lazy' },
  bind: ctx => shareBindings(ctx.providerShareEntry),
} satisfies HostFamilyAssembly;

export const createProviderShareFamily = (entry: HostProviderShareEntryPort) => ({ ...providerShareFamily, bind: () => shareBindings(entry) });

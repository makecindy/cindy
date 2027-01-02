import { PROVIDER_GROUP_IPC } from '../../../desktop/src/shared/providerGroup.js';
import {
  PROVIDER_GROUP_REPLY_SCOPE, providerGroupCommandBindings, type ProviderGroupHostCommandBindingDeps,
} from '../ipc-bindings/provider-group.js';
import type { HostFamilyAssembly } from './context.js';

export const HOST_PROVIDER_GROUP_FAMILY_NOTES = {
  owner: '通道只认分组属主给出的命令入口。属主还没就绪或正在换账号时明确报 PRECONDITION_FAILED，不回落旧处理。',
  push: 'provider-group:changed 带分组编号，只发给本机原生窗口。远控设备收到的是另一条不带编号的刷新提示。',
} as const;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly providerGroupCommand: ProviderGroupHostCommandBindingDeps['providerGroupCommand'];
  }
}

export const providerGroupFamily = {
  ...PROVIDER_GROUP_REPLY_SCOPE,
  family: 'provider-group',
  nativeOwnerPushChannels: [PROVIDER_GROUP_IPC.CHANGED],
  resultFields: {},
  ports: { providerGroupCommand: 'lazy' },
  bind: ctx => providerGroupCommandBindings({ providerGroupCommand: () => ctx.providerGroupCommand() }),
} satisfies HostFamilyAssembly;

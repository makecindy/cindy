import {
  createProviderShareDeviceLinkInboundCore,
  DELEGATION_DISPATCH_PORT_NAMES,
  type DelegationDispatchPortName,
  type DeviceLinkShareDelegationHoldClasses,
  type DeviceLinkShareDelegationPorts,
  type DeviceLinkShareInboundBinding,
  type DeviceLinkShareInboundHostPorts,
  type DeviceLinkShareInboundOwnerController,
  type DeviceLinkShareInboundOwnerDeviceLinkPorts,
  type DeviceLinkShareInboundPluginEngines,
  type DeviceLinkShareInboundSeam,
  type DeviceLinkShareRemoteAgentHostDeps,
  type ProviderShareDeviceLinkInboundBridge,
  type ProviderShareDeviceLinkInboundBridgeOptions,
} from '../agent/wave4/providerShareDeviceLinkInboundCore.js';

export const HOST_PROVIDER_SHARE_DEVICE_LINK_INBOUND_NOTES = {
  dormant: '设备链路来宾入站桥接的独立休眠装配：零生产导入者、零通道注册、零定时器、不改 main.ts、不改 D6 属主激活组合与 D3/D4 边界文件。',
  wiring: '调用方先建本桥接得到 inboundDeps 传给属主激活工厂，再把返回的 owner 控制器（deviceLink + attachRunHost + syncAccess）交给 createSeam(owner)，作为唯一可选参数注入 createHostDeviceLink。',
  invariants: '未绑定或已销毁时严格 fail-closed；单次仅允许绑定一份设备链路与一份唯一 RemoteAgentHost；不引入第二个 B6 用量写者。',
} as const;

export function createHostProviderShareDeviceLinkInboundBridge(
  options: ProviderShareDeviceLinkInboundBridgeOptions,
): ProviderShareDeviceLinkInboundBridge {
  if (
    !options?.pluginRemoteUse
    || typeof options.pluginRemoteUse.isOfferedToGuests !== 'function'
    || typeof options.pluginRemoteUse.isModelTurnedOff !== 'function'
    || (options.guestHosting !== undefined && options.guestHosting !== null && typeof options.guestHosting.getMaker !== 'function')
    || (options.guestHosting?.bindLocalGroupFastPolicy !== undefined && typeof options.guestHosting.bindLocalGroupFastPolicy !== 'function')
    || (options.startGuestHosted !== undefined && typeof options.startGuestHosted !== 'function')
    || (options.sharedGroupStatus !== undefined && typeof options.sharedGroupStatus !== 'function')
    || (options.canSwitchLocalAccount !== undefined && typeof options.canSwitchLocalAccount !== 'function')
    || (options.remoteModels !== undefined && typeof options.remoteModels !== 'function')
    || (options.now !== undefined && typeof options.now !== 'function')
  ) {
    throw new Error('Host provider share device-link inbound bridge requires valid pluginRemoteUse ports');
  }
  return createProviderShareDeviceLinkInboundCore(options);
}

export { DELEGATION_DISPATCH_PORT_NAMES };
export type {
  DelegationDispatchPortName,
  DeviceLinkShareDelegationHoldClasses,
  DeviceLinkShareDelegationPorts,
  DeviceLinkShareInboundBinding,
  DeviceLinkShareInboundHostPorts,
  DeviceLinkShareInboundOwnerController,
  DeviceLinkShareInboundOwnerDeviceLinkPorts,
  DeviceLinkShareInboundPluginEngines,
  DeviceLinkShareInboundSeam,
  DeviceLinkShareRemoteAgentHostDeps,
  ProviderShareDeviceLinkInboundBridge,
  ProviderShareDeviceLinkInboundBridgeOptions,
};

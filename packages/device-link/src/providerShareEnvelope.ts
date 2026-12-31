import {
  PROVIDER_SHARE_RELAY_CAPABILITY,
  DEVICE_SHARE_RELAY_CAPABILITY,
  ROUTED_KINDS,
  parseProviderShareScope,
  sharedTaskDeviceId,
  type Envelope,
  type ProviderShareEndpoint,
} from '@cindy/device-link-protocol';
import { parseDeviceSharePeer, deviceShareGuestPeer, deviceShareHostPeer } from './deviceSharePeer.js';
import { DeviceLinkError } from './protocol.js';
import { parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer } from './providerSharePeer.js';
import { decodeSharedTaskEnvelope, encodeSharedTaskEnvelope } from './sharedTaskEnvelope.js';

function peerKey(share: string, endpoint: ProviderShareEndpoint, device: unknown, deviceScope: boolean): string {
  const id = sharedTaskDeviceId(device);
  if (deviceScope) return endpoint.role === 'host' ? deviceShareHostPeer(share, id) : deviceShareGuestPeer(share, endpoint.memberId, id);
  return endpoint.role === 'host' ? providerShareHostPeer(share, id) : providerShareGuestPeer(share, endpoint.memberId, id);
}

export function encodeProviderShareEnvelope(env: Envelope, supportsScope: boolean): Envelope | null {
  return encodeShare(env, supportsScope, false);
}

function encodeShare(env: Envelope, supportsScope: boolean, deviceScope: boolean): Envelope | null {
  const peer = deviceScope ? parseDeviceSharePeer(env.dst) : parseProviderSharePeer(env.dst);
  if (!peer) return null;
  if (!supportsScope) throw new DeviceLinkError('VERSION_MISMATCH', deviceScope ? 'device share routing requires ' + DEVICE_SHARE_RELAY_CAPABILITY : 'provider share routing requires ' + PROVIDER_SHARE_RELAY_CAPABILITY);
  if (!ROUTED_KINDS.has(env.kind)) throw new DeviceLinkError('BAD_REQUEST', 'invalid provider share frame kind');
  const { src: _src, sharedTask: _task, providerShare: _scope, deviceShare: _device, ...frame } = env;
  return { ...frame, dst: peer.deviceId, [deviceScope ? 'deviceShare' : 'providerShare']: {
    shareId: peer.shareId,
    target: peer.role === 'host' ? { role: 'host' } : { role: 'guest', memberId: peer.memberId },
  } };
}

export function decodeProviderShareEnvelope(env: Envelope, supportsScope: boolean): Envelope | null {
  return decodeShare(env, supportsScope, false);
}

function decodeShare(env: Envelope, supportsScope: boolean, deviceScope: boolean): Envelope | null {
  try {
    if ((deviceScope ? env.providerShare : env.deviceShare) !== undefined) return null;
    if (!supportsScope || env.sharedTask !== undefined || (!ROUTED_KINDS.has(env.kind) && env.kind !== 'relay-error')) return null;
    const scope = parseProviderShareScope(deviceScope ? env.deviceShare : env.providerShare, env.kind !== 'relay-error');
    if (!scope) return null;
    if (env.kind === 'relay-error') {
      const payload = env.payload as Record<string, unknown> | undefined;
      if (!payload || typeof payload !== 'object') return null;
      return { ...env, payload: { ...payload, dst: peerKey(scope.shareId, scope.target, payload.dst, deviceScope) } };
    }
    return { ...env,
      src: peerKey(scope.shareId, scope.source!, env.src, deviceScope),
      dst: peerKey(scope.shareId, scope.target, env.dst, deviceScope),
    };
  } catch { return null; }
}

export interface ScopeSupport { sharedTask: boolean; providerShare: boolean; deviceShare?: boolean }

export function encodeScopedEnvelope(env: Envelope, support: ScopeSupport): Envelope {
  if (env.deviceShare !== undefined) throw new DeviceLinkError('BAD_REQUEST', 'device share scope requires a scoped local peer');
  const device = encodeShare(env, support.deviceShare === true, true);
  if (device) return device;
  const provider = encodeProviderShareEnvelope(env, support.providerShare);
  if (provider) return provider;
  if (env.providerShare !== undefined) throw new DeviceLinkError('BAD_REQUEST', 'provider share scope requires a scoped local peer');
  return encodeSharedTaskEnvelope(env, support.sharedTask);
}

export function decodeScopedEnvelope(env: Envelope, support: ScopeSupport): Envelope | null {
  if (env.deviceShare !== undefined) return decodeShare(env, support.deviceShare === true, true);
  if (env.providerShare !== undefined) return decodeProviderShareEnvelope(env, support.providerShare);
  return decodeSharedTaskEnvelope(env, support.sharedTask);
}

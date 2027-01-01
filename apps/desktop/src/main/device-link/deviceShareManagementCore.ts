import { AgentNetSharingError } from '@cindy/agent-net';
import type { DeviceShareSnapshot, DeviceShareView } from '../../shared/deviceShare.js';
import type { DeviceLinkSettings } from './settings-store.js';

export type DeviceShareSettingsReader = () => Pick<DeviceLinkSettings,
  'agentNetEnabled' | 'remoteControlEnabled' | 'remoteControlRevocationVersion'>;

export function captureDeviceShareAccess(read: DeviceShareSettingsReader) {
  const generation = () => {
    try {
      const settings = read();
      return settings.agentNetEnabled === true && settings.remoteControlEnabled === true
        ? settings.remoteControlRevocationVersion ?? 0 : null;
    } catch { return null; }
  };
  const initial = generation();
  return () => initial !== null && generation() === initial;
}

const failureReasons = ['DEVICE_SHARE_UNAVAILABLE', 'DEVICE_SHARE_OWNER_CHANGED', 'AGENT_NET_OWNER_CHANGED', 'SECURE_STORAGE_UNAVAILABLE'];
export function deviceShareFailureReason(error: unknown): string {
  return failureReasons.find(reason => error instanceof Error && error.message === reason) ?? 'OTHER';
}

export async function readDeviceShareSource<T>(read: () => Promise<T>, check: () => void) {
  try {
    return await read();
  } catch {
    return undefined;
  } finally {
    check();
  }
}

export async function deviceShareSnapshot(
  owned: () => Promise<DeviceShareView[]>,
  received: () => Promise<DeviceShareView[]>,
  check: () => void,
): Promise<DeviceShareSnapshot> {
  const [local, remote] = await Promise.all([readDeviceShareSource(owned, check), readDeviceShareSource(received, check)]);
  check();
  if (!local && !remote) throw new Error('DEVICE_SHARE_UNAVAILABLE');
  return { platform: process.platform, owned: local ?? [], received: remote ?? [] };
}

export async function confirmDeviceShareRevocation(send: () => Promise<unknown>, check: () => void, missing: () => Promise<boolean>) {
  let reply: unknown;
  try { reply = await send(); }
  catch (error) {
    check();
    if (!(error instanceof AgentNetSharingError) || error.status !== 404 || error.code !== 'NOT_FOUND' || !await missing()) throw error;
    check();
    return;
  }
  check();
  if (!reply || typeof reply !== 'object' || !('removed' in reply) || reply.removed !== true) {
    throw new Error('DEVICE_SHARE_REVOKE_FAILED');
  }
}

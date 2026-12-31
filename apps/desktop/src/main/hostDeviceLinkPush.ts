import {
  DEVICE_LINK_CONNECTION_ISSUE_CHANNEL, DEVICE_LINK_STATUS_CHANGED_CHANNEL,
} from '@cindy/maker-shared/host-ipc-registry';
import { deliverHostLiveOwnerPush, type HostPluginPushWindow } from './hostPluginPushDelivery.js';

const STATUS_PUSH_CHANNELS = new Set<string>([DEVICE_LINK_STATUS_CHANGED_CHANNEL]);
const CONNECTION_ISSUE_PUSH_CHANNELS = new Set<string>([DEVICE_LINK_CONNECTION_ISSUE_CHANNEL]);
const LINK_STATUSES = new Set(['stopped', 'connecting', 'online']);
const ISSUE_KINDS = new Set([
  'auth-failed', 'device-removed', 'replaced', 'too-many-connections',
  'version-mismatch', 'unstable', 'agent-net-relay-down',
]);

export function isHostDeviceLinkPush(channel: string) {
  return STATUS_PUSH_CHANNELS.has(channel) || CONNECTION_ISSUE_PUSH_CHANNELS.has(channel);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validPayload(channel: string, payload: unknown): boolean {
  if (STATUS_PUSH_CHANNELS.has(channel)) {
    return isRecord(payload) && typeof payload.status === 'string' && LINK_STATUSES.has(payload.status);
  }
  if (!isRecord(payload) || !('issue' in payload)) return false;
  const issue = payload.issue;
  return issue === null || (isRecord(issue) && typeof issue.kind === 'string' && ISSUE_KINDS.has(issue.kind));
}

export function deliverHostDeviceLinkPush<W extends HostPluginPushWindow>(
  channel: string, payload: unknown, stamp: unknown, windows: readonly W[],
  trusted: (win: W) => boolean, current: () => { dataOwnerId: string | null; ownerGeneration: number } | null,
): number {
  if (!isHostDeviceLinkPush(channel) || !validPayload(channel, payload)) return 0;
  return deliverHostLiveOwnerPush(channel, payload, stamp, windows, trusted, current);
}

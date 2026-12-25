import {
  sanitizeSourceName,
  shouldShowSourceDevice,
  type MessageSourceDevice,
} from '@cindy/maker-shared/message-source';

const SHORT_DEVICE_ID_LENGTH = 6;

export interface SourceDeviceListEntry {
  deviceId: string;
  name: string;
  isSelf?: boolean;
}

export interface SourceDeviceDisplay {
  name?: string;
  present: boolean | null;
}

function normalizedName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

export function resolveSourceDeviceDisplay(
  device: MessageSourceDevice,
  devices: readonly SourceDeviceListEntry[] | null | undefined,
): SourceDeviceDisplay {
  const live = devices?.find((item) => item.deviceId === device.deviceId);
  const name = sanitizeSourceName(live?.name) ?? device.name;
  const present = devices ? Boolean(live) : null;
  if (!name) return { present };
  const key = normalizedName(name);
  const collides = (devices ?? []).some(
    (item) => item.deviceId !== device.deviceId && normalizedName(item.name) === key,
  );
  return {
    name: collides ? `${name} (${device.deviceId.slice(0, SHORT_DEVICE_ID_LENGTH)})` : name,
    present,
  };
}

export function shouldShowSourceDeviceForViewer(
  device: MessageSourceDevice | undefined,
  viewer: {
    authDeviceId: string | null | undefined;
    devices: readonly SourceDeviceListEntry[] | null | undefined;
  },
): device is MessageSourceDevice {
  const selfDeviceId = viewer.devices?.find((item) => item.isSelf)?.deviceId;
  return (
    shouldShowSourceDevice(device, viewer.authDeviceId) &&
    shouldShowSourceDevice(device, selfDeviceId)
  );
}

export function myDevicesFocusPath(deviceId: string): string {
  return `/settings?tab=remote-control&section=devices&device=${encodeURIComponent(deviceId)}`;
}

const GROUP_MESSAGE_UUID_RE = /^[0-9a-f-]{36}$/i;

export function botGroupSourcePath(
  groupId: string | undefined,
  anchor?: { messageId?: string; threadRootId?: string },
): string | null {
  const id = groupId?.trim();
  if (!id || id === '.' || id === '..' || id.includes('\\')) return null;
  const base = `/bots/groups/${encodeURIComponent(id)}`;
  const messageId = anchor?.messageId?.trim();
  if (!messageId || !GROUP_MESSAGE_UUID_RE.test(messageId)) return base;
  const params = new URLSearchParams({ messageId });
  const threadRootId = anchor?.threadRootId?.trim();
  if (threadRootId && GROUP_MESSAGE_UUID_RE.test(threadRootId)) {
    params.set('threadRootId', threadRootId);
  }
  return `${base}?${params.toString()}`;
}

export function joinSourceTooltip(
  lines: ReadonlyArray<string | null | undefined | false>,
): string | undefined {
  const text = lines.filter((line): line is string => Boolean(line)).join('\n');
  return text || undefined;
}

import { namedSharePeer } from './namedSharePeer.js';

export const {
  host: deviceShareHostPeer,
  guest: deviceShareGuestPeer,
  parse: parseDeviceSharePeer,
  isPeer: isDeviceSharePeer,
} = namedSharePeer('device-share');
export type DeviceSharePeer = NonNullable<ReturnType<typeof parseDeviceSharePeer>>;

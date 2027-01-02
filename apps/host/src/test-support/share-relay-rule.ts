import { PROVIDER_SHARE_RELAY_CAPABILITY, type HelloPayload } from '@cindy/device-link';

const declares = (hello: HelloPayload | undefined) => hello?.capabilities?.includes(PROVIDER_SHARE_RELAY_CAPABILITY) === true;

export function shareRelayRefusal(sender: HelloPayload | undefined, target: HelloPayload | undefined) {
  if (!declares(sender)) return { code: 'VERSION_MISMATCH', message: 'providerShare support is required' };
  if (target && !declares(target)) return { code: 'VERSION_MISMATCH', message: 'providerShare support is required on the target' };
  return null;
}

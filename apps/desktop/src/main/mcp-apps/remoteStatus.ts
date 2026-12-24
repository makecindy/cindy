// Device Link and the plugin runtime initialize independently. Deny until both are ready.
let available: ((deviceId: string) => boolean) | undefined;
let refresh: (() => void) | undefined;

export function setRemoteStatusAccess(check: (deviceId: string) => boolean) {
  available = check;
  refresh?.();
}

export function onRemoteStatusAccessChanged(listener: () => void) {
  refresh = listener;
}

export const remoteStatusAvailable = (deviceId: string) => available?.(deviceId) === true;
export const refreshRemoteStatus = () => refresh?.();

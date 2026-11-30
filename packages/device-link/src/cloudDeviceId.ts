/** Matches the device ID shape assigned to managed Cloud Cindy instances. */
export const isCloudDeviceId = (deviceId: string | null | undefined): deviceId is string =>
  !!deviceId && /^cloud-device-[a-f0-9]{24}$/.test(deviceId);

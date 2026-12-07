export async function startReviewOnDevice(
  request: Parameters<Window['electronAPI']['maker']['startReview']>[0],
  deviceId: string | null | undefined,
): Promise<void> {
  if (deviceId === undefined || deviceId === '') {
    throw new Error('[DEVICE_LINK_NOT_CONNECTED] Review task ownership is unresolved');
  }
  if (deviceId !== null) {
    await window.electronAPI.deviceLink.invoke(deviceId, 'maker:review:start', [request]);
  } else {
    await window.electronAPI.maker.startReview(request);
  }
}

export async function hasWebpAnimation(bytes: Uint8Array<ArrayBuffer>): Promise<boolean | undefined> {
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF' ||
    String.fromCharCode(...bytes.subarray(8, 12)) !== 'WEBP') return false;
  if (typeof ImageDecoder === 'undefined') return undefined;
  const decoder = new ImageDecoder({ data: bytes, type: 'image/webp' });
  try {
    await decoder.tracks.ready;
    const count = decoder.tracks.selectedTrack?.frameCount;
    return count ? count > 1 : undefined;
  } finally {
    decoder.close();
  }
}

/** Gallery or uploaded art, normalised to a small JPEG so it fits the invoke input limit. */
export async function toRemoteAvatar(base64: string): Promise<string> {
  const image = new Image();
  image.src = `data:image/png;base64,${base64}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Image unavailable');
  context.drawImage(image, 0, 0, 128, 128);
  return canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
}

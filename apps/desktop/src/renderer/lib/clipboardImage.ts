export async function resolveClipboardImageBytes(blob: Blob) {
  if (blob.size > 0) {
    const buffer = new Uint8Array(await blob.arrayBuffer());
    if (buffer.byteLength) return { blob, buffer };
  }
  const png = await window.electronAPI?.readImageFromClipboard?.();
  if (!png?.byteLength) return null;
  return { blob: new Blob([png], { type: 'image/png' }), buffer: new Uint8Array(png) };
}

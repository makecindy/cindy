export interface ResolvedClipboardImage {
  buffer: Uint8Array;
  mimeType: string;
  blob: Blob;
}

function toUint8Array(data: Uint8Array | ArrayBuffer): Uint8Array {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

export async function resolveClipboardImageBytes(
  blob: Blob,
): Promise<ResolvedClipboardImage | null> {
  let domReadError: unknown;
  let hadDomReadError = false;
  if (blob.size > 0) {
    try {
      const buffer = new Uint8Array(await blob.arrayBuffer());
      if (buffer.byteLength > 0) {
        return {
          buffer,
          mimeType: blob.type || 'image/png',
          blob,
        };
      }
    } catch (error) {
      hadDomReadError = true;
      domReadError = error;
    }
  }

  const readNative =
    typeof window !== 'undefined' ? window.electronAPI?.readImageFromClipboard : undefined;
  if (typeof readNative !== 'function') {
    if (hadDomReadError) throw domReadError;
    return null;
  }

  const native = await readNative();
  if (!native?.buffer) {
    if (hadDomReadError) throw domReadError;
    return null;
  }
  const normalized = toUint8Array(native.buffer);
  if (normalized.byteLength === 0) {
    if (hadDomReadError) throw domReadError;
    return null;
  }
  const copy = Uint8Array.from(normalized);
  const mimeType = native.mimeType || 'image/png';
  return {
    buffer: copy,
    mimeType,
    blob: new Blob([copy], { type: mimeType }),
  };
}

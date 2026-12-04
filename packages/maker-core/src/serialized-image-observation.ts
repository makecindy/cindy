/** Constant-space JSON string-token scan. Never decodes/copies image bytes or parses a large body. */
export function serializedImageMeasurements(body: string | Uint8Array): {
  embeddedImageCount: number; externalImageCount: number; imageBase64Bytes: number; imageDecodedBytes: number; complete: boolean;
} {
  const result = { embeddedImageCount: 0, externalImageCount: 0, imageBase64Bytes: 0, imageDecodedBytes: 0, complete: true };
  const code = (i: number) => typeof body === 'string' ? body.charCodeAt(i) : body[i];
  const view = typeof body === 'string' ? undefined : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const find = (character: string, from: number) => typeof body === 'string'
    ? body.indexOf(character, from) : view!.indexOf(character.charCodeAt(0), from);
  const small = (start: number, end: number) => typeof body === 'string' ? body.slice(start, end)
    : Buffer.from(body.buffer, body.byteOffset + start, end - start).toString('utf8');
  type ImageData = { length: number; padding: number; escaped?: boolean };
  type Frame = { object: boolean; key: string; expectKey: boolean; imageUrl: boolean; type?: string; media?: string; data?: ImageData };
  const stack: Frame[] = [];
  const add = (data: ImageData) => {
    if (data.escaped) { result.complete = false; return; }
    result.embeddedImageCount++;
    result.imageBase64Bytes += data.length;
    result.imageDecodedBytes += Math.max(0, Math.floor(data.length * 3 / 4) - data.padding);
  };
  for (let i = 0; i < body.length; i++) {
    const c = code(i);
    if (c === 123 || c === 91) {
      if (stack.length >= 64) { result.complete = false; break; }
      stack.push({ object: c === 123, key: '', expectKey: c === 123, imageUrl: stack.at(-1)?.key === 'image_url' });
    } else if (c === 125 || c === 93) {
      const frame = stack.pop();
      if (frame?.data && frame.type === 'base64' && frame.media?.startsWith('image/')) add(frame.data);
    } else if (c === 44) {
      const frame = stack.at(-1);
      if (frame?.object) { frame.expectKey = true; frame.key = ''; }
    } else if (c === 34) {
      const start = i + 1;
      let end = find('"', start);
      while (end >= 0) {
        let slashes = 0;
        for (let cursor = end - 1; cursor >= start && code(cursor) === 92; cursor--) slashes++;
        if (slashes % 2 === 0) break;
        end = find('"', end + 1);
      }
      if (end < 0) { result.complete = false; break; }
      i = end;
      const escape = find('\\', start);
      const escaped = escape >= start && escape < end;
      const frame = stack.at(-1);
      if (!frame?.object) continue;
      const length = i - start;
      if (frame.expectKey) {
        frame.key = !escaped && length <= 32 ? small(start, i) : '';
        frame.expectKey = false;
      } else if (frame.key === 'type' && length < 32) frame.type = small(start, i);
      else if (frame.key === 'media_type' && length < 128) frame.media = small(start, i);
      else if (frame.key === 'data') {
        frame.data = { length, escaped, padding: code(i - 1) === 61 ? code(i - 2) === 61 ? 2 : 1 : 0 };
      } else if (frame.key === 'image_url' || frame.key === 'url' && frame.imageUrl) {
        const prefix = small(start, Math.min(i, start + 128));
        if (prefix.startsWith('data:image/')) {
          const marker = prefix.indexOf(';base64,');
          if (marker >= 0 && !escaped) add({ length: length - marker - 8,
            padding: code(i - 1) === 61 ? code(i - 2) === 61 ? 2 : 1 : 0 });
          else result.complete = false;
        } else result.externalImageCount++;
      }
    }
  }
  if (stack.length > 0) result.complete = false;
  return result;
}

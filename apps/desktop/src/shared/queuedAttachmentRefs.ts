export function collectQueuedAttachmentRefs(item: unknown): Set<string> {
  const refs = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === 'string' && value) refs.add(value);
  };
  const input = (item && typeof item === 'object' ? item : {}) as {
    files?: unknown;
    persistedContent?: unknown;
  };
  for (const file of Array.isArray(input.files) ? input.files : []) {
    if (!file || typeof file !== 'object') continue;
    add((file as { url?: unknown }).url);
    add((file as { path?: unknown }).path);
  }
  if (typeof input.persistedContent === 'string') {
    try {
      const parsed = JSON.parse(input.persistedContent) as { images?: unknown; files?: unknown };
      for (const image of Array.isArray(parsed?.images) ? parsed.images : []) {
        if (image && typeof image === 'object') add((image as { url?: unknown }).url);
      }
      for (const file of Array.isArray(parsed?.files) ? parsed.files : []) {
        if (file && typeof file === 'object') add((file as { path?: unknown }).path);
      }
    } catch {
    }
  }
  return refs;
}

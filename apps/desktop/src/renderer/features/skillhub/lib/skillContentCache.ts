const MAX_CONTENT_CACHE = 50;

const contentCache = new Map<string, string>();

export function getCachedContent(key: string): string | null {
  return contentCache.get(key) ?? null;
}

export function hasCachedContent(key: string): boolean {
  return contentCache.has(key);
}

export function setCachedContent(key: string, value: string): void {
  contentCache.delete(key);
  contentCache.set(key, value);
  evictIfNeeded(contentCache);
}

export function deleteCachedContent(key: string): void {
  contentCache.delete(key);
}

function evictIfNeeded(map: Map<string, string>): void {
  if (map.size > MAX_CONTENT_CACHE) {
    const oldest = map.keys().next().value!;
    map.delete(oldest);
  }
}

export async function prefetchSkillContent(mdPath: string): Promise<void> {
  if (!mdPath) return;
  if (hasCachedContent(mdPath)) return;
  try {
    const isMarkdown = mdPath.toLowerCase().endsWith('.md');
    const res = isMarkdown
      ? await window.electronAPI.skillhub.readSkill({ mdPath })
      : await window.electronAPI.skillhub.readSiblingFile({ filePath: mdPath });
    if (res.success) {
      setCachedContent(mdPath, res.content ?? '');
    } else {
      deleteCachedContent(mdPath);
    }
  } catch {
    deleteCachedContent(mdPath);
  }
}

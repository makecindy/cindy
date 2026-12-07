export interface MemoryReadReceipt {
  key: string;
  title: string;
  scope?: 'user' | 'project';
}

export function readMemoryReadReceipts(value: unknown): MemoryReadReceipt[] {
  if (!Array.isArray(value)) return [];
  const items: MemoryReadReceipt[] = [];
  for (const item of value) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as { key?: unknown }).key !== 'string' ||
      (item as { key: string }).key.length === 0 ||
      typeof (item as { title?: unknown }).title !== 'string' ||
      (item as { title: string }).title.length === 0
    ) {
      continue;
    }
    const raw = item as { key: string; title: string; scope?: unknown };
    const scope = raw.scope === 'user' || raw.scope === 'project' ? raw.scope : undefined;
    items.push(scope ? { key: raw.key, title: raw.title, scope } : { key: raw.key, title: raw.title });
  }
  return items;
}

export function mergeMemoryReadReceipts(
  previous: MemoryReadReceipt[],
  incoming: MemoryReadReceipt[],
): MemoryReadReceipt[] {
  const merged = new Map<string, MemoryReadReceipt>();
  for (const item of previous) merged.set(`${item.scope ?? ''}:${item.key}`, item);
  for (const item of incoming) merged.set(`${item.scope ?? ''}:${item.key}`, item);
  return [...merged.values()];
}

export function redactMemoryReadReceiptsForSharedGuest(value: unknown): MemoryReadReceipt[] {
  return readMemoryReadReceipts(value).filter((item) => item.scope === 'project');
}

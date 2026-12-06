/**
 * Durable read receipts attached to the originating assistant message (`agent_meta.memoryReads`),
 * kept strictly separate from `botLearning` save receipts so reading and writing the same shard in
 * one turn never overwrite each other or mix into "Remembered".
 */
export interface MemoryReadReceipt {
  /** Shard filename (e.g. `feedback_response-style.md`). Never a filesystem path. */
  key: string;
  /** Display title of the memory entry. */
  title: string;
  /**
   * Which Cindy memory was read: `user` (about the user, every project) or `project` (this task's
   * repository or folder). Omitted when reading another project via the `project` parameter or for
   * legacy single-store scopes: receipts travel with the message and must never carry paths.
   */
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

/**
 * Strip account-level (`user`) and cross-project (`scope === undefined`) read receipts before
 * persisting in a shared conversation ("others can speak") or projecting rows to a shared-task
 * guest. Only the shared task's own `project` scope reads may remain visible to guests.
 */
export function redactMemoryReadReceiptsForSharedGuest(value: unknown): MemoryReadReceipt[] {
  return readMemoryReadReceipts(value).filter((item) => item.scope === 'project');
}

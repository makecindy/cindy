export interface PermissionAttachmentSummary {
  groupName: string;
  isExternal: boolean;
  threadTitle?: string;
  files: { name: string; size: number }[];
  totalBytes: number;
}

export function parsePermissionAttachmentSummary(raw: unknown): PermissionAttachmentSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const groupName = typeof record.groupName === 'string' ? record.groupName.trim() : '';
  if (!groupName || typeof record.isExternal !== 'boolean') return undefined;
  if (typeof record.totalBytes !== 'number' || !Number.isFinite(record.totalBytes) || record.totalBytes < 0) return undefined;
  if (!Array.isArray(record.files) || record.files.length === 0) return undefined;
  const files: { name: string; size: number }[] = [];
  for (const item of record.files) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const entry = item as Record<string, unknown>;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const size = entry.size;
    if (!name || typeof size !== 'number' || !Number.isFinite(size) || size < 0) return undefined;
    files.push({ name, size });
  }
  const threadTitle = typeof record.threadTitle === 'string' && record.threadTitle.trim().length > 0
    ? record.threadTitle.trim()
    : undefined;
  return {
    groupName,
    isExternal: record.isExternal,
    ...(threadTitle ? { threadTitle } : {}),
    files,
    totalBytes: record.totalBytes,
  };
}

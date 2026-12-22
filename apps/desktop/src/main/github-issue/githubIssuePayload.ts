import type { RemoteIssue, RemoteIssuePage } from './myIssuesService';

export function parseIssuePage(value: unknown): RemoteIssuePage {
  const record = asRecord(value);
  const rawItems = Array.isArray(value)
    ? value
    : Array.isArray(record?.issues)
      ? record.issues
      : Array.isArray(record?.items)
        ? record.items
        : [];
  const issues = rawItems
    .map(parseRemoteIssue)
    .filter((issue): issue is RemoteIssue => issue !== null);
  return { issues, totalCount: readTotalCount(record) };
}

function readTotalCount(record: Record<string, unknown> | null): number | null {
  for (const key of ['total_count', 'totalCount', 'total']) {
    const value = record?.[key];
    if (typeof value === 'number') return value;
  }
  const hasMore = record?.hasMore ?? record?.has_more;
  if (hasMore === true && Array.isArray(record?.issues)) return record.issues.length + 1;
  if (hasMore === true && Array.isArray(record?.items)) return record.items.length + 1;
  return null;
}

export function parseRemoteIssue(value: unknown): RemoteIssue | null {
  const record = asRecord(value);
  if (!record) return null;
  const number = readNumber(record, ['number', 'issueNumber']);
  const title = readString(record, ['title']);
  const htmlUrl = readString(record, ['html_url', 'htmlUrl', 'url']);
  const createdAt = readString(record, ['created_at', 'createdAt']);
  if (
    number === null ||
    !Number.isInteger(number) ||
    !title ||
    !htmlUrl ||
    !createdAt ||
    !Number.isFinite(Date.parse(createdAt))
  ) {
    return null;
  }
  return {
    number,
    title,
    htmlUrl,
    state: readString(record, ['state']) === 'closed' ? 'closed' : 'open',
    labels: parseLabels(record.labels ?? record.type),
    createdAt,
    updatedAt: readString(record, ['updated_at', 'updatedAt']),
    commentCount: readNumber(record, ['comments', 'commentCount']),
  };
}

function parseLabels(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const label of value) {
    if (typeof label === 'string') {
      names.push(label);
      continue;
    }
    const name = asRecord(label)?.name;
    if (typeof name === 'string') names.push(name);
  }
  return names;
}

export function isGithubNotFoundMessage(message: string): boolean {
  return /HTTP 404|not found/i.test(message);
}

function readString(record: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function readNumber(record: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

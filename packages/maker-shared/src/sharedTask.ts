export type SharedTaskRole = 'host' | 'guest';
export type SharedTaskStatus = 'active' | 'closed';

export interface SharedTaskAuthor {
  sharedTaskId: string;
  sessionId: string;
  memberId: string;
  accountId: string;
  displayName: string;
}

export function sharedTaskAuthorMemberId(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object' || !('sharedTaskAuthor' in meta)) return undefined;
  const author = meta.sharedTaskAuthor;
  if (!author || typeof author !== 'object' || !('memberId' in author)) return undefined;
  return typeof author.memberId === 'string' && author.memberId.trim()
    ? author.memberId.trim().slice(0, 128)
    : undefined;
}

export function sharedTaskAuthorAccountId(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object' || !('sharedTaskAuthor' in meta)) return undefined;
  const author = meta.sharedTaskAuthor;
  if (!author || typeof author !== 'object' || !('accountId' in author)) return undefined;
  return typeof author.accountId === 'string' && author.accountId.trim()
    ? author.accountId.trim().slice(0, 128)
    : undefined;
}

export function sharedTaskAuthorName(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object' || !('sharedTaskAuthor' in meta)) return undefined;
  const author = meta.sharedTaskAuthor;
  if (!author || typeof author !== 'object' || !('displayName' in author)) return undefined;
  return typeof author.displayName === 'string' ? author.displayName.slice(0, 128) : undefined;
}

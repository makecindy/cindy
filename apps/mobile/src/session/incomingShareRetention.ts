const SHARE_COPY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function isShareCopyExpired(created: number | null | undefined, now: number): boolean {
  return typeof created === 'number' && Number.isFinite(created) && created > 0
    && now - created >= SHARE_COPY_RETENTION_MS;
}

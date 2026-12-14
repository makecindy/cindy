export function formatRelativeTime(
  iso: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return iso;
  const diffMs = Date.now() - then;
  const days = Math.floor(diffMs / 86_400_000);
  if (days >= 1) return t('settings.remote.codexSync.daysAgo', { n: days });
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours >= 1) return t('settings.remote.codexSync.hoursAgo', { n: hours });
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes >= 1) return t('settings.remote.codexSync.minutesAgo', { n: minutes });
  return t('settings.remote.codexSync.justNow');
}

export function buildCodexSyncWarning(
  hostId: string,
  remoteExists: boolean,
  remoteMtime: string | null,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const securityLine = t('settings.remote.codexSync.warnShared', { hostId });
  if (!remoteExists) {
    return [
      t('settings.remote.codexSync.descFirstPush', { hostId }),
      '',
      `⚠️ ${securityLine}`,
    ].join('\n');
  }
  const ageLine = remoteMtime
    ? t('settings.remote.codexSync.descOverwriteWithAge', {
        hostId,
        when: formatRelativeTime(remoteMtime, t),
      })
    : t('settings.remote.codexSync.descOverwrite', { hostId });
  return [
    ageLine,
    '',
    `⚠️ ${t('settings.remote.codexSync.warnOverwrite')}`,
    '',
    `⚠️ ${securityLine}`,
  ].join('\n');
}

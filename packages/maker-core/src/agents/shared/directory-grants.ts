export const FULL_ACCESS_DISABLED_GUIDANCE = 'Full access is now disabled. Follow the current task permissions.';

export function formatDirectoryGrantNotice(declaration: string, replacesEarlier: boolean, accessReset: string): string {
  const sections: string[] = [];
  if (replacesEarlier && accessReset) sections.push(accessReset);
  if (replacesEarlier && declaration) {
    sections.push('The following extra directory grants replace all earlier extra directory grants.');
  }
  sections.push(declaration || 'No extra reference or writable directories are currently authorized. Disregard all earlier extra directory grants.');
  return sections.join('\n\n');
}

export function formatDirectoryGrants(
  readOnlyDirs: readonly string[],
  writableDirs: readonly string[],
  libraryRoot?: string | null,
  bypassPermissions = false,
): string {
  const sections: string[] = [];
  if (bypassPermissions) {
    sections.push(
      'Full access is enabled. User-requested file operations may extend beyond the working directory and listed folders. No extra folder grant is needed. Respect user limits, plan and review restrictions, and OS permissions. If access fails, report the actual path and error. Never write the plugin library root.',
    );
  }
  const dedupReadOnly = [...new Set(readOnlyDirs.filter((dir) => dir.trim()))];
  if (dedupReadOnly.length > 0) {
    const userDirs = typeof libraryRoot === 'string'
      ? dedupReadOnly.filter((dir) => dir !== libraryRoot)
      : dedupReadOnly;
    sections.push(
      '<cindy-extra-reference-directories>',
      bypassPermissions
        ? 'These are reference locations. Resolve library:assets/<2>/<hash>/blob.<ext> against the latest authorized plugin library root.'
        : 'This task can read extra references as read-only. If a plugin library root is authorized as a host-owned extraDir, resolve the latest library:assets/<2>/<hash>/blob.<ext> relative key against that root; do not cache roots across directory changes. Do not modify them.',
      ...userDirs.map((dir) => '- ' + dir),
      '</cindy-extra-reference-directories>',
    );
  }
  const dedupWritable = [...new Set(writableDirs.filter((dir) => dir.trim()))];
  if (dedupWritable.length > 0) {
    sections.push(
      '<cindy-extra-writable-directories>',
      bypassPermissions
        ? 'Additional writable locations:'
        : 'The user explicitly allowed additional writable locations for this task. Stay inside those grants; do not write the plugin library root.',
      ...dedupWritable.map((dir) => '- ' + dir),
      '</cindy-extra-writable-directories>',
    );
  }
  return sections.join('\n');
}

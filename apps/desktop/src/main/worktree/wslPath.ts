export function isManagedWslPath(input: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') return false;
  const unc = input.replaceAll('\\', '/');
  const parts = unc.slice(2).split('/');
  return /^\/\/(?:wsl\.localhost|wsl\$)\/[a-z0-9][a-z0-9._-]*\//i.test(unc)
    && !unc.includes(':') && !unc.includes('\0')
    && parts.length >= 5 && parts.at(-2) === '.cindy-worktrees'
    && parts.every(part => part && part !== '.' && part !== '..');
}

export function usesMacProtectionOverride(platform?: string, version?: string): boolean {
  if (platform !== 'darwin' || !version) return false;
  const [major, minor] = version.split('.').map(Number);
  return major > 27 || (major === 27 && minor >= 3);
}

export function macPermissionAppPath(platform: string, executable: string): string | undefined {
  if (platform !== 'darwin') return undefined;
  return /^(.+?\.app)\/Contents\/(?:Frameworks\/[^/]+\.app\/Contents\/)?MacOS\/[^/]+$/.exec(executable)?.[1];
}

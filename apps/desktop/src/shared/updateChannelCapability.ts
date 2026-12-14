export function supportsBetaUpdateChannel(platform: string, arch: string): boolean {
  return platform !== 'linux' || arch === 'x64' || arch === 'arm64';
}

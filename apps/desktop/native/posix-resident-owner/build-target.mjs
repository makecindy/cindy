export function residentOwnerCompiler(hostPlatform, hostArch, targetPlatform, targetArch) {
  if (hostPlatform !== targetPlatform) throw new Error('POSIX resident owner requires a matching build platform');
  if (targetPlatform === 'darwin') {
    const arch = targetArch === 'x64' ? 'x86_64' : targetArch === 'arm64' ? 'arm64' : null;
    if (!arch || !['x64', 'arm64'].includes(hostArch)) throw new Error('Unsupported macOS resident owner architecture');
    return { command: 'clang', args: ['-arch', arch] };
  }
  if (targetPlatform === 'linux' && hostArch === targetArch && ['x64', 'arm64'].includes(targetArch)) {
    return { command: 'cc', args: [] };
  }
  throw new Error('POSIX resident owner requires a supported native Linux build target');
}

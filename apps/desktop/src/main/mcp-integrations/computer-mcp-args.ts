import { execFile } from 'node:child_process';

export function resolveCuaMcpArgs(executable: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(executable, ['mcp', '--help'], {
      windowsHide: true,
      timeout: 3_000,
      killSignal: 'SIGKILL',
    }, (error, stdout) => {
      const supportsLegacy = !error && /^\s*--legacy-mcp(?:\s|$)/m.test(stdout);
      resolve(supportsLegacy ? ['mcp', '--legacy-mcp'] : ['mcp']);
    });
  });
}

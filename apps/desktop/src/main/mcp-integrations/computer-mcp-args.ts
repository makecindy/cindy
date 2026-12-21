import { execFile } from 'node:child_process';

export function resolveCuaMcpArgs(executable: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(executable, ['mcp', '--help'], {
      windowsHide: true,
      timeout: 3_000,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const help = stdout + '\n' + stderr;
      const supportsLegacy = !error && /^\s*--legacy-mcp(?:\s|$)/m.test(help);
      resolve(supportsLegacy ? ['mcp', '--legacy-mcp'] : ['mcp']);
    });
  });
}

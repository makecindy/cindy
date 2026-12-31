import { spawn, spawnSync } from 'node:child_process';
import { bundledLinuxDesktop } from '../runtime-layout.mjs';
import type { LinuxDesktop } from './linux-desktop-codec.ts';

export function linuxDesktopProcess(binary: string): LinuxDesktop {
  return {
    binary,
    async ask({ args, env, input, limitMs, maxAnswer }) {
      const child = spawn(binary, args, { env, stdio: ['pipe', 'pipe', 'ignore'] });
      const limit = setTimeout(() => { child.kill('SIGKILL'); }, limitMs);
      try {
        return await new Promise<string>((resolve, reject) => {
          let text = '';
          child.once('error', reject);
          child.stdin.on('error', () => {});
          child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            if (child.killed) return;
            text += chunk;
            if (text.length <= maxAnswer) return;
            text = '';
            child.kill('SIGKILL');
          });
          child.once('close', () => { resolve(text); });
          child.stdin.end(input);
        });
      } finally {
        clearTimeout(limit);
      }
    },
    askNow({ args, env, input, limitMs, maxAnswer }) {
      const result = spawnSync(binary, args, { input, encoding: 'utf8', env, stdio: ['pipe', 'pipe', 'ignore'],
        timeout: limitMs, killSignal: 'SIGKILL', maxBuffer: maxAnswer });
      if (result.error) throw result.error;
      return result.stdout;
    },
  };
}

export function bundledLinuxDesktopProcess(): LinuxDesktop | null {
  const binary = bundledLinuxDesktop();
  return binary ? linuxDesktopProcess(binary) : null;
}

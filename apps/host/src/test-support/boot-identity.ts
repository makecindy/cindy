import { createHash } from 'node:crypto';
import type { WindowsCutoverPorts } from '../agent/windows-production-cutover.js';

export function bootNamed(name: string, platform: 'darwin' | 'win32' = 'darwin'): string {
  const id = createHash('sha256').update(name).digest('hex');
  return platform + ':' + [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20, 32)].join('-');
}

export function windowsPortsNamed(boot: string, acquire: WindowsCutoverPorts['acquire']): WindowsCutoverPorts {
  const started = Date.now() - Math.floor(performance.now());
  return {
    boot: async () => ({ boot: bootNamed(boot, 'win32'), machine: 'c'.repeat(64) }),
    acquire: async profile => ({ ...await acquire(profile), singletonPid: process.pid }),
    inspect: async () => ({ bootType: 0, started, singleton: '1', writers: [] }),
  };
}

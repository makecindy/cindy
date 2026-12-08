import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CERT_LIFETIME_MS, type DeviceView } from '@cindy/agent-net-protocol';

const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_DEVICES = 256;

export interface AgentNetDirectoryCache {
  devices: DeviceView[];
  expiresAt: number;
}

export async function readAgentNetDirectoryCache(file: string, assertCurrent: () => void = () => undefined): Promise<AgentNetDirectoryCache> {
  try {
    const stat = await fs.promises.stat(file); assertCurrent();
    if (stat.size > MAX_CACHE_BYTES) return { devices: [], expiresAt: 0 };
    const value: unknown = JSON.parse(await fs.promises.readFile(file, 'utf8')); assertCurrent();
    const cached = value as { version?: unknown; receivedAt?: unknown; devices?: unknown };
    const receivedAt = Array.isArray(value) ? stat.mtimeMs : cached?.version === 1 ? cached.receivedAt : null;
    const devices = Array.isArray(value) ? value : cached?.devices;
    if (typeof receivedAt === 'number' && Number.isFinite(receivedAt) && receivedAt <= Date.now() + 30_000 && Array.isArray(devices)) {
      return { devices: devices.slice(0, MAX_CACHED_DEVICES) as DeviceView[], expiresAt: receivedAt + CERT_LIFETIME_MS };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return { devices: [], expiresAt: 0 };
}

export function writeAgentNetDirectoryCache(file: string, devices: readonly DeviceView[]): void {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, receivedAt: Date.now(), devices }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } catch {
    try { fs.rmSync(temporary, { force: true }); } catch { }
  }
}

import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MODEL_GROUP_LIMITS } from '../../shared/modelGroups.js';
import { fetchProviderModels, readLimitedBody } from '../maker-host/provider-model-fetch.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';

// A loopback client identifier documented by Magpie, never an upstream provider credential.
export const MAGPIE_CLIENT = 'magpie-cindy';

async function localPort(): Promise<number> {
  const path = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie', 'settings.json');
  const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return 3425;
  try {
    const limit = 256 * 1024;
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error('Magpie settings too large');
    const port: unknown = JSON.parse(buffer.toString('utf8', 0, bytesRead)).port ?? 3425;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid Magpie port');
    return port;
  } finally {
    await file.close();
  }
}

export async function discoverMagpieGroups() {
  const port = await localPort();
  const origin = `http://127.0.0.1:${port}`;
  const hello = await outboundFetch(origin + '/api/hello', { redirect: 'error', signal: AbortSignal.timeout(3500) });
  if (!hello.ok) {
    await hello.body?.cancel();
    throw new Error('Magpie unavailable');
  }
  const identity = JSON.parse(await readLimitedBody(hello, 16 * 1024));
  if (identity?.name !== 'magpie' || identity.error) throw new Error('Not a Magpie gateway');
  const result = await fetchProviderModels({
    agent: 'pi', baseUrl: origin + '/v1', apiKey: MAGPIE_CLIENT, allowEmpty: true, responseByteLimit: 4 * 1024 * 1024,
  }, (url, init) => {
    if (new URL(String(url)).origin !== origin) throw new Error('Unexpected Magpie catalog origin');
    return outboundFetch(url, { ...init, redirect: 'error' });
  });
  if (!result.ok || result.complete === false || !result.models) throw new Error('Magpie catalog unavailable');
  const groups = result.models.filter(model => /^(group|auto)\/[^\s\x00-\x1f]+$/u.test(model.id)
    && model.id.length <= MODEL_GROUP_LIMITS.field);
  return { port, groups };
}

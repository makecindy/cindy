import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { AdmissionError } from '@cindy/maker-core/handover-gate';

export interface CutoverEndpoint {
  instanceId: string;
  baseUrl: string;
  pid: number;
}

export function cutoverScope(directory: string): string {
  try {
    const profile = realpathSync.native(directory);
    const stat = lstatSync(profile, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) throw new AdmissionError('HANDOVER_UNVERIFIED');
    return createHash('sha256').update(JSON.stringify([profile, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)])).digest('hex');
  } catch (error) {
    if (error instanceof AdmissionError) throw error;
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
}

export function cutoverSocket(scope: string, instanceId: string): string {
  const id = createHash('sha256').update(scope + '/' + instanceId).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? '\\\\.\\pipe\\cindy-cutover-' + id : join('/tmp', 'cindy-cutover-' + id);
}

export function cutoverProof(token: string, role: 'client' | 'host', scope: string, endpoint: CutoverEndpoint, nonce: string): string {
  return createHmac('sha256', token).update(JSON.stringify(['desktop-cutover-v1', role, scope, endpoint.instanceId, endpoint.baseUrl, endpoint.pid, nonce])).digest('hex');
}

export function proofMatches(received: unknown, expected: string): boolean {
  return typeof received === 'string' && /^[a-f0-9]{64}$/.test(received) &&
    timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'));
}

export async function authenticateCutoverClient(profile: string, endpoint: CutoverEndpoint) {
  if (!/^[a-f0-9-]{36}$/.test(endpoint.instanceId) || !Number.isSafeInteger(endpoint.pid) || endpoint.pid < 1 ||
      !/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(endpoint.baseUrl)) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const scope = cutoverScope(profile);
  const token = readFileSync(join(profile, 'host-api-token'), 'utf8').trim();
  if (!token) throw new AdmissionError('HANDOVER_UNVERIFIED');
  const nonce = randomBytes(32).toString('hex');
  const received = await new Promise<unknown>((resolve, reject) => {
    const req = request({ socketPath: cutoverSocket(scope, endpoint.instanceId), path: '/', method: 'POST',
      headers: { 'x-cindy-challenge': nonce, 'x-cindy-proof': cutoverProof(token, 'client', scope, endpoint, nonce) },
      signal: AbortSignal.timeout(3_000), agent: false }, response => {
      response.resume();
      resolve(response.statusCode === 204 && response.headers['x-cindy-proof']);
    });
    req.once('error', reject);
    req.end();
  });
  if (scope !== cutoverScope(profile) || !proofMatches(received, cutoverProof(token, 'host', scope, endpoint, nonce)))
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  try {
    return { scope, directory: join(realpathSync.native(profile), 'host-client-singleton') };
  } catch {
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
}

let client: { scope: string; directory: string; instance: string; url: string } | undefined;

export async function attachAdoptedDesktop(profile: string, env: NodeJS.ProcessEnv): Promise<void> {
  try {
    const endpoint = JSON.parse(readFileSync(join(profile, 'host-endpoint.json'), 'utf8')) as CutoverEndpoint;
    if ((env.CINDY_HOST_INSTANCE && env.CINDY_HOST_INSTANCE !== endpoint.instanceId) ||
        (env.CINDY_HOST_API && new URL(env.CINDY_HOST_API).origin !== endpoint.baseUrl))
      throw new AdmissionError('HANDOVER_UNVERIFIED');
    const grant = await authenticateCutoverClient(profile, endpoint);
    client = { ...grant, instance: endpoint.instanceId, url: endpoint.baseUrl };
    env.CINDY_HOST_API = endpoint.baseUrl;
    env.CINDY_HOST_INSTANCE = endpoint.instanceId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AdmissionError('WRITER_RESTART_REQUIRED');
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  }
}

export function authenticatedClientSingleton(profile: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!client) return;
  if (client.scope !== cutoverScope(profile) || client.instance !== env.CINDY_HOST_INSTANCE || client.url !== env.CINDY_HOST_API)
    throw new AdmissionError('HANDOVER_UNVERIFIED');
  return client.directory;
}

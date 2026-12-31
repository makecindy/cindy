import fs from 'node:fs';
import path from 'node:path';

export const HOST_PRESENCE_NOTES = Object.freeze([
  'Cindy Host and this service sign in to the relay as the same device, and the relay keeps only the newest connection. Host says so when it takes that connection, and this service then answers through the local bridge. A Host that is still waiting, could not sign in or did not start leaves the connection to this service, so the computer stays reachable.',
  'A crash leaves the endpoint file behind, so the recorded process must exist and answer as Cindy Host. A Host that owned the connection at its last answer and now answers too slowly still counts as owning it.',
]);

const ENDPOINT_FILE = 'host-endpoint.json';
const VERIFY_EVERY_MS = 30_000;
const PROBE_TIMEOUT_MS = 1_500;

export interface HostPresenceOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  processExists?: (pid: number) => boolean;
  timeout?: () => AbortSignal;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readEndpoint(profile: string): { pid: number; health: URL } | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(profile, ENDPOINT_FILE), 'utf8'));
    if (!Number.isSafeInteger(value?.pid) || value.pid <= 0 || typeof value.baseUrl !== 'string') return null;
    const health = new URL('/health', value.baseUrl);
    return health.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(health.hostname)
      ? { pid: value.pid, health }
      : null;
  } catch {
    return null;
  }
}

export function createHostPresence(profile: string, options: HostPresenceOptions = {}): () => Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const exists = options.processExists ?? processExists;
  const timeout = options.timeout ?? (() => AbortSignal.timeout(PROBE_TIMEOUT_MS));
  let verified: { key: string; at: number } | undefined;
  return async () => {
    const endpoint = readEndpoint(profile);
    if (!endpoint || !exists(endpoint.pid)) {
      verified = undefined;
      return false;
    }
    const key = `${endpoint.pid} ${endpoint.health.href}`;
    if (verified?.key === key && now() - verified.at < VERIFY_EVERY_MS) return true;
    const signal = timeout();
    try {
      const response = await fetchImpl(endpoint.health, { signal, redirect: 'error' });
      const body = await response.json() as { service?: unknown; relay?: unknown } | null;
      if (body?.service !== 'cindy-host' || body.relay !== true) {
        verified = undefined;
        return false;
      }
    } catch {
      if (!signal.aborted) verified = undefined;
      return verified?.key === key;
    }
    verified = { key, at: now() };
    return true;
  };
}

export async function watchHostPresence(input: {
  ownsRelay: () => Promise<boolean>;
  yieldNetwork: (yielding: boolean) => void;
  every?: (check: () => void) => () => void;
}): Promise<() => void> {
  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      input.yieldNetwork(await input.ownsRelay());
    } finally {
      checking = false;
    }
  };
  await check();
  const every = input.every ?? ((run) => {
    const timer = setInterval(run, 2_000);
    timer.unref();
    return () => clearInterval(timer);
  });
  return every(() => void check().catch(() => {}));
}

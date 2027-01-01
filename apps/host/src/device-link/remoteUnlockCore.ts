import { parseRemoteCredentialRequest } from '@cindy/device-link';

export const HOST_REMOTE_UNLOCK_NOTES = Object.freeze([
  'Unlocking with a password needs the signed helper, and only the Cindy window may start it. Host checks the device and the account, passes the encrypted message on, and checks both again before it answers. A computer that was removed from the account refuses new unlocks and ends the running ones at once.',
  'A Mac without a Cindy window says that it cannot unlock even when asked for its lock state, because viewers stay silent about an unavailable state.',
  'A cancelled unlock may still be writing the helper\'s identity folder. The window answers a message only after the helper is done with it, so closing Host waits for the answers to everything it has sent.',
  'Linux keeps its unlock key under the path of the old data folder, so the helper would refuse the moved folder. Host answers unavailable there until that key can be found again.',
]);

const ANSWER_LIMIT_MS = 60_000;
const CLOSE_LIMIT_MS = 5_000;
const MAX_RUNNING = 8;

export interface HostUnlockWindow {
  call(payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export interface HostRemoteUnlockPorts {
  platform?: NodeJS.Platform;
  window(): HostUnlockWindow | null;
  account(): { realm: 'cn' | 'global'; membership: string; authDevice: string } | null;
  allowed(peer: string): boolean;
}

function checkedMessage(value: unknown): Record<string, unknown> {
  const { version, kind } = value as { version?: unknown; kind?: unknown };
  return version === 1 && (kind === 'status' || kind === 'prepare')
    ? { op: 'credential', version, kind }
    : { ...parseRemoteCredentialRequest(value) };
}

export function createHostRemoteUnlock(ports: HostRemoteUnlockPorts) {
  const platform = ports.platform ?? process.platform;
  const running = new Set<{ peer: string; stop: AbortController }>();
  const known = new Set<string>();
  const unanswered = new Set<Promise<unknown>>();

  function openWindow(): HostUnlockWindow | null {
    try {
      return platform === 'darwin' ? ports.window() : null;
    } catch {
      return null;
    }
  }

  function readAccount() {
    try {
      return ports.account();
    } catch {
      return null;
    }
  }

  async function request(peer: string, value: unknown): Promise<unknown> {
    const message = checkedMessage(value);
    const window = openWindow();
    if (!window) {
      if (message.kind === 'status' && platform !== 'darwin') return { version: 1, state: 'unavailable' };
      throw new Error('CREDENTIAL_UNLOCK_UNAVAILABLE');
    }
    const identity = readAccount();
    if (!identity || !ports.allowed(peer)) throw new Error('DESKTOP_UNAVAILABLE');
    if (running.size >= MAX_RUNNING) throw new Error('CREDENTIAL_AUTHENTICATION_BUSY');
    const entry = { peer, stop: new AbortController() };
    const timer = setTimeout(() => entry.stop.abort(), ANSWER_LIMIT_MS);
    timer.unref();
    running.add(entry);
    known.add(peer);
    try {
      const stopped = new Promise<never>((_resolve, reject) => {
        entry.stop.signal.addEventListener('abort', () => reject(new Error('CREDENTIAL_CANCELLED')), { once: true });
      });
      const answer = await Promise.race([
        ask(window, { action: 'request', peer, identity, message }, entry.stop.signal), stopped,
      ]);
      const now = readAccount();
      if (!ports.allowed(peer) || JSON.stringify(now) !== JSON.stringify(identity)) {
        close(peer);
        throw new Error('CREDENTIAL_CANCELLED');
      }
      return answer;
    } catch (error) {
      const { code, message: text } = error as { code?: unknown; message?: unknown };
      const reason = [code, text].find(item => typeof item === 'string' && /^CREDENTIAL_[A-Z_]{1,60}$/.test(item));
      throw new Error(typeof reason === 'string' ? reason : 'CREDENTIAL_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      running.delete(entry);
    }
  }

  function close(peer?: string): void {
    for (const entry of running) if (peer === undefined || entry.peer === peer) entry.stop.abort();
    if (peer === undefined ? !known.size : !known.has(peer)) return;
    if (peer === undefined) known.clear();
    else known.delete(peer);
    const window = openWindow();
    if (window) void ask(window, { action: 'close', ...(peer !== undefined && { peer }) }, AbortSignal.timeout(CLOSE_LIMIT_MS)).catch(() => {});
  }

  function ask(window: HostUnlockWindow, payload: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const answer = window.call(payload, signal);
    const answered = () => { unanswered.delete(answer); };
    unanswered.add(answer);
    void answer.then(answered, answered);
    return answer;
  }

  async function settled(): Promise<void> {
    while (unanswered.size) await Promise.allSettled(unanswered);
  }

  return {
    request,
    close,
    settled,
    settingsChanged(): void {
      for (const peer of [...known]) if (!ports.allowed(peer)) close(peer);
    },
  };
}

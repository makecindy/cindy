import type { Server } from 'node:http';
import { generate } from 'selfsigned';
import { Agent, fetch as undiciFetch } from 'undici';

const LOOPBACK_LISTEN_MAX_ATTEMPTS = 32;

let testConnections = new Agent();

export const fetchOverTestConnections = (
  input: Parameters<typeof undiciFetch>[0],
  init?: Parameters<typeof undiciFetch>[1],
): ReturnType<typeof undiciFetch> => undiciFetch(input, { ...init, dispatcher: testConnections });

export async function closeTestConnections(): Promise<void> {
  const closing = testConnections;
  testConnections = new Agent();
  await closing.destroy();
}

function isRetryableListenError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EADDRINUSE' || code === 'EACCES';
}

function listenOnce(server: Server): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const cleanup = (): void => {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onListening = (): void => {
      cleanup();
      const address = server.address();
      if (!address || typeof address === 'string') {
        const error = new Error('test loopback server failed to resolve its listening port');
        server.close(() => reject(error));
        return;
      }
      resolve(address.port);
    };

    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(0, '127.0.0.1');
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

export async function listenOnAvailableLoopbackPort(server: Server): Promise<number> {
  let lastRetryableError: Error | null = null;

  for (let attempt = 1; attempt <= LOOPBACK_LISTEN_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await listenOnce(server);
    } catch (error) {
      if (!isRetryableListenError(error)) throw error;
      lastRetryableError = error instanceof Error ? error : new Error(String(error));
    }
  }

  throw new Error(
    `test loopback server failed to bind after ${LOOPBACK_LISTEN_MAX_ATTEMPTS} attempts` +
      (lastRetryableError === null ? '' : `; last error ${lastRetryableError.message}`),
  );
}

export async function createLoopbackCertificate(hostnames: readonly string[]): Promise<{ key: string; cert: string }> {
  const pems = await generate([{ name: 'commonName', value: hostnames[0] }], {
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [
      { name: 'basicConstraints', cA: true },
      { name: 'subjectAltName', altNames: hostnames.map(value => ({ type: 2, value })) },
    ],
  });
  return { key: pems.private, cert: pems.cert };
}

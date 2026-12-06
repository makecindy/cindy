import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import { openSshReverseRelay } from '../openSshReverseRelay.js';

// Test value: production OpenSSH relay, including its loopback source boundary.
// PR #14530 P2: a half-open SSH session kept the fixed TCP port bound indefinitely.
// Existing fake-process tests cannot prove release of an actual listening socket.
// Minimal input: Python relay with an open stdin that stops receiving heartbeats.
// Integration tier: Python 3.11+, real loopback TCP and Unix sockets; no SSH host.
const pythonAvailable = process.platform !== 'win32'
  && spawnSync('python3', ['-c', 'import sys; assert sys.version_info >= (3, 11)']).status === 0;
const nonLoopbackAddress = Object.values(networkInterfaces()).flat().find(
  address => address?.family === 'IPv4' && !address.internal,
)?.address;

async function readFromRelay(port: number, localAddress: string): Promise<string> {
  const client = net.createConnection({ host: '127.0.0.1', port, localAddress });
  client.setTimeout(1_000, () => client.destroy(new Error('Reverse relay did not respond')));
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of client) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  } finally {
    client.destroy();
  }
}

// The relay uses the same Unix listener contract as OpenSSH streamlocal forwarding.
it.skipIf(!pythonAvailable || !nonLoopbackAddress)(
  'passes loopback connections to the Unix forward and rejects non-loopback sources',
  async () => {
    const directory = await mkdtemp('/tmp/cindy-relay-test-');
    const forwardSocket = join(directory, 'forward');
    let requests = 0;
    const target = net.createServer(socket => {
      requests++;
      socket.end('forwarded data');
    });
    try {
      target.listen(forwardSocket);
      await once(target, 'listening');
      const relay = spawn('python3', ['-c', openSshReverseRelay, forwardSocket, '0']);
      const result = once(relay, 'close');
      const output = createInterface({ input: relay.stdout });
      try {
        const [line] = await Promise.race([
          once(output, 'line'),
          result.then(([code]) => { throw new Error('Reverse relay exited with code ' + code); }),
        ]);
        const port = Number(line);
        expect(await readFromRelay(port, '127.0.0.1')).toBe('forwarded data');
        expect(await readFromRelay(port, nonLoopbackAddress!)).toBe('');
        expect(requests).toBe(1);
      } finally {
        output.close();
        relay.stdin.end();
        await result;
      }
    } finally {
      await new Promise<void>(resolve => target.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(!pythonAvailable)('renews a live relay lease and releases its fixed port after lost heartbeats', async () => {
  const directory = await mkdtemp('/tmp/cindy-relay-lease-test-');
  const relay = spawn('python3', ['-c', openSshReverseRelay, join(directory, 'forward'), '0', '0.2']);
  const exited = once(relay, 'close');
  const output = createInterface({ input: relay.stdout });
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  // real-wait: watchdog bounds the real relay if lease expiry regresses.
  const guard = setTimeout(() => relay.kill(), 2_000);
  try {
    const [line] = await Promise.race([
      once(output, 'line'),
      exited.then(([code]) => { throw new Error('Relay failed before binding: ' + code); }),
    ]);
    const port = Number(line);
    heartbeat = setInterval(() => relay.stdin.write('.'), 40);
    // real-wait: keep the real relay alive beyond its lease before simulating lost heartbeats.
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(relay.exitCode).toBeNull();
    clearInterval(heartbeat);
    const [code, signal] = await exited;
    expect({ code, signal }).toEqual({ code: 0, signal: null });
    const replacement = net.createServer();
    try {
      replacement.listen(port, '127.0.0.1');
      await once(replacement, 'listening');
    } finally {
      await new Promise<void>(resolve => replacement.close(() => resolve()));
    }
  } finally {
    clearTimeout(guard);
    clearInterval(heartbeat);
    output.close();
    relay.kill();
    await exited;
    await rm(directory, { recursive: true, force: true });
  }
});

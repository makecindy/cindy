import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Server, utils, type Connection, type SocketBindInfo } from 'ssh2';
import { expect, it, vi } from 'vitest';
import { OpenSshMaster } from '../OpenSshMaster.js';

const fixture = vi.hoisted(() => ({ config: '' }));
// Only the master's SSH configuration is injected: all SSH commands, transport,
// multiplexing, remote wrappers and signal delivery execute production code.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (file: string, args: string[], options: Parameters<typeof actual.spawn>[2]) =>
      actual.spawn(file, args.includes('-M') ? ['-F', fixture.config, ...args] : args, options),
  };
});

const supported = process.platform !== 'win32'
  && spawnSync('/usr/bin/ssh', ['-V']).status === 0
  && spawnSync('python3', ['-c', 'import signal; assert hasattr(signal, "set_wakeup_fd")']).status === 0;
const relaySupported = supported
  && spawnSync('python3', ['-c', 'import sys; assert sys.version_info >= (3, 11)']).status === 0;

async function startServer(allowControl = true) {
  const directory = await mkdtemp('/tmp/cindy-ssh-limit-');
  const key = utils.generateKeyPairSync('rsa', { bits: 2048 });
  const publicKey = utils.parseKey(key.private);
  if (publicKey instanceof Error) throw publicKey;
  const clients = new Set<Connection>();
  const children = new Set<ChildProcessWithoutNullStreams>();
  const stats = { sessions: 0, rejected: 0, controls: 0, forwardDirs: new Set<string>() };
  const server = new Server({ hostKeys: [key.private] });
  server.on('connection', client => {
    clients.add(client);
    client.on('error', () => {});
    client.on('authentication', context => {
      if (context.method !== 'publickey' || !context.key.data.equals(publicKey.getPublicSSH())) {
        context.reject();
        return;
      }
      if (context.signature && (!context.blob || publicKey.verify(context.blob, context.signature, context.hashAlgo) !== true)) {
        context.reject();
        return;
      }
      context.accept();
    });
    let active = 0;
    client.on('session', (accept, reject) => {
      if (active === 1) {
        stats.rejected++;
        reject();
        return;
      }
      active++;
      stats.sessions++;
      const session = accept();
      session.once('close', () => active--);
      session.on('exec', (accept, _reject, info) => {
        const channel = accept();
        const child = spawn('/bin/sh', ['-c', info.command], {
          stdio: 'pipe', env: { ...process.env, SHELL: '/bin/sh' },
        });
        children.add(child);
        child.stdin.on('error', () => {});
        channel.on('error', () => {});
        channel.pipe(child.stdin);
        child.stdout.pipe(channel, { end: false });
        child.stderr.pipe(channel.stderr, { end: false });
        child.once('close', code => {
          children.delete(child);
          channel.exit(code ?? 255);
          channel.end();
        });
      });
    });
    const forwards = new Map<string, net.Server>();
    client.on('request', (
      accept: (() => void) | undefined,
      reject: () => void,
      name: string,
      info: SocketBindInfo,
    ) => {
      if (name !== 'streamlocal-forward@openssh.com' && name !== 'cancel-streamlocal-forward@openssh.com') { reject?.(); return; }
      const socketPath = info.socketPath;
      if (name === 'cancel-streamlocal-forward@openssh.com') {
        forwards.get(socketPath)?.close();
        forwards.delete(socketPath);
        accept?.();
        return;
      }
      const forward = net.createServer(socket => {
        client.openssh_forwardOutStreamLocal(socketPath, (error, channel) => {
          if (error) { socket.destroy(); return; }
          channel.on('error', () => socket.destroy());
          socket.on('error', () => channel.destroy());
          channel.once('close', () => socket.destroy());
          socket.once('close', () => channel.destroy());
          socket.pipe(channel).pipe(socket);
        });
      });
      forward.once('error', () => reject?.());
      forward.listen(socketPath, () => {
        stats.forwardDirs.add(dirname(socketPath));
        accept?.();
      });
      forwards.set(socketPath, forward);
    });
    client.once('close', () => {
      clients.delete(client);
      for (const forward of forwards.values()) forward.close();
    });
    client.on('openssh.streamlocal', (accept, reject, info) => {
      if (!allowControl) { reject(); return; }
      const target = net.createConnection(info.socketPath);
      target.once('error', () => reject());
      target.once('connect', () => {
        stats.controls++;
        const channel = accept();
        channel.on('error', () => target.destroy());
        channel.once('close', () => target.destroy());
        target.pipe(channel).pipe(target);
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback SSH port');
  const knownHosts = join(directory, 'known_hosts');
  const identity = join(directory, 'identity');
  await writeFile(identity, key.private, { mode: 0o600 });
  await writeFile(knownHosts, `[127.0.0.1]:${address.port} ${key.public}\n`);
  fixture.config = join(directory, 'config');
  await writeFile(fixture.config, `Host cindy-limit-test\n  UserKnownHostsFile ${knownHosts}\n  IdentityFile ${identity}\n  IdentityAgent none\n  IdentitiesOnly yes\n`);
  return {
    directory, stats,
    endpoint: { id: 'cindy-limit-test', hostname: '127.0.0.1', user: 'test', port: address.port },
    close: async () => {
      for (const client of clients) client.end();
      for (const child of children) child.kill('SIGKILL');
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

// Test value: production OpenSshMaster.exec/signal using the real system OpenSSH
// against an SSH protocol server with MaxSessions=1 on every connection.
// PR #14530 P2 r4757401946: cancellation opened a second exec and lost to the quota.
// Python-only/fake-process tests cannot exercise SSH channel admission.
// Minimal input: one live command, then cancel before a delayed marker write.
// Integration tier: real SSH/Python processes and local sockets; no user SSH config,
// credentials or remote host. Separate file isolates the real-process fixture.
it.skipIf(!supported)('cancels at MaxSessions=1 without opening another exec session', async () => {
  const server = await startServer();
  const marker = join(server.directory, 'written');
  let master: OpenSshMaster | undefined;
  try {
    master = await OpenSshMaster.connect(server.endpoint);
    const child = await master.exec(`printf armed; sleep 0.2; printf unexpected > ${marker}`, { timeoutMs: 2_000 });
    const closed = once(child, 'close');
    const armed = once(child.stdout, 'data');
    child.stdout.resume();
    expect((await armed)[0].toString()).toBe('armed');
    const signalError = await master.signal(child, 'TERM').catch(error => error);
    child.kill();
    await closed;
    // real-wait: pass the delayed writer deadline to detect a remote operation continuing after cancellation.
    await delay(300);
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(signalError).toBeUndefined();
    expect({ sessions: server.stats.sessions, rejected: server.stats.rejected, controls: server.stats.controls })
      .toEqual({ sessions: 1, rejected: 0, controls: 1 });
    await master.signal(child, 'KILL');
    const next = await master.exec('printf usable', { timeoutMs: 2_000 });
    const nextClosed = once(next, 'close');
    const chunks: Buffer[] = [];
    next.stdout.on('data', data => chunks.push(data));
    next.stdin.end();
    expect((await nextClosed)[0]).toBe(0);
    expect(Buffer.concat(chunks).toString()).toBe('usable');
  } finally {
    await master?.close();
    await server.close();
  }
});

it.skipIf(!supported)('refuses to start a command when its reserved signal channel cannot open', async () => {
  const server = await startServer(false);
  let master: OpenSshMaster | undefined;
  try {
    master = await OpenSshMaster.connect(server.endpoint);
    await expect(master.exec(`printf unexpected > ${join(server.directory, 'written')}`, { timeoutMs: 2_000 })).rejects.toThrow();
    await expect(readFile(join(server.directory, 'written'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect({ sessions: server.stats.sessions, rejected: server.stats.rejected, controls: server.stats.controls })
      .toEqual({ sessions: 1, rejected: 0, controls: 0 });
  } finally {
    await master?.close();
    await server.close();
  }
});

// PR #14530 P2 r4803300081: a permanent relay consumed the command master's
// only session. Existing cancellation cases never leave a reverse forward live.
// Minimal input: one forward, then exec; two forwards also exercise independent
// relay capacity and closing one must leave the other usable. Production
// forwarding and commands use real OpenSSH, Python
// and loopback sockets, so this belongs in the existing integration tier.
it.skipIf(!relaySupported).each([1, 2])('executes commands with %i live reverse forwards at MaxSessions=1', async count => {
  const server = await startServer();
  const target = net.createServer(socket => socket.pipe(socket));
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  const address = target.address();
  if (!address || typeof address === 'string') throw new Error('Missing target port');
  let master: OpenSshMaster | undefined;
  try {
    master = await OpenSshMaster.connect(server.endpoint);
    const forwards = [];
    for (let i = 0; i < count; i++) {
      forwards.push(await master.openReverseForward({ localHost: '127.0.0.1', localPort: address.port, remotePort: 0 }));
    }
    const child = await master.exec('printf usable', { timeoutMs: 2_000 });
    const closed = once(child, 'close');
    const chunks: Buffer[] = [];
    child.stdout.on('data', data => chunks.push(data));
    child.stdin.end();
    expect((await closed)[0]).toBe(0);
    expect(Buffer.concat(chunks).toString()).toBe('usable');
    expect(server.stats.rejected).toBe(0);
    if (count > 1) {
      for (const forward of forwards.slice(0, 1)) await forward.close();
      const next = await master.exec('true', { timeoutMs: 2_000 });
      const nextClosed = once(next, 'close');
      next.stdin.end();
      expect((await nextClosed)[0]).toBe(0);
    }
    for (const forward of forwards.slice(count - 1)) {
      const socket = net.createConnection(forward.remotePort, '127.0.0.1');
      try {
        socket.write('through relay');
        const chunks: Buffer[] = [];
        for await (const chunk of socket) {
          chunks.push(chunk);
          if (Buffer.concat(chunks).length >= 'through relay'.length) break;
        }
        expect(Buffer.concat(chunks).toString()).toBe('through relay');
      } finally {
        socket.destroy();
      }
    }
    await master.close();
    await Promise.all(forwards.map(forward => forward.closed));
    expect(server.stats.forwardDirs.size).toBe(count);
    for (const forwardDir of server.stats.forwardDirs) {
      await expect(stat(forwardDir)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(server.stats.rejected).toBe(0);
    for (const forward of forwards) {
      const socket = net.createConnection(forward.remotePort, '127.0.0.1');
      try {
        expect((await once(socket, 'error'))[0]).toMatchObject({ code: 'ECONNREFUSED' });
      } finally {
        socket.destroy();
      }
    }
  } finally {
    await master?.close();
    await server.close();
    await new Promise<void>(resolve => target.close(() => resolve()));
  }
});

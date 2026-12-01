import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { openSshCommand } from '../openSshCommand.js';

const supported = process.platform !== 'win32'
  && spawnSync('python3', ['-c', 'import signal; assert hasattr(signal, "set_wakeup_fd")']).status === 0;

async function startCommand(command: string) {
  const directory = await mkdtemp('/tmp/cindy-command-test-');
  const controlDirectory = join(directory, 'control');
  const child = spawn('python3', ['-c', openSshCommand, controlDirectory, command], {
    env: { ...process.env, SHELL: '/bin/sh' },
  });
  child.stderr.resume();
  const closed = once(child, 'close');
  await once(child.stdout, 'readable');
  expect(child.stdout.read(1)).toEqual(Buffer.from([1]));
  const control = createConnection(join(controlDirectory, 'control'));
  control.on('error', () => {});
  await once(control, 'readable');
  expect(control.read(1)).toEqual(Buffer.from([1]));
  child.once('close', () => control.destroy());
  return { child, closed, directory, control };
}

async function signalCommand(control: Socket, signal: string) {
  const reply = once(control, 'readable');
  control.write(signal + '\n');
  await reply;
  expect(control.read(1)).toEqual(Buffer.from([1]));
}

// Test value: the production supervisor receives signals over its reserved socket.
// PR #14530 P1: killing only an SSH slave left the remote command free to write later.
// Unit process fakes cannot establish whether the real child process group has stopped.
// Minimal input: a command that waits, then writes a marker; stop it before the write.
// Integration tier: real Python children and Unix control sockets, no remote service.
describe.skipIf(!supported)('OpenSSH command supervision', () => {
  it('does not start a command if setup is cancelled before the client acknowledgement', async () => {
    const fixture = await startCommand('printf unexpected');
    let output = '';
    fixture.child.stdout.on('data', data => { output += data.toString(); });
    try {
      fixture.child.stdin.end();
      expect((await fixture.closed)[0]).toBe(0);
      expect(output).toBe('');
    } finally {
      fixture.child.kill();
      await fixture.closed;
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it('stops a delayed write in the command process group', async () => {
    const marker = await mkdtemp('/tmp/cindy-command-marker-');
    const path = join(marker, 'written');
    const fixture = await startCommand(`printf armed; sleep 0.2; printf unexpected > ${path}`);
    try {
      fixture.child.stdin.write(Buffer.from([1]));
      await once(fixture.child.stdout, 'readable');
      expect(fixture.child.stdout.read()?.toString()).toBe('armed');
      await signalCommand(fixture.control, 'TERM');
      expect((await fixture.closed)[0]).toBe(143);
      // The delayed side effect would happen after the local SSH slave was killed.
      // real-wait: pass the delayed writer's deadline to detect side effects after cancellation.
      await delay(300);
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      fixture.child.kill();
      await fixture.closed;
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(marker, { recursive: true, force: true });
    }
  });

  it('keeps cancellation active after the shell exits while background children hold the output pipes', async () => {
    const marker = await mkdtemp('/tmp/cindy-command-background-');
    const path = join(marker, 'written');
    const fixture = await startCommand(`(sleep 0.03; printf armed; sleep 0.2; printf unexpected > ${path}) &`);
    try {
      fixture.child.stdin.write(Buffer.from([1]));
      await once(fixture.child.stdout, 'readable');
      expect(fixture.child.stdout.read()?.toString()).toBe('armed');
      await signalCommand(fixture.control, 'TERM');
      await fixture.closed;
      // real-wait: pass the delayed writer's deadline to detect side effects after cancellation.
      await delay(300);
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      fixture.child.kill();
      await fixture.closed;
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(marker, { recursive: true, force: true });
    }
  });

  it('preserves the requested signal', async () => {
    const fixture = await startCommand("trap 'printf received; exit 0' USR1; printf armed; while :; do sleep 1; done");
    try {
      fixture.child.stdin.write(Buffer.from([1]));
      await once(fixture.child.stdout, 'readable');
      expect(fixture.child.stdout.read()?.toString()).toBe('armed');
      const chunks: Buffer[] = [];
      fixture.child.stdout.on('data', data => chunks.push(data));
      await signalCommand(fixture.control, 'USR1');
      expect((await fixture.closed)[0]).toBe(0);
      expect(Buffer.concat(chunks).toString()).toBe('received');
    } finally {
      fixture.child.kill();
      await fixture.closed;
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it('stops the process group if its reserved control connection disappears', async () => {
    const marker = await mkdtemp('/tmp/cindy-command-control-lost-');
    const path = join(marker, 'written');
    const fixture = await startCommand(`printf armed; sleep 0.2; printf unexpected > ${path}`);
    try {
      fixture.child.stdin.write(Buffer.from([1]));
      await once(fixture.child.stdout, 'readable');
      expect(fixture.child.stdout.read()?.toString()).toBe('armed');
      fixture.control.destroy();
      expect((await fixture.closed)[0]).toBe(255);
      // real-wait: cross the delayed side-effect deadline after losing the reserved signal channel.
      await delay(300);
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      fixture.child.kill();
      await fixture.closed;
      await rm(fixture.directory, { recursive: true, force: true });
      await rm(marker, { recursive: true, force: true });
    }
  });
});

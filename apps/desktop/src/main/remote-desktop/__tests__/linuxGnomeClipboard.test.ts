import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import { GnomeClipboardClient } from '../linuxGnomeClipboard';

function fixture(options: { hasLoginSession?: boolean; unlocked?: boolean } = {}) {
  vi.useFakeTimers();
  let unlocked = options.unlocked ?? true;
  const children: Array<{
    child: ChildProcessWithoutNullStreams;
    stdin: PassThrough;
    stdout: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  }> = [];
  const spawn = vi.fn(() => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const kill = vi.fn(() => true);
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      kill,
    }) as unknown as ChildProcessWithoutNullStreams;
    children.push({ child, stdin, stdout, kill });
    return child;
  });
  const isLogindUnlocked = vi.fn(async () => unlocked);
  const client = new GnomeClipboardClient({
    scriptPath: () => '/fake/linux-gnome-clipboard.py',
    spawn,
    hasLoginSession: () => options.hasLoginSession ?? true,
    isLogindUnlocked,
  });
  return {
    client,
    spawn,
    children,
    isLogindUnlocked,
    setUnlocked: (value: boolean) => {
      unlocked = value;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it('reuses one helper for version, read and write, and returns empty for PRIMARY after checking lock', async () => {
  const f = fixture();
  const v = f.client.version();
  await vi.advanceTimersByTimeAsync(0);
  const proc = f.children[0];
  proc.stdout.emit('data', 'ready\n');
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({ id: 1, op: 'version' });
  proc.stdout.emit('data', '{"id":1,"version":"123456789012000001"}\n');
  expect(await v).toBe('123456789012000001');

  const r = f.client.read(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({ id: 2, op: 'read' });
  proc.stdout.emit(
    'data',
    '{"id":2,"formats":["text/plain;charset=utf-8","text/html"],"content":{"text":"你好","html":"<b>你好</b>"}}\n',
  );
  expect(await r).toEqual({
    formats: ['text/plain;charset=utf-8', 'text/html'],
    content: { text: '你好', html: '<b>你好</b>' },
  });

  const primary = f.client.read(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({ id: 3, op: 'version' });
  proc.stdout.emit('data', '{"id":3,"version":"123456789012000001"}\n');
  expect(await primary).toEqual({ formats: [], content: {} });

  const w = f.client.write({ url: 'https://cindy.app' }, () => true);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({
    id: 4,
    op: 'write',
    content: { url: 'https://cindy.app', text: 'https://cindy.app' },
  });
  proc.stdout.emit('data', '{"id":4,"ok":true,"version":"123456789012000002"}\n');
  await w;
  expect(f.spawn).toHaveBeenCalledOnce();
  f.client.stop();
});

it('refuses access when logind reports locked before or during an operation and closes helper', async () => {
  const f = fixture({ unlocked: false });
  await expect(f.client.version()).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
  expect(f.spawn).not.toHaveBeenCalled();

  f.setUnlocked(true);
  const read = f.client.read();
  await vi.advanceTimersByTimeAsync(0);
  const proc = f.children[0];
  proc.stdout.emit('data', 'ready\n');
  await vi.advanceTimersByTimeAsync(0);
  proc.stdin.read();
  f.setUnlocked(false);
  proc.stdout.emit('data', '{"id":1,"formats":["text/plain"],"content":{"text":"secret"}}\n');
  await expect(read).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
  expect(proc.stdin.writableEnded).toBe(true);
});

it('rejects lease revocation while waiting for helper startup without writing clipboard', async () => {
  const f = fixture();
  let current = true;
  const writing = f.client.write({ text: 'hello' }, () => current);
  await vi.advanceTimersByTimeAsync(0);
  const proc = f.children[0];
  current = false;
  proc.stdout.emit('data', 'ready\n');
  await expect(writing).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  expect(proc.stdin.read()).toBeNull();
  f.client.stop();
});

it('does not restart the helper for requests queued before stop', async () => {
  const f = fixture();
  let releaseLockCheck!: (unlocked: boolean) => void;
  f.isLogindUnlocked.mockImplementationOnce(
    () => new Promise<boolean>((resolve) => { releaseLockCheck = resolve; }),
  );
  const first = f.client.version();
  const queued = f.client.read();
  await vi.advanceTimersByTimeAsync(0);
  f.client.stop();
  releaseLockCheck(true);
  await expect(first).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
  await expect(queued).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');
  expect(f.spawn).not.toHaveBeenCalled();

  const fresh = f.client.version();
  await vi.advanceTimersByTimeAsync(0);
  const proc = f.children[0];
  proc.stdout.emit('data', 'ready\n');
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({ id: 1, op: 'version' });
  proc.stdout.emit('data', '{"id":1,"version":"1"}\n');
  await expect(fresh).resolves.toBe('1');
  f.client.stop();
});

it('sanitizes unexpected helper errors, preserves known error codes, and retires on idle', async () => {
  const f = fixture();
  const req1 = f.client.read();
  await vi.advanceTimersByTimeAsync(0);
  const proc = f.children[0];
  proc.stdout.emit('data', 'ready\n');
  await vi.advanceTimersByTimeAsync(0);
  proc.stdin.read();
  proc.stdout.emit('data', '{"id":1,"error":"CLIPBOARD_TOO_LONG"}\n');
  await expect(req1).rejects.toThrow('CLIPBOARD_TOO_LONG');

  const req2 = f.client.read();
  await vi.advanceTimersByTimeAsync(0);
  proc.stdin.read();
  proc.stdout.emit('data', '{"id":2,"error":"leaked-raw-clipboard-details"}\n');
  await expect(req2).rejects.toThrow('DESKTOP_CLIPBOARD_UNAVAILABLE');

  await vi.advanceTimersByTimeAsync(15_000);
  expect(proc.stdin.writableEnded).toBe(true);
  await vi.advanceTimersByTimeAsync(1500);
  expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
});

it('sends the expected version with the clear and passes on a refusal', async () => {
  const f = fixture();
  const cleared = f.client.clear('123', () => {});
  await vi.advanceTimersByTimeAsync(0);
  const proc = f.children[0];
  proc.stdout.emit('data', 'ready\n');
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({ id: 1, op: 'clear', version: '123' });
  proc.stdout.emit('data', '{"id":1,"version":"124"}\n');
  await expect(cleared).resolves.toBe('124');
  const refused = expect(f.client.clear('124', () => {})).rejects.toThrow(
    'DESKTOP_CLIPBOARD_CHANGED',
  );
  await vi.advanceTimersByTimeAsync(0);
  proc.stdout.emit('data', '{"id":2,"error":"DESKTOP_CLIPBOARD_CHANGED"}\n');
  await refused;
});

it('tracks write transfer counts and waits for a consumer transfer', async () => {
  const f = fixture();
  const writing = f.client.write({ text: '你好' }, () => true);
  await vi.advanceTimersByTimeAsync(0);
  const proc = f.children[0];
  proc.stdout.emit('data', 'ready\n');
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({
    id: 1,
    op: 'write',
    content: { text: '你好' },
  });
  proc.stdout.emit('data', '{"id":1,"ok":true,"version":"1","transfers":2}\n');
  await writing;

  const firstWait = f.client.waitTransfer(300, () => true);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({
    id: 2,
    op: 'waitTransfer',
    after: 2,
    timeoutMs: 300,
  });
  proc.stdout.emit('data', '{"id":2,"transferred":false,"transfers":2}\n');
  await expect(firstWait).resolves.toBe(false);

  const refreshed = f.client.readTransfers(() => true);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({
    id: 3,
    op: 'transfers',
  });
  proc.stdout.emit('data', '{"id":3,"transfers":5}\n');
  await expect(refreshed).resolves.toBe(5);

  const secondWait = f.client.waitTransfer(1500, () => true, 5);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(proc.stdin.read().toString())).toEqual({
    id: 4,
    op: 'waitTransfer',
    after: 5,
    timeoutMs: 1500,
  });
  proc.stdout.emit('data', '{"id":4,"transferred":true,"transfers":6}\n');
  await expect(secondWait).resolves.toBe(true);

  let current = true;
  const revoked = f.client.waitTransfer(300, () => current);
  await vi.advanceTimersByTimeAsync(0);
  proc.stdin.read();
  current = false;
  proc.stdout.emit('data', '{"id":5,"transferred":true,"transfers":7}\n');
  await expect(revoked).rejects.toThrow('DESKTOP_LEASE_EXPIRED');
  f.client.stop();
});

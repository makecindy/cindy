import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  FILE_DOWNLOAD_CANCELLED, createFileDownloadStore, fileDownloadKey, type DownloadedFile,
} from '@/session/fileDownloadStore';

type Attempt = {
  url: string;
  signal: AbortSignal;
  progress(loaded: number, total: number): void;
  finish(): DownloadedFile & { discard: ReturnType<typeof vi.fn> };
  fail(message: string): void;
};

function setup(connected = true) {
  const attempts: Attempt[] = [];
  const activity = vi.fn();
  const store = createFileDownloadStore({
    isPermanent: error => (error as Error).message === 'GONE',
    onActivity: activity,
    download: ({ url, name }, signal, progress) => new Promise((resolve, reject) => {
      attempts.push({
        url, signal, progress,
        finish() {
          const file = { uri: 'file:///' + name, name, mimeType: 'video/mp4', discard: vi.fn() };
          resolve(file);
          return file;
        },
        fail: message => reject(new Error(message)),
      });
    }),
  });
  store.setConnected(connected);
  const start = (url: string) => store.start({ deviceId: 'mac', url, name: url, size: 100 });
  const state = (url: string) => store.getState(fileDownloadKey('mac', url));
  const settle = () => vi.advanceTimersByTimeAsync(0);
  return { store, attempts, activity, start, state, settle };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('queues other files instead of refusing them and gives each its own progress', async () => {
  const { attempts, start, state, settle } = setup();
  const first = start('a');
  const second = start('b');
  attempts[0]!.progress(40, 100);
  expect(state('a')).toEqual({ phase: 'downloading', loaded: 40, total: 100 });
  expect(state('b')).toEqual({ phase: 'waiting', loaded: 0, total: 100 });
  attempts[0]!.finish();
  expect((await first).file.name).toBe('a');
  await settle();
  expect(state('a')?.phase).toBe('ready');
  expect(state('b')?.phase).toBe('downloading');
  attempts[1]!.finish();
  expect((await second).file.name).toBe('b');
});

it('cancels one file and moves on to the next', async () => {
  const { store, attempts, start, state } = setup();
  const first = start('a');
  void start('b');
  store.cancel(fileDownloadKey('mac', 'a'));
  await expect(first).rejects.toThrow(FILE_DOWNLOAD_CANCELLED);
  expect(attempts[0]!.signal.aborted).toBe(true);
  expect(state('a')).toBeUndefined();
  expect(attempts[1]!.url).toBe('b');
  expect(state('b')?.phase).toBe('downloading');
});

it('starts again from where a cancelled download stopped, then follows what is really there', async () => {
  const { store, attempts, start, state } = setup();
  const cancel = () => store.cancel(fileDownloadKey('mac', 'a'));
  start('a').catch(() => undefined);
  attempts[0]!.progress(40, 100);
  cancel();
  start('a').catch(() => undefined);
  expect(state('a')).toEqual({ phase: 'downloading', loaded: 40, total: 100 });
  attempts[1]!.progress(10, 100);
  expect(state('a')?.loaded).toBe(10);
  attempts[1]!.progress(5, 100);
  expect(state('a')?.loaded).toBe(10);
  cancel();
  store.clear();
  start('a').catch(() => undefined);
  expect(state('a')?.loaded).toBe(0);
});

it('does not give up on a download that lost its earlier part but keeps moving', async () => {
  const { store, attempts, start, state, settle } = setup();
  start('a').catch(() => undefined);
  attempts[0]!.progress(90, 100);
  store.cancel(fileDownloadKey('mac', 'a'));
  start('a').catch(() => undefined);
  for (let round = 1; round <= 4; round += 1) {
    attempts[round]!.progress(round * 10 - 5, 100);
    attempts[round]!.progress(round * 10, 100);
    attempts[round]!.fail('DROPPED');
    await settle();
    expect(state('a')).toEqual({ phase: 'paused', loaded: round * 10, total: 100 });
    await vi.advanceTimersByTimeAsync(2_000);
  }
});

it('shares one download between callers and removes the copy only when nobody handed it on', async () => {
  const { attempts, start } = setup();
  const claims = [start('a'), start('a')];
  expect(attempts).toHaveLength(1);
  const kept = attempts[0]!.finish();
  const [one, two] = await Promise.all(claims);
  one!.release();
  expect(kept.discard).not.toHaveBeenCalled();
  two!.release(true);
  expect(kept.discard).not.toHaveBeenCalled();

  const alone = start('b');
  await vi.advanceTimersByTimeAsync(0);
  const unused = attempts[1]!.finish();
  const claim = await alone;
  claim.release();
  claim.release();
  expect(unused.discard).toHaveBeenCalledOnce();
});

it('pauses when the connection drops and continues by itself, never showing less than was received', async () => {
  const { store, attempts, start, state, settle } = setup();
  const result = start('a');
  attempts[0]!.progress(60, 100);
  store.setConnected(false);
  attempts[0]!.fail('NOT_CONNECTED');
  await settle();
  expect(state('a')).toEqual({ phase: 'paused', loaded: 60, total: 100 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(attempts).toHaveLength(1);
  store.setConnected(true);
  attempts[1]!.progress(0, 100);
  expect(state('a')).toEqual({ phase: 'downloading', loaded: 60, total: 100 });
  attempts[1]!.finish();
  await result;
});

it('retries interruptions by itself, and stops asking after three attempts without progress', async () => {
  const { attempts, start, state } = setup();
  const result = start('a');
  const failure = expect(result).rejects.toThrow('DROPPED');
  attempts[0]!.progress(50, 100);
  for (let attempt = 0; attempt < 4; attempt++) {
    expect(state('a')?.phase).toBe('downloading');
    attempts[attempt]!.fail('DROPPED');
    await vi.advanceTimersByTimeAsync(2_000);
  }
  await failure;
  expect(attempts).toHaveLength(4);
  expect(state('a')).toEqual({ phase: 'failed', loaded: 50, total: 100 });
  void start('a').catch(() => undefined);
  expect(state('a')?.loaded).toBe(50);
});

it('reports a file that no longer exists at once and lets the others go on', async () => {
  const { attempts, start, state } = setup();
  const missing = start('a');
  void start('b');
  attempts[0]!.fail('GONE');
  await expect(missing).rejects.toThrow('GONE');
  await vi.advanceTimersByTimeAsync(0);
  expect(state('a')?.phase).toBe('failed');
  expect(state('b')?.phase).toBe('downloading');
});

it('tries once while disconnected, because the phone may already hold the file', async () => {
  const { attempts, start, state, settle } = setup(false);
  const result = start('a');
  expect(attempts).toHaveLength(1);
  attempts[0]!.finish();
  await result;
  void start('b');
  await settle();
  attempts[1]!.fail('NOT_CONNECTED');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(attempts).toHaveLength(2);
  expect(state('b')?.phase).toBe('paused');
});

it('drops everything on an account change, including a copy that finishes late', async () => {
  const { store, attempts, activity, start, state } = setup();
  const running = start('a');
  const waiting = start('b');
  store.clear();
  await expect(running).rejects.toThrow(FILE_DOWNLOAD_CANCELLED);
  await expect(waiting).rejects.toThrow(FILE_DOWNLOAD_CANCELLED);
  const late = attempts[0]!.finish();
  await vi.advanceTimersByTimeAsync(0);
  expect(late.discard).toHaveBeenCalledOnce();
  expect(state('a')).toBeUndefined();
  expect(activity).toHaveBeenLastCalledWith(null);
});

it('pauses instead of failing while the source computer is offline and goes on when it returns', async () => {
  const { store, attempts, start, state } = setup();
  let online = false;
  store.setAvailability(() => online);
  const result = start('a');
  attempts[0]!.progress(50, 100);
  attempts[0]!.fail('DEVICE_OFFLINE');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(state('a')).toEqual({ phase: 'paused', loaded: 50, total: 100 });
  expect(attempts).toHaveLength(1);
  online = true;
  store.refreshAvailability();
  await vi.advanceTimersByTimeAsync(0);
  expect(state('a')?.phase).toBe('downloading');
  expect(attempts).toHaveLength(2);
  attempts[1]!.finish();
  expect((await result).file.name).toBe('a');
});

it('keeps other computers downloading while one of them is offline', async () => {
  const { store, attempts, state } = setup();
  store.setAvailability(deviceId => deviceId !== 'away');
  const away = store.start({ deviceId: 'away', url: 'x', name: 'x', size: 100 });
  void away.catch(() => undefined);
  attempts[0]!.fail('DEVICE_OFFLINE');
  await vi.advanceTimersByTimeAsync(0);
  expect(store.getState(fileDownloadKey('away', 'x'))?.phase).toBe('paused');
  const near = store.start({ deviceId: 'mac', url: 'y', name: 'y', size: 100 });
  expect(state('y')?.phase).toBe('downloading');
  attempts[1]!.finish();
  expect((await near).file.name).toBe('y');
});

it('keeps the retry delay and the attempt count when unrelated presence updates arrive', async () => {
  const { store, attempts, start, state } = setup();
  void start('a').catch(() => undefined);
  attempts[0]!.progress(50, 100);
  attempts[0]!.fail('DROPPED');
  await vi.advanceTimersByTimeAsync(0);
  expect(state('a')?.phase).toBe('paused');
  store.refreshAvailability();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(attempts).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(attempts).toHaveLength(2);
});

it('still resumes a download whose retry came due while the computer was offline', async () => {
  const { store, attempts, start, state } = setup();
  let online = true;
  store.setAvailability(() => online);
  void start('a').catch(() => undefined);
  attempts[0]!.progress(50, 100);
  attempts[0]!.fail('DROPPED');
  await vi.advanceTimersByTimeAsync(0);
  online = false;
  store.refreshAvailability();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(attempts).toHaveLength(1);
  online = true;
  store.refreshAvailability();
  await vi.advanceTimersByTimeAsync(0);
  expect(attempts).toHaveLength(2);
  expect(state('a')?.phase).toBe('downloading');
});

it('resumes a download whose retry timer fired while the computer was unreachable and nothing was refreshed meanwhile', async () => {
  const { store, attempts, start, state } = setup();
  let online = true;
  store.setAvailability(() => online);
  void start('a').catch(() => undefined);
  attempts[0]!.progress(50, 100);
  attempts[0]!.fail('DROPPED');
  await vi.advanceTimersByTimeAsync(0);
  online = false;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(attempts).toHaveLength(1);
  online = true;
  store.refreshAvailability();
  await vi.advanceTimersByTimeAsync(0);
  expect(attempts).toHaveLength(2);
  expect(state('a')?.phase).toBe('downloading');
});

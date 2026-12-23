import { describe, expect, it, vi } from 'vitest';
import { createAndroidFileExport } from '@/session/androidFileExport';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function createFixture() {
  let current = true;
  let foreground = true;
  const listeners = new Set<() => void>();
  const file = { uri: 'file:///cache/synthetic.pdf', mime: 'application/pdf', discard: vi.fn() };
  const share = vi.fn(async (_file: Pick<typeof file, 'uri' | 'mime'>) => {});
  const nativeShare = deferred<typeof share>();
  const store = createAndroidFileExport({
    captureScope: () => ({
      isCurrent: () => current,
      subscribe: callback => {
        listeners.add(callback);
        return () => { listeners.delete(callback); };
      },
    }),
    isForeground: () => foreground,
    loadShare: () => nativeShare.promise,
  });
  const request = {
    name: 'synthetic.pdf',
    deviceId: 'test-device',
    key: 'synthetic-version',
    prepare: vi.fn(async () => file),
  };
  return {
    store, file, share, nativeShare, request,
    leaveApp: () => { foreground = false; store.inBackground(); },
    returnToApp: () => { foreground = true; },
    revoke: () => { current = false; for (const check of listeners) check(); },
  };
}

describe('app-scoped Android file export', () => {
  it('coalesces an identical in-flight export and does not silently replace an active job', async () => {
    const { store, request, file } = createFixture();
    const prepare = deferred<typeof file>();
    const first = { ...request, prepare: vi.fn(() => prepare.promise), unversioned: true };
    expect(store.start(first)).toBe('started');
    expect(store.start(first)).toBe('same');
    expect(store.start({ ...request, key: 'another-version' })).toBe('busy');
    expect(first.prepare).toHaveBeenCalledOnce();
    expect(request.prepare).not.toHaveBeenCalled();
    prepare.resolve(file);
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('ready'));
    expect(store.start(request)).toBe('same');
    expect(file.discard).not.toHaveBeenCalled();
    const nextFile = { ...file, discard: vi.fn() };
    const next = { ...request, prepare: vi.fn(async () => nextFile), unversioned: true };
    expect(store.start(next)).toBe('started');
    expect(file.discard).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('ready'));
    expect(next.prepare).toHaveBeenCalledOnce();
    expect(nextFile.discard).not.toHaveBeenCalled();
    store.clear();
    expect(nextFile.discard).toHaveBeenCalledOnce();
  });

  it('separates remote reading and local-copy progress and does not report completion early', async () => {
    const { store, request, file } = createFixture();
    const prepare = deferred<typeof file>();
    let progress!: Parameters<Parameters<typeof store.start>[0]['prepare']>[1];
    store.start({
      ...request,
      prepare: (_signal, report) => { progress = report; return prepare.promise; },
    });
    progress('remote', 100, 100);
    expect(store.getSnapshot()).toMatchObject({ status: 'downloading', stage: 'remote', percent: 99 });
    progress('local', 0, 0);
    expect(store.getSnapshot()).toMatchObject({ status: 'downloading', stage: 'local', percent: null });
    progress('local', 25, 100);
    progress('remote', 100, 100);
    expect(store.getSnapshot()).toMatchObject({ status: 'downloading', stage: 'local', percent: 25 });
    prepare.resolve(file);
    await vi.waitFor(() => expect(store.getSnapshot()).toMatchObject({ status: 'ready', percent: null }));
  });

  it('ignores a duplicate share tap while the native action is being initialized', async () => {
    const { store, request, share, file, nativeShare } = createFixture();
    store.start(request);
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('ready'));
    const id = store.getSnapshot()!.id;
    const first = store.share(id);
    await store.share(id);
    expect(share).not.toHaveBeenCalled();
    nativeShare.resolve(share);
    await first;
    expect(share).toHaveBeenCalledExactlyOnceWith(file);
    expect(file.discard).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBeNull();
  });

  it('cannot hand a completed file to sharing after its owner changes during native initialization', async () => {
    const { store, request, share, file, nativeShare, revoke } = createFixture();
    store.start(request);
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('ready'));
    const choice = store.share(store.getSnapshot()!.id);
    revoke();
    nativeShare.resolve(share);
    await choice;
    expect(share).not.toHaveBeenCalled();
    expect(file.discard).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toBeNull();
  });

  it('requires a fresh tap after a background and foreground round trip during native initialization', async () => {
    const { store, request, share, nativeShare, leaveApp, returnToApp } = createFixture();
    store.start(request);
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('ready'));
    const id = store.getSnapshot()!.id;
    const first = store.share(id);
    leaveApp();
    returnToApp();
    nativeShare.resolve(share);
    await first;
    expect(share).not.toHaveBeenCalled();
    expect(store.getSnapshot()?.status).toBe('ready');
    await store.share(id);
    expect(share).toHaveBeenCalledOnce();
    expect(store.getSnapshot()).toBeNull();
  });

  it('keeps the existing native share handoff while the Android chooser backgrounds Cindy', async () => {
    const { store, request, share, nativeShare, leaveApp, returnToApp, file } = createFixture();
    const chooser = deferred<void>();
    share.mockReturnValueOnce(chooser.promise);
    store.start(request);
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('ready'));
    const id = store.getSnapshot()!.id;
    const tapped = store.share(id);
    nativeShare.resolve(share);
    await vi.waitFor(() => expect(share).toHaveBeenCalledOnce());
    leaveApp();
    returnToApp();
    expect(store.getSnapshot()?.status).toBe('sharing');
    await store.share(id);
    expect(share).toHaveBeenCalledOnce();
    chooser.resolve();
    await tapped;
    expect(store.getSnapshot()).toBeNull();
    expect(file.discard).not.toHaveBeenCalled();
  });

  it('does not open sharing after Cindy has left the foreground', async () => {
    const { store, request, share, nativeShare, leaveApp } = createFixture();
    store.start(request);
    await vi.waitFor(() => expect(store.getSnapshot()?.status).toBe('ready'));
    const choice = store.share(store.getSnapshot()!.id);
    leaveApp();
    nativeShare.resolve(share);
    await choice;
    expect(share).not.toHaveBeenCalled();
    expect(store.getSnapshot()?.status).toBe('ready');
  });
});

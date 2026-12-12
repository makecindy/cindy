import { describe, expect, it, vi } from 'vitest';
const stat = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({ stat }));
import { readWithSourceFileAccessRecovery, withSourceFileAccessRecovery } from '../sourceFileAccessRecovery';

describe('native attachment source selection on Windows', () => {
  it.each(['same', 'different', 'unavailable', 'unsupported'] as const)('checks filesystem identity when casing differs: %s', async identity => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    stat.mockReset();
    const source = 'C:\\WeChat\\Test.pdf';
    const selected = 'c:\\wechat\\test.pdf';
    if (identity === 'unavailable') stat.mockRejectedValue(new Error('denied'));
    else stat.mockResolvedValueOnce({ isFile: () => true, dev: 1n, ino: identity === 'unsupported' ? 0n : 42n })
      .mockResolvedValueOnce({ isFile: () => true, dev: 1n, ino: identity === 'same' ? 42n : 43n });
    const denied = Object.assign(new Error('denied'), { code: 'EPERM', syscall: 'open', path: source });
    const read = vi.fn().mockRejectedValueOnce(denied).mockResolvedValue('uploaded');
    try {
      const result = withSourceFileAccessRecovery({ selectFile: async () => selected, assertCurrent: () => {} },
        () => readWithSourceFileAccessRecovery(source, read));
      if (identity === 'same') await expect(result).resolves.toBe('uploaded');
      else await expect(result).rejects.toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
      expect(read).toHaveBeenCalledTimes(identity === 'same' ? 2 : 1);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});

describe('send failure error primacy', () => {
  const transportError = () => Object.assign(new Error('no invoke-result within 30000ms'), {
    code: 'DEVICE_LINK_TIMEOUT',
  });
  const scopeError = () => Object.assign(new Error('scope is no longer current'), {
    code: 'PERMISSION_DENIED',
  });

  it('keeps the transport error primary and records the scope check failure as cause', async () => {
    const transport = transportError();
    const scope = scopeError();
    const result = withSourceFileAccessRecovery({
      selectFile: async () => null,
      assertCurrent: () => { throw scope; },
    }, async () => { throw transport; });
    await expect(result).rejects.toBe(transport);
    expect((transport as Error).cause).toBe(scope);
  });

  it('leaves the original error untouched when the scope is still valid', async () => {
    const transport = transportError();
    const result = withSourceFileAccessRecovery({
      selectFile: async () => null,
      assertCurrent: () => {},
    }, async () => { throw transport; });
    await expect(result).rejects.toBe(transport);
    expect((transport as Error).cause).toBeUndefined();
  });

  it('does not crash on a failure that is not an error object', async () => {
    const result = withSourceFileAccessRecovery({
      selectFile: async () => null,
      assertCurrent: () => { throw scopeError(); },
    }, async () => { throw 'plain failure'; });
    await expect(result).rejects.toBe('plain failure');
  });

  it('lets the scope failure lead when the operation only reports a cancellation', async () => {
    const scope = scopeError();
    const cancelled = new Error('UPLOAD_CANCELLED');
    const result = withSourceFileAccessRecovery({
      selectFile: async () => null,
      assertCurrent: () => { throw scope; },
    }, async () => { throw cancelled; });
    await expect(result).rejects.toBe(scope);
    expect((scope as Error).cause).toBe(cancelled);
  });

  it('treats the wrapped transfer failure as a cancellation symptom too', async () => {
    const scope = scopeError();
    const wrapped = Object.assign(new Error('[DEVICE_LINK_MEDIA_TRANSFER_FAILED] FILE_PEER_CANCELLED'), {
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
    });
    const result = withSourceFileAccessRecovery({
      selectFile: async () => null,
      assertCurrent: () => { throw scope; },
    }, async () => { throw wrapped; });
    await expect(result).rejects.toBe(scope);
    expect((scope as Error).cause).toBe(wrapped);
  });

  it('keeps a real read failure primary when its path merely contains cancel', async () => {
    const scope = scopeError();
    const missing = Object.assign(new Error("ENOENT: no such file or directory, stat '/tmp/cancel/report.pdf'"), {
      code: 'ENOENT', syscall: 'stat', path: '/tmp/cancel/report.pdf',
    });
    const result = withSourceFileAccessRecovery({
      selectFile: async () => null,
      assertCurrent: () => { throw scope; },
    }, async () => { throw missing; });
    await expect(result).rejects.toBe(missing);
    expect((missing as Error).cause).toBe(scope);
  });

  it('lets the scope failure lead when a wrapped abort carries the scope signal', async () => {
    const controller = new AbortController();
    const scope = scopeError();
    const aborted = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
    const wrapped = Object.assign(new Error('[DEVICE_LINK_MEDIA_TRANSFER_FAILED] The operation was aborted'), {
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      cause: aborted,
    });
    controller.abort();
    const result = withSourceFileAccessRecovery({
      signal: controller.signal,
      selectFile: async () => null,
      assertCurrent: () => { throw scope; },
    }, async () => { throw wrapped; });
    await expect(result).rejects.toBe(scope);
    expect((scope as Error).cause).toBe(wrapped);
  });

  it('keeps a wrapped read failure primary when its path contains a cancellation token', async () => {
    const scope = scopeError();
    const missing = Object.assign(new Error("ENOENT: no such file or directory, open '/tmp/UPLOAD_CANCELLED/report.pdf'"), {
      code: 'ENOENT', syscall: 'open', path: '/tmp/UPLOAD_CANCELLED/report.pdf',
    });
    const wrapped = Object.assign(
      new Error('[DEVICE_LINK_MEDIA_TRANSFER_FAILED] ' + missing.message),
      { code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', cause: missing },
    );
    const result = withSourceFileAccessRecovery({
      selectFile: async () => null,
      assertCurrent: () => { throw scope; },
    }, async () => { throw wrapped; });
    await expect(result).rejects.toBe(wrapped);
    expect((wrapped as Error).cause).toBe(missing);
  });

  it('keeps a wrapped abort primary when this scope was not aborted', async () => {
    const scope = scopeError();
    const aborted = Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
    const wrapped = Object.assign(new Error('[DEVICE_LINK_MEDIA_TRANSFER_FAILED] The operation was aborted'), {
      code: 'DEVICE_LINK_MEDIA_TRANSFER_FAILED',
      cause: aborted,
    });
    const result = withSourceFileAccessRecovery({
      signal: new AbortController().signal,
      selectFile: async () => null,
      assertCurrent: () => { throw scope; },
    }, async () => { throw wrapped; });
    await expect(result).rejects.toBe(wrapped);
    expect((wrapped as Error).cause).toBe(aborted);
  });
});

describe('attachment read failure keeps its own reason', () => {
  const source = '/private/wechat/test.pdf';
  const denied = () => Object.assign(new Error('source denied'), { code: 'EPERM', syscall: 'open', path: source });
  const stale = () => Object.assign(new Error('scope is no longer current'), { code: 'PERMISSION_DENIED' });

  it('keeps the read error primary when the scope expires during the read', async () => {
    const scope = stale();
    const readError = denied();
    const selectFile = vi.fn(async () => source);
    let expired = false;
    const read = vi.fn(async () => { expired = true; throw readError; });
    const failure = await withSourceFileAccessRecovery({
      selectFile, assertCurrent: () => { if (expired) throw scope; },
    }, () => readWithSourceFileAccessRecovery(source, read)).catch((error: unknown) => error);
    expect(failure).toBe(readError);
    expect((readError as Error).cause).toBe(scope);
    expect(selectFile).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
  });

  it('still reports the scope reason when the read itself is fine', async () => {
    const read = vi.fn().mockResolvedValue('uploaded');
    await expect(withSourceFileAccessRecovery({ selectFile: async () => null, assertCurrent: () => {} },
      () => readWithSourceFileAccessRecovery(source, read))).resolves.toBe('uploaded');
    expect(read).toHaveBeenCalledOnce();
  });
});

describe('concurrent recovery for aliases of the same source file', () => {
  const source = '/private/wechat/shared.png';
  const alias = '/private/wechat/./shared.png';
  const deniedFor = (file: string) => Object.assign(new Error('source denied'), { code: 'EPERM', syscall: 'open', path: file });

  it('prompts once and lets queued and late-failing pre-grant reads retry and succeed', async () => {
    let authorized = false;
    const dialog = Promise.withResolvers<string | null>();
    const lateFailureGate = Promise.withResolvers<void>();
    const selectFile = vi.fn(async () => {
      const chosen = await dialog.promise;
      if (chosen) authorized = true;
      return chosen;
    });
    const readA = vi.fn(async () => {
      if (!authorized) throw deniedFor(source);
      return 'a-ok';
    });
    const readB = vi.fn(async () => {
      if (!authorized) throw deniedFor(alias);
      return 'b-ok';
    });
    let lateStarted = false;
    const readC = vi.fn(async () => {
      if (!lateStarted) {
        lateStarted = true;
        await lateFailureGate.promise;
        throw deniedFor(source);
      }
      return 'c-ok';
    });

    const pending = withSourceFileAccessRecovery({ selectFile, assertCurrent: () => {} }, () => Promise.all([
      readWithSourceFileAccessRecovery(source, readA),
      readWithSourceFileAccessRecovery(alias, readB),
      readWithSourceFileAccessRecovery(source, readC),
    ]));

    await vi.waitFor(() => expect(selectFile).toHaveBeenCalledTimes(1));
    dialog.resolve(source);
    await vi.waitFor(() => expect(readA).toHaveBeenCalledTimes(2));
    lateFailureGate.resolve();

    await expect(pending).resolves.toEqual(['a-ok', 'b-ok', 'c-ok']);
    expect(selectFile).toHaveBeenCalledTimes(1);
    expect(readB).toHaveBeenCalledTimes(2);
    expect(readC).toHaveBeenCalledTimes(2);
  });

  it('does not re-prompt or retry when a read started after authorization still fails with EPERM', async () => {
    let firstPass = true;
    const selectFile = vi.fn(async () => source);
    const readFirst = vi.fn(async () => {
      if (firstPass) {
        firstPass = false;
        throw deniedFor(source);
      }
      return 'first-ok';
    });
    const postGrantError = deniedFor(source);
    const readAfter = vi.fn(async () => { throw postGrantError; });

    await withSourceFileAccessRecovery({ selectFile, assertCurrent: () => {} }, async () => {
      await expect(readWithSourceFileAccessRecovery(source, readFirst)).resolves.toBe('first-ok');
      await expect(readWithSourceFileAccessRecovery(source, readAfter)).rejects.toBe(postGrantError);
    });
    expect(selectFile).toHaveBeenCalledTimes(1);
    expect(readAfter).toHaveBeenCalledTimes(1);
  });

  it('rejects all concurrent aliases without re-prompting when the first dialog is cancelled', async () => {
    const dialog = Promise.withResolvers<string | null>();
    const selectFile = vi.fn(async () => dialog.promise);
    const readA = vi.fn(async () => { throw deniedFor(source); });
    const readB = vi.fn(async () => { throw deniedFor(source); });

    const pending = withSourceFileAccessRecovery({ selectFile, assertCurrent: () => {} }, () => Promise.allSettled([
      readWithSourceFileAccessRecovery(source, readA),
      readWithSourceFileAccessRecovery(source, readB),
    ]));

    await vi.waitFor(() => expect(selectFile).toHaveBeenCalledTimes(1));
    dialog.resolve(null);

    const results = await pending;
    expect(results).toHaveLength(2);
    for (const entry of results) {
      expect(entry.status).toBe('rejected');
      if (entry.status === 'rejected') {
        expect(entry.reason).toMatchObject({ code: 'DEVICE_LINK_MEDIA_ACCESS_DENIED' });
      }
    }
    expect(selectFile).toHaveBeenCalledTimes(1);
  });

  it('keeps distinct Windows files in a case-sensitive directory separate during recovery', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    stat.mockReset();
    const upper = 'C:\\WeChat\\Report.png';
    const lower = 'C:\\WeChat\\report.png';
    const granted = new Set<string>();
    stat.mockImplementation(async (target: string) => {
      if (target === upper) return { isFile: () => true, dev: 1n, ino: 42n };
      if (target === lower) return { isFile: () => true, dev: 1n, ino: 43n };
      throw new Error('ENOENT');
    });
    const selectFile = vi.fn(async (target: string) => {
      granted.add(target);
      return target;
    });
    const readUpper = vi.fn(async () => {
      if (!granted.has(upper)) throw deniedFor(upper);
      return 'upper-ok';
    });
    const readLower = vi.fn(async () => {
      if (!granted.has(lower)) throw deniedFor(lower);
      return 'lower-ok';
    });
    try {
      const results = await withSourceFileAccessRecovery({ selectFile, assertCurrent: () => {} }, () => Promise.all([
        readWithSourceFileAccessRecovery(upper, readUpper),
        readWithSourceFileAccessRecovery(lower, readLower),
      ]));
      expect(results).toEqual(['upper-ok', 'lower-ok']);
      expect(selectFile).toHaveBeenCalledTimes(2);
      expect(selectFile).toHaveBeenNthCalledWith(1, upper);
      expect(selectFile).toHaveBeenNthCalledWith(2, lower);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('reuses Windows authorization across case variants only when file identity matches', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    stat.mockReset();
    const upper = 'C:\\WeChat\\Report.png';
    const lower = 'C:\\WeChat\\report.png';
    let authorized = false;
    stat.mockImplementation(async () => ({ isFile: () => true, dev: 1n, ino: 42n }));
    const selectFile = vi.fn(async (target: string) => {
      authorized = true;
      return target;
    });
    const readUpper = vi.fn(async () => {
      if (!authorized) throw deniedFor(upper);
      return 'upper-ok';
    });
    const readLower = vi.fn(async () => {
      if (!authorized) throw deniedFor(lower);
      return 'lower-ok';
    });
    try {
      const results = await withSourceFileAccessRecovery({ selectFile, assertCurrent: () => {} }, () => Promise.all([
        readWithSourceFileAccessRecovery(upper, readUpper),
        readWithSourceFileAccessRecovery(lower, readLower),
      ]));
      expect(results).toEqual(['upper-ok', 'lower-ok']);
      expect(selectFile).toHaveBeenCalledTimes(1);
      expect(selectFile).toHaveBeenCalledWith(upper);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('interrupts pending selectFile and queued serialization waits when batchSignal aborts', async () => {
    const firstDialog = Promise.withResolvers<string | null>();
    const otherFile = '/private/wechat/other.png';
    const followUpFile = '/private/wechat/followup.png';
    const selectFile = vi.fn(async (target: string) => {
      if (target === source) return firstDialog.promise;
      return target;
    });
    const batchController = new AbortController();
    const readFirst = vi.fn(async () => { throw deniedFor(source); });
    const readSecond = vi.fn(async () => { throw deniedFor(otherFile); });

    await withSourceFileAccessRecovery({ selectFile, assertCurrent: () => {} }, async () => {
      const first = readWithSourceFileAccessRecovery(source, readFirst, batchController.signal);
      await vi.waitFor(() => expect(selectFile).toHaveBeenCalledTimes(1));
      const second = readWithSourceFileAccessRecovery(otherFile, readSecond, batchController.signal);
      await new Promise((resolve) => setTimeout(resolve, 0));

      batchController.abort();
      await expect(first).rejects.toThrow('UPLOAD_CANCELLED');
      await expect(second).rejects.toThrow('UPLOAD_CANCELLED');
      expect(selectFile).toHaveBeenCalledTimes(1);

      let grantedFollowUp = false;
      const readFollowUp = vi.fn(async () => {
        if (!grantedFollowUp) {
          grantedFollowUp = true;
          throw deniedFor(followUpFile);
        }
        return 'followup-ok';
      });
      await expect(readWithSourceFileAccessRecovery(followUpFile, readFollowUp)).resolves.toBe('followup-ok');
      expect(selectFile).toHaveBeenCalledTimes(2);
      expect(selectFile).toHaveBeenNthCalledWith(2, followUpFile);
    });

    firstDialog.reject(new Error('late dialog error'));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

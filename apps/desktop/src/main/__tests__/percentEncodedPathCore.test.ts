import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  decodePercentEncodedFallbackPath,
  resolveExistingLocalPathWithPercentFallback,
  resolveRealpathWithPercentFallback,
} from '../percentEncodedPathCore.js';

describe('decodePercentEncodedFallbackPath', () => {
  it('decodes percent-encoded spaces and UTF-8 segments on POSIX paths', () => {
    expect(
      decodePercentEncodedFallbackPath(
        '/Users/dash/Library/Application%20Support/CindyGlobal/%E6%88%AA%E5%9B%BE%201.png',
        'posix',
      ),
    ).toBe('/Users/dash/Library/Application Support/CindyGlobal/截图 1.png');
  });

  it('preserves literal % characters alongside valid percent escapes', () => {
    expect(
      decodePercentEncodedFallbackPath(
        '/Users/dash/Library/Application%20Support/100%%20done.png',
        'posix',
      ),
    ).toBe('/Users/dash/Library/Application Support/100% done.png');
    expect(
      decodePercentEncodedFallbackPath(
        '/Users/dash/Library/Application%20Support/100%done.png',
        'posix',
      ),
    ).toBe('/Users/dash/Library/Application Support/100%done.png');
  });

  it('returns null when no percent sequence decodes to a different path', () => {
    expect(decodePercentEncodedFallbackPath('/tmp/plain.png', 'posix')).toBeNull();
    expect(decodePercentEncodedFallbackPath('/tmp/100% done.png', 'posix')).toBeNull();
    expect(decodePercentEncodedFallbackPath('/tmp/%ZZ.png', 'posix')).toBeNull();
    expect(decodePercentEncodedFallbackPath('/tmp/%FF.png', 'posix')).toBeNull();
  });

  it('decodes Windows drive-letter paths while keeping separator style', () => {
    expect(
      decodePercentEncodedFallbackPath(
        'C:\\Users\\Alice\\My%20Pictures\\shot%201.png',
        'win32',
      ),
    ).toBe('C:\\Users\\Alice\\My Pictures\\shot 1.png');
  });

  it.each([
    ['/tmp/safe/%2e%2e/etc/evil.png', 'posix'],
    ['/tmp/safe/%2e/evil.png', 'posix'],
    ['/tmp/safe/a%2fb.png', 'posix'],
    ['/tmp/safe/a%5cb.png', 'posix'],
    ['/tmp/safe/a%00.png', 'posix'],
    ['/tmp/safe/a%0ab.png', 'posix'],
    ['/tmp/safe/file.png%3a$DATA', 'posix'],
    ['/tmp/%3f/file.png', 'posix'],
    ['//nas/My%20Share/a.png', 'posix'],
    ['\\\\?\\C:\\My%20Pictures\\a.png', 'win32'],
    ['C:\\Users\\alice\\My%20Pictures\\%2e%2e\\Windows\\evil.png', 'win32'],
    ['C:\\Users\\alice\\file.png%3a$DATA', 'win32'],
    ['C:\\Users\\alice\\.npmrc%20', 'win32'],
    ['C:\\Users\\alice\\.npmrc%2e', 'win32'],
  ] as const)('rejects unsafe decoded candidate %s (%s)', (input, style) => {
    expect(decodePercentEncodedFallbackPath(input, style)).toBeNull();
  });
});

describe('resolveRealpathWithPercentFallback', () => {
  it('prefers an existing literal %20 path without touching the decoded path', async () => {
    const literal = path.resolve('/tmp/report%20final.png');
    const realpathFn = vi.fn(async (p: string) => p);
    const res = await resolveRealpathWithPercentFallback(literal, { realpathFn });
    expect(res).toEqual({
      ok: true,
      absPath: literal,
      realPath: literal,
      usedFallback: false,
    });
    expect(realpathFn).toHaveBeenCalledExactlyOnceWith(literal);
  });

  it('falls back on ENOENT and re-checks validateFallback + isAllowed before second realpath', async () => {
    const literal = path.resolve('/tmp/Application%20Support/shot.png');
    const decoded = path.resolve('/tmp/Application Support/shot.png');
    const realpathFn = vi.fn(async (p: string) => {
      if (p === literal) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return p;
    });
    const isAllowed = vi.fn(() => true);
    const validateFallback = vi.fn(() => true);

    const okRes = await resolveRealpathWithPercentFallback(literal, {
      isAllowed,
      validateFallback,
      realpathFn,
    });
    expect(okRes).toEqual({
      ok: true,
      absPath: decoded,
      realPath: decoded,
      usedFallback: true,
    });
    expect(validateFallback).toHaveBeenCalledWith(decoded);
    expect(isAllowed).toHaveBeenNthCalledWith(1, literal);
    expect(isAllowed).toHaveBeenNthCalledWith(2, decoded);

    realpathFn.mockClear();
    const deniedRes = await resolveRealpathWithPercentFallback(literal, {
      isAllowed: (p) => p !== decoded,
      realpathFn,
    });
    expect(deniedRes).toEqual({ ok: false, reason: 'denied' });
    expect(realpathFn).toHaveBeenCalledExactlyOnceWith(literal);
  });

  it('does not fall back on EACCES, EPERM, or ELOOP', async () => {
    const literal = path.resolve('/tmp/Application%20Support/locked.png');
    for (const code of ['EACCES', 'EPERM', 'ELOOP']) {
      const realpathFn = vi.fn(async () => {
        throw Object.assign(new Error(code), { code });
      });
      const res = await resolveRealpathWithPercentFallback(literal, { realpathFn });
      expect(res.ok).toBe(false);
      expect(realpathFn).toHaveBeenCalledTimes(1);
    }
  });
});

describe('resolveExistingLocalPathWithPercentFallback', () => {
  it('checks literal existence first, falls back when allowed, and enforces isAllowed on decoded path', () => {
    const literal = path.resolve('/tmp/Application%20Support/shot.png');
    const decoded = path.resolve('/tmp/Application Support/shot.png');

    expect(
      resolveExistingLocalPathWithPercentFallback(literal, {
        allowFallback: true,
        isAllowed: () => true,
        exists: (p) => p === decoded,
      }),
    ).toEqual({ ok: true, absPath: decoded, usedFallback: true });

    const exists = vi.fn((p: string) => p === decoded);
    expect(
      resolveExistingLocalPathWithPercentFallback(literal, {
        allowFallback: true,
        isAllowed: (p) => p !== decoded,
        exists,
      }),
    ).toEqual({ ok: false, reason: 'denied' });
    expect(exists).toHaveBeenCalledExactlyOnceWith(literal);

    expect(
      resolveExistingLocalPathWithPercentFallback(literal, {
        allowFallback: false,
        isAllowed: () => true,
        exists: (p) => p === decoded,
      }),
    ).toEqual({ ok: false, reason: 'missing' });
  });
});

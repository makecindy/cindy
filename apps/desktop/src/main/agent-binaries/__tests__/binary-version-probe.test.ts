import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';

const h = vi.hoisted(() => ({ execFile: vi.fn(), mkdtempError: undefined as Error | undefined }));
vi.mock('node:child_process', () => ({ execFile: h.execFile }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: (prefix: string) => h.mkdtempError ? Promise.reject(h.mkdtempError) : actual.mkdtemp(prefix),
  };
});

afterEach(() => { h.mkdtempError = undefined; });

import {
  BinaryVersionProbeInconclusiveError,
  VERSION_PROBE_TIMEOUT_MS,
  isBinaryVersionNotOlder,
  parseBinaryVersionOutput,
  probeBinaryVersion,
  probeBinaryVersionOrInconclusive,
  readBinaryVersionOutput,
} from '../binary-version-probe.js';

describe('binary version probe', () => {
  it('normalizes bare, v-prefixed, and Pi-prefixed semantic versions', () => {
    expect(parseBinaryVersionOutput('0.84.4\n', '')).toBe('0.84.4');
    expect(parseBinaryVersionOutput('v0.84.4-beta.1\n', '')).toBe('0.84.4-beta.1');
    expect(parseBinaryVersionOutput('pi 0.84.4\n', '')).toBe('0.84.4');
    expect(parseBinaryVersionOutput('pi v0.84.4-beta.1\n', '')).toBe('0.84.4-beta.1');
  });

  it('normalizes the Claude Code and codex --version shapes', () => {
    expect(parseBinaryVersionOutput('2.1.258 (Claude Code)\n', '')).toBe('2.1.258');
    expect(parseBinaryVersionOutput('codex-cli 0.145.0\n', '')).toBe('0.145.0');
    expect(parseBinaryVersionOutput('codex-cli v0.145.0\n', '')).toBe('0.145.0');
  });

  it('uses SemVer precedence for prerelease arbitration', () => {
    expect(isBinaryVersionNotOlder('0.84.5-beta.1', '0.84.4')).toBe(true);
    expect(isBinaryVersionNotOlder('0.84.5-beta.1', '0.84.5')).toBe(false);
  });

  it('rejects unrelated or multiline-leading output', () => {
    expect(parseBinaryVersionOutput('other 0.84.4\n', '')).toBeNull();
    expect(parseBinaryVersionOutput('warning\n0.84.4\n', '')).toBeNull();
    expect(parseBinaryVersionOutput('codex-cli 0.145.0 (extra)\n', '')).toBeNull();
    expect(parseBinaryVersionOutput('(Claude Code) 2.1.258\n', '')).toBeNull();
  });

  it('returns null instead of throwing when the executable cannot be spawned', async () => {
    h.execFile.mockImplementation(() => { throw new Error('spawn failed'); });
    await expect(probeBinaryVersion('/definitely/missing/cindy-runtime')).resolves.toBeNull();
  });

  it('returns null when the host cancels the startup probe', async () => {
    h.execFile.mockImplementation((_file, _args, options, callback) => {
      callback(options.signal.aborted ? new Error('aborted') : null, '', '');
    });
    const controller = new AbortController();
    controller.abort();
    await expect(probeBinaryVersion(process.execPath, controller.signal)).resolves.toBeNull();
  });

  it.each([false, true])('isolates and cleans the Codex home even on failure=%s', async (fails) => {
    let home = '';
    h.execFile.mockImplementation((_file, args, options, callback) => {
      expect(args).toEqual(['--version']);
      home = options.env?.CODEX_HOME;
      expect(home).toBeTruthy();
      expect(home).not.toBe(process.env.CODEX_HOME);
      expect(existsSync(home)).toBe(true);
      callback(fails ? new Error('probe failed') : null, 'codex-cli 0.166.0', '');
    });
    await expect(probeBinaryVersion('/managed/codex')).resolves.toBe(fails ? null : '0.166.0');
    expect(home).toBeTruthy();
    expect(existsSync(home)).toBe(false);
  });

  it('uses a cold-start-safe default timeout and reports timeout kills distinctly', async () => {
    let seenTimeout: number | undefined;
    h.execFile.mockImplementation((_file, _args, options, callback) => {
      seenTimeout = options.timeout;
      const err = Object.assign(new Error('Command failed: /managed/claude --version'), {
        killed: true,
        signal: 'SIGTERM',
        code: null,
      });
      callback(err, '', '');
    });

    await expect(readBinaryVersionOutput('/managed/claude')).rejects.toThrow(
      `/managed/claude --version timed out after ${VERSION_PROBE_TIMEOUT_MS}ms (SIGTERM)`,
    );
    await expect(probeBinaryVersionOrInconclusive('/managed/claude')).rejects.toBeInstanceOf(
      BinaryVersionProbeInconclusiveError,
    );
    await expect(probeBinaryVersion('/managed/claude')).resolves.toBeNull();
    expect(VERSION_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(20_000);
    expect(seenTimeout).toBe(VERSION_PROBE_TIMEOUT_MS);
  });

  it('returns null from probeBinaryVersionOrInconclusive on explicit spawn, non-zero exit, or unparseable output failures', async () => {
    h.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
      callback(Object.assign(new Error('spawn ENOEXEC'), { code: 'ENOEXEC', killed: false }), '', '');
    });
    await expect(probeBinaryVersionOrInconclusive('/managed/claude')).resolves.toBeNull();

    h.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
      callback(Object.assign(new Error('exit 1'), { code: 1, killed: false }), '', '');
    });
    await expect(probeBinaryVersionOrInconclusive('/managed/claude')).resolves.toBeNull();

    h.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
      callback(null, 'unexpected output', '');
    });
    await expect(probeBinaryVersionOrInconclusive('/managed/claude')).resolves.toBeNull();
  });

  it.each(['EBUSY', 'EACCES', 'EPERM', 'ETXTBSY', 'EMFILE', 'ENOSPC'] as const)(
    'reports %s from the version command as inconclusive',
    async (code) => {
      h.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
        callback(Object.assign(new Error(`spawn ${code}`), { code, killed: false }), '', '');
      });
      await expect(probeBinaryVersionOrInconclusive('/managed/claude')).rejects.toMatchObject({
        code: 'probe_inconclusive',
        message: expect.stringContaining(code),
      });
    },
  );

  it.each(['EBUSY', 'EACCES', 'EPERM', 'ETXTBSY', 'EMFILE', 'ENOSPC'] as const)(
    'reports %s while creating the probe home as inconclusive',
    async (code) => {
      h.mkdtempError = Object.assign(new Error(`mkdtemp ${code}`), { code });
      await expect(probeBinaryVersionOrInconclusive('/managed/claude')).rejects.toMatchObject({
        code: 'probe_inconclusive',
        message: expect.stringContaining(code),
      });
    },
  );
});

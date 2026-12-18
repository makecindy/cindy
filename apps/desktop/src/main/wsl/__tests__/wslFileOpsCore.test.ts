import { FileServiceRpcError } from '@cindy/remote-file-service/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WslDiscoveryError } from '../wslDiscoveryCore.js';
import {
  isWslNativeFsEnabled,
  resetWslFallbackLogThrottle,
  resolveWslFileTarget,
  runWithWslFallback,
  setWslNativeFsEnabledOverride,
  shouldFallbackFromWslError,
  translateOptionalExpectedPathToPosix,
  translatePosixResolvedPathToUnc,
  WSL_MUTATION_OUTCOME_UNCERTAIN_CODE,
  WSL_NATIVE_FS_ENV_KEY,
  WslMutationUncertainError,
} from '../wslFileOpsCore.js';
import { parseWslUncPath } from '../wslPathCore.js';

describe('wslFileOpsCore', () => {
  afterEach(() => {
    setWslNativeFsEnabledOverride(null);
    resetWslFallbackLogThrottle();
  });

  it('gates WSL native FS by platform, env flag, and runtime override', () => {
    expect(isWslNativeFsEnabled({}, 'win32')).toBe(true);
    expect(isWslNativeFsEnabled({ [WSL_NATIVE_FS_ENV_KEY]: '0' }, 'win32')).toBe(false);
    expect(isWslNativeFsEnabled({ [WSL_NATIVE_FS_ENV_KEY]: 'false' }, 'win32')).toBe(false);
    expect(isWslNativeFsEnabled({ [WSL_NATIVE_FS_ENV_KEY]: '1' }, 'darwin')).toBe(false);
    expect(isWslNativeFsEnabled({ [WSL_NATIVE_FS_ENV_KEY]: '1' }, 'linux')).toBe(false);

    setWslNativeFsEnabledOverride(false);
    expect(isWslNativeFsEnabled({ [WSL_NATIVE_FS_ENV_KEY]: '1' }, 'win32')).toBe(false);
    setWslNativeFsEnabledOverride(true);
    expect(isWslNativeFsEnabled({ [WSL_NATIVE_FS_ENV_KEY]: '0' }, 'win32')).toBe(true);
  });

  it('resolves WSL target only when remoteHostId is absent and path is valid WSL UNC', () => {
    expect(
      resolveWslFileTarget('\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', {
        platform: 'win32',
        env: {},
      }),
    ).toMatchObject({ distro: 'Ubuntu', posixPath: '/home/pc/repo' });

    expect(
      resolveWslFileTarget('\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', {
        remoteHostId: 'ssh-1',
        platform: 'win32',
        env: {},
      }),
    ).toBeNull();

    expect(
      resolveWslFileTarget('C:\\Users\\pc\\repo', {
        platform: 'win32',
        env: {},
      }),
    ).toBeNull();
  });

  it('translates resolved paths between WSL UNC and POSIX', () => {
    const target = parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo')!;
    expect(
      translateOptionalExpectedPathToPosix(
        target,
        '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\src\\a.ts',
      ),
    ).toBe('/home/pc/repo/src/a.ts');
    expect(translatePosixResolvedPathToUnc(target, '/home/pc/repo/src/a.ts')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo\\src\\a.ts',
    );
  });

  it('falls back on read discovery/transport failures with throttled warning and rethrows semantic RPC errors', async () => {
    const target = parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo')!;
    const warn = vi.fn();
    let now = 10_000;

    const first = await runWithWslFallback(
      target,
      async () => {
        throw new WslDiscoveryError('WSL1_UNSUPPORTED', 'wsl1 unsupported');
      },
      async () => 'fallback-ok',
      { op: 'listDir', logger: { warn }, now: () => now },
    );
    expect(first).toBe('fallback-ok');
    expect(warn).toHaveBeenCalledTimes(1);

    now += 5_000;
    await runWithWslFallback(
      target,
      async () => {
        throw new WslDiscoveryError('WSL1_UNSUPPORTED', 'wsl1 unsupported');
      },
      async () => 'fallback-ok-2',
      { op: 'listDir', logger: { warn }, now: () => now },
    );
    expect(warn).toHaveBeenCalledTimes(1);

    now += 31_000;
    await runWithWslFallback(
      target,
      async () => {
        throw new WslDiscoveryError('WSL1_UNSUPPORTED', 'wsl1 unsupported');
      },
      async () => 'fallback-ok-3',
      { op: 'listDir', logger: { warn }, now: () => now },
    );
    expect(warn).toHaveBeenCalledTimes(2);

    const fallback = vi.fn(async () => 'never');
    await expect(
      runWithWslFallback(
        target,
        async () => {
          throw new FileServiceRpcError('BINARY_FILE', 'binary');
        },
        fallback,
        { op: 'readFile', logger: { warn } },
      ),
    ).rejects.toThrow(/binary/);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('refuses local replay for mutating ops once RPC is dispatched when server succeeds but response is lost', async () => {
    const target = parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo')!;
    const mutatingOps = ['writeFile', 'createFile', 'createFolder', 'renameEntry', 'deleteEntry'];
    const lostResponseErrors = [
      new FileServiceRpcError('TIMEOUT', 'request timed out after dispatch'),
      new FileServiceRpcError('CHANNEL_CLOSED', 'stdio closed after server write'),
      new FileServiceRpcError('CHANNEL_ERROR', 'broken pipe after server rename'),
      new FileServiceRpcError('ENDPOINT_STALE', 'endpoint changed after dispatch'),
      new Error('unknown stream error after dispatch'),
    ];

    for (let i = 0; i < mutatingOps.length; i++) {
      const op = mutatingOps[i]!;
      const err = lostResponseErrors[i]!;
      const serverSideExecutions = vi.fn();
      const fallback = vi.fn(async () => 'must-not-replay');
      const warn = vi.fn();

      let caught: unknown;
      try {
        await runWithWslFallback(
          target,
          async (_parsed, markDispatched) => {
            markDispatched();
            serverSideExecutions();
            throw err;
          },
          fallback,
          { op, mutating: true, logger: { warn } },
        );
      } catch (thrown) {
        caught = thrown;
      }

      expect(serverSideExecutions).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(caught).toBeInstanceOf(WslMutationUncertainError);
      expect((caught as WslMutationUncertainError).code).toBe(WSL_MUTATION_OUTCOME_UNCERTAIN_CODE);
      expect((caught as WslMutationUncertainError).op).toBe(op);
      expect((caught as WslMutationUncertainError).cause).toBe(err);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });

  it('allows pre-dispatch mutating fallback on discovery/bootstrap errors and fails closed on unknown or semantic errors', async () => {
    const target = parseWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo')!;

    const preDispatchFallback = vi.fn(async () => 'pre-dispatch-fallback-ok');
    const discoveryResult = await runWithWslFallback(
      target,
      async () => {
        throw new WslDiscoveryError('WSL1_UNSUPPORTED', 'wsl1 unsupported');
      },
      preDispatchFallback,
      { op: 'writeFile', mutating: true },
    );
    expect(discoveryResult).toBe('pre-dispatch-fallback-ok');
    expect(preDispatchFallback).toHaveBeenCalledTimes(1);

    const nodeMissingFallback = vi.fn(async () => 'node-missing-fallback-ok');
    const nodeMissingResult = await runWithWslFallback(
      target,
      async () => {
        throw new FileServiceRpcError('NODE_MISSING', 'no node in wsl');
      },
      nodeMissingFallback,
      { op: 'createFile', mutating: true },
    );
    expect(nodeMissingResult).toBe('node-missing-fallback-ok');
    expect(nodeMissingFallback).toHaveBeenCalledTimes(1);

    const unknownFallback = vi.fn(async () => 'never');
    await expect(
      runWithWslFallback(
        target,
        async () => {
          throw new Error('unexpected pre-dispatch bug');
        },
        unknownFallback,
        { op: 'deleteEntry', mutating: true },
      ),
    ).rejects.toThrow(/unexpected pre-dispatch bug/);
    expect(unknownFallback).not.toHaveBeenCalled();

    const semanticFallback = vi.fn(async () => 'never');
    let semanticCaught: unknown;
    try {
      await runWithWslFallback(
        target,
        async (_parsed, markDispatched) => {
          markDispatched();
          throw new FileServiceRpcError('FORBIDDEN', 'path outside workdir');
        },
        semanticFallback,
        { op: 'renameEntry', mutating: true },
      );
    } catch (thrown) {
      semanticCaught = thrown;
    }
    expect(semanticCaught).toBeInstanceOf(FileServiceRpcError);
    expect((semanticCaught as FileServiceRpcError).code).toBe('FORBIDDEN');
    expect(semanticFallback).not.toHaveBeenCalled();

    expect(
      shouldFallbackFromWslError(new FileServiceRpcError('TIMEOUT', 't'), { mutating: true }),
    ).toBe(false);
    expect(
      shouldFallbackFromWslError(new FileServiceRpcError('CHANNEL_CLOSED', 'c'), {
        mutating: true,
        dispatched: true,
      }),
    ).toBe(false);
  });

  it('routes directly to fallback when WSL native FS is disabled or target is non-WSL', async () => {
    const disabledTarget = resolveWslFileTarget('\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', {
      platform: 'win32',
      env: { [WSL_NATIVE_FS_ENV_KEY]: '0' },
    });
    const runWsl = vi.fn(async () => 'wsl');
    const runFallback = vi.fn(async () => 'local-fallback');
    const result = await runWithWslFallback(disabledTarget, runWsl, runFallback, {
      op: 'writeFile',
      mutating: true,
    });
    expect(result).toBe('local-fallback');
    expect(runWsl).not.toHaveBeenCalled();
    expect(runFallback).toHaveBeenCalledTimes(1);
  });
});

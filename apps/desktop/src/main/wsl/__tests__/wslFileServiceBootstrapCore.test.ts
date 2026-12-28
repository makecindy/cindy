import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import type { WslExecOpts, WslExecResult, WslExecTransport } from '../wslExecTransportCore.js';
import {
  installWslFileServiceBundle,
  parseWslFileServiceProbeOutput,
  probeWslFileService,
  WSL_NODE_UNAVAILABLE_CODE,
} from '../wslFileServiceBootstrapCore.js';

function createMockTransport(
  handler: (argv: readonly string[], opts?: WslExecOpts) => Promise<WslExecResult>,
): WslExecTransport {
  return {
    distro: 'Ubuntu',
    execArgv: vi.fn(handler),
    exec: vi.fn(),
    execStream: vi.fn(),
  };
}

describe('wslFileServiceBootstrapCore', () => {
  it('parses probe output for ready node, installed bundle, and optional ripgrep', () => {
    const parsed = parseWslFileServiceProbeOutput(
      [
        'FS_BIN /home/pc/.xdt-server/wsl/file-service/0.2.13/file-service.mjs',
        'NODE_BIN /home/pc/.nvm/versions/node/v22.14.0/bin/node',
        'NODE_READY 22.14.0',
        'FS_READY {"schemaVersion":6,"bundleVersion":"0.2.13"}',
        'RG_PATH /usr/bin/rg',
      ].join('\n'),
    );
    expect(parsed).toEqual({
      nodeReady: true,
      installed: true,
      schemaVersion: 6,
      bundleVersion: '0.2.13',
      binaryPath: '/home/pc/.xdt-server/wsl/file-service/0.2.13/file-service.mjs',
      nodeBinaryPath: '/home/pc/.nvm/versions/node/v22.14.0/bin/node',
      rgPath: '/usr/bin/rg',
    });

    const noNode = parseWslFileServiceProbeOutput(
      ['FS_BIN /home/pc/.xdt-server/wsl/file-service/0.2.13/file-service.mjs', 'NODE_MISSING', 'FS_MISSING'].join('\n'),
    );
    expect(noNode.nodeReady).toBe(false);
    expect(noNode.installed).toBe(false);
    expect(noNode.rgPath).toBeNull();
  });

  it('returns WSL_NODE_UNAVAILABLE without uploading when WSL lacks Node >= 18', async () => {
    const transport = createMockTransport(async () => ({
      stdout: 'FS_BIN /home/pc/.xdt-server/wsl/file-service/0.2.13/file-service.mjs\nNODE_MISSING\nFS_MISSING\n',
      stderr: '',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
    }));

    const readBundleBytes = vi.fn();
    const res = await installWslFileServiceBundle(transport, {
      bundlePath: 'C:\\fake\\file-service.mjs',
      readBundleBytes,
    });
    expect(res.ready).toBe(false);
    expect(res.code).toBe(WSL_NODE_UNAVAILABLE_CODE);
    expect(readBundleBytes).not.toHaveBeenCalled();
  });

  it('uploads file-service.mjs via stdin with SHA-256 verification and never touches /mnt/c', async () => {
    const bundleBytes = Buffer.from('export const ok = true;\n', 'utf8');
    const expectedSha = createHash('sha256').update(bundleBytes).digest('hex');

    let step = 0;
    const calls: Array<{ argv: readonly string[]; opts?: WslExecOpts }> = [];
    const transport = createMockTransport(async (argv, opts) => {
      calls.push({ argv, opts });
      step += 1;
      if (step === 1) {
        return {
          stdout: [
            'FS_BIN /home/pc/.xdt-server/wsl/file-service/0.2.13/file-service.mjs',
            'NODE_BIN /home/pc/.nvm/versions/node/v22.14.0/bin/node',
            'NODE_READY 22.14.0',
            'FS_MISSING',
          ].join('\n'),
          stderr: '',
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
        };
      }
      if (step === 2) {
        return { stdout: '', stderr: '', exitCode: 0, signal: null, timedOut: false, aborted: false };
      }
      return {
        stdout: [
          'FS_BIN /home/pc/.xdt-server/wsl/file-service/0.2.13/file-service.mjs',
          'NODE_BIN /home/pc/.nvm/versions/node/v22.14.0/bin/node',
          'NODE_READY 22.14.0',
          'FS_READY {"schemaVersion":6,"bundleVersion":"0.2.13"}',
          'RG_PATH /usr/bin/rg',
        ].join('\n'),
        stderr: '',
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
      };
    });

    const result = await installWslFileServiceBundle(transport, {
      bundlePath: 'C:\\app\\file-service.mjs',
      bundleVersion: '0.2.13',
      readBundleBytes: async () => bundleBytes,
    });

    expect(result.ready).toBe(true);
    expect(result.probe.installed).toBe(true);
    expect(result.probe.rgPath).toBe('/usr/bin/rg');
    expect(calls).toHaveLength(3);

    const uploadCall = calls[1]!;
    expect(uploadCall.opts?.input).toEqual(bundleBytes);
    expect(uploadCall.argv.slice(4)).toEqual([
      '/home/pc/.xdt-server/wsl/file-service/0.2.13',
      '/home/pc/.xdt-server/wsl/file-service/0.2.13/file-service.mjs',
      expectedSha,
      '/home/pc/.nvm/versions/node/v22.14.0/bin/node',
    ]);
    expect(uploadCall.argv.join(' ')).not.toContain('/mnt/');
  });

  it('passes validated rgPathOverride as positional arg and ignores unsafe values', async () => {
    const receivedArgv: Array<readonly string[]> = [];
    const transport = createMockTransport(async (argv) => {
      receivedArgv.push(argv);
      return {
        stdout: 'FS_BIN /home/pc/.xdt-server/wsl/file-service/0.2.13/file-service.mjs\nNODE_BIN /usr/bin/node\nNODE_READY 22.14.0\nRG_PATH /tmp/isolated/rg\n',
        stderr: '',
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
      };
    });

    const probe1 = await probeWslFileService(transport, {
      bundleVersion: '0.2.13',
      rgPathOverride: '/tmp/isolated/rg',
    });
    expect(probe1.rgPath).toBe('/tmp/isolated/rg');
    expect(receivedArgv[0]?.slice(4)).toEqual(['0.2.13', '/tmp/isolated/rg']);

    await probeWslFileService(transport, {
      bundleVersion: '0.2.13',
      rgPathOverride: '/tmp/../etc/evil',
    });
    expect(receivedArgv[1]?.slice(4)).toEqual(['0.2.13', '']);
  });

  it('throws clear error when probe times out', async () => {
    const transport = createMockTransport(async () => ({
      stdout: '',
      stderr: '',
      exitCode: null,
      signal: 'SIGKILL',
      timedOut: true,
      aborted: false,
    }));
    await expect(probeWslFileService(transport, { coldStart: true })).rejects.toThrow(
      /WSL_PROBE_TIMEOUT/,
    );
  });
});

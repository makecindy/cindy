import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePosixShell } from '../../../../scripts/lib/posix-shell.mjs';

import {
  installFileServiceBundle,
  parseFileServiceProbeOutput,
} from '../bootstrap/file-service-installer.js';
import type { ExecResult, RemoteHost } from '../RemoteHost.js';

describe('parseFileServiceProbeOutput', () => {
  it('parses a fully-installed remote', () => {
    const out = parseFileServiceProbeOutput(
      [
        'NODE_BIN /home/u/.xdt-server/v1/node/bin/node',
        'FS_BIN /home/u/.xdt-server/v1/file-service/file-service.mjs',
        'NODE_READY 22.13.0',
        'FS_READY {"bundleVersion":"0.1.0","schemaVersion":1}',
        'RG_PATH /usr/bin/rg',
      ].join('\n'),
    );
    expect(out.nodeReady).toBe(true);
    expect(out.installed).toBe(true);
    expect(out.schemaVersion).toBe(1);
    expect(out.bundleVersion).toBe('0.1.0');
    expect(out.binaryPath).toBe('/home/u/.xdt-server/v1/file-service/file-service.mjs');
    expect(out.rgPath).toBe('/usr/bin/rg');
  });

  it('parses node-ready but service missing', () => {
    const out = parseFileServiceProbeOutput(
      ['NODE_BIN /home/u/n', 'FS_BIN /home/u/f', 'NODE_READY 22.13.0', 'FS_MISSING'].join('\n'),
    );
    expect(out.nodeReady).toBe(true);
    expect(out.installed).toBe(false);
    expect(out.schemaVersion).toBeNull();
    expect(out.rgPath).toBeNull();
  });

  it('parses node missing', () => {
    const out = parseFileServiceProbeOutput(
      ['NODE_BIN /home/u/n', 'FS_BIN /home/u/f', 'NODE_MISSING', 'FS_MISSING'].join('\n'),
    );
    expect(out.nodeReady).toBe(false);
    expect(out.installed).toBe(false);
  });

  it('treats corrupt --version JSON as not installed', () => {
    const out = parseFileServiceProbeOutput(
      ['NODE_BIN /n', 'FS_BIN /f', 'NODE_READY 22.13.0', 'FS_READY garbage-not-json'].join('\n'),
    );
    expect(out.installed).toBe(false);
    expect(out.bundleVersion).toBeNull();
  });
});

describe('installFileServiceBundle atomic upload', () => {
  let bash: string;

  beforeAll(() => {
    const shell = resolvePosixShell('bash');
    if (!shell) throw new Error('Bash is required for file-service upload tests');
    bash = shell;
  });

  function runBash(command: string, cwd: string, input: Buffer): ExecResult {
    const result = spawnSync(bash, ['-c', `export HOME="$PWD"; ${command}`], {
      cwd,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      input,
    });
    return {
      exitCode: result.status ?? 1,
      stdout: result.stdout?.toString('utf8') ?? '',
      stderr: result.stderr?.toString('utf8') ?? '',
      signal: result.signal ?? null,
    };
  }

  const probeOutput = [
    'NODE_BIN $HOME/.xdt-server/v1/node/bin/node',
    'FS_BIN $HOME/.xdt-server/v1/file-service/file-service.mjs',
    'NODE_READY 22.13.0',
    'FS_READY {"bundleVersion":"0.1.0","schemaVersion":1}',
  ].join('\n');

  it('does not overwrite existing file-service bundle on truncated upload', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-fs-upload-trunc-'));
    try {
      const fsDir = path.join(root, '.xdt-server', 'v1', 'file-service');
      mkdirSync(fsDir, { recursive: true });
      const targetPath = path.join(fsDir, 'file-service.mjs');
      const existingBytes = Buffer.from('export const fsBundle = "existing-valid";\n');
      writeFileSync(targetPath, existingBytes);
      if (process.platform !== 'win32') chmodSync(targetPath, 0o640);

      const bundlePath = path.join(root, 'new-file-service.mjs');
      writeFileSync(bundlePath, Buffer.alloc(160, 0x63));

      const host = {
        exec: async (cmd, opts) => {
          if (opts?.label === 'file-service-probe') {
            return { exitCode: 0, stdout: probeOutput, stderr: '', signal: null };
          }
          const raw = Buffer.isBuffer(opts?.input) ? opts.input : Buffer.from(opts?.input ?? '');
          return runBash(cmd, root, raw.subarray(0, 8));
        },
      } as Pick<RemoteHost, 'exec'> as RemoteHost;

      const res = await installFileServiceBundle(host, { bundlePath });
      expect(res.ready).toBe(false);
      expect(res.error).toContain('size mismatch');
      expect(readFileSync(targetPath).equals(existingBytes)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(targetPath).mode & 0o777).toBe(0o640);
      }
      expect(readdirSync(fsDir)).toEqual(['file-service.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('replaces file-service bundle atomically with mode 644 and zero leftovers on full upload', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-fs-upload-ok-'));
    try {
      const fsDir = path.join(root, '.xdt-server', 'v1', 'file-service');
      mkdirSync(fsDir, { recursive: true });
      const targetPath = path.join(fsDir, 'file-service.mjs');
      writeFileSync(targetPath, Buffer.from('old-fs-bundle'));

      const newBytes = Buffer.from('export const fsBundle = "updated-complete";\n');
      const bundlePath = path.join(root, 'new-file-service.mjs');
      writeFileSync(bundlePath, newBytes);

      const host = {
        exec: async (cmd, opts) => {
          if (opts?.label === 'file-service-probe') {
            return { exitCode: 0, stdout: probeOutput, stderr: '', signal: null };
          }
          const raw = Buffer.isBuffer(opts?.input) ? opts.input : Buffer.from(opts?.input ?? '');
          return runBash(cmd, root, raw);
        },
      } as Pick<RemoteHost, 'exec'> as RemoteHost;

      const res = await installFileServiceBundle(host, { bundlePath });
      expect(res.ready).toBe(true);
      expect(readFileSync(targetPath).equals(newBytes)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(targetPath).mode & 0o777).toBe(0o644);
      }
      expect(readdirSync(fsDir)).toEqual(['file-service.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects zero-byte file-service bundle without touching existing remote binary', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-fs-upload-empty-'));
    try {
      const fsDir = path.join(root, '.xdt-server', 'v1', 'file-service');
      mkdirSync(fsDir, { recursive: true });
      const targetPath = path.join(fsDir, 'file-service.mjs');
      const existingBytes = Buffer.from('export const fsBundle = "existing-keep";\n');
      writeFileSync(targetPath, existingBytes);
      if (process.platform !== 'win32') chmodSync(targetPath, 0o640);

      const emptyBundlePath = path.join(root, 'empty-file-service.mjs');
      writeFileSync(emptyBundlePath, Buffer.alloc(0));

      let uploadCalls = 0;
      const host = {
        exec: async (_cmd, opts) => {
          if (opts?.label === 'file-service-probe') {
            return { exitCode: 0, stdout: probeOutput, stderr: '', signal: null };
          }
          uploadCalls += 1;
          return { exitCode: 0, stdout: '', stderr: '', signal: null };
        },
      } as Pick<RemoteHost, 'exec'> as RemoteHost;

      const res = await installFileServiceBundle(host, { bundlePath: emptyBundlePath });
      expect(res.ready).toBe(false);
      expect(res.error).toContain('empty');
      expect(uploadCalls).toBe(0);
      expect(readFileSync(targetPath).equals(existingBytes)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(targetPath).mode & 0o777).toBe(0o640);
      }
      expect(readdirSync(fsDir)).toEqual(['file-service.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

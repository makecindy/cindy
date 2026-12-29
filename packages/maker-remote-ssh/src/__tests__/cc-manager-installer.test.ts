import { beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePosixShell } from '../../../../scripts/lib/posix-shell.mjs';

import {
  buildUploadScript,
  installCcManagerBundle,
  parseProbeOutput,
} from '../bootstrap/cc-manager-installer.js';
import type { ExecResult, RemoteHost } from '../RemoteHost.js';

describe('cc-manager installer parser', () => {
  it('parses a fully-installed state (node + mgr + proxy)', () => {
    const stdout = [
      'INSTALL_DIR /home/builder/.xdt-server/v1',
      'NODE_BIN /home/builder/.xdt-server/v1/node/bin/node',
      'MGR_BIN /home/builder/.xdt-server/v1/cc-manager/cc-mgr.mjs',
      'PROXY_BIN /home/builder/.xdt-server/v1/cc-manager/proxy.mjs',
      'NODE_READY 22.13.0',
      'MGR_READY {"managerVersion":"0.0.0","protocolVersion":1}',
      'PROXY_READY {"version":"0.0.0"}',
    ].join('\n');
    const r = parseProbeOutput(stdout);
    expect(r.nodeReady).toBe(true);
    expect(r.ccManagerInstalled).toBe(true);
    expect(r.ccManagerProtocolVersion).toBe(1);
    expect(r.ccManagerVersion).toBe('0.0.0');
    expect(r.proxyInstalled).toBe(true);
    expect(r.installDir).toBe('/home/builder/.xdt-server/v1');
    expect(r.nodeBinaryPath).toBe('/home/builder/.xdt-server/v1/node/bin/node');
    expect(r.ccManagerBinaryPath).toBe('/home/builder/.xdt-server/v1/cc-manager/cc-mgr.mjs');
    expect(r.proxyBinaryPath).toBe('/home/builder/.xdt-server/v1/cc-manager/proxy.mjs');
  });

  it('parses node-missing state', () => {
    const stdout = [
      'INSTALL_DIR /home/x/.xdt-server/v1',
      'NODE_BIN /home/x/.xdt-server/v1/node/bin/node',
      'MGR_BIN /home/x/.xdt-server/v1/cc-manager/cc-mgr.mjs',
      'PROXY_BIN /home/x/.xdt-server/v1/cc-manager/proxy.mjs',
      'NODE_MISSING',
      'MGR_MISSING',
      'PROXY_MISSING',
    ].join('\n');
    const r = parseProbeOutput(stdout);
    expect(r.nodeReady).toBe(false);
    expect(r.ccManagerInstalled).toBe(false);
    expect(r.proxyInstalled).toBe(false);
  });

  it('parses node-ready + mgr-missing (typical pre-install state)', () => {
    const stdout = [
      'INSTALL_DIR /home/x/.xdt-server/v1',
      'NODE_BIN /home/x/.xdt-server/v1/node/bin/node',
      'MGR_BIN /home/x/.xdt-server/v1/cc-manager/cc-mgr.mjs',
      'PROXY_BIN /home/x/.xdt-server/v1/cc-manager/proxy.mjs',
      'NODE_READY 22.13.0',
      'MGR_MISSING',
      'PROXY_MISSING',
    ].join('\n');
    const r = parseProbeOutput(stdout);
    expect(r.nodeReady).toBe(true);
    expect(r.ccManagerInstalled).toBe(false);
    expect(r.proxyInstalled).toBe(false);
    expect(r.ccManagerBinaryPath).toBe('/home/x/.xdt-server/v1/cc-manager/cc-mgr.mjs');
  });

  it('handles malformed mgr version JSON gracefully', () => {
    const stdout = [
      'INSTALL_DIR /home/x/.xdt-server/v1',
      'NODE_BIN /home/x/.xdt-server/v1/node/bin/node',
      'MGR_BIN /home/x/.xdt-server/v1/cc-manager/cc-mgr.mjs',
      'PROXY_BIN /home/x/.xdt-server/v1/cc-manager/proxy.mjs',
      'NODE_READY 22.13.0',
      'MGR_READY this is not json',
      'PROXY_MISSING',
    ].join('\n');
    const r = parseProbeOutput(stdout);
    expect(r.nodeReady).toBe(true);
    expect(r.ccManagerInstalled).toBe(false);
    expect(r.ccManagerVersion).toBeNull();
    expect(r.ccManagerProtocolVersion).toBeNull();
  });

  it('handles missing INSTALL_DIR (falls back to default)', () => {
    const stdout = ['NODE_MISSING', 'MGR_MISSING', 'PROXY_MISSING'].join('\n');
    const r = parseProbeOutput(stdout);
    expect(r.installDir).toBe('$HOME/.xdt-server/v1');
    expect(r.ccManagerBinaryPath).toContain('cc-manager/cc-mgr.mjs');
  });

  it('tolerates CRLF line endings', () => {
    const stdout = [
      'INSTALL_DIR /home/x/.xdt-server/v1',
      'NODE_BIN /home/x/.xdt-server/v1/node/bin/node',
      'MGR_BIN /home/x/.xdt-server/v1/cc-manager/cc-mgr.mjs',
      'PROXY_BIN /home/x/.xdt-server/v1/cc-manager/proxy.mjs',
      'NODE_READY 22.13.0',
      'MGR_READY {"managerVersion":"0.0.0","protocolVersion":1}',
      'PROXY_MISSING',
    ].join('\r\n');
    const r = parseProbeOutput(stdout);
    expect(r.nodeReady).toBe(true);
    expect(r.ccManagerInstalled).toBe(true);
  });

  it('expands $HOME paths when building upload script', () => {
    const script = buildUploadScript('$HOME/.xdt-server/v1/cc-manager/cc-mgr.mjs', 128);
    expect(script).toContain('REMOTE_PATH="$HOME/${REMOTE_PATH#\\$HOME/}"');
    expect(script).toContain('cat > "$TMP_PATH"');
    expect(script).toContain('EXPECTED=128');
    expect(script).toContain('mv -f "$TMP_PATH" "$REMOTE_PATH"');
    expect(script).not.toContain('cat > "$REMOTE_PATH"');
    expect(script).not.toContain("cat > '$HOME/");
    expect(() => buildUploadScript('$HOME/x.mjs', 0)).toThrow(RangeError);
    expect(() => buildUploadScript('$HOME/x.mjs', -1)).toThrow(RangeError);
  });
});

describe('cc-manager atomic upload script execution', () => {
  let bash: string;

  beforeAll(() => {
    const shell = resolvePosixShell('bash');
    if (!shell) throw new Error('Bash is required for upload script tests');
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

  function runBashAsync(command: string, cwd: string, input: Buffer): Promise<ExecResult> {
    return new Promise((resolve, reject) => {
      const child = spawn(bash, ['-c', `export HOME="$PWD"; ${command}`], {
        cwd,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
      child.on('error', reject);
      child.on('close', (code, signal) => {
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(out).toString('utf8'),
          stderr: Buffer.concat(err).toString('utf8'),
          signal: signal ?? null,
        });
      });
      child.stdin.end(input);
    });
  }

  const probeOutput = [
    'INSTALL_DIR $HOME/.xdt-server/v1',
    'NODE_BIN $HOME/.xdt-server/v1/node/bin/node',
    'MGR_BIN $HOME/.xdt-server/v1/cc-manager/cc-mgr.mjs',
    'PROXY_BIN $HOME/.xdt-server/v1/cc-manager/proxy.mjs',
    'NODE_READY 22.13.0',
    'MGR_READY {"managerVersion":"0.1.0","protocolVersion":1}',
    'PROXY_MISSING',
  ].join('\n');

  it('preserves existing binary and cleans up temp file when stdin is truncated', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-cc-upload-trunc-'));
    try {
      const mgrDir = path.join(root, '.xdt-server', 'v1', 'cc-manager');
      mkdirSync(mgrDir, { recursive: true });
      const targetPath = path.join(mgrDir, 'cc-mgr.mjs');
      const existingBytes = Buffer.from('export const version = "old-runnable-bundle";\n');
      writeFileSync(targetPath, existingBytes);
      if (process.platform !== 'win32') chmodSync(targetPath, 0o640);

      const bundlePath = path.join(root, 'new-cc-mgr.mjs');
      writeFileSync(bundlePath, Buffer.alloc(128, 0x61));

      const host: Pick<RemoteHost, 'exec'> = {
        exec: async (cmd, opts) => {
          if (opts?.label === 'cc-manager-probe') {
            return { exitCode: 0, stdout: probeOutput, stderr: '', signal: null };
          }
          const raw = Buffer.isBuffer(opts?.input) ? opts.input : Buffer.from(opts?.input ?? '');
          return runBash(cmd, root, raw.subarray(0, 8));
        },
      };

      const res = await installCcManagerBundle(host, { ccManagerBundlePath: bundlePath });
      expect(res.ready).toBe(false);
      expect(res.error).toContain('size mismatch');
      expect(readFileSync(targetPath).equals(existingBytes)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(targetPath).mode & 0o777).toBe(0o640);
      }
      expect(readdirSync(mgrDir)).toEqual(['cc-mgr.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cleans up temp file on write error without touching existing binary', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-cc-upload-enospc-'));
    try {
      const mgrDir = path.join(root, '.xdt-server', 'v1', 'cc-manager');
      mkdirSync(mgrDir, { recursive: true });
      const targetPath = path.join(mgrDir, 'cc-mgr.mjs');
      const existingBytes = Buffer.from('export const version = "intact-before-enospc";\n');
      writeFileSync(targetPath, existingBytes);
      if (process.platform !== 'win32') chmodSync(targetPath, 0o640);

      const payload = Buffer.alloc(256, 0x62);
      const script = buildUploadScript('$HOME/.xdt-server/v1/cc-manager/cc-mgr.mjs', payload.length);
      const wrapped = [
        'cat() { head -c 4; echo "cat: write error: No space left on device" >&2; return 1; }',
        script,
      ].join('\n');
      const res = runBash(wrapped, root, payload);

      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('No space left on device');
      expect(readFileSync(targetPath).equals(existingBytes)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(targetPath).mode & 0o777).toBe(0o640);
      }
      expect(readdirSync(mgrDir)).toEqual(['cc-mgr.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('handles concurrent uploads with unique temp files and zero leftovers', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-cc-upload-concurrent-'));
    try {
      const mgrDir = path.join(root, '.xdt-server', 'v1', 'cc-manager');
      const targetPath = path.join(mgrDir, 'cc-mgr.mjs');
      const payloadA = Buffer.alloc(4096, 0x41);
      const payloadB = Buffer.alloc(4096, 0x42);
      const scriptA = buildUploadScript('$HOME/.xdt-server/v1/cc-manager/cc-mgr.mjs', payloadA.length);
      const scriptB = buildUploadScript('$HOME/.xdt-server/v1/cc-manager/cc-mgr.mjs', payloadB.length);

      const [resA, resB] = await Promise.all([
        runBashAsync(scriptA, root, payloadA),
        runBashAsync(scriptB, root, payloadB.subarray(0, 8)),
      ]);

      expect(resA.exitCode).toBe(0);
      expect(resB.exitCode).not.toBe(0);
      expect(resB.stderr).toContain('size mismatch');
      expect(readFileSync(targetPath).equals(payloadA)).toBe(true);
      expect(readdirSync(mgrDir)).toEqual(['cc-mgr.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('atomically replaces binary with mode 644 and zero leftovers on complete upload', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-cc-upload-ok-'));
    try {
      const mgrDir = path.join(root, '.xdt-server', 'v1', 'cc-manager');
      mkdirSync(mgrDir, { recursive: true });
      const targetPath = path.join(mgrDir, 'cc-mgr.mjs');
      writeFileSync(targetPath, Buffer.from('old-bundle'));

      const newBytes = Buffer.from('export const version = "new-complete-bundle-v2";\n');
      const bundlePath = path.join(root, 'cc-mgr-v2.mjs');
      writeFileSync(bundlePath, newBytes);

      const host: Pick<RemoteHost, 'exec'> = {
        exec: async (cmd, opts) => {
          if (opts?.label === 'cc-manager-probe') {
            return { exitCode: 0, stdout: probeOutput, stderr: '', signal: null };
          }
          const raw = Buffer.isBuffer(opts?.input) ? opts.input : Buffer.from(opts?.input ?? '');
          return runBash(cmd, root, raw);
        },
      };

      const res = await installCcManagerBundle(host, { ccManagerBundlePath: bundlePath });
      expect(res.ready).toBe(true);
      expect(readFileSync(targetPath).equals(newBytes)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(targetPath).mode & 0o777).toBe(0o644);
      }
      expect(readdirSync(mgrDir)).toEqual(['cc-mgr.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects directory and symlink-to-directory targets without moving temp files inside', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-cc-upload-dir-'));
    try {
      const mgrDir = path.join(root, '.xdt-server', 'v1', 'cc-manager');
      const proxyDir = path.join(mgrDir, 'proxy.mjs');
      mkdirSync(proxyDir, { recursive: true });
      writeFileSync(path.join(proxyDir, 'keep.txt'), 'untouched');

      const mgrBundlePath = path.join(root, 'cc-mgr.mjs');
      const proxyBundlePath = path.join(root, 'proxy-src.mjs');
      writeFileSync(mgrBundlePath, Buffer.from('export const mgr = 1;\n'));
      writeFileSync(proxyBundlePath, Buffer.from('export const proxy = 1;\n'));

      const host: Pick<RemoteHost, 'exec'> = {
        exec: async (cmd, opts) => {
          if (opts?.label === 'cc-manager-probe') {
            return { exitCode: 0, stdout: probeOutput, stderr: '', signal: null };
          }
          const raw = Buffer.isBuffer(opts?.input) ? opts.input : Buffer.from(opts?.input ?? '');
          return runBash(cmd, root, raw);
        },
      };

      const resDir = await installCcManagerBundle(host, {
        ccManagerBundlePath: mgrBundlePath,
        proxyBundlePath,
      });
      expect(resDir.ready).toBe(false);
      expect(resDir.error).toContain('directory');
      expect(lstatSync(proxyDir).isDirectory()).toBe(true);
      expect(readdirSync(proxyDir)).toEqual(['keep.txt']);
      expect(readdirSync(mgrDir).sort()).toEqual(['cc-mgr.mjs', 'proxy.mjs']);

      rmSync(proxyDir, { recursive: true, force: true });
      const realTargetDir = path.join(root, 'real-dir');
      mkdirSync(realTargetDir, { recursive: true });
      writeFileSync(path.join(realTargetDir, 'keep-link.txt'), 'untouched');
      symlinkSync(realTargetDir, proxyDir, process.platform === 'win32' ? 'junction' : 'dir');

      const resLink = await installCcManagerBundle(host, {
        ccManagerBundlePath: mgrBundlePath,
        proxyBundlePath,
      });
      expect(resLink.ready).toBe(false);
      expect(resLink.error).toContain('directory');
      expect(lstatSync(proxyDir).isSymbolicLink()).toBe(true);
      expect(readdirSync(realTargetDir)).toEqual(['keep-link.txt']);
      expect(readdirSync(mgrDir).sort()).toEqual(['cc-mgr.mjs', 'proxy.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects zero-byte source bundles without overwriting existing remote scripts', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-cc-upload-empty-'));
    try {
      const mgrDir = path.join(root, '.xdt-server', 'v1', 'cc-manager');
      mkdirSync(mgrDir, { recursive: true });
      const mgrTarget = path.join(mgrDir, 'cc-mgr.mjs');
      const proxyTarget = path.join(mgrDir, 'proxy.mjs');
      const existingMgr = Buffer.from('export const mgr = "existing";\n');
      const existingProxy = Buffer.from('export const proxy = "existing";\n');
      writeFileSync(mgrTarget, existingMgr);
      writeFileSync(proxyTarget, existingProxy);
      if (process.platform !== 'win32') {
        chmodSync(mgrTarget, 0o640);
        chmodSync(proxyTarget, 0o640);
      }

      const emptyBundle = path.join(root, 'empty.mjs');
      const validMgrBundle = path.join(root, 'valid-mgr.mjs');
      writeFileSync(emptyBundle, Buffer.alloc(0));
      writeFileSync(validMgrBundle, Buffer.from('export const mgr = "new";\n'));

      let uploadCalls = 0;
      const host: Pick<RemoteHost, 'exec'> = {
        exec: async (cmd, opts) => {
          if (opts?.label === 'cc-manager-probe') {
            return { exitCode: 0, stdout: probeOutput, stderr: '', signal: null };
          }
          uploadCalls += 1;
          const raw = Buffer.isBuffer(opts?.input) ? opts.input : Buffer.from(opts?.input ?? '');
          return runBash(cmd, root, raw);
        },
      };

      const resEmptyMgr = await installCcManagerBundle(host, { ccManagerBundlePath: emptyBundle });
      expect(resEmptyMgr.ready).toBe(false);
      expect(uploadCalls).toBe(0);
      expect(readFileSync(mgrTarget).equals(existingMgr)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(mgrTarget).mode & 0o777).toBe(0o640);
      }

      const resEmptyProxy = await installCcManagerBundle(host, {
        ccManagerBundlePath: validMgrBundle,
        proxyBundlePath: emptyBundle,
      });
      expect(resEmptyProxy.ready).toBe(false);
      expect(uploadCalls).toBe(1);
      expect(readFileSync(proxyTarget).equals(existingProxy)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(proxyTarget).mode & 0o777).toBe(0o640);
      }
      expect(readdirSync(mgrDir).sort()).toEqual(['cc-mgr.mjs', 'proxy.mjs']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

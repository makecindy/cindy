import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { isNetworkishErrorMessage } from '../../shared/network-error.js';
import { parseOverloadError } from '../../shared/overload-error.js';
import {
  collectExtensionTempDiagnostics,
  describeExtensionLoadFailure,
  formatExtensionTempDiagnostics,
  isExtensionLoadWriteFailure,
  jitiCacheDir,
  probeTempDirWrite,
} from '../extension-load-diagnostics.js';

const created: string[] = [];

afterEach(() => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('pi extension load diagnostics', () => {
  it('recognizes the numeric quota error only during extension loading', () => {
    const failure = 'Failed to load extension: Unknown system error -122, write';
    expect(describeExtensionLoadFailure(failure)).toContain('Local system temp directory diagnostics');
    expect(isExtensionLoadWriteFailure(failure.replace('-122', '-1220'))).toBe(false);
    expect(isExtensionLoadWriteFailure('Unknown system error -122, write')).toBe(false);
  });

  it('只把写盘类扩展加载失败判为需要诊断', () => {
    expect(isExtensionLoadWriteFailure('Error: Failed to load extension "x": EDQUOT: unknown error, write')).toBe(true);
    expect(isExtensionLoadWriteFailure('Error: Failed to load extension "x": ENOSPC: no space left on device')).toBe(true);
    expect(isExtensionLoadWriteFailure('Error: Failed to load extension "x": Cannot find module \'y\'')).toBe(false);
    expect(isExtensionLoadWriteFailure('Cannot find module placeholder')).toBe(false);
  });

  it('现场信息带临时目录、jiti 缓存目录与写入探针结果', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'cindy-diag-'));
    created.push(tempDir);
    const diagnostics = collectExtensionTempDiagnostics(tempDir);
    expect(diagnostics.tempDir).toBe(tempDir);
    expect(diagnostics.jitiCacheDir).toBe(jitiCacheDir());
    expect(diagnostics.probe.ok).toBe(true);
    const text = formatExtensionTempDiagnostics(diagnostics);
    expect(text).not.toContain(tempDir);
    expect(text).toContain('the failing location is unknown');
    expect(text).toContain('write probe: ok');
  });

  it('写入探针失败时报告错误码', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'cindy-diag-'));
    created.push(tempDir);
    rmSync(tempDir, { recursive: true, force: true });
    const probe = probeTempDirWrite(tempDir);
    expect(probe.ok).toBe(false);
    expect(probe.code).toBeTruthy();
  });

  it('保留已有的同名探针文件', () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'cindy-diag-'));
    created.push(tempDir);
    const existing = path.join(tempDir, `.cindy-write-probe-${process.pid}`);
    writeFileSync(existing, 'keep');
    expect(probeTempDirWrite(tempDir)).toEqual({ ok: false, code: 'EEXIST' });
    expect(readFileSync(existing, 'utf8')).toBe('keep');
  });

  it('命中写盘失败时补一段诊断，其他错误保持原样', () => {
    const stderr = 'Error: Failed to load extension "cindy-bridge.ts": Failed to load extension: EDQUOT: unknown error, write';
    const described = describeExtensionLoadFailure(stderr);
    expect(described).toContain('the failing location is unknown');
    expect(described).toContain('JITI_FS_CACHE=0');
    expect(describeExtensionLoadFailure('Cannot find module placeholder')).toBeNull();
  });

  it.each([502, 503, 504, 529])('does not read %i in a volume size as an HTTP status', (size) => {
    for (const unit of [1, 1024 ** 2, 1024 ** 3]) {
      const diagnostics = formatExtensionTempDiagnostics({
        tempDir: 'temp', jitiCacheDir: 'jiti', probe: { ok: true },
        freeBytes: Math.floor((size + 0.6) * unit),
      });
      const message = `Failed to load extension: EDQUOT, write\n${diagnostics}`;
      expect(diagnostics).toContain(`free space on that volume: ${size}`);
      expect(isNetworkishErrorMessage(message)).toBe(false);
      expect(parseOverloadError(message)).toBeNull();
      expect(isNetworkishErrorMessage(`${message}\nHTTP 503`)).toBe(true);
      expect(parseOverloadError(`${message}\nHTTP 529`)).toEqual({ kind: 'overloaded' });
    }
  });
});

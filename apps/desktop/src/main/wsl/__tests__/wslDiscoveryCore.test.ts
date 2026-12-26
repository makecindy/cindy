import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  decodeWslOutput,
  parseWslListVerboseOutput,
  WslDiscoveryError,
  WslDiscoveryService,
} from '../wslDiscoveryCore.js';

function encodeUtf16Le(text: string, withBom: boolean): Buffer {
  const body = Buffer.from(text, 'utf16le');
  return withBom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

describe('wslDiscoveryCore', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('decodes UTF-16LE with BOM, UTF-16LE without BOM, and UTF-8 outputs', () => {
    const sample = '  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n  Legacy    Stopped         1\r\n';
    expect(decodeWslOutput(encodeUtf16Le(sample, true))).toBe(sample);
    expect(decodeWslOutput(encodeUtf16Le(sample, false))).toBe(sample);
    expect(decodeWslOutput(Buffer.from(sample, 'utf8'))).toBe(sample);
    expect(decodeWslOutput(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sample, 'utf8')]))).toBe(sample);
  });

  it('parses localized and English wsl --list --verbose outputs', () => {
    const raw = encodeUtf16Le(
      [
        '  名称              状态           版本',
        '* Ubuntu-22.04     Running        2',
        '  Debian           Stopped        1',
        '  docker-desktop   Stopped        2',
      ].join('\r\n'),
      true,
    );
    expect(parseWslListVerboseOutput(raw)).toEqual([
      { name: 'Ubuntu-22.04', state: 'Running', version: 2, isDefault: true },
      { name: 'Debian', state: 'Stopped', version: 1, isDefault: false },
      { name: 'docker-desktop', state: 'Stopped', version: 2, isDefault: false },
    ]);
  });

  it('distinguishes WSL2 ready, WSL1 unsupported, missing distro, and invalid distro', async () => {
    const execFileFn = vi.fn(async (_file, _args, options) => {
      expect(options.env.WSL_UTF8).toBe('1');
      expect(options.windowsHide).toBe(true);
      return {
        stdout: Buffer.from('  NAME STATE VERSION\n* Ubuntu Running 2\n  OldWsl Stopped 1\n', 'utf8'),
        stderr: Buffer.alloc(0),
      };
    });
    const service = new WslDiscoveryService({ execFileFn, platform: 'win32' });

    const ubuntu = await service.checkDistro('ubuntu');
    expect(ubuntu).toEqual({
      ok: true,
      distro: { name: 'Ubuntu', state: 'Running', version: 2, isDefault: true },
    });

    const wsl1 = await service.checkDistro('OldWsl');
    expect(wsl1.ok).toBe(false);
    if (!wsl1.ok) expect(wsl1.code).toBe('WSL1_UNSUPPORTED');
    await expect(service.assertWsl2Distro('OldWsl')).rejects.toMatchObject({
      name: 'WslDiscoveryError',
      code: 'WSL1_UNSUPPORTED',
    });

    const missing = await service.checkDistro('Arch');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('WSL_DISTRO_NOT_FOUND');

    const invalid = await service.checkDistro('-exec');
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.code).toBe('WSL_INVALID_DISTRO');
    expect(execFileFn).toHaveBeenCalledTimes(1);
  });

  it('caches distro list for TTL and invalidates on command error or explicit reset', async () => {
    vi.useFakeTimers();
    let now = 1_000;
    let callCount = 0;
    const execFileFn = vi.fn(async () => {
      callCount += 1;
      if (callCount === 2) throw new Error('wsl.exe failed');
      return {
        stdout: Buffer.from('* Ubuntu Running 2\n', 'utf8'),
        stderr: Buffer.alloc(0),
      };
    });
    const service = new WslDiscoveryService({
      execFileFn,
      platform: 'win32',
      now: () => now,
      cacheTtlMs: 30_000,
    });

    await service.checkDistro('Ubuntu');
    now += 15_000;
    await service.checkDistro('Ubuntu');
    expect(execFileFn).toHaveBeenCalledTimes(1);

    now += 20_000;
    const failed = await service.checkDistro('Ubuntu');
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe('WSL_COMMAND_FAILED');
    expect(execFileFn).toHaveBeenCalledTimes(2);

    const recovered = await service.checkDistro('Ubuntu');
    expect(recovered.ok).toBe(true);
    expect(execFileFn).toHaveBeenCalledTimes(3);

    service.invalidateCache();
    await service.checkDistro('Ubuntu');
    expect(execFileFn).toHaveBeenCalledTimes(4);
  });

  it('returns WSL_UNSUPPORTED_PLATFORM on non-Windows hosts without spawning wsl.exe', async () => {
    const execFileFn = vi.fn();
    const service = new WslDiscoveryService({ execFileFn, platform: 'linux' });
    const readiness = await service.checkDistro('Ubuntu');
    expect(readiness.ok).toBe(false);
    if (!readiness.ok) expect(readiness.code).toBe('WSL_UNSUPPORTED_PLATFORM');
    await expect(service.assertWsl2Distro('Ubuntu')).rejects.toBeInstanceOf(WslDiscoveryError);
    expect(execFileFn).not.toHaveBeenCalled();
  });
});

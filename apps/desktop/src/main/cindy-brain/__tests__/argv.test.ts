import { describe, expect, it } from 'vitest';

import { findCindyFileInArgv } from '../argv';

describe('findCindyFileInArgv · 双击 .cindy 的启动参数识别', () => {
  it('冷启动形态:exe 后跟文件路径', () => {
    expect(findCindyFileInArgv(['app.exe', 'C:\\Users\\a\\Desktop\\hello.cindy'])).toBe(
      'C:\\Users\\a\\Desktop\\hello.cindy',
    );
  });

  it('packaged 常见形态:中间夹着 --flag,取末尾文件参数;大小写后缀都认', () => {
    expect(
      findCindyFileInArgv(['app.exe', '--allow-file-access', 'D:\\carts\\Tool.CINDY']),
    ).toBe('D:\\carts\\Tool.CINDY');
  });

  it('argv[0](exe 自身)不参与匹配 —— 防止 exe 恰好叫 *.cindy 的荒诞误判', () => {
    expect(findCindyFileInArgv(['evil.cindy'])).toBeNull();
  });

  it('无 .cindy 参数 / 只有 flags / 其它文件 → null', () => {
    expect(findCindyFileInArgv(['app.exe'])).toBeNull();
    expect(findCindyFileInArgv(['app.exe', '--open-folder', 'C:\\proj'])).toBeNull();
    expect(findCindyFileInArgv(['app.exe', 'C:\\a\\b.xdtshare'])).toBeNull();
  });

  it('多个候选取最后一个(OS 追加语义,最后者为本次双击目标)', () => {
    expect(findCindyFileInArgv(['app.exe', 'a.cindy', 'b.cindy'])).toBe('b.cindy');
  });

  // Production entry: findCindyFileInArgv called by bootstrap-electron cold-start and second-instance handlers.
  // Basis: Linux .desktop Exec=... %U passes local file:// URIs (often percent-encoded) on double-click.
  // Gap: existing tests only passed raw filesystem paths; file:///home/.../foo.cindy failed fs.stat in handleIncomingCindyFile.
  // Minimal failing input: ['cindy', 'file:///home/user/my%20plugin.cindy'].
  // Tier: unit.
  // POSIX file:// URIs only come from Linux .desktop launches; on Windows they
  // have no drive letter and fileURLToPath rejects them by design.
  it.runIf(process.platform !== 'win32').each([
    {
      label: 'local file:/// URI with percent-encoded spaces',
      argv: ['cindy', 'file:///home/user/my%20plugin.cindy'],
      expected: '/home/user/my plugin.cindy',
    },
    {
      label: 'file://localhost URI',
      argv: ['cindy', 'file://localhost/tmp/Demo.CINDY'],
      expected: '/tmp/Demo.CINDY',
    },
  ])('handles Linux desktop URI input: $label', ({ argv, expected }) => {
    expect(findCindyFileInArgv(argv)).toBe(expected);
  });

  it.each([
    {
      label: 'remote host file:// URI is rejected',
      argv: ['cindy', 'file://evil.example/share/bad.cindy'],
      expected: null,
    },
    {
      label: 'malformed percent-encoding in file:// URI is rejected',
      argv: ['cindy', 'file:///tmp/%ZZbad.cindy'],
      expected: null,
    },
  ])('rejects unusable desktop URI input: $label', ({ argv, expected }) => {
    expect(findCindyFileInArgv(argv)).toBe(expected);
  });
});

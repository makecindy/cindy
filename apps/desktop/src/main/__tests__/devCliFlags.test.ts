import { describe, expect, it, vi } from 'vitest';

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import {
  isIsolatedIdentityOnProductionProfile,
  resolveDevCliFlags,
  resolveDevProfileKind,
  resolveSingleInstanceLockUserDataDir,
  shouldEnforcePassiveMigrationCompatibility,
  shouldRequestSingleInstanceLock,
} from '../devCliFlags';


const canSymlink = (() => {
  const probeDir = mkdtempSync(join(tmpdir(), 'cindy-symlink-probe-'));
  try {
    symlinkSync(join(probeDir, 'target'), join(probeDir, 'link'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
})();

const base = {
  argv: ['electron', '.'] as readonly string[],
  isPackaged: false,
  envUserDataDir: undefined as string | undefined,
  defaultUserDataDir: '/AppData/Cindy',
  appDataDir: '/AppData',
  envIsolated: undefined as string | undefined,
  envIsolationName: undefined as string | undefined,
  envUserDataDirEpoch: undefined as string | undefined,
  envDeviceIdOverride: undefined as string | undefined,
  envSchedulerPassive: undefined as string | undefined,
  envEndpointsCdn: undefined as string | undefined,
};

describe('resolveDevCliFlags', () => {
  it('无参数无 env = 原行为(不覆写、不被动、不派生设备标识)', () => {
    expect(resolveDevCliFlags(base)).toEqual({
      schedulerPassive: false,
      isolated: false,
      profileKind: 'production-shared',
      isolatedOnProductionProfile: false,
      userDataDirOverride: null,
      isolatedDirIsEpochDerived: false,
      needsIsolatedDeviceId: false,
      isolationName: null,
      invalidIsolationName: null,
      endpointsCdn: false,
    });
  });

  it('原生自定义 userData 默认目录不是正式 profile', () => {
    const flags = resolveDevCliFlags({
      ...base,
      defaultUserDataDir: '/tmp/custom-profile',
    });
    expect(flags.profileKind).toBe('custom');
    expect(flags.isolatedOnProductionProfile).toBe(false);
    expect(flags.userDataDirOverride).toBeNull();
  });

  it('原生 --user-data-dir 自定义默认 + XDT_USER_DATA_DIR 指向正式目录,仍判正式 profile',
    () => {
      const flags = resolveDevCliFlags({
        ...base,
        defaultUserDataDir: '/tmp/custom-profile',
        appDataDir: '/AppData',
        argv: [...base.argv, '--isolated'],
        envUserDataDir: '/AppData/Cindy',
      });
      expect(flags.profileKind).toBe('production-shared');
      expect(flags.isolatedOnProductionProfile).toBe(true);
      expect(flags.needsIsolatedDeviceId).toBe(true);
    },
  );

  it('--passive 只开被动,不动 userData / 设备标识', () => {
    const flags = resolveDevCliFlags({ ...base, argv: [...base.argv, '--passive'] });
    expect(flags.schedulerPassive).toBe(true);
    expect(flags.isolated).toBe(false);
    expect(flags.userDataDirOverride).toBeNull();
    expect(flags.needsIsolatedDeviceId).toBe(false);
  });

  it('XDT_SCHEDULER_PASSIVE=1 与 --passive 等价，其他字符串不误开启', () => {
    expect(resolveDevCliFlags({ ...base, envSchedulerPassive: '1' }).schedulerPassive).toBe(true);
    for (const value of ['0', 'false', 'true']) {
      expect(resolveDevCliFlags({ ...base, envSchedulerPassive: value }).schedulerPassive).toBe(
        false,
      );
    }
  });

  it('CindyDev 纪元判定:派生路径与 env 传入同一路径命中,自定义目录不命中', () => {
    const derived = resolveDevCliFlags({ ...base, argv: [...base.argv, '--isolated'] });
    expect(derived.isolatedDirIsEpochDerived).toBe(true);
    const viaEnvSame = resolveDevCliFlags({
      ...base,
      envIsolated: '1',
      envUserDataDir: '/AppData/Cindy-dev2',
      envUserDataDirEpoch: '1',
    });
    expect(viaEnvSame.isolatedDirIsEpochDerived).toBe(true);
    const viaEnvUntrusted = resolveDevCliFlags({
      ...base,
      envIsolated: '1',
      envUserDataDir: '/AppData/Cindy-dev2',
    });
    expect(viaEnvUntrusted.isolatedDirIsEpochDerived).toBe(false);
    const custom = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated'],
      envUserDataDir: '/tmp/my-own-dir',
    });
    expect(custom.isolated).toBe(true);
    expect(custom.isolatedDirIsEpochDerived).toBe(false);
    const notIsolated = resolveDevCliFlags({ ...base, envUserDataDir: '/AppData/Cindy-dev2' });
    expect(notIsolated.isolatedDirIsEpochDerived).toBe(false);
  });

  it('纪元判定按规范化路径:尾斜杠 / "." 段的等价写法同样命中(#912 review P2 第十九轮)', () => {
    for (const dir of [
      '/AppData/Cindy-dev2/',
      '/AppData/./Cindy-dev2',
      '/AppData/other/../Cindy-dev2',
    ]) {
      const flags = resolveDevCliFlags({
        ...base,
        envIsolated: '1',
        envUserDataDir: dir,
        envUserDataDirEpoch: '1',
      });
      expect(flags.isolatedDirIsEpochDerived, dir).toBe(true);
      expect(flags.userDataDirOverride, dir).toBe(dir);
    }
    const sibling = resolveDevCliFlags({
      ...base,
      envIsolated: '1',
      envUserDataDir: '/AppData/Cindy-dev2-extra',
      envUserDataDirEpoch: '1',
    });
    expect(sibling.isolatedDirIsEpochDerived).toBe(false);
  });

  it('大小写判定交给文件系统真值:不敏感卷收敛同一目录,敏感卷保持不同(#912 review 第二十/二十一轮)', () => {
    const insensitiveVolume = (p: string) => p.toLowerCase();
    const hit = resolveDevCliFlags({
      ...base,
      envIsolated: '1',
      envUserDataDir: '/AppData/CINDY-DEV2',
      envUserDataDirEpoch: '1',
      canonicalizePath: insensitiveVolume,
    });
    expect(hit.isolatedDirIsEpochDerived).toBe(true);
    const sensitiveVolume = (p: string) => p;
    const miss = resolveDevCliFlags({
      ...base,
      envIsolated: '1',
      envUserDataDir: '/AppData/CINDY-DEV2',
      envUserDataDirEpoch: '1',
      canonicalizePath: sensitiveVolume,
    });
    expect(miss.isolatedDirIsEpochDerived).toBe(false);
    const unavailablePath = vi.spyOn(realpathSync, 'native').mockImplementation(() => {
      throw Object.assign(new Error('fixture: path unavailable'), { code: 'ENOENT' });
    });
    try {
      const unprobeable = resolveDevCliFlags({
        ...base,
        envIsolated: '1',
        envUserDataDir: '/AppData/CINDY-DEV2',
        envUserDataDirEpoch: '1',
      });
      expect(unavailablePath).toHaveBeenCalled();
      expect(unprobeable.isolatedDirIsEpochDerived).toBe(false);
    } finally {
      unavailablePath.mockRestore();
    }
  });

  it('缺省实现:首启(目录不存在)按最近存在祖先的卷语义探测(#912 review P2 第二十二轮)', () => {
    const ancestor = mkdtempSync(join(tmpdir(), 'epoch-vol-Probe-'));
    try {
      const flippedAncestor = join(
        dirname(ancestor),
        basename(ancestor).replace(/[a-zA-Z]/g, (ch) =>
          ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase(),
        ),
      );
      let volumeInsensitive = false;
      try {
        volumeInsensitive =
          realpathSync.native(flippedAncestor) === realpathSync.native(ancestor);
      } catch {
        volumeInsensitive = false;
      }
      const flags = resolveDevCliFlags({
        ...base,
        defaultUserDataDir: join(ancestor, 'xdt-maker'),
        envIsolated: '1',
        envUserDataDir: join(ancestor, 'XDT-MAKER-DEV2'),
      envUserDataDirEpoch: '1',
      });
      expect(flags.isolatedDirIsEpochDerived).toBe(volumeInsensitive);
      const linkAncestor = join(dirname(ancestor), `${basename(ancestor)}-link`);
      if (canSymlink) {
        symlinkSync(ancestor, linkAncestor);
        try {
          const viaLink = resolveDevCliFlags({
            ...base,
            defaultUserDataDir: join(ancestor, 'xdt-maker'),
            envIsolated: '1',
            envUserDataDir: join(linkAncestor, 'xdt-maker-dev2'),
            envUserDataDirEpoch: '1',
          });
          expect(viaLink.isolatedDirIsEpochDerived).toBe(true);
        } finally {
          rmSync(linkAncestor, { recursive: true, force: true });
        }
      }
      const variantInput = {
        ...base,
        defaultUserDataDir: join(ancestor, 'xdt-maker'),
        envIsolated: '1',
        envUserDataDir: join(ancestor, 'XDT-MAKER-DEV2'),
      envUserDataDirEpoch: '1',
      };
      const beforeCreate = resolveDevCliFlags(variantInput).isolatedDirIsEpochDerived;
      mkdirSync(join(ancestor, 'xdt-maker-dev2'));
      try {
        const afterCreate = resolveDevCliFlags(variantInput).isolatedDirIsEpochDerived;
        expect(afterCreate).toBe(beforeCreate);
      } finally {
        rmSync(join(ancestor, 'xdt-maker-dev2'), { recursive: true, force: true });
      }
      const slash = resolveDevCliFlags({
        ...base,
        defaultUserDataDir: join(ancestor, 'xdt-maker'),
        envIsolated: '1',
        envUserDataDir: join(ancestor, 'xdt-maker-dev2') + '/',
      envUserDataDirEpoch: '1',
      });
      expect(slash.isolatedDirIsEpochDerived).toBe(true);
    } finally {
      rmSync(ancestor, { recursive: true, force: true });
    }
  });

  it('--isolated 默认沙箱:目录 <userData>-dev2,要求派生设备标识,无名字', () => {
    const flags = resolveDevCliFlags({ ...base, argv: [...base.argv, '--isolated'] });
    expect(flags.userDataDirOverride).toBe('/AppData/Cindy-dev2');
    expect(flags.isolated).toBe(true);
    expect(flags.needsIsolatedDeviceId).toBe(true);
    expect(flags.isolationName).toBeNull();
  });

  it('--isolated=<名字> 命名沙箱:目录 <userData>-dev2-<名字>,带出名字', () => {
    const flags = resolveDevCliFlags({ ...base, argv: [...base.argv, '--isolated=feature-a'] });
    expect(flags.userDataDirOverride).toBe('/AppData/Cindy-dev2-feature-a');
    expect(flags.needsIsolatedDeviceId).toBe(true);
    expect(flags.isolationName).toBe('feature-a');
    expect(flags.invalidIsolationName).toBeNull();
  });

  it('--isolated=<非法名字> 回落默认沙箱并带出非法名(不回落到不隔离)', () => {
    const bad = resolveDevCliFlags({ ...base, argv: [...base.argv, '--isolated=我的沙箱'] });
    expect(bad.userDataDirOverride).toBe('/AppData/Cindy-dev2');
    expect(bad.needsIsolatedDeviceId).toBe(true);
    expect(bad.isolationName).toBeNull();
    expect(bad.invalidIsolationName).toBe('我的沙箱');
    const long = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, `--isolated=${'a'.repeat(33)}`],
    });
    expect(long.invalidIsolationName).toBe('a'.repeat(33));
    expect(long.userDataDirOverride).toBe('/AppData/Cindy-dev2');
  });

  it('XDT_ISOLATED=1(restart 脚本默认沙箱路径)等价 --isolated', () => {
    const flags = resolveDevCliFlags({ ...base, envIsolated: '1' });
    expect(flags.userDataDirOverride).toBe('/AppData/Cindy-dev2');
    expect(flags.needsIsolatedDeviceId).toBe(true);
    expect(flags.isolationName).toBeNull();
  });

  it('XDT_ISOLATED=1 + XDT_ISOLATED_NAME(restart 脚本命名沙箱路径)等价 --isolated=<名字>', () => {
    const flags = resolveDevCliFlags({ ...base, envIsolated: '1', envIsolationName: 'feature-b' });
    expect(flags.userDataDirOverride).toBe('/AppData/Cindy-dev2-feature-b');
    expect(flags.isolationName).toBe('feature-b');
  });

  it('名叫 "1" 的沙箱不与开关标记值撞车(codex review P2 回归)', () => {
    const viaArgv = resolveDevCliFlags({ ...base, argv: [...base.argv, '--isolated=1'] });
    expect(viaArgv.isolationName).toBe('1');
    expect(viaArgv.userDataDirOverride).toBe('/AppData/Cindy-dev2-1');
    const viaEnv = resolveDevCliFlags({ ...base, envIsolated: '1', envIsolationName: '1' });
    expect(viaEnv.isolationName).toBe('1');
    expect(viaEnv.userDataDirOverride).toBe('/AppData/Cindy-dev2-1');
  });

  it('XDT_ISOLATED 开关严格等于 "1" 才生效("0"/"false"/名字串都视为关)', () => {
    for (const v of ['0', 'false', 'true', 'feature-b']) {
      const flags = resolveDevCliFlags({ ...base, envIsolated: v });
      expect(flags.userDataDirOverride).toBeNull();
      expect(flags.needsIsolatedDeviceId).toBe(false);
    }
  });

  it('env 名字非法时回落默认沙箱并带出非法名', () => {
    const flags = resolveDevCliFlags({ ...base, envIsolated: '1', envIsolationName: '我的沙箱' });
    expect(flags.userDataDirOverride).toBe('/AppData/Cindy-dev2');
    expect(flags.invalidIsolationName).toBe('我的沙箱');
  });

  it('argv 的隔离意图优先于 env(两条入口同时给时不混合)', () => {
    const flags = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated=from-argv'],
      envIsolated: '1',
      envIsolationName: 'from-env',
    });
    expect(flags.isolationName).toBe('from-argv');
  });

  it('空白 XDT_USER_DATA_DIR 视作未设置:--isolated 回落默认沙箱目录', () => {
    const flags = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated'],
      envUserDataDir: '   ',
    });
    expect(flags.userDataDirOverride).toBe('/AppData/Cindy-dev2');
  });

  it('显式 XDT_DEVICE_ID_OVERRIDE 时隔离模式不再派生设备标识', () => {
    const flags = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated=feature-a'],
      envDeviceIdOverride: 'my-device',
    });
    expect(flags.needsIsolatedDeviceId).toBe(false);
    const blank = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated'],
      envDeviceIdOverride: '   ',
    });
    expect(blank.needsIsolatedDeviceId).toBe(true);
  });

  it('显式 XDT_USER_DATA_DIR 优先于沙箱默认目录(设备标识照常派生)', () => {
    const flags = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated=feature-a'],
      envUserDataDir: '/custom/sandbox',
    });
    expect(flags.userDataDirOverride).toBe('/custom/sandbox');
    expect(flags.needsIsolatedDeviceId).toBe(true);
    expect(flags.profileKind).toBe('custom');
    expect(flags.isolatedOnProductionProfile).toBe(false);
  });

  it('--isolated + 正式 profile 目录判定为非法第三态', () => {
    const flags = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated'],
      envUserDataDir: '/AppData/Cindy',
    });
    expect(flags.isolated).toBe(true);
    expect(flags.needsIsolatedDeviceId).toBe(true);
    expect(flags.profileKind).toBe('production-shared');
    expect(flags.isolatedOnProductionProfile).toBe(true);
    expect(flags.isolatedDirIsEpochDerived).toBe(false);
  });

  it('--isolated 指向另一地区正式目录也是非法第三态', () => {
    const toCn = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated'],
      envUserDataDir: '/AppData/Cindy',
    });
    expect(toCn.profileKind).toBe('production-shared');
    expect(toCn.isolatedOnProductionProfile).toBe(true);
    expect(toCn.needsIsolatedDeviceId).toBe(true);

    const toGlobal = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--isolated'],
      envUserDataDir: '/AppData/CindyGlobal',
    });
    expect(toGlobal.profileKind).toBe('production-shared');
    expect(toGlobal.isolatedOnProductionProfile).toBe(true);
  });

  it('--isolated 默认沙箱是 isolated-sandbox,不是正式 profile', () => {
    const flags = resolveDevCliFlags({ ...base, argv: [...base.argv, '--isolated'] });
    expect(flags.profileKind).toBe('isolated-sandbox');
    expect(flags.isolatedOnProductionProfile).toBe(false);
  });

  it('仅设 XDT_USER_DATA_DIR(无隔离意图)沿用原语义,不派生设备标识', () => {
    const flags = resolveDevCliFlags({ ...base, envUserDataDir: '/custom/sandbox' });
    expect(flags.userDataDirOverride).toBe('/custom/sandbox');
    expect(flags.needsIsolatedDeviceId).toBe(false);
  });

  it('packaged 版本一律不覆写(线上零影响)', () => {
    const flags = resolveDevCliFlags({
      ...base,
      isPackaged: true,
      argv: [...base.argv, '--passive', '--isolated=feature-a'],
      envUserDataDir: '/custom/sandbox',
      envIsolated: '1',
      envIsolationName: 'feature-b',
    });
    expect(flags).toEqual({
      schedulerPassive: false,
      isolated: false,
      profileKind: 'production-shared',
      isolatedOnProductionProfile: false,
      userDataDirOverride: null,
      isolatedDirIsEpochDerived: false,
      needsIsolatedDeviceId: false,
      isolationName: null,
      invalidIsolationName: null,
      endpointsCdn: false,
    });
  });

  it('--endpoints-cdn / XDT_ENDPOINTS_CDN=1 双通道(与 --passive 同款);开关非 "1" 视为关', () => {
    expect(
      resolveDevCliFlags({ ...base, argv: [...base.argv, '--endpoints-cdn'] }).endpointsCdn,
    ).toBe(true);
    expect(resolveDevCliFlags({ ...base, envEndpointsCdn: '1' }).endpointsCdn).toBe(true);
    for (const v of ['0', 'false', 'true', 'yes']) {
      expect(resolveDevCliFlags({ ...base, envEndpointsCdn: v }).endpointsCdn).toBe(false);
    }
    const packaged = resolveDevCliFlags({
      ...base,
      isPackaged: true,
      argv: [...base.argv, '--endpoints-cdn'],
      envEndpointsCdn: '1',
    });
    expect(packaged.endpointsCdn).toBe(false);
  });

  it('--passive 与命名沙箱可组合', () => {
    const flags = resolveDevCliFlags({
      ...base,
      argv: [...base.argv, '--passive', '--isolated=feature-a'],
    });
    expect(flags.schedulerPassive).toBe(true);
    expect(flags.isolated).toBe(true);
    expect(flags.profileKind).toBe('isolated-sandbox');
    expect(flags.userDataDirOverride).toBe('/AppData/Cindy-dev2-feature-a');
    expect(flags.isolationName).toBe('feature-a');
  });
});

describe('resolveDevProfileKind / isIsolatedIdentityOnProductionProfile', () => {
  it('正式目录一律是 production-shared,isolated 旗标不能把它变成沙箱', () => {
    expect(
      resolveDevProfileKind({
        isolatedDirIsEpochDerived: false,
        effectiveUserDataDir: '/AppData/Cindy',
        productionUserDataDir: '/AppData/Cindy',
      }),
    ).toBe('production-shared');
    expect(
      isIsolatedIdentityOnProductionProfile({
        isolated: true,
        effectiveUserDataDir: '/AppData/Cindy',
        productionUserDataDir: '/AppData/Cindy',
      }),
    ).toBe(true);
  });

  it('另一地区正式目录也算正式 profile,不能当成 custom', () => {
    expect(
      resolveDevProfileKind({
        isolatedDirIsEpochDerived: false,
        effectiveUserDataDir: '/AppData/Cindy',
        productionUserDataDir: '/AppData/CindyGlobal',
      }),
    ).toBe('production-shared');
    expect(
      resolveDevProfileKind({
        isolatedDirIsEpochDerived: false,
        effectiveUserDataDir: '/AppData/CindyGlobal',
        productionUserDataDir: '/AppData/Cindy',
      }),
    ).toBe('production-shared');
    expect(
      isIsolatedIdentityOnProductionProfile({
        isolated: true,
        effectiveUserDataDir: '/AppData/Cindy',
        productionUserDataDir: '/AppData/CindyGlobal',
      }),
    ).toBe(true);
  });
});

describe('shouldEnforcePassiveMigrationCompatibility', () => {
  it('对正式 profile 与非隔离 custom 的 passive 启用，沙箱 / packaged 不启用', () => {
    expect(
      shouldEnforcePassiveMigrationCompatibility({
        isPackaged: false,
        schedulerPassive: true,
        profileKind: 'production-shared',
      }),
    ).toBe(true);
    expect(
      shouldEnforcePassiveMigrationCompatibility({
        isPackaged: false,
        schedulerPassive: true,
        profileKind: 'custom',
      }),
    ).toBe(true);
    expect(
      shouldEnforcePassiveMigrationCompatibility({
        isPackaged: false,
        schedulerPassive: true,
        profileKind: 'isolated-sandbox',
      }),
    ).toBe(false);
    expect(
      shouldEnforcePassiveMigrationCompatibility({
        isPackaged: true,
        schedulerPassive: true,
        profileKind: 'production-shared',
      }),
    ).toBe(false);
  });
});

describe('shouldRequestSingleInstanceLock', () => {
  it('正常 dev 与 packaged 都保持单实例', () => {
    expect(shouldRequestSingleInstanceLock({ isPackaged: false, schedulerPassive: false })).toBe(
      true,
    );
    expect(shouldRequestSingleInstanceLock({ isPackaged: true, schedulerPassive: false })).toBe(
      true,
    );
  });

  it('所有 passive dev 都跳过锁，允许多个 dev 与正式版共享同一 userData', () => {
    const passivePreviews = Array.from({ length: 3 }, () =>
      shouldRequestSingleInstanceLock({ isPackaged: false, schedulerPassive: true }),
    );
    expect(passivePreviews).toEqual([false, false, false]);
    expect(shouldRequestSingleInstanceLock({ isPackaged: true, schedulerPassive: true })).toBe(
      true,
    );
  });
});

describe('resolveSingleInstanceLockUserDataDir', () => {
  const userDataDir = join('/AppData', 'Cindy');

  it('packaged 锁真实 userData(release 之间单实例)', () => {
    expect(resolveSingleInstanceLockUserDataDir({ isPackaged: true, userDataDir })).toBe(
      userDataDir,
    );
  });

  it('dev 锁独立子目录,与共库的 packaged 分域互不阻塞', () => {
    const devScope = resolveSingleInstanceLockUserDataDir({ isPackaged: false, userDataDir });
    expect(devScope).toBe(join(userDataDir, 'dev-single-instance-lock'));
    expect(devScope).not.toBe(
      resolveSingleInstanceLockUserDataDir({ isPackaged: true, userDataDir }),
    );
  });

  it('dev 之间同一 userData 得到同一锁域(深链 second-instance 去重仍有效)', () => {
    const a = resolveSingleInstanceLockUserDataDir({ isPackaged: false, userDataDir });
    const b = resolveSingleInstanceLockUserDataDir({ isPackaged: false, userDataDir });
    expect(a).toBe(b);
  });

  it('isolated 沙箱 userData 独立,锁域随之独立', () => {
    const sandbox = resolveSingleInstanceLockUserDataDir({
      isPackaged: false,
      userDataDir: join('/AppData', 'Cindy-dev-foo'),
    });
    expect(sandbox).toBe(join('/AppData', 'Cindy-dev-foo', 'dev-single-instance-lock'));
    expect(sandbox).not.toBe(resolveSingleInstanceLockUserDataDir({ isPackaged: false, userDataDir }));
  });
});

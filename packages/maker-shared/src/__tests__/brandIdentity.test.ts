import { describe, expect, it } from 'vitest';
import { BRAND_NAME } from '../branding.js';
import {
  BRAND_IDENTITY,
  DEFAULT_CINDY_REGION,
  allDeepLinkSchemes,
  allUserDataDirNames,
  brandAppId,
  brandBundleIdPrefix,
  brandDeepLinkScheme,
  brandExecutableName,
  brandUserDataDirName,
  legacyBrandUserDataDirNames,
  legacyDialogueUserDataDirNames,
  matchDeepLinkSchemePrefix,
  osRegisteredDeepLinkSchemes,
  resolveCindyRegion,
} from '../brandIdentity.js';

describe('BRAND_IDENTITY invariants', () => {
  it('displayName 与 branding.ts 的 BRAND_NAME 同源', () => {
    expect(BRAND_IDENTITY.displayName).toBe(BRAND_NAME);
  });

  it('cdnPrefix / dbFilePrefix / updaterName 是安全的小写文件名段', () => {
    const fileSafe = /^[a-z0-9][a-z0-9-]*$/;
    expect(BRAND_IDENTITY.cdnPrefix).toMatch(fileSafe);
    expect(BRAND_IDENTITY.dbFilePrefix).toMatch(fileSafe);
    for (const prefix of BRAND_IDENTITY.legacyDbFilePrefixes) {
      expect(prefix).toMatch(fileSafe);
    }
    expect(BRAND_IDENTITY.updaterName).toMatch(fileSafe);
  });

  it('executableName / userDataDirName 是安全的文件名段(允许首字母大写)', () => {
    const dirSafe = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
    expect(BRAND_IDENTITY.executableName).toMatch(dirSafe);
    expect(BRAND_IDENTITY.userDataDirName).toMatch(dirSafe);
    for (const region of ['cn', 'global'] as const) {
      expect(BRAND_IDENTITY.executableNameByRegion[region]).toMatch(dirSafe);
      expect(BRAND_IDENTITY.userDataDirNameByRegion[region]).toMatch(dirSafe);
    }
    for (const dir of BRAND_IDENTITY.legacyUserDataDirNames) {
      expect(dir).toMatch(dirSafe);
    }
  });

  it('系统身份与数据目录两区互不相同;exe 名两区同值(显示名统一决策)', () => {
    expect(BRAND_IDENTITY.executableNameByRegion.cn)
      .toBe(BRAND_IDENTITY.executableNameByRegion.global);
    expect(BRAND_IDENTITY.userDataDirNameByRegion.cn)
      .not.toBe(BRAND_IDENTITY.userDataDirNameByRegion.global);
  });

  it('cn 区域值 = 基线标量字段(dev / legacy 消费点与 cn 构建同一身份)', () => {
    expect(BRAND_IDENTITY.executableNameByRegion.cn).toBe(BRAND_IDENTITY.executableName);
    expect(BRAND_IDENTITY.userDataDirNameByRegion.cn).toBe(
      BRAND_IDENTITY.userDataDirName,
    );
  });

  it('scheme 符合 RFC 3986(字母开头,字母/数字/+/-/. 组成)且主 scheme 不在 legacy 里', () => {
    const schemeRe = /^[a-z][a-z0-9+.-]*$/;
    expect(BRAND_IDENTITY.primaryScheme).toMatch(schemeRe);
    for (const s of Object.values(BRAND_IDENTITY.schemeByRegion)) {
      expect(s).toMatch(schemeRe);
    }
    expect(BRAND_IDENTITY.schemeByRegion.global).toBe(BRAND_IDENTITY.primaryScheme);
    expect(BRAND_IDENTITY.schemeByRegion.cn).toBe('cindycn');
    expect(BRAND_IDENTITY.schemeByRegion.dev).toBe('cindydev');
    for (const s of BRAND_IDENTITY.legacySchemes) {
      expect(s).toMatch(schemeRe);
    }
    expect(BRAND_IDENTITY.legacySchemes).not.toContain(BRAND_IDENTITY.primaryScheme);
  });

  it('appId 两区都是反向域名格式且互不相同(cn/global 可并存的系统身份)', () => {
    const rdnRe = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/;
    expect(BRAND_IDENTITY.appIdByRegion.cn).toMatch(rdnRe);
    expect(BRAND_IDENTITY.appIdByRegion.global).toMatch(rdnRe);
    expect(BRAND_IDENTITY.appIdByRegion.cn).not.toBe(BRAND_IDENTITY.appIdByRegion.global);
  });

  it('legacy userData / DB 前缀不含当前值(历史表只放旧值)', () => {
    expect(BRAND_IDENTITY.legacyUserDataDirNames).not.toContain(
      BRAND_IDENTITY.userDataDirName,
    );
    expect(BRAND_IDENTITY.legacyDbFilePrefixes).not.toContain(
      BRAND_IDENTITY.dbFilePrefix,
    );
  });

  it('身份翻转后 legacy 数组必须携带 xdt-maker 旧值(兼容锚,只增不减)', () => {
    expect(BRAND_IDENTITY.legacySchemes).toContain('xdt-maker');
    expect(BRAND_IDENTITY.legacyUserDataDirNames).toContain('xdt-maker');
    expect(BRAND_IDENTITY.legacyDbFilePrefixes).toContain('xdt-maker');
  });

  it('档案与内嵌数组已冻结,消费方无法运行时篡改', () => {
    expect(Object.isFrozen(BRAND_IDENTITY)).toBe(true);
    expect(Object.isFrozen(BRAND_IDENTITY.appIdByRegion)).toBe(true);
    expect(Object.isFrozen(BRAND_IDENTITY.executableNameByRegion)).toBe(true);
    expect(Object.isFrozen(BRAND_IDENTITY.userDataDirNameByRegion)).toBe(true);
    expect(Object.isFrozen(BRAND_IDENTITY.legacyUserDataDirNamesByRegion)).toBe(true);
    for (const names of Object.values(BRAND_IDENTITY.legacyUserDataDirNamesByRegion)) {
      expect(Object.isFrozen(names)).toBe(true);
    }
    expect(Object.isFrozen(BRAND_IDENTITY.legacyDialogueUserDataDirNamesByRegion)).toBe(true);
    for (const names of Object.values(BRAND_IDENTITY.legacyDialogueUserDataDirNamesByRegion)) {
      expect(Object.isFrozen(names)).toBe(true);
    }
    expect(Object.isFrozen(BRAND_IDENTITY.schemeByRegion)).toBe(true);
    expect(Object.isFrozen(BRAND_IDENTITY.legacySchemes)).toBe(true);
    expect(Object.isFrozen(BRAND_IDENTITY.legacyUserDataDirNames)).toBe(true);
    expect(Object.isFrozen(BRAND_IDENTITY.legacyDbFilePrefixes)).toBe(true);
  });
});

describe('区域解析与派生', () => {
  it('resolveCindyRegion:空值 → 默认 global;合法值归一化;非法值抛错', () => {
    expect(resolveCindyRegion(undefined)).toBe('global');
    expect(resolveCindyRegion(null)).toBe('global');
    expect(resolveCindyRegion('')).toBe('global');
    expect(resolveCindyRegion('  ')).toBe('global');
    expect(resolveCindyRegion('cn')).toBe('cn');
    expect(resolveCindyRegion('global')).toBe('global');
    expect(resolveCindyRegion('GLOBAL')).toBe('global');
    expect(() => resolveCindyRegion('us')).toThrow(/Invalid Cindy region/);
  });

  it('brandAppId / brandBundleIdPrefix 按区域取值,默认 global', () => {
    expect(DEFAULT_CINDY_REGION).toBe('global');
    expect(brandAppId()).toBe('com.xd.cindy');
    expect(brandAppId('global')).toBe('com.xd.cindy');
    expect(brandBundleIdPrefix('cn')).toBe('com.xd.cindycn');
    expect(brandBundleIdPrefix('global')).toBe('com.xd.cindy');
  });

  it('brandExecutableName / brandUserDataDirName 按区域取值,默认 global', () => {
    expect(brandExecutableName()).toBe('Cindy');
    expect(brandExecutableName('global')).toBe('Cindy');
    expect(brandExecutableName('dev')).toBe('CindyDev');
    expect(brandUserDataDirName()).toBe('CindyGlobal');
    expect(brandUserDataDirName('global')).toBe('CindyGlobal');
    expect(brandUserDataDirName('cn')).toBe('Cindy');
  });
  it('brandDeepLinkScheme 与 osRegisteredDeepLinkSchemes 按区域隔离且默认 global', () => {
    expect(brandDeepLinkScheme()).toBe('cindy');
    expect(brandDeepLinkScheme('global')).toBe('cindy');
    expect(brandDeepLinkScheme('cn')).toBe('cindycn');
    expect(brandDeepLinkScheme('dev')).toBe('cindydev');
    expect(osRegisteredDeepLinkSchemes()).toEqual(['cindy', 'xdt-maker']);
    expect(osRegisteredDeepLinkSchemes('global')).toEqual(['cindy', 'xdt-maker']);
    expect(osRegisteredDeepLinkSchemes('cn')).toEqual(['cindy', 'cindycn', 'xdt-maker']);
    expect(osRegisteredDeepLinkSchemes('dev')).toEqual(['cindy', 'cindydev', 'xdt-maker']);
  });
});

describe('派生 helper', () => {
  it('allDeepLinkSchemes 主 scheme 恒为首位且包含全部区域与 legacy', () => {
    expect(allDeepLinkSchemes()).toEqual(['cindy', 'cindycn', 'cindydev', 'xdt-maker']);
  });

  it('matchDeepLinkSchemePrefix 对 scheme 大小写不敏感并拒绝非深链协议', () => {
    expect(matchDeepLinkSchemePrefix('cindy://session/a')).toBe('cindy://');
    expect(matchDeepLinkSchemePrefix('CindyCN://session/AbC')).toBe('cindycn://');
    expect(matchDeepLinkSchemePrefix('CINDYDEV://session/x')).toBe('cindydev://');
    expect(matchDeepLinkSchemePrefix('XDT-MAKER://session/x')).toBe('xdt-maker://');
    expect(matchDeepLinkSchemePrefix('cindy-media://blobs/x')).toBeNull();
    expect(matchDeepLinkSchemePrefix('https://example.com?next=cindy://session/a')).toBeNull();
  });

  it('allUserDataDirNames 本区域目录名恒为首位 + 全部历史值,且不含另一区域', () => {
    expect(allUserDataDirNames()).toEqual(['CindyGlobal']);
    expect(allUserDataDirNames('cn')).toEqual(['Cindy', 'xdt-maker']);
    expect(allUserDataDirNames('global')).toEqual(['CindyGlobal']);
  });

  it('legacyBrandUserDataDirNames 只返回品牌翻转前的共享 mToc 来源', () => {
    expect(legacyBrandUserDataDirNames()).toEqual(['xdt-maker']);
  });

  it('dialogue cwd 迁移来源按区域保留旧品牌目录', () => {
    expect(legacyDialogueUserDataDirNames()).toEqual([]);
    expect(legacyDialogueUserDataDirNames('cn')).toEqual(['xdt-maker']);
    expect(legacyDialogueUserDataDirNames('global')).toEqual([]);
    expect(legacyDialogueUserDataDirNames('dev')).toEqual([]);
  });

  it('helper 接受显式档案参数(历史身份回放用)', () => {
    const legacyLike = {
      ...BRAND_IDENTITY,
      primaryScheme: 'xdt-maker',
      schemeByRegion: { cn: 'xdt-maker', global: 'xdt-maker', dev: 'xdt-maker' },
      legacySchemes: [],
      userDataDirNameByRegion: { cn: 'xdt-maker', global: 'xdt-maker', dev: 'xdt-maker' },
      legacyUserDataDirNames: [],
      legacyUserDataDirNamesByRegion: { cn: [], global: [], dev: [] },
      legacyDialogueUserDataDirNamesByRegion: { cn: [], global: [], dev: [] },
      dbFilePrefix: 'xdt-maker',
      legacyDbFilePrefixes: [],
    };
    expect(allDeepLinkSchemes(legacyLike)).toEqual(['xdt-maker']);
    expect(allUserDataDirNames('cn', legacyLike)).toEqual(['xdt-maker']);
  });
});

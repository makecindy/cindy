// =============================================================================
// package-lib.mjs — 桌面端打包(package-desktop.mjs)的纯逻辑层
//
// 只放无副作用、可被 node --test 直接覆盖的函数:参数解析、版本解析、
// 产物目录/文件命名、build-info 组装。所有 IO(forge / 签名 / 拷贝 / 网络)
// 留在 package-desktop.mjs 编排层。
// =============================================================================

import { createHash } from 'node:crypto';

/** 版本无关打包写入 package.json / APP_VERSION 的占位版本。
 *  必须保持纯数字段(NSIS / rcedit 的 PE FileVersion 只接受数字),且与
 *  CDN manifest 的「无有效版本」哨兵 '0.0.0' 同值——updateService 据此
 *  (isVersionlessAppVersion)禁用热更新,开源社区拉仓打的包不会被线上
 *  manifest 拉去自更。 */
export const VERSIONLESS_VERSION = '0.0.0';

export const SUPPORTED_PLATFORMS = Object.freeze(['win32', 'darwin', 'linux']);
export const SUPPORTED_REGIONS = Object.freeze(['cn', 'global', 'dev']);
const VERSION_BUMP_KINDS = Object.freeze(['major', 'minor', 'patch']);

/** Give Forge compilation headroom while keeping an explicit build-machine limit. */
export function packageNodeOptions(env) {
  const existing = env.NODE_OPTIONS?.trim() ?? '';
  // Keep quoted arguments together so a flag-like filename is not an override.
  const args = existing.match(/(?:[^"\s]|"(?:\\.|[^"\\])*")+/g) ?? [];
  const hasLimit = args.some((arg) => /^--max[-_]old[-_]space[-_]size(?:=|$)/.test(arg.replaceAll('"', '')));
  return hasLimit
    ? existing
    : [existing, '--max-old-space-size=8192'].filter(Boolean).join(' ');
}

export const PLATFORM_ARCHS = Object.freeze({
  win32: ['x64'],
  darwin: ['arm64', 'x64'],
  // linux 两个架构都能打,但都只能在对应架构的机器上打:与 darwin 不同,缺省不
  // 连打双架构,显式 --arch 也必须等于宿主 arch(两条都由 parsePackageArgs 强制)。
  // 交叉打包不可行——原生模块(better-sqlite3 / node-pty)要按目标 arch 重编,
  // sqlite-vec 的 vec0.so 也是预编译平台件。
  linux: ['x64', 'arm64'],
});

/**
 * node arch → Debian 包架构名(deb 文件名与 control 的 Architecture 字段用它)。
 * 必须与 @electron-forge/maker-deb 的同名函数保持一致:归集产物时要按 maker
 * 实际写出的文件名命名,错了会把 arm64 包标成 amd64,用户装上直接起不来。
 * 当前实际打的只有 linux 的 x64/arm64,其余分支保持与 maker-deb 同构(将来扩
 * 架构时不必回头改映射);未知 arch 原样返回。
 */
export function debianArch(nodeArch) {
  switch (nodeArch) {
    case 'x64':
      return 'amd64';
    case 'ia32':
      return 'i386';
    case 'armv7l':
      return 'armhf';
    case 'arm':
      return 'armel';
    default:
      return nodeArch;
  }
}

/** x.y.z 显式版本(不接受前缀 v / 预发布后缀——发布版本号是 CDN 比较键,保持纯净)。 */
export function isExplicitVersion(value) {
  return /^\d+\.\d+\.\d+$/.test(value);
}

/**
 * 解析 package-desktop.mjs 的命令行参数。非法输入直接 throw(编排层统一打印)。
 * 返回的 archs 是数组:显式 --arch 只打单架构;缺省时 darwin 双架构连打
 * (发布侧 canary/promote 对 mac 默认就是双架构,打包侧对齐),其它平台单 arch。
 * linux 额外要求目标 arch 等于宿主 arch——见下方 archFlag 分支的理由。
 * @param {string[]} argv  process.argv.slice(2)
 * @param {{ platform?: string, arch?: string }} [defaults]  默认取当前机器
 */
export function parsePackageArgs(argv, defaults = {}) {
  const out = {
    platform: defaults.platform ?? process.platform,
    region: 'global',
    versionSpec: null,
    skipSmoke: false,
    allowUnsigned: false,
    noSign: false,
    // Agent 运行时版本来源:latest | pinned | <build-info.json>。有版本打包缺省 pinned
    // (只下载并按 pin 校验,不执行上游代码);latest 与 <build-info.json> 会在本机运行上游
    // 二进制,只用于不持有签名密钥的机器。版本无关包缺省 null(不处理,行为同前)。
    vendors: null,
    // 'build' = 打包机不持有签名密钥:macOS 只产出未签名 .app 与 pending 状态的 build-info,
    // 签名、公证、DMG 与热更 ZIP 由签名机的 sign-desktop.mjs 完成。null = 本机一步做完。
    stage: null,
  };
  let archFlag = null;
  let regionSpecified = false;
  const takeValue = (flag, i) => {
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) throw new Error(`${flag} 需要一个值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      // pnpm 会把 `pnpm release:package -- --region cn` 里的 `--` 原样透传给脚本
      // (pnpm 10 对 run-script 参数不做剥离),裸 `--` 按分隔符跳过。
      case '--': break;
      case '--platform': out.platform = takeValue(a, i); i++; break;
      case '--arch': archFlag = takeValue(a, i); i++; break;
      case '--region':
        if (regionSpecified) throw new Error('--region 只能传一次');
        regionSpecified = true;
        out.region = takeValue(a, i);
        i++;
        break;
      case '--version': out.versionSpec = takeValue(a, i); i++; break;
      case '--skip-smoke': out.skipSmoke = true; break;
      case '--allow-unsigned': out.allowUnsigned = true; break;
      // 主动跳过签名(即使签名配置在手)。外部签名命令依赖发布方自己的构建
      // 环境,不具备该环境的机器打版本无关包时用它;与 --allow-unsigned
      // (放行"缺配置")语义互补。
      case '--no-sign': out.noSign = true; out.allowUnsigned = true; break;
      case '--vendors': out.vendors = takeValue(a, i); i++; break;
      case '--stage': out.stage = takeValue(a, i); i++; break;
      default:
        throw new Error(`未知参数: ${a}(支持 --platform/--arch/--region/--version/--skip-smoke/--allow-unsigned/--no-sign/--vendors/--stage)`);
    }
  }

  if (!SUPPORTED_PLATFORMS.includes(out.platform)) {
    throw new Error(`不支持的 platform: ${out.platform}(可选 ${SUPPORTED_PLATFORMS.join('/')})`);
  }
  const supportedArchs = PLATFORM_ARCHS[out.platform];
  const hostArch = defaults.arch ?? process.arch;
  if (archFlag !== null) {
    if (!supportedArchs.includes(archFlag)) {
      throw new Error(`platform ${out.platform} 不支持 arch: ${archFlag}(可选 ${supportedArchs.join('/')})`);
    }
    // linux 跨架构必须在参数层就拒。放行只会把失败推迟到 forge 的原生模块
    // rebuild:普通构建机没有交叉编译工具链,烧掉整个 package 阶段才吐一堆
    // 编译错误;而带 --skip-smoke 时连启动校验都不剩,能静默产出一个跑不起来
    // 的 deb。darwin 不受此限——Rosetta 2 让 Apple Silicon 主机能打并 smoke
    // darwin-x64,那是经验证的支持路径。
    if (out.platform === 'linux' && archFlag !== hostArch) {
      throw new Error(
        `linux 不支持交叉打包(当前 ${hostArch},目标 ${archFlag});请在目标架构的机器上执行。`,
      );
    }
    out.archs = [archFlag];
  } else if (out.platform === 'darwin') {
    // mac 缺省双架构连打:Apple Silicon 主机经 Rosetta 2 能跑 darwin-x64,
    // smoke test 同样可过(老一体式 release-macos.mjs 验证过的模式)。
    out.archs = [...PLATFORM_ARCHS.darwin];
  } else {
    if (!supportedArchs.includes(hostArch)) {
      throw new Error(`platform ${out.platform} 不支持 arch: ${hostArch}(可选 ${supportedArchs.join('/')})`);
    }
    out.archs = [hostArch];
  }
  if (!SUPPORTED_REGIONS.includes(out.region)) {
    throw new Error(`不支持的 region: ${out.region}(可选 ${SUPPORTED_REGIONS.join('/')})`);
  }
  if (out.versionSpec !== null && !regionSpecified) {
    throw new Error('版本化打包必须显式传 --region cn、global 或 dev');
  }
  if (
    out.versionSpec !== null &&
    !VERSION_BUMP_KINDS.includes(out.versionSpec) &&
    !isExplicitVersion(out.versionSpec)
  ) {
    throw new Error(`非法 --version: ${out.versionSpec}(可选 x.y.z / major / minor / patch)`);
  }
  if (out.stage !== null) {
    if (out.stage !== 'build') throw new Error(`非法 --stage: ${out.stage}(只支持 build)`);
    // Windows 签名已经是可插拔外部命令:打包机不持有密钥时把 CINDY_WIN_SIGN_CMD 指向签名服务;
    // NSIS 卸载器在 make 中途生成并被嵌进安装器,无法事后补签。Linux 包不签名。
    if (out.platform !== 'darwin') {
      throw new Error(
        out.platform === 'win32'
          ? '--stage build 只用于 macOS;Windows 打包机不持有密钥时把 CINDY_WIN_SIGN_CMD 指向远程签名服务'
          : '--stage build 只用于 macOS;Linux 包不签名,直接打包即可',
      );
    }
    if (out.versionSpec === null) throw new Error('--stage build 只用于有版本打包(版本无关包本就只做 ad-hoc 签名)');
    if (out.noSign) throw new Error('--stage build 与 --no-sign 不能同时使用');
  }
  // Release builds run on the signing machine: ship the reviewed, gated pins without executing them.
  out.vendors ??= out.versionSpec !== null ? 'pinned' : null;
  return out;
}

/** major/minor/patch bump。baseline 必须是合法 x.y.z。 */
export function bumpVersion(baseline, kind) {
  if (!isExplicitVersion(baseline)) {
    throw new Error(`CDN 基线版本非法: ${baseline}`);
  }
  const [major, minor, patch] = baseline.split('.').map(Number);
  switch (kind) {
    case 'major': return `${major + 1}.0.0`;
    case 'minor': return `${major}.${minor + 1}.0`;
    case 'patch': return `${major}.${minor}.${patch + 1}`;
    default: throw new Error(`未知 bump 类型: ${kind}`);
  }
}

/**
 * 解析最终打包版本。
 * - null → 版本无关(占位 0.0.0,包不参与热更新);
 * - x.y.z → 原样;
 * - major/minor/patch → 调 fetchBaseline()(只读拉 CDN 当前版本)后 bump。
 *   只有 bump 关键字才联网——这是打包阶段仅存的 CDN 依赖。
 * @param {string|null} versionSpec
 * @param {() => Promise<string>} fetchBaseline
 * @returns {Promise<{ version: string, versionless: boolean }>}
 */
export async function resolvePackageVersion(versionSpec, fetchBaseline) {
  if (versionSpec === null) {
    return { version: VERSIONLESS_VERSION, versionless: true };
  }
  if (isExplicitVersion(versionSpec)) {
    if (versionSpec === VERSIONLESS_VERSION) {
      throw new Error(`--version ${VERSIONLESS_VERSION} 是版本无关占位符,不能作为发布版本;要打版本无关包直接省略 --version`);
    }
    return { version: versionSpec, versionless: false };
  }
  const baseline = await fetchBaseline();
  if (!baseline || baseline === VERSIONLESS_VERSION) {
    throw new Error(`CDN manifest 没有有效基线版本(got "${baseline}"),无法 ${versionSpec} bump;请显式传 --version x.y.z`);
  }
  return { version: bumpVersion(baseline, versionSpec), versionless: false };
}

/** 产物目录(相对 apps/desktop/release/):artifacts/<region>/<version|unversioned>/<platformKey> */
export function artifactRelDir({ region, version, versionless, platformKey }) {
  const versionSeg = versionless ? 'unversioned' : version;
  return ['artifacts', region, versionSeg, platformKey].join('/');
}

/**
 * 新渠道产物文件基名(老 release 脚本的 xdt-maker-* 命名不动,新产物统一
 * cindy-*)。两区同名(owner 决策):发布渠道靠不同 OSS bucket 区分,本地
 * 产物已按 artifactRelDir 的 `<region>/` 目录分层,文件名不再
 * 叠区域前缀。
 */
export function artifactBaseName({ version, versionless }) {
  return `cindy-${versionless ? 'unversioned' : version}`;
}

/**
 * 组装 build-info.json 内容(发布侧未来只读它决定上传什么)。
 * 所有字段由编排层收集后传入,本函数保持纯组装。
 * @param {{
 *   version: string, versionless: boolean, region: string,
 *   platform: string, arch: string, commitSha: string, electronVersion: string,
 *   schemaVersionMax: number, migrationFiles: string[],
 *   files: Array<{ role: string, name: string, sha256: string, size: number }>,
 *   signing: Record<string, unknown>,
 *   mcpAppsManual?: { sha256: string, size: number } | null,
 * }} ctx
 */
export function buildBuildInfo(ctx) {
  return {
    // v2 移除无运行语义的 package channel；发布通道只属于 publish 阶段。
    schemaVersion: 2,
    product: 'cindy-desktop',
    // 版本无关包 version 记 null,占位符不冒充真实版本。
    version: ctx.versionless ? null : ctx.version,
    versionless: ctx.versionless,
    region: ctx.region,
    platform: ctx.platform,
    arch: ctx.arch,
    platformKey: `${ctx.platform}-${ctx.arch}`,
    commitSha: ctx.commitSha,
    buildTime: new Date().toISOString(),
    nodeVersion: process.version,
    electronVersion: ctx.electronVersion,
    schemaVersionMax: ctx.schemaVersionMax,
    migrationFiles: ctx.migrationFiles,
    files: ctx.files,
    signing: ctx.signing,
    // 打进安装包的《Cindy MCP Apps 页面生成手册》;发布脚本据此核对上传的字节。
    // 版本无关包与没有内置手册的构建记 null。
    mcpAppsManual: ctx.versionless ? null : (ctx.mcpAppsManual ?? null),
    // 本次打包实际带上的 Agent 运行时(Claude Code / Agent SDK / Codex / Pi / ripgrep):
    // 版本 + 各平台上游 URL 与 SHA-256,以及测试门结果。发布侧据此把同一组版本推到 CDN;
    // 其它平台用 --vendors <本文件> 复用同一组版本。未浮动(版本无关默认)时为 null。
    vendors: ctx.vendors ?? null,
  };
}

/** 安装包内手册字节 → build-info 的 mcpAppsManual 字段;包里没有手册时为 null。 */
export function pageManualBuildInfo(bytes) {
  if (!bytes) return null;
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

/**
 * 有版本打包时手册必须与提交一致:`git status --porcelain -- <手册>` 有输出
 * (已修改、已暂存、未跟踪或已删除)即拒绝。版本无关包不发布手册,不拦。
 */
export function assertPageManualCommitted({ porcelain, versionless, manualPath }) {
  if (versionless || !porcelain.trim()) return;
  throw new Error(
    `${manualPath} 有未提交改动,不能打有版本的包:安装包会内置未提交的手册,发布的手册就对不上。请先提交或还原。`,
  );
}

/**
 * 签名机的入口校验。build-info 由打包机写出,而打包机运行上游代码、可能已被入侵:签名机拼路径与
 * 命令用到的 region / arch / version / 未签名包文件名都必须是固定格式,不能借字段注入 shell 命令
 * 或跳出产物目录。返回签名所需的已校验字段。
 * @param {Record<string, any>} pending
 * @returns {{ region: string, arch: string, version: string, unsignedName: string }}
 */
export function assertSignableBuildInfo(pending) {
  if (pending.signing?.mode !== 'pending') {
    throw new Error(`build-info 的 signing.mode 是 ${pending.signing?.mode ?? '(缺失)'},不是待签名的 pending`);
  }
  const { platform, region, arch, version } = pending;
  if (platform !== 'darwin') throw new Error(`build-info 的 platform 不是 darwin: ${JSON.stringify(platform)}`);
  if (!SUPPORTED_REGIONS.includes(region)) throw new Error(`build-info 的 region 非法: ${JSON.stringify(region)}`);
  if (!PLATFORM_ARCHS.darwin.includes(arch)) throw new Error(`build-info 的 arch 非法: ${JSON.stringify(arch)}`);
  if (typeof version !== 'string' || !isExplicitVersion(version)) {
    throw new Error(`build-info 的 version 非法: ${JSON.stringify(version)}`);
  }
  const unsignedName = `${artifactBaseName({ version, versionless: false })}-${arch}-unsigned.zip`;
  const unsigned = pending.files?.filter((f) => f.role === 'unsigned-app') ?? [];
  if (unsigned.length !== 1 || unsigned[0].name !== unsignedName) {
    throw new Error(`build-info 应只记录一个未签名包 ${unsignedName}`);
  }
  const bakedTeamId = pending.signing.webAuthnAppleTeamId ?? null;
  if (bakedTeamId !== null && !/^[A-Z0-9]{10}$/.test(bakedTeamId)) {
    throw new Error(`build-info 的 webAuthnAppleTeamId 非法: ${JSON.stringify(bakedTeamId)}`);
  }
  return { region, arch, version, unsignedName };
}

/**
 * 签名机把 --stage build 的 build-info 改写成签名后的版本:只替换 files 与 signing,
 * 版本、commit、vendors 等构建事实原样保留,并记下签名所用的未签名包。
 * 构建时烘焙的 WebAuthn Team ID 必须与签名身份一致,否则 Touch ID 的 keychain 访问组对不上。
 * @param {Record<string, any>} pending  --stage build 写出的 build-info
 * @param {{ files: Array<{ role: string, name: string, sha256: string, size: number }>, teamId: string }} signed
 */
export function signedBuildInfo(pending, { files, teamId }) {
  assertSignableBuildInfo(pending);
  const bakedTeamId = pending.signing.webAuthnAppleTeamId ?? null;
  if (bakedTeamId && bakedTeamId !== teamId) {
    throw new Error(`包里烘焙的 WebAuthn Team ID ${bakedTeamId} 与签名身份 ${teamId} 不一致`);
  }
  const unsigned = pending.files.find((f) => f.role === 'unsigned-app');
  // 只带回 build-info 规定的字段:pending 来自打包机,多出来的键不进签名后的记录。
  const known = Object.keys(buildBuildInfo({ files: [], signing: {} }));
  return {
    ...Object.fromEntries(known.filter((key) => key in pending).map((key) => [key, pending[key]])),
    files,
    signing: { mode: 'developer-id+notarized', signedAt: new Date().toISOString(), signedFrom: unsigned },
  };
}

function escapePowerShellSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

/**
 * 组装 Windows 打包后校验包内 PE 签名状态的 PowerShell 命令:
 * 覆盖 packagedDir 下全部 `.exe` 及 resourcesDir 下全部 `.dll` / `.node`
 * (含 app.asar.unpacked 原生模块与动态库;排除 Electron 根目录自有 DLL)。
 * 仅判定 NotSigned 与 HashMismatch 为失败,兼容不信任发布证书链的构建机。
 */
export function buildWindowsAuthenticodeAuditCommand(packagedDir, resourcesDir) {
  const pkg = escapePowerShellSingleQuoted(packagedDir);
  const res = escapePowerShellSingleQuoted(resourcesDir);
  return [
    `$rootExes = @(Get-ChildItem -Path '${pkg}' -Recurse -File -Filter *.exe)`,
    `$resourceBins = @(if (Test-Path -LiteralPath '${res}') { Get-ChildItem -Path '${res}' -Recurse -File | Where-Object { $_.Extension -in '.dll','.node' } })`,
    `@($rootExes + $resourceBins) | Get-AuthenticodeSignature | Where-Object { $_.Status -eq 'NotSigned' -or $_.Status -eq 'HashMismatch' } | ForEach-Object { $_.Status.ToString() + ' ' + $_.Path }`,
  ].join('; ');
}

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const VERSIONLESS_VERSION = '0.0.0';

export const SUPPORTED_PLATFORMS = Object.freeze(['win32', 'darwin', 'linux']);
export const SUPPORTED_REGIONS = Object.freeze(['cn', 'global', 'dev']);
const VERSION_BUMP_KINDS = Object.freeze(['major', 'minor', 'patch']);

export function packageNodeOptions(env) {
  const existing = env.NODE_OPTIONS?.trim() ?? '';
  const args = existing.match(/(?:[^"\s]|"(?:\\.|[^"\\])*")+/g) ?? [];
  const hasLimit = args.some((arg) => /^--max[-_]old[-_]space[-_]size(?:=|$)/.test(arg.replaceAll('"', '')));
  return hasLimit
    ? existing
    : [existing, '--max-old-space-size=8192'].filter(Boolean).join(' ');
}

export const PLATFORM_ARCHS = Object.freeze({
  win32: ['x64', 'arm64'],
  darwin: ['arm64', 'x64'],
  linux: ['x64', 'arm64'],
});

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

const STARTUP_DOC = 'docs/dev-rules/environment-setup.md「发版启动检查」';
export const LINUX_STARTUP_PACKAGES = 'xvfb xauth dbus dpkg coreutils';

export const SKIP_SMOKE_REJECTED = [
  '有版本的包不能跳过启动检查:请从打包命令或共用打包脚本里去掉 --skip-smoke。',
  '启动检查已改到签名公证之后,从最终安装包里取出 App 启动两次,通过后 build-info.json 才会列出可发布文件。',
  '去掉参数前先备好打包机:',
  '  - Apple 芯片 Mac 打 x64:softwareupdate --install-rosetta --agree-to-license',
  `  - Linux:sudo apt-get install -y ${LINUX_STARTUP_PACKAGES}(不需要桌面环境,自带虚拟显示和总超时)`,
  '  - Windows:在已登录的桌面会话里打包',
  `只想在本地快速打包,可以不传 --version。详见 ${STARTUP_DOC}。`,
].join('\n');

export const MANAGED_HOST_SWITCHES = Object.freeze(['off', 'on', 'stop']);

export const MANAGED_HOST_STARTUP_PLATFORMS = Object.freeze(['darwin']);

export function managedHostStartupSupported(platform) {
  return MANAGED_HOST_STARTUP_PLATFORMS.includes(platform);
}

export function shouldRunStartupInPackageDesktop({ versionSpec, ciArtifact, stage, managedHost, platform }) {
  const buildStage = stage === 'build';
  const mustStart = versionSpec !== null && !ciArtifact && !buildStage;
  const managedHostUnverified = Boolean(managedHost) && !managedHostStartupSupported(platform);
  return { mustStart, managedHostUnverified, startsHere: mustStart && !managedHostUnverified };
}

export const MANAGED_HOST_UNVERIFIED = [
  '当前平台的内置 Host 包还不能做启动检查,所以不会标为可发布(目前仅 macOS 支持带 Host 的启动检查)。',
  '产物已保留,文件列在 build-info.json 的 unverifiedFiles;要正式发布,先在当前平台补齐带 Host 启动检查。',
].join('\n');

/**
 * 判断这台机器能否真正启动目标包。hostArch 必须是物理架构(Rosetta 下 process.arch 会是 x64)。
 * @param {{ platform: string, arch: string }} target
 * @param {{ platform: string, arch: string, rosetta: boolean, missingTools: string[], fixedAppData: boolean }} host
 * @returns {{ ok: true, translated: boolean } | { ok: false, reason: string }}
 */
export function startupHostSupport(target, host) {
  const targetKey = `${target.platform}-${target.arch}`;
  if (target.platform !== host.platform) {
    return { ok: false, reason: `${targetKey} 的包不能在 ${host.platform}-${host.arch} 上启动,请换到 ${target.platform} 机器。` };
  }
  if (host.missingTools.length) {
    return { ok: false, reason: `启动检查缺少 ${host.missingTools.join('、')}。请先执行:sudo apt-get install -y ${LINUX_STARTUP_PACKAGES}` };
  }
  if (host.fixedAppData) {
    return { ok: false, reason: '这台 Windows 把「应用数据」文件夹重定向到了固定位置,启动检查会碰到真实的 Cindy 数据。请换一台没有重定向的机器打包。' };
  }
  if (target.arch === host.arch) return { ok: true, translated: false };
  if (target.platform === 'darwin' && target.arch === 'x64') {
    if (host.rosetta) return { ok: true, translated: true };
    return {
      ok: false,
      reason: '这台 Apple 芯片 Mac 没装 Rosetta,启动不了 x64 包。请先执行:softwareupdate --install-rosetta --agree-to-license;或换到 Intel Mac 上检查。',
    };
  }
  return { ok: false, reason: `${targetKey} 的包不能在 ${host.platform}-${host.arch} 上启动,请换到 ${target.arch} 机器。` };
}

export function isExplicitVersion(value) {
  return /^\d+\.\d+\.\d+$/.test(value);
}

export function isCiArtifactVersion(value) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value ?? '');
  return Boolean(match) && match.slice(1).some((part) => Number(part) > 0);
}

/**
 * 解析 package-desktop.mjs 的命令行参数。非法输入直接 throw(编排层统一打印)。
 * 返回的 archs 是数组:显式 --arch 只打单架构;缺省时 darwin 双架构连打
 * (发布侧 canary/promote 对 mac 默认就是双架构,打包侧对齐),其它平台单 arch。
 * linux 与 win32 额外要求目标 arch 等于宿主 arch——见下方 archFlag 分支的理由。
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
    ciArtifact: false,
    noSign: false,
    vendors: null,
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
      case '--': break;
      case '--managed-host':
      case '--managed-host-key': {
        const field = a === '--managed-host' ? 'managedHost' : 'managedHostKey';
        if (out[field]) throw new Error(`${a} 只能传一次`);
        out[field] = path.resolve(takeValue(a, i++));
        break;
      }
      case '--managed-host-sha256':
        if (out.managedHostSha256) throw new Error(`${a} 只能传一次`);
        out.managedHostSha256 = assertManagedHostSha256(takeValue(a, i++));
        break;
      case '--managed-host-switch':
        if (out.managedHostSwitch) throw new Error('--managed-host-switch 只能传一次');
        out.managedHostSwitch = takeValue(a, i++);
        break;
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
      case '--ci-artifact': out.ciArtifact = true; break;
      case '--allow-unsigned': out.allowUnsigned = true; break;
      case '--no-sign': out.noSign = true; out.allowUnsigned = true; break;
      case '--vendors': out.vendors = takeValue(a, i); i++; break;
      case '--stage': out.stage = takeValue(a, i); i++; break;
      default:
        throw new Error(`未知参数: ${a}(支持 --platform/--arch/--region/--version/--skip-smoke/--allow-unsigned/--no-sign/--vendors/--stage/--ci-artifact)`);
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
    if ((out.platform === 'linux' || out.platform === 'win32') && archFlag !== hostArch) {
      throw new Error(
        `${out.platform} 不支持交叉打包(当前 ${hostArch},目标 ${archFlag});请在目标架构的机器上执行。`,
      );
    }
    out.archs = [archFlag];
  } else if (out.platform === 'darwin') {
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
  if (out.managedHost || out.managedHostKey || out.managedHostSha256) {
    if (out.managedHost && !out.managedHostSha256) {
      throw new Error('--managed-host 必须同时传 --managed-host-sha256。填签 Host 时独立记下的摘要,不要从 Host 目录里现算');
    }
    if (!out.managedHost || !out.managedHostKey || !archFlag || !isCiArtifactVersion(out.versionSpec) ||
        out.region === 'dev' || out.allowUnsigned || out.ciArtifact) {
      throw new Error('--managed-host、--managed-host-key 与 --managed-host-sha256 要一起传，并要求正式版本、区域和单一架构，不接受未签名或 CI 测试包');
    }
  }
  if (out.managedHostSwitch) {
    if (!out.managedHost) throw new Error('--managed-host-switch 只用于带 Host 的包，要和 --managed-host 一起传');
    if (!MANAGED_HOST_SWITCHES.includes(out.managedHostSwitch)) {
      throw new Error(`不支持的 --managed-host-switch: ${out.managedHostSwitch}(可选 ${MANAGED_HOST_SWITCHES.join('/')})`);
    }
  }
  if (out.skipSmoke && out.versionSpec !== null && !out.ciArtifact) throw new Error(SKIP_SMOKE_REJECTED);
  out.vendors ??= out.versionSpec !== null ? 'pinned' : null;
  if (out.ciArtifact && (!isCiArtifactVersion(out.versionSpec) || out.region === 'dev' || archFlag === null || !out.skipSmoke || !out.noSign || out.vendors !== 'pinned')) {
    throw new Error('--ci-artifact 需要显式非零版本、cn 或 global、显式 --arch、--skip-smoke、--no-sign 和 --vendors pinned');
  }
  return out;
}

export function assertManagedHostSha256(value) {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`--managed-host-sha256 应是 64 位小写十六进制,收到 ${JSON.stringify(value)}`);
  }
  return value;
}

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

export function artifactRelDir({ region, version, versionless, platformKey, ciArtifact = false }) {
  const versionSeg = versionless ? 'unversioned' : version;
  return [ciArtifact ? 'ci-artifacts' : 'artifacts', region, versionSeg, platformKey].join('/');
}

export function resetArtifactDir(releaseDir, options) {
  const artifactDir = path.join(releaseDir, ...artifactRelDir(options).split('/'));
  fs.rmSync(artifactDir, { recursive: true, force: true });
  return artifactDir;
}

export async function fillArtifactDir(artifactDir, finish) {
  fs.mkdirSync(artifactDir, { recursive: true });
  try {
    return await finish();
  } catch (err) {
    fs.rmSync(artifactDir, { recursive: true, force: true });
    throw err;
  }
}

export function assertCiArtifactEnvironment(env, desktopRoot) {
  if (env.GITHUB_ACTIONS !== 'true') throw new Error('--ci-artifact 只能在 GitHub Actions 中使用');
  const envFiles = fs.readdirSync(desktopRoot)
    .filter((name) => (name === '.env' || name.startsWith('.env.')) && name !== '.env.example')
    .sort();
  if (envFiles.length) {
    throw new Error(`--ci-artifact 拒绝构建:Vite 会读取 ${envFiles.join('、')},其中的变量会进入功能包`);
  }
}

export function artifactBaseName({ version, versionless }) {
  return `cindy-${versionless ? 'unversioned' : version}`;
}

export function packagedDesktopLayout(platform, appName) {
  if (!SUPPORTED_PLATFORMS.includes(platform)) throw new Error(`不支持的 platform: ${platform}`);
  if (typeof appName !== 'string' || !appName || appName === '.' || appName === '..' || /[\\/\x00-\x1f\x7f]/.test(appName)) {
    throw new Error(`非法 app 名: ${JSON.stringify(appName)}`);
  }
  if (platform !== 'darwin') {
    return { app: '.', executable: platform === 'win32' ? `${appName}.exe` : appName, resources: 'resources' };
  }
  const contents = `${appName}.app/Contents`;
  return { app: `${appName}.app`, executable: `${contents}/MacOS/${appName}`, resources: `${contents}/Resources` };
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
 *   awaitingStartup?: boolean,
 *   managedHost?: boolean,
 *   managedHostSwitch?: 'off' | 'on' | 'stop',
 * }} ctx  managedHost:打包时是否传了 --managed-host(包内带 Host);managedHostSwitch:包内切换到 Host 的默认值,没传按 off;awaitingStartup:正式包先不列入 files,启动检查通过后由 startupVerifiedBuildInfo 移入
 */
export function buildBuildInfo(ctx) {
  return {
    schemaVersion: 2,
    product: 'cindy-desktop',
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
    files: ctx.awaitingStartup ? [] : ctx.files,
    unverifiedFiles: ctx.awaitingStartup ? ctx.files : [],
    startup: ctx.awaitingStartup ? { status: 'pending' } : null,
    signing: ctx.signing,
    mcpAppsManual: ctx.versionless ? null : (ctx.mcpAppsManual ?? null),
    vendors: ctx.vendors ?? null,
    managedHost: ctx.managedHost === true,
    managedHostSwitch: ctx.managedHost === true ? (ctx.managedHostSwitch ?? 'off') : null,
  };
}

/**
 * 读 build-info 顶层的 managedHost:旧包没有这个字段,按 false;有就必须是布尔值,否则报错
 * (更新侧据此在下载项上标记是否带 Host,读不懂的值不能悄悄当成 false)。
 * @param {Record<string, any>} info
 * @returns {boolean}
 */
export function readManagedHost(info) {
  if (!('managedHost' in info)) return false;
  if (typeof info.managedHost !== 'boolean') {
    throw new Error(`build-info 的 managedHost 不是布尔值: ${JSON.stringify(info.managedHost)}`);
  }
  return info.managedHost;
}

export function pageManualBuildInfo(bytes) {
  if (!bytes) return null;
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}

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
  readManagedHost(pending);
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
  const known = Object.keys(buildBuildInfo({ files: [], signing: {} }));
  return {
    ...Object.fromEntries(known.filter((key) => key in pending).map((key) => [key, pending[key]])),
    managedHost: readManagedHost(pending),
    files: [],
    unverifiedFiles: files,
    startup: { status: 'pending' },
    signing: { mode: 'developer-id+notarized', signedAt: new Date().toISOString(), signedFrom: unsigned },
  };
}

/**
 * 启动检查与发布前核对的入口校验。build-info 可能来自另一台机器,拼路径用到的字段都必须是固定格式。
 * @param {Record<string, any>} info
 */
export function startupSubject(info) {
  const { platform, arch, region, version } = info;
  if (info.product !== 'cindy-desktop' || info.purpose || info.versionless || typeof version !== 'string' || !isExplicitVersion(version)) {
    throw new Error('只有正式版本的 build-info 需要启动检查');
  }
  if (!SUPPORTED_PLATFORMS.includes(platform) || !PLATFORM_ARCHS[platform].includes(arch)) {
    throw new Error(`build-info 的平台非法: ${JSON.stringify(`${platform}-${arch}`)}`);
  }
  if (!SUPPORTED_REGIONS.includes(region)) throw new Error(`build-info 的 region 非法: ${JSON.stringify(region)}`);
  readManagedHost(info);
  if (info.signing?.mode === 'pending') throw new Error('这是还没签名的包:先在签名机执行 release:sign,再检查签名后的包');
  const status = info.startup?.status;
  if (status !== 'pending' && status !== 'passed') {
    throw new Error('build-info 没有启动检查状态(旧版打包脚本产出),请用当前脚本重新打包');
  }
  const files = status === 'passed' ? info.files : info.unverifiedFiles;
  if (!Array.isArray(files) || !files.length || (status === 'pending' && info.files?.length)) {
    throw new Error('build-info 的文件清单与启动检查状态不符');
  }
  for (const file of files) {
    if (typeof file?.name !== 'string' || !/^[\w.-]+$/.test(file.name) || file.name.startsWith('.') ||
        !/^[0-9a-f]{64}$/.test(file.sha256 ?? '') || !Number.isSafeInteger(file.size)) {
      throw new Error(`build-info 的文件记录非法: ${JSON.stringify(file?.name)}`);
    }
  }
  return { platform, arch, region, version, status, files };
}

export function startupPayload({ platform, files }) {
  const role = platform === 'win32' ? 'hotfix' : 'installer';
  const matches = files.filter((file) => file.role === role);
  if (matches.length !== 1) throw new Error(`build-info 应只有一个 ${role} 文件`);
  return matches[0];
}

export function startupVerifiedBuildInfo(info, record) {
  const { status, files } = startupSubject(info);
  if (status !== 'pending') throw new Error('这个包已经通过启动检查');
  return {
    ...info,
    files,
    unverifiedFiles: [],
    startup: { status: 'passed', ...record, files: files.map(({ name, sha256 }) => ({ name, sha256 })) },
  };
}

/**
 * 发布前核对:已通过启动检查,且磁盘上的文件就是当时检查的那一份。
 * @param {Record<string, any>} info
 * @param {(name: string) => { sha256: string, size: number }} actual
 */
export function assertPublishable(info, actual) {
  const { status, files } = startupSubject(info);
  if (status !== 'passed') throw new Error('这个包还没通过启动检查,不能发布');
  const checked = new Map((info.startup.files ?? []).map((file) => [file.name, file.sha256]));
  for (const file of files) {
    const found = actual(file.name);
    if (found.sha256 !== file.sha256 || found.size !== file.size || checked.get(file.name) !== file.sha256) {
      throw new Error(`${file.name} 与启动检查时的文件不一致,不能发布`);
    }
  }
}

function escapePowerShellSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

export function buildWindowsAuthenticodeAuditCommand(packagedDir, resourcesDir) {
  const pkg = escapePowerShellSingleQuoted(packagedDir);
  const res = escapePowerShellSingleQuoted(resourcesDir);
  return [
    `$rootExes = @(Get-ChildItem -Path '${pkg}' -Recurse -File -Filter *.exe)`,
    `$resourceBins = @(if (Test-Path -LiteralPath '${res}') { Get-ChildItem -Path '${res}' -Recurse -File | Where-Object { $_.Extension -in '.dll','.node' } })`,
    `@($rootExes + $resourceBins) | Get-AuthenticodeSignature | Where-Object { $_.Status -eq 'NotSigned' -or $_.Status -eq 'HashMismatch' } | ForEach-Object { $_.Status.ToString() + ' ' + $_.Path }`,
  ].join('; ');
}

function windowsSystemRoot(env = process.env) {
  const candidates = [
    env.SystemRoot,
    env.SYSTEMROOT,
    ...Object.entries(env)
      .filter(([key]) => key.toLowerCase() === 'systemroot')
      .map(([, value]) => value),
  ];
  for (const value of candidates) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return 'C:\\Windows';
}

export function resolveWindowsSystemTar(env = process.env, exists = fs.existsSync) {
  const candidate = path.win32.join(windowsSystemRoot(env), 'System32', 'tar.exe');
  return exists(candidate) ? candidate : null;
}

export function extractWindowsHotfixZip({
  zipPath,
  destination,
  env = process.env,
  existsSync = fs.existsSync,
  execFileSyncImpl = execFileSync,
  warn = console.warn,
}) {
  const tarPath = resolveWindowsSystemTar(env, existsSync);
  if (tarPath) {
    try {
      execFileSyncImpl(tarPath, ['-xf', zipPath, '-C', destination], { stdio: 'inherit', windowsHide: true });
      return { method: 'tar', executable: tarPath };
    } catch (err) {
      warn(`WARN: native tar.exe failed (${err?.message ?? err}); falling back to PowerShell Expand-Archive`);
    }
  }
  execFileSyncImpl(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; " +
        `Expand-Archive -LiteralPath '${escapePowerShellSingleQuoted(zipPath)}' -DestinationPath '${escapePowerShellSingleQuoted(destination)}' -Force`,
    ],
    { stdio: 'inherit', windowsHide: true },
  );
  return { method: 'powershell', executable: 'powershell' };
}

export function createWindowsHotfixZip({
  packagedDir,
  hotfixZipPath,
  env = process.env,
  existsSync = fs.existsSync,
  readdirSync = fs.readdirSync,
  rmSync = fs.rmSync,
  execFileSyncImpl = execFileSync,
  warn = console.warn,
}) {
  const entries = readdirSync(packagedDir).sort();
  if (entries.length === 0) {
    throw new Error(`packaged directory is empty: ${packagedDir}`);
  }
  rmSync(hotfixZipPath, { force: true });
  const tarPath = resolveWindowsSystemTar(env, existsSync);
  if (tarPath) {
    try {
      execFileSyncImpl(
        tarPath,
        ['-a', '-cf', hotfixZipPath, '-C', packagedDir, '--', ...entries],
        { stdio: 'inherit', windowsHide: true },
      );
      return { method: 'tar', executable: tarPath };
    } catch (err) {
      rmSync(hotfixZipPath, { force: true });
      warn(`WARN: native tar.exe failed (${err?.message ?? err}); falling back to PowerShell Compress-Archive`);
    }
  }
  execFileSyncImpl(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${escapePowerShellSingleQuoted(packagedDir)}\\*' -DestinationPath '${escapePowerShellSingleQuoted(hotfixZipPath)}'`,
    ],
    { stdio: 'inherit', windowsHide: true },
  );
  return { method: 'powershell', executable: 'powershell' };
}

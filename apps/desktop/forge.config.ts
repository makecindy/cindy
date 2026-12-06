import { execSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { rebuild as electronRebuild } from '@electron/rebuild';
import { MakerZIP } from '@electron-forge/maker-zip';
import { PersonalNativeLaunchPlugin } from './forge-personal-launch';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { VitePlugin } from '@electron-forge/plugin-vite';
import type { ForgeArch, ForgeConfig, ForgePlatform } from '@electron-forge/shared-types';
import { CindyMakerDeb, linuxDesktopMimeTypes, stageLinuxBuildInfo } from './forge-linux';
import {
  BRAND_IDENTITY,
  allDeepLinkSchemes,
  brandAppId,
  brandBundleIdPrefix,
  brandExecutableName,
  resolveCindyRegion,
} from '@cindy/maker-shared/brand-identity';
import { preparePackagedNodePty } from './forge-node-pty';
import { prunePackagedRuntime, prunePackagedMigrationSnapshots } from './forge-prune-runtime';
import { copyRuntimeDependencyTrees as copyRuntimeTrees } from './forge-runtime-deps';
import { packagedResourcesPath, stagePackagedThirdPartyNotices } from './forge-third-party-notices';
import { stageMacPermissionLocales } from './forge-mac-locales';
import { stageMacOwnerPromptBundle } from './forge-owner-prompt';
import { stageRemoteDaemonExtraResource } from './forge-remote-daemon';
import {
  swiftTargetTriple,
  swiftTargetTriplesForForgeArch,
} from './src/main/remote-desktop/swiftTarget';
import { READ_SHEET_RUNTIME_PACKAGES } from '../../packages/lizi-mcps/src/cindy-docs/readSheetRuntimeDeps';
import { reviewPdfRuntimePackages } from './src/main/reviewer/reviewPdfRuntimeDeps';
import {
  validateBundledWindowsUpdaterRuntime,
  windowsUpdaterRuntimeExtraResourceForTarget,
} from './src/main/windowsUpdaterPrerequisites';

const _require = createRequire(__filename);
const DESKTOP_PACKAGE_VERSION = (_require('./package.json') as { version: string }).version;
const CINDY_SOURCE_METADATA_PATH = path.join(__dirname, 'resources', 'cindy-source.json');
const REMOTE_DAEMON_RELEASE_DIR = process.env.CINDY_REMOTE_DAEMON_RELEASE_DIR?.trim();
const REMOTE_DAEMON_STAGE = REMOTE_DAEMON_RELEASE_DIR
  ? fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-packaged-remote-daemon-'))
  : undefined;
const REMOTE_DAEMON_RESOURCE = REMOTE_DAEMON_STAGE ? path.join(REMOTE_DAEMON_STAGE, 'remote-daemon') : undefined;
if (REMOTE_DAEMON_STAGE) {
  process.once('exit', () => fs.rmSync(REMOTE_DAEMON_STAGE, { recursive: true, force: true }));
}

function resolveSourceCommit(): string {
  try {
    return execSync('git rev-parse HEAD', { cwd: __dirname, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function formatLocalBuildTime(date = new Date()): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteOffset = Math.abs(offsetMinutes);
  const offsetHours = Math.floor(absoluteOffset / 60);
  const offsetRemainder = absoluteOffset % 60;
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
    `${sign}${pad(offsetHours)}:${pad(offsetRemainder)}`,
  ].join('');
}

/**
 * Stage the source identity file before electron-packager copies extraResource
 * files into the application. It is generated at build time so installed
 * Cindy can identify the exact source checkout that produced it, even when
 * package.json still contains the 0.0.0 placeholder.
 */
function stageCindySourceMetadata(): void {
  const sourceCommit = resolveSourceCommit();
  const builtAt = formatLocalBuildTime();
  fs.writeFileSync(
    CINDY_SOURCE_METADATA_PATH,
    `${JSON.stringify({ sourceCommit, builtAt }, null, 2)}\n`,
    'utf8',
  );
  console.log(
    `[forge:prePackage] staged Cindy source metadata (${sourceCommit || 'unknown commit'})`,
  );
}

function removeCindySourceMetadata(): void {
  fs.rmSync(CINDY_SOURCE_METADATA_PATH, { force: true });
}

// ── 构建期身份(2026-07-17 Cindy 渠道分叉) ─────────────────────────────────────
// 区域默认 global;中国大陆包由发布脚本显式注入 CINDY_AUTH_REGION=cn。appId 随区域
// 派生(com.xd.cindycn / com.xd.cindy),必须与运行时 shared/brandRegion
// (经 vite.main.config 的 VITE_CINDY_AUTH_REGION define 烘焙)同源——AUMID
// 三位一体:NSIS appId = 运行时 setAppUserModelId = 快捷方式 AUMID。
const CINDY_REGION = resolveCindyRegion(
  process.env.CINDY_AUTH_REGION?.trim() || process.env.VITE_CINDY_AUTH_REGION,
);
// 把归一化后的区域回写给 vite 构建(plugin-vite 与 forge 同进程,loadEnv 读
// process.env):防止「只设 CINDY_AUTH_REGION 直跑 forge」时 NSIS appId 用
// global 而 main 烘焙的 CURRENT_APP_ID 落回 cn——AUMID 漂移 = toast 静默丢失。
process.env.VITE_CINDY_AUTH_REGION = CINDY_REGION;
const CINDY_APP_ID = brandAppId(CINDY_REGION);
const CINDY_UTI_PREFIX = brandBundleIdPrefix(CINDY_REGION);
/**
 * 可执行文件基名,按区域派生(cn/global 同值 'Cindy',dev 'CindyDev';
 * 2026-07-26 显示名统一决策,cn/global 文件层双装隔离随之放弃,见
 * brandIdentity.ts executableNameByRegion doc)。运行时 userData 目录由 main
 * 入口按同一区域切换(src/main/regionUserData.ts),两端从 brand-identity
 * 同源派生,cn/global 数据仍分库。
 */
const CINDY_EXE = brandExecutableName(CINDY_REGION);
/** 更新器二进制文件名(cindy-updater.exe)。 */
const UPDATER_EXE = `${BRAND_IDENTITY.updaterName}.exe`;

// discord.js is externalized from the main Vite bundle because its circular
// CommonJS graph crashes when Rollup reorders it. Its dependency tree contains
// version conflicts, so it is copied with parent-relative node_modules layout
// instead of being flattened into the generic runtime dep list below.
const DISCORD_RUNTIME_DEPS = ['discord.js'];

// Workspace 用 pnpm `node-linker=hoisted`，所有依赖都只在根 node_modules/ 下，
// apps/desktop/node_modules/ 里连 symlink 都没建。electron-packager 只扫
// apps/desktop/node_modules/，会漏掉 better-sqlite3 这类原生模块。
// 这里把 better-sqlite3 及其运行时依赖物理拷贝进 packaged app 的 node_modules/,
// 之后针对 packaged buildPath 显式触发 @electron/rebuild —— forge 默认的 rebuild
// 是针对 apps/desktop/node_modules 扫描的，那里是空的，所以我们必须自己来一遍。
// rebuild 完成后 AutoUnpackNativesPlugin 才能在 asar 阶段识别 .node 并 unpack 到
// app.asar.unpacked/ 下。
// `@larksuiteoapi/node-sdk` itself is bundled inline by Vite, but its compiled
// lib does `require("protobufjs/minimal")` which rollup-commonjs can't inline,
// so it survives into the runtime bundle and must be resolvable from the
// packaged app's node_modules. Ship the full protobufjs runtime closure
// (9 `@protobufjs/*` helpers + `long`). protobufjs >=7.6 dropped
// `@protobufjs/inquire` (the eval-based dynamic require was removed in its
// 2026 security fixes) — don't re-add it, resolvePackageDir would throw.
const NATIVE_RUNTIME_DEPS = [
  'better-sqlite3',
  'bindings',
  'file-uri-to-path',
  'protobufjs',
  '@protobufjs/aspromise',
  '@protobufjs/base64',
  '@protobufjs/codegen',
  '@protobufjs/eventemitter',
  '@protobufjs/fetch',
  '@protobufjs/float',
  '@protobufjs/path',
  '@protobufjs/pool',
  '@protobufjs/utf8',
  'long',
  // turndown keeps this require in the bundled browser recipes. Ship its
  // dependency-free DOM implementation so packaged startup can resolve it.
  '@mixmark-io/domino',
  // @parcel/watcher: file-browser 用的 OS 原生 watcher。N-API 模块, 无需
  // electron-rebuild, 但平台特定子包 (@parcel/watcher-{platform}-{arch})
  // 必须跟主包一起进包, 否则运行时 require('@parcel/watcher') 找不到 .node。
  // 子包按当前打包平台决定, 在 bundleNativeDeps 里动态拼。
  // wrapper.js 还运行时 require: picomatch / is-glob / detect-libc。
  '@parcel/watcher',
  'detect-libc',
  'picomatch',
  'is-glob',
  'is-extglob', // is-glob 的运行时依赖
  // sharp (maker-core image-resizer 用): 主包 + libvips wrapper + 当前平台
  // 子包(在 bundleNativeDeps 里动态拼)。sharp 走 prebuilt 二进制路线,
  // 不需要 electron-rebuild — 它通过 N-API 兼容多 ABI, 直接 require 就能用。
  // sharp 0.34+ 的 runtime 闭包: @img/colour (替代老的 color 链) + semver
  // (上面 protobufjs 那块没用到, 这里 sharp/lib/libvips.js 显式 require) +
  // detect-libc (已经在 @parcel/watcher 那块声明过,这里不重复)。
  'sharp',
  '@img/colour',
  'semver',
  // ssh2 (remote-ssh): 主体纯 JS, vite externalizes 整包 + 可选 native dep
  // cpu-features (cpu-features 的 postinstall 默认被 pnpm 忽略, 缺 .node 时
  // ssh2 走纯 JS fallback)。packaged app 需要带 ssh2 主体 + 私钥/认证用的
  // 运行时闭包 (asn1 解 RSA, bcrypt-pbkdf 解加密私钥, 各自的 dep)。
  // cpu-features 故意不带 — 缺它 ssh2 自动 fallback, 带了反而要在每个目标
  // 平台/arch 上单独 build .node, 不值。
  'ssh2',
  'asn1',
  'safer-buffer',
  'bcrypt-pbkdf',
  'tweetnacl',
  // ssh-config (remote-ssh): 解析 ~/.ssh/config。纯 JS 但 vite 不 bundle,
  // 必须随包带运行时 require。
  'ssh-config',
  // ws (codex remote transport, P2): SshDaemonTransport 用 ws/lib/receiver
  // + ws/lib/sender 给 SSH-bridged codex daemon 通道做 WebSocket frame 编解码。
  // 跟 ssh2 / ssh-config 同模式: 纯 JS 主体 vite externalize 后必须随 packaged
  // app 带。bufferutil / utf-8-validate 是可选 native 加速依赖, 缺失自动 fallback
  // 纯 JS, 故不强带。
  'ws',
  // playwright-core (@cindy/browser-control-runtime 的运行时依赖): vendored 浏览器
  // runtime 通过 `require('playwright-core')` 加载它来驱动 act / snapshot / 截图 /
  // 交互等 Playwright 路径。vite externalize 后, packaged app 的 node_modules 只含
  // 本表的包 —— 不带它则打包版任何 Playwright 路径 `Cannot find module 'playwright-core'`
  // (dev 靠 workspace hoist 不暴露)。同 ssh2 纯 JS 模式; 其 dependencies 为空,
  // 无需带运行时闭包。注意: 该 runtime 用 CDP 接管用户已装 Chrome, 不需要
  // playwright 自带的浏览器二进制, 故只带 JS 模块即可。
  'playwright-core',
  // node-pty (RSB 终端 tab 的 PTY 后端): macOS/Windows 使用包内 N-API 预编译件，
  // Linux 通过 electron-rebuild 编译；各平台都必须随 packaged app 带,
  // AutoUnpackNativesPlugin 会把 .node 提取到 app.asar.unpacked/。main 进程通过
  // createRequire 在运行时 require, 不让 vite bundle (见 vite.main.config.ts external)。
  'node-pty',
  // node-addon-api: node-pty 的构建期依赖 (其 dependencies 里唯一一项)。hoisted 布局
  // 下 apps/desktop/node_modules 为空, 若不显式随包带上, electron-rebuild 在 packaged
  // buildPath 里对 node-pty 跑 node-gyp 时, binding.gyp 的 `require('node-addon-api')`
  // 会 Cannot find module 直接炸 (better-sqlite3 不踩是因为它用 bindings 而非 node-addon-api)。
  // header-only, rebuild 后即无用但体积极小, 随包带无妨。
  'node-addon-api',
  // undici (同 @cindy/browser-control-runtime 运行时依赖): vendored runtime 的
  // CDP 网络层 (_generated/leaf/src/infra/net/undici-runtime.ts) 通过
  // `createRequire(...).require('undici')` 懒加载它建 pinned dispatcher —— 任何
  // CDP 路径 (navigate/snapshot/act 等托管 Chrome 起来后) 都会用到。和
  // playwright-core 同因: vite externalize 懒 require、不在本表则 packaged app
  // `Cannot find module 'undici'`(dev 靠 hoist 不暴露)。undici dependencies 为空,
  // 无需带闭包。注: 这是 vendored runtime 里仅有的两个运行时外部 require 之一
  // (另一个是 playwright-core),已全覆盖。
  'undici',
];

/**
 * @parcel/watcher 的 prebuilt 二进制按 platform-arch (在 linux 上还分 glibc/musl)
 * 拆进独立子包, 主包运行时按 process.platform/arch 动态 require。打包时只带
 * 当前平台的子包就够了。
 *
 * 注意: 用 forge afterCopy hook 传进来的 TARGET platform/arch, 不要用
 * process.platform/arch (host) — 跨 arch build (例如 release:mac:arm64 跑在
 * Intel Mac 上) 会打错子包导致目标机器加载 .node 失败。
 */
function parcelWatcherPlatformPkg(platform: string, arch: string): string {
  if (platform === 'linux') {
    return `@parcel/watcher-${platform}-${arch}-glibc`;
  }
  return `@parcel/watcher-${platform}-${arch}`;
}

/**
 * sharp 的 prebuilt 二进制按 platform-arch 拆进 @img/sharp-{platform}-{arch}。
 *
 * 平台差异:
 *   - macOS / Linux: libvips 共享库住在独立的 @img/sharp-libvips-{platform}-{arch} 包,
 *     需要单独跟主包一起打。
 *   - Windows: 没有独立的 libvips 包 — libvips-42.dll / libvips-cpp-*.dll 直接和 .node
 *     一起塞在 @img/sharp-win32-{arch}/lib/ 里。所以只带主包就够了。
 *     (asar.unpack 规则需要单独覆盖这个 dir,见 packagerConfig.asar 注释。)
 *
 * 同 parcelWatcherPlatformPkg: 用 TARGET platform/arch 不用 host, 跨 arch
 * build (release:mac:arm64 on Intel Mac) 才不会打错二进制。
 */
function sharpPlatformPkgs(platform: string, arch: string): string[] {
  const pkgs = [`@img/sharp-${platform}-${arch}`];
  if (platform !== 'win32') {
    pkgs.push(`@img/sharp-libvips-${platform}-${arch}`);
  }
  return pkgs;
}

/**
 * sherpa-onnx-node 按 platform-arch 拆出预编译子包,Windows 子包名用 `win` 而非
 * `win32`。子包里 sherpa-onnx.node 与 onnxruntime / sherpa-onnx-c-api 动态库并排,
 * 必须整目录解包(见 packagerConfig.asar)。同上用 TARGET platform/arch。
 */
function sherpaOnnxRuntimePackages(platform: string, arch: string): string[] {
  const platformName = platform === 'win32' ? 'win' : platform;
  return ['sherpa-onnx-node', `sherpa-onnx-${platformName}-${arch}`];
}

// Locate a package's directory on disk. Some packages ship a strict `exports`
// map that hides the obvious resolve targets:
//   - `long` blocks `./package.json` but exposes a main entry → walk up from
//     the bare specifier resolve.
//   - `@img/sharp-{platform}-{arch}` blocks BOTH `./package.json` AND the bare
//     specifier (no main), but exposes `./package` → resolve that, it points
//     at package.json directly.
// Final fallback: locate via the workspace root's hoisted node_modules path
// (we use pnpm node-linker=hoisted, so every dep lives under root node_modules).
function resolvePackageDir(dep: string, fromDirs?: string[]): string {
  // fromDirs: 从这些目录的视角解析(require.resolve 的 paths 选项)。用于消歧
  // 多版本依赖 —— 例如 node-addon-api 同时存在 1.7.2 (iconv-corefoundation, mac
  // dmg 工具链, 无 `.targets`) 和 7.1.1 (node-pty 需要)。hoisted 布局下 root
  // node_modules 只留一个版本, 若被 1.7.2 占了, 直接 resolve 会拿错版本, node-pty
  // 的 binding.gyp `require('node-addon-api').targets` 会因 undefined 而炸。传
  // node-pty 目录当 fromDirs 就能锁定它实际用的 7.1.1 (nested 或 hoisted 都覆盖)。
  if (fromDirs && fromDirs.length > 0) {
    try {
      return path.dirname(_require.resolve(`${dep}/package.json`, { paths: fromDirs }));
    } catch {
      // ignore, fall through to default resolution
    }
  }
  try {
    return path.dirname(_require.resolve(`${dep}/package.json`, resolveOptions(fromDirs)));
  } catch {
    // ignore, try next strategy
  }
  try {
    // sharp-style: `./package` exports map entry → resolves to package.json
    const pkgJson = _require.resolve(`${dep}/package`, resolveOptions(fromDirs));
    if (pkgJson.endsWith('package.json')) return path.dirname(pkgJson);
  } catch {
    // ignore, try next strategy
  }
  try {
    let dir = path.dirname(_require.resolve(dep, resolveOptions(fromDirs)));
    while (dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.name === dep) return dir;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // ignore, try final filesystem fallback
  }
  // Final fallback: pnpm hoisted layout — every dep is at <repo>/node_modules/<dep>.
  // __dirname is apps/desktop, so repo root is two levels up.
  const hoisted = path.join(__dirname, '..', '..', 'node_modules', dep);
  if (fs.existsSync(path.join(hoisted, 'package.json'))) return hoisted;
  throw new Error(`[forge] cannot locate package dir for "${dep}"`);
}

function resolveOptions(fromDirs?: string[]): { paths: string[] } | undefined {
  return fromDirs && fromDirs.length > 0 ? { paths: fromDirs } : undefined;
}

function copyDiscordRuntimeDeps(destModules: string): void {
  copyRuntimeDependencyTrees(DISCORD_RUNTIME_DEPS, destModules);
}

function copyRuntimeDependencyTrees(deps: readonly string[], destModules: string): void {
  copyRuntimeTrees(deps, destModules, resolvePackageDir);
}

/**
 * sqlite-vec の loadable 拡張バイナリ（vec0.dylib / vec0.dll）を buildPath にコピー。
 * target platform のファイルだけコピーして asar.unpack で展開させる。
 * asar 内のパス: native/sqlite-vec/{platform}-{arch}/vec0.{ext}
 * 展開後パス:    app.asar.unpacked/native/sqlite-vec/{platform}-{arch}/vec0.{ext}
 */
function copySqliteVecBinary(buildPath: string, targetPlatform: string, targetArch: string): void {
  const ext =
    targetPlatform === 'win32' ? 'vec0.dll' : targetPlatform === 'linux' ? 'vec0.so' : 'vec0.dylib';
  const platformDir = `${targetPlatform}-${targetArch}`;
  const src = path.join(__dirname, 'native', 'sqlite-vec', platformDir, ext);
  if (!fs.existsSync(src)) {
    console.warn(`[forge:afterCopy] sqlite-vec binary not found at ${src}, skipping`);
    return;
  }
  const dst = path.join(buildPath, 'native', 'sqlite-vec', platformDir);
  fs.mkdirSync(dst, { recursive: true });
  fs.copyFileSync(src, path.join(dst, ext));
  console.log(`[forge:afterCopy] sqlite-vec ${platformDir}/${ext} -> ${dst}`);
}

function bundleNativeDeps(buildPath: string, targetPlatform: string, targetArch: string): void {
  const destModules = path.join(buildPath, 'node_modules');
  fs.mkdirSync(destModules, { recursive: true });
  // 静态列表 + 当前 TARGET 平台的 @parcel/watcher 子包 + 当前 TARGET 平台的
  // sharp 子包对(动态拼)。target 由 forge afterCopy 传入, 跨 arch build 才能
  // 选对 .node / .dylib / .dll。
  const deps = [
    ...NATIVE_RUNTIME_DEPS,
    parcelWatcherPlatformPkg(targetPlatform, targetArch),
    ...sharpPlatformPkgs(targetPlatform, targetArch),
    // Reviewer PDF utility 的 canvas wrapper 由 Vite externalize；正式包必须
    // 同时带 wrapper 与目标平台的预编译 binding，不能依赖 workspace hoist。
    ...reviewPdfRuntimePackages(targetPlatform, targetArch),
    // loudness 只在 Windows 用 (录音时静音)。它的 Win 后端是个捆绑的 .exe,
    // 必须运行时按 __dirname 找 — 所以走 NATIVE_RUNTIME_DEPS 这条路, 不让 vite
    // bundle。Mac/Linux 完全不带, 避免拖入 execa 这条无用依赖链。
    ...(targetPlatform === 'win32' ? ['loudness'] : []),
    // 语音「只识别我的声音」的推理库：JS 主包 + 目标平台的预编译子包
    // (.node 与 onnxruntime 动态库同目录,整目录 asar.unpack)。
    ...sherpaOnnxRuntimePackages(targetPlatform, targetArch),
  ];
  // node-addon-api 必须解析成 node-pty 实际依赖的那一版 (7.x, 有 `.targets`),
  // 不能让它退化到 root 可能 hoist 的 1.7.2。以 node-pty 目录为解析起点。
  const nodePtyDir = resolvePackageDir('node-pty');
  for (const dep of deps) {
    const src =
      dep === 'node-addon-api' ? resolvePackageDir(dep, [nodePtyDir]) : resolvePackageDir(dep);
    const dst = path.join(destModules, dep);
    // Scoped packages (`@protobufjs/aspromise`) need their `@scope` parent
    // dir created before cpSync — cpSync only mkdir's the leaf.
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true, dereference: true });
    console.log(`[forge:afterCopy] bundled native dep: ${dep} <- ${src}`);
  }
  copyDiscordRuntimeDeps(destModules);
  copyRuntimeDependencyTrees(READ_SHEET_RUNTIME_PACKAGES, destModules);
}

// better-sqlite3 仍按 Electron ABI 重编。node-pty 在 macOS/Windows 使用 npm 包内
// 的 N-API 预编译件；缺件意味着依赖不完整，不能悄悄转入源码编译。Linux 继续重编。
async function rebuildNativeDepsInPackage(
  buildPath: string,
  electronVersion: string,
  platform: string,
  arch: string,
): Promise<void> {
  const nodePty = preparePackagedNodePty(buildPath, platform, arch);
  const modules = ['better-sqlite3'];
  if (nodePty.rebuild) modules.push('node-pty');
  console.log(
    `[forge:afterCopy] rebuilding native modules (${modules.join(', ')}) for Electron ${electronVersion} (${arch})...`,
  );
  await electronRebuild({
    buildPath,
    electronVersion,
    arch,
    force: true,
    onlyModules: modules,
  });
  const sqliteNative = path.join(
    buildPath,
    'node_modules',
    'better-sqlite3',
    'build',
    'Release',
    'better_sqlite3.node',
  );
  if (!fs.existsSync(sqliteNative)) {
    throw new Error(`[forge:afterCopy] rebuild reported success but ${sqliteNative} is missing`);
  }
  const ptyNative = nodePty.nativePath;
  if (!fs.existsSync(ptyNative)) {
    throw new Error(`[forge:afterCopy] node-pty native module missing: ${ptyNative}`);
  }

  // node-pty 被整目录纳入 asar.unpack（为放出 spawn-helper / winpty 等运行时二进制），
  // 但 node-gyp 重编会在 build/Release/obj.target/ 留下 .o 编译中间产物（也是 Mach-O）。
  // 若随目录一起解包进 app.asar.unpacked，macOS 发版/公证签名脚本（release-macos.mjs /
  // publish-macos.mjs 的"凡 Mach-O 就签"）会去 codesign/notarize 这些不可签名的
  // relocatable object，弄崩整条签名。打 asar 前先删掉这些中间产物，只留运行时真正需要的
  // pty.node / spawn-helper / winpty 等（#443 review P1）。better-sqlite3 不受影响：它只有
  // .node 被 AutoUnpackNativesPlugin 解包，整目录仍在 asar 内，obj.target 不会被签。
  const ptyObjTarget = path.join(
    buildPath,
    'node_modules',
    'node-pty',
    'build',
    'Release',
    'obj.target',
  );
  if (fs.existsSync(ptyObjTarget)) {
    fs.rmSync(ptyObjTarget, { recursive: true, force: true });
    console.log(`[forge:afterCopy] pruned node-gyp intermediates: ${ptyObjTarget}`);
  }

  console.log(`[forge:afterCopy] rebuild ok: ${sqliteNative}, ${ptyNative}`);
  prunePackagedRuntime(buildPath);
}

const isDev =
  process.env.NODE_ENV !== 'production' &&
  !process.argv.includes('make') &&
  !process.argv.includes('package');
const usePrebuiltPersonalInterface = isDev && /^[a-f0-9]{64}$/.test(process.env.CINDY_PERSONAL_ASSET_DIGEST ?? '') &&
  !!process.env.CINDY_PERSONAL_GENERATION && !!process.env.CINDY_PERSONAL_MONITOR_DIR;
const isWin = process.platform === 'win32';

/**
 * Build cindy-updater (Rust + Tauri) and copy the release binary into
 * resources/. Runs once per `forge package` / `make` invocation, so
 * `pnpm build` / `pnpm release:win` always ship the latest updater.
 *
 * Skipped on non-Windows hosts (the updater is currently Win-only).
 * Hard-fails if cargo is missing or the build errors — we'd rather break
 * the release than ship a stale updater.
 */
function buildCindyUpdater(): void {
  if (process.platform !== 'win32') return;
  console.log(`[forge:prePackage] Building ${UPDATER_EXE} (Rust + Tauri)...`);

  const updaterRoot = path.join(__dirname, 'cindy-updater', 'src-tauri');
  if (!fs.existsSync(updaterRoot)) {
    throw new Error(`[forge] cindy-updater source missing at ${updaterRoot}`);
  }

  // winget-installed Rust may not be on PATH in this shell session, fall
  // back to the well-known per-user install location.
  const cargoBin = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, '.cargo', 'bin', 'cargo.exe')
    : 'cargo';
  const cargo = fs.existsSync(cargoBin) ? cargoBin : 'cargo';

  const t0 = Date.now();
  const r = spawnSync(
    cargo,
    ['build', '--release', '--manifest-path', path.join(updaterRoot, 'Cargo.toml')],
    { stdio: 'inherit' },
  );
  if (r.error) {
    throw new Error(`[forge] failed to invoke cargo (${cargo}): ${r.error.message}`);
  }
  if (r.status !== 0) {
    throw new Error(`[forge] cargo build --release failed with exit code ${r.status}`);
  }

  const builtExe = path.join(updaterRoot, 'target', 'release', UPDATER_EXE);
  const destExe = path.join(__dirname, 'resources', UPDATER_EXE);
  if (!fs.existsSync(builtExe)) {
    throw new Error(`[forge] cargo build succeeded but ${builtExe} is missing`);
  }

  // 替换 exe 内嵌 manifest, 声明 SupportedOS=Vista+ 让 Windows 跳过 PCA
  // (程序兼容性助手) 启发式——否则 exe 名带 "update" 会被 PCA 误判为
  // "安装失败的安装程序", 弹"可能未正确安装此程序"对话框。
  // 走 mt.exe 后处理而不是 build.rs 嵌资源, 是因为 tauri-build 自己已经
  // 在 ID 1 嵌了一个 manifest, 第二个 manifest 会触发 CVT1100。mt.exe
  // -outputresource:xxx;#1 直接覆盖 ID 1 那个, 不冲突。
  patchUpdaterManifest(builtExe);

  fs.copyFileSync(builtExe, destExe);
  const sizeMb = (fs.statSync(destExe).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] ${UPDATER_EXE} → ${destExe} (${sizeMb} MB, ${Date.now() - t0}ms)`,
  );
}

/**
 * 在 Windows SDK 安装目录里找 mt.exe (manifest tool)。优先用最新版 SDK 的
 * x64 版本; 找不到时给清晰的错(让构建机至少装一次 Win10 SDK)。
 */
function findMtExe(): string {
  const candidates = [
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin',
    'C:\\Program Files\\Windows Kits\\10\\bin',
  ];
  for (const base of candidates) {
    if (!fs.existsSync(base)) continue;
    // 子目录形如 10.0.22621.0, 取版本号最大的
    const versions = fs
      .readdirSync(base)
      .filter((d) => /^10\.\d+\.\d+\.\d+$/.test(d))
      .sort()
      .reverse();
    for (const v of versions) {
      const mt = path.join(base, v, 'x64', 'mt.exe');
      if (fs.existsSync(mt)) return mt;
    }
    // 老 SDK 直接放 bin\x64 下没版本号子目录
    const flat = path.join(base, 'x64', 'mt.exe');
    if (fs.existsSync(flat)) return flat;
  }
  throw new Error(
    '[forge] mt.exe not found. Install Windows 10/11 SDK and ensure ' +
      '"C:\\Program Files (x86)\\Windows Kits\\10\\bin\\<ver>\\x64\\mt.exe" exists.',
  );
}

function patchUpdaterManifest(exePath: string): void {
  const manifestPath = path.join(__dirname, 'cindy-updater', 'src-tauri', 'cindy-updater.manifest');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`[forge] manifest missing at ${manifestPath}`);
  }
  const mt = findMtExe();
  // -outputresource:<exe>;#1 — 替换 exe 里资源 ID 1 (RT_MANIFEST), 不新增。
  // tauri-build 已经塞过一个默认 manifest 在 ID 1, 这步把它换成我们的版本。
  const r = spawnSync(mt, ['-nologo', '-manifest', manifestPath, `-outputresource:${exePath};#1`], {
    stdio: 'inherit',
  });
  if (r.error) throw new Error(`[forge] mt.exe spawn failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`[forge] mt.exe exited ${r.status} when patching manifest`);
  console.log(`[forge:prePackage] manifest patched into ${UPDATER_EXE} (PCA bypass)`);
}

/**
 * 递归收集目录下所有 .exe 的绝对路径（目录不存在返回空数组）。用于给 node-pty
 * 这类内部布局随重编 / 版本变化的原生依赖做"按需签名"，不硬编码易漂的子路径。
 */
function collectExeFilesRecursively(dir: string): string[] {
  const out: string[] = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectExeFilesRecursively(full));
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.exe')) out.push(full);
    }
  } catch {
    // 目录不存在（非 Windows 包 / node-pty 未解包）——返回空
  }
  return out;
}

/**
 * 用外部签名命令签单个 exe。命令模板来自 CINDY_WIN_SIGN_CMD 环境变量,其中的
 * `{file}` 占位符会被替换为目标 exe 的绝对路径(发布方在自己的构建环境注入,
 * 例如接 signtool 或自建签名服务;仓库本身不绑定任何签名实现)。
 * postPackage 的包内 exe 循环 与 NSIS maker 的 customSign
 * (installer + uninstaller) 共用这一处,签名逻辑单点、不 fork。
 * 失败即抛（调用方 postPackage / customSign 会让整个 make 失败,避免发出漏签包）。
 */
function signOneExeWithExternalCommand(exePath: string, commandTemplate: string): void {
  const command = commandTemplate.replaceAll('{file}', `"${exePath}"`);
  console.log(`[forge:sign] signing ${path.basename(exePath)}...`);
  const r = spawnSync(command, { stdio: 'inherit', shell: true });
  if (r.error) throw new Error(`[forge:sign] sign command spawn failed: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(`[forge:sign] sign command exited ${r.status} for ${exePath}`);
}

/**
 * 把 packaged 目录内的所有 .exe 都用外部签名命令签一遍。
 * 触发时机：electron-forge 的 postPackage（package 完、makers 跑前），所以
 * NSIS Setup.exe 拿到的、以及 publish 阶段从 packagedDir 打的热更 ZIP 拿到的，
 * 都是已签名版本——彻底解决 hot-update 后 spawn updater EACCES 的问题
 * (Win 严格策略机器拒绝从 %TEMP% 启动未签名 exe)。
 *
 * NSIS 安装器自身(Setup.exe)与卸载器(Uninstall <App>.exe)不在这里签——它们由
 * makers 阶段生成,由 getAppBuilderConfig 的 win.sign(customSign)统一签,同样走
 * signOneExeWithExternalCommand。见 makers 定义处注释。
 *
 * 没有 CINDY_WIN_SIGN_CMD 时静默跳过，不影响本地 dev / 无签名环境的 packaging。
 */
function signPackagedExes(buildPath: string): void {
  if (process.platform !== 'win32') return;
  const signCmd = process.env.CINDY_WIN_SIGN_CMD;
  if (!signCmd) {
    console.log('[forge:postPackage] CINDY_WIN_SIGN_CMD not set — skipping exe signing');
    return;
  }

  // 路径写死：跟 forge 的 packagerConfig.extraResource + Electron 输出布局对齐。
  // 新增第三方 exe 时往这里加一行即可。
  //
  // postPackage 时 buildPath 是 packaged 后的最终目录(asar 已经打完),所以
  // 第三方 exe 通过 asar.unpack 释放的路径前缀是 resources/app.asar.unpacked/...
  // 跟 extraResource 注入的(resources/...)不一样,别搞混。
  // loudness 自带的 .exe 也在这里签:不签的话企业 EDR / Smart App Control 可能
  // 把它当未知未签名第三方进程拦下,影响"录音时静音"功能。
  const exes = [
    path.join(buildPath, `${CINDY_EXE}.exe`),
    path.join(buildPath, 'resources', UPDATER_EXE),
    path.join(
      buildPath,
      'resources',
      'app.asar.unpacked',
      'node_modules',
      'loudness',
      'impl',
      'windows',
      'adjust_get_current_system_volume_vista_plus.exe',
    ),
  ];

  // node-pty 在 Windows 上通过 spawn winpty-agent.exe / conpty/OpenConsole.exe 驱动
  // PTY。自本次把 node-pty 纳入 asar.unpack 后，这些非 .node 的 PE 可执行文件会被释放
  // 到 app.asar.unpacked，但和上面的 loudness.exe 一样需要签名——否则企业 EDR / Smart
  // App Control 会把未签名第三方进程拦下，导致终端启动失败。node-pty 内部布局
  // （build/Release vs prebuilds、conpty 子目录）随重编 / 版本变化，这里递归扫描按需
  // 签，避免硬编码易漂的子路径。
  exes.push(
    ...collectExeFilesRecursively(
      path.join(buildPath, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty'),
    ),
    // 递归整个 resources/tools（extraResource 注入的第三方 CLI）：覆盖
    // android-platform-tools/adb.exe + ripgrep/rg.exe + 未来新增的 tool exe。
    // 之前只递归了 android-platform-tools,漏了 ripgrep/rg.exe——rg 与 adb 同为
    // 未签名第三方 exe,会被运行时 spawn(项目内 grep/search),未签同样被严格策略 /
    // EDR 拦。扩到整个 tools/ 一次覆盖,新增工具免维护。
    ...collectExeFilesRecursively(path.join(buildPath, 'resources', 'tools')),
  );

  for (const exe of exes) {
    if (!fs.existsSync(exe)) {
      console.warn(`[forge:postPackage] skip (missing): ${exe}`);
      continue;
    }
    signOneExeWithExternalCommand(exe, signCmd);
  }
}

/**
 * macOS 打包显示名(与 win32metadata 同构):packaged 后把
 * .app 的 Info.plist 里 CFBundleDisplayName 写成 BRAND_IDENTITY.displayName——Dock 名、Cmd+Tab、
 * Finder、系统通知读的都是它(显示优先级 CFBundleDisplayName > CFBundleName)。
 *
 * ⚠️ 绝不能改 CFBundleName:Electron 启动时用主 app 的 CFBundleName 拼
 * `Frameworks/<CFBundleName> Helper.app` 查找 Helper(electron_main_delegate_mac.mm,
 * 唯一 fallback 是 'Electron Helper.app'),而 Helper 目录名跟随 packager name
 * (区域派生:cn/global 'Cindy' / dev 'CindyDev')。把 CFBundleName 改成
 * 与 Helper 目录不一致的值会让包启动即 FATAL "Unable to find helper app"
 * (SIGTRAP;2026-07-21 dev region smoke 实踩)。
 * 代价:菜单栏粗体标题取自 CFBundleName 且运行时改不了,dev 构建上显示
 * CindyDev 而非 Cindy——cn/global(packager 已写 Cindy)不受影响,可接受。
 *
 * 为什么在 postPackage 改而不是 packagerConfig:electron-packager 在
 * updatePlistFiles 里先合并 extendInfo、后用 appName/executableName 覆写
 * CFBundleName / CFBundleDisplayName,extendInfo 改不动这两个键;而给
 * packagerConfig.name 设 'Cindy' 会连 .app 目录名一起改,踩标识符红线。
 *
 * 历史沿革:本步骤诞生于身份翻转前(当时 .app/CFBundleExecutable/bundle id/
 * userData 均为 xdt-maker 系,这里是唯一的显示名来源)。2026-07-17 身份翻转后
 * cn 构建的 packager 本身就会把 CFBundleName/CFBundleDisplayName 写成 Cindy,
 * 对 cn 是冗余兜底;2026-07-26 global exe 名与 cn 统一为 'Cindy' 后 global
 * 同样只是冗余兜底;dev 构建的 packager name 仍是 'CindyDev',本步骤把
 * Dock 名、Cmd+Tab、系统通知的**显示层**统一为各区共用的品牌显示名,
 * 对 dev 是显示名的唯一来源。正式签名/公证(外部发布流程)发生在
 * postPackage 之后,本改动会被签名一起封印,不存在破坏签名问题。
 */
function applyMacPackagedDisplayName(buildPath: string, platform: string): void {
  if (platform !== 'darwin') return;
  const apps = fs.readdirSync(buildPath).filter((n) => n.endsWith('.app'));
  for (const appDir of apps) {
    const plistPath = path.join(buildPath, appDir, 'Contents', 'Info.plist');
    if (!fs.existsSync(plistPath)) {
      throw new Error(`[forge:postPackage] Info.plist missing at ${plistPath}`);
    }
    // 只改 CFBundleDisplayName;CFBundleName 必须保持 packager name 原值,
    // 否则 Electron 找不到 Helper app(见函数头 ⚠️)。
    const key = 'CFBundleDisplayName';
    const displayName = BRAND_IDENTITY.displayName;
    const plutil = '/usr/bin/plutil';
    const keyType = spawnSync(plutil, ['-type', key, '--', plistPath], { encoding: 'utf8' });
    if (keyType.status !== 0 && keyType.status !== 1) {
      const detail = keyType.error?.message || keyType.signal || `exit ${keyType.status}`;
      throw new Error(`[forge:postPackage] plutil could not check ${key} in ${plistPath}: ${detail}`);
    }
    // 缺键时显式插入。损坏或不可读的 plist 会在写入时报错。
    const operation = keyType.status === 0 ? '-replace' : '-insert';
    const result = spawnSync(plutil, [operation, key, '-string', displayName, '--', plistPath], {
      encoding: 'utf8',
    });
    if (result.status !== 0) {
      const detail =
        result.error?.message || result.stderr?.trim() || result.stdout?.trim() ||
        result.signal || `exit ${result.status}`;
      throw new Error(`[forge:postPackage] plutil ${operation} failed for ${key} in ${plistPath}: ${detail}`);
    }
    console.log(`[forge:postPackage] mac display name → ${displayName} (${appDir}/Contents/Info.plist)`);
  }
}

function readMacExecutableEntitlements(exePath: string): Buffer | undefined {
  const result = spawnSync('codesign', ['--display', '--entitlements', '-', '--xml', exePath], {
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) throw result.error;
  if (result.status === 0) return result.stdout.length > 0 ? result.stdout : undefined;

  const stderr = result.stderr.toString().trim();
  if (result.status === 1 && stderr.endsWith(': code object is not signed at all')) return undefined;
  throw new Error(
    `[forge:postPackage] Failed to read macOS entitlements (${exePath}): ${stderr || result.signal || result.status}`,
  );
}

/**
 * Give each packaged macOS app its own deterministic Mach-O LC_UUID before
 * signing. Prebuilt Electron shares one stock LC_UUID across apps of the same
 * Electron release; macOS Local Network privacy (nehelper) tracks executables
 * by LC_UUID as well as bundle ID, so colliding with stock Electron.app or
 * another Electron app causes macOS to suppress the one-time permission prompt
 * and omit Cindy from System Settings > Local Network (verified 2026-11-26).
 */
async function applyMacUniqueExecutableUuid(buildPath: string, platform: string): Promise<void> {
  if (platform !== 'darwin') return;
  // Release builds without a pre-signing smoke test let finishDarwin sign the
  // nested code before sealing the outer app. Forge's intermediate app can be unsigned.
  const shouldResign =
    process.platform === 'darwin' && process.env.CINDY_FORGE_DEFER_MAC_SIGNING !== '1';
  const { deriveMacAppMachoUuid, patchMachoUuid } = await import('../../scripts/macos-macho-uuid.mjs');
  const electronVersion = (_require('electron/package.json') as { version: string }).version;
  const apps = fs.readdirSync(buildPath).filter((n) => n.endsWith('.app'));
  for (const appDir of apps) {
    const exePath = path.join(buildPath, appDir, 'Contents', 'MacOS', CINDY_EXE);
    if (!fs.existsSync(exePath)) {
      throw new Error(`[forge:postPackage] macOS executable missing at ${exePath}`);
    }
    // Patching LC_UUID invalidates the signature that carries the original entitlements.
    const entitlements = shouldResign ? readMacExecutableEntitlements(exePath) : undefined;
    const nextUuid = deriveMacAppMachoUuid(CINDY_APP_ID, electronVersion);
    const { previous, uuid } = patchMachoUuid(exePath, nextUuid);
    if (shouldResign) {
      // Refresh the local ad-hoc signature so unsigned `forge package` outputs
      // stay launchable on Apple silicon; external release signing seals it again.
      const args = ['--force', '--sign', '-'];
      const tempDir = entitlements
        ? fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mac-entitlements-'))
        : undefined;
      try {
        if (tempDir && entitlements) {
          const entitlementsPath = path.join(tempDir, 'entitlements.plist');
          fs.writeFileSync(entitlementsPath, entitlements, { mode: 0o600 });
          args.push('--entitlements', entitlementsPath);
        }
        const resign = spawnSync('codesign', [...args, exePath]);
        if (resign.error) throw resign.error;
        if (resign.status !== 0) {
          const detail = resign.stderr.toString().trim() || resign.signal || resign.status;
          throw new Error(
            `[forge:postPackage] ad-hoc codesign failed after LC_UUID patch (${exePath}): ${detail}`,
          );
        }
      } finally {
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }
    console.log(
      `[forge:postPackage] mac LC_UUID ${previous.join(',')} → ${uuid} (${appDir}/Contents/MacOS/${CINDY_EXE})`,
    );
  }
}

/**
 * macOS Live Activity (Agent Island in the system Dynamic Island). `build.mjs` skips
 * every step unless the macOS 27.3 SDK and Apple silicon are available, so older
 * toolchains still package the app without it. The widget extension needs its own
 * App Sandbox entitlements: release signing must sign
 * `Contents/PlugIns/CindyAgentActivity.appex` with
 * `native/agent-island/live-activity/extension.entitlements` before the app.
 */
function runAgentActivityBuild(args: string[]): void {
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, 'native/agent-island/live-activity/build.mjs'), ...args],
    { stdio: 'inherit' },
  );
  if (result.error || result.status !== 0) throw new Error('macOS Live Activity build failed');
}

function installMacAgentActivityExtension(buildPath: string, platform: string, arch: string): void {
  if (platform !== 'darwin' || process.platform !== 'darwin') return;
  for (const appDir of fs.readdirSync(buildPath).filter((n) => n.endsWith('.app'))) {
    runAgentActivityBuild(['extension', path.join(buildPath, appDir), arch]);
  }
}

/**
 * macOS desktop widgets (subscription quota, daily usage). `build.mjs` skips every step
 * without the macOS 14 SDK. The extension's entitlements (App Sandbox and its read-only
 * data folder) are written per app id at install; release signing keeps them.
 */
function runDesktopWidgetsBuild(args: string[]): void {
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, 'native/desktop-widgets/build.mjs'), ...args],
    { stdio: 'inherit' },
  );
  if (result.error || result.status !== 0) throw new Error('macOS desktop widgets build failed');
}

function installMacDesktopWidgetsExtension(buildPath: string, platform: string, arch: string): void {
  if (platform !== 'darwin' || process.platform !== 'darwin') return;
  for (const appDir of fs.readdirSync(buildPath).filter((n) => n.endsWith('.app'))) {
    runDesktopWidgetsBuild(['extension', path.join(buildPath, appDir), arch]);
  }
}

function targetPlatformKey(targetPlatform: string, targetArch: string): string {
  return `${targetPlatform}-${targetArch}`;
}

function readForgeTargetArg(name: 'platform' | 'arch'): string | null {
  const flag = `--${name}`;
  const argv = process.argv;
  const idx = argv.indexOf(flag);
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
  const inline = argv.find((arg) => arg.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  return null;
}

function requestedTargetPlatform(): string {
  return process.env.ELECTRON_FORGE_PLATFORM || readForgeTargetArg('platform') || process.platform;
}

function requestedTargetArch(): string {
  return process.env.ELECTRON_FORGE_ARCH || readForgeTargetArg('arch') || process.arch;
}

function ripgrepBinaryName(targetPlatform: string): string {
  return targetPlatform === 'win32' ? 'rg.exe' : 'rg';
}

function stageRipgrep(targetPlatform: string, targetArch: string): void {
  const key = targetPlatformKey(targetPlatform, targetArch);
  const file = ripgrepBinaryName(targetPlatform);
  const src = path.join(__dirname, '..', 'ripgrep-bin', key, file);
  const destDir = path.join(__dirname, 'resources', 'tools', 'ripgrep');
  const dest = path.join(destDir, file);

  // ripgrep 不再进 git/LFS 且 apps/ripgrep-bin/ 现在被 gitignore、会跨 pin 升级残留在本地——
  // 因此无条件经 ensure 脚本保证目标平台是 tools/ripgrep/latest.json 的 pin 版本：标记命中则快速跳过，
  // 缺失/不匹配/仍是旧二进制或 LFS pointer 则刷新。只判 fs.existsSync 会把陈旧 rg 直接打进包。
  const ensureScript = path.join(__dirname, '..', '..', 'scripts', 'ensure-agent-binaries.mjs');
  console.log(`[forge:prePackage] ensuring pinned ripgrep ${key} via ${ensureScript}...`);
  const r = spawnSync(process.execPath, [ensureScript, '--kinds=ripgrep', `--platform=${key}`], {
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    throw new Error(
      `[forge] failed to ensure pinned ripgrep ${key}; run "pnpm update:ripgrep" before packaging`,
    );
  }
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] ripgrep still missing at ${src} after ensure`);
  }

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(src, dest);
  if (targetPlatform !== 'win32') {
    fs.chmodSync(dest, 0o755);
  }

  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(`[forge:prePackage] ripgrep ${key} -> ${dest} (${sizeMb} MB)`);
}

function extraResourcesForTarget(targetPlatform: string): string[] {
  const base = [
    'resources/icon.png',
    'resources/cindy-source.json',
    'resources/cindy-version-protocol.json',
    // Input bytes for upgrading retired preset avatars to ordinary managed images.
    'resources/legacy-teammate-avatars',
    // Bundled preset artwork main draws outside the renderer (Agent Island companion avatars).
    'resources/companion-preset-avatars',
    'resources/teammate-portrait-gallery.png',
    // Cindy-owned Agent Skills are materialized under userData on startup.
    'resources/system-skills',
    // Bundled Bot Market teammate packages; packaged builds read them from process.resourcesPath (bot-import/host.ts).
    'resources/bot-packages',
    'resources/tools',
    'drizzle',
    'resources/cc-manager',
    'resources/anthropic-compat-proxy',
    'resources/remote-file-service',
    // 自建中转单文件:「部署到我的服务器」经 SSH 上传到用户服务器运行。
    'resources/device-link-relay',
    // V2 transport core, loaded by the trusted Main host and shared across connections.
    'resources/agent-net',
    // .cindy 发布者/审核 Ed25519 公钥信任表(私钥永不进客户端)。
    'resources/ghost-trust.json',
    // 远端 pi manager bundle(Node 单例 daemon,SSH remote 会话的进程持有器)。
    'resources/pi-manager',
    // 第三方开源声明,由 scripts/generate-third-party-notices.mjs 生成
    // (pnpm licenses:generate),随安装包分发以满足各开源协议的署名义务。
    'resources/THIRD-PARTY-NOTICES.txt',
    // 非开源 / source-available / 商业条款组件单列,避免与开源包数量混淆。
    'resources/THIRD-PARTY-RESTRICTED.txt',
  ];
  if (REMOTE_DAEMON_RESOURCE) base.push(REMOTE_DAEMON_RESOURCE);

  const windowsUpdaterRuntimeResource = windowsUpdaterRuntimeExtraResourceForTarget(targetPlatform);
  if (windowsUpdaterRuntimeResource) {
    base.unshift(
      `resources/${UPDATER_EXE}`,
      'resources/windows-installation-version.ps1',
      windowsUpdaterRuntimeResource,
    );
  }

  // macOS 「帮助 → 安装到命令行」symlink 的目标脚本(<App>/Contents/Resources/cli/cindy)。
  // 仅 darwin 有此功能,其它平台不打进包。exec 位由 git 跟踪,extraResource 拷贝时保留。
  if (targetPlatform === 'darwin') {
    base.push('resources/cli');
    // 「设置 → 外观 → Dock 图标」运行期交给 app.dock.setIcon 的圆角 PNG。
    base.push('resources/icon-dock.png', 'resources/app-icons');
  }
  if (targetPlatform === 'linux') base.push('resources/linux');

  return base;
}

function assertRealAndroidPlatformTool(filePath: string): void {
  if (!fs.existsSync(filePath)) {
    throw new Error(`[forge] bundled Android platform-tools file missing at ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size < 4096) {
    const prefix = fs.readFileSync(filePath, 'utf8').slice(0, 128);
    if (prefix.includes('git-lfs.github.com/spec/v1')) {
      throw new Error(
        `[forge] bundled Android platform-tools file is a Git LFS pointer; run "git lfs pull": ${filePath}`,
      );
    }
    throw new Error(
      `[forge] bundled Android platform-tools file is unexpectedly small (${stat.size} bytes): ${filePath}`,
    );
  }
}

function validateAndroidPlatformToolsSource(srcDir: string, targetPlatform: string): void {
  if (targetPlatform === 'win32') {
    for (const file of ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']) {
      assertRealAndroidPlatformTool(path.join(srcDir, file));
    }
    return;
  }

  assertRealAndroidPlatformTool(path.join(srcDir, 'adb'));
}

/**
 * Windows 打包前把 Android platform-tools 的三个二进制按 pin 版本就位。
 *
 * 它们(6.5MB)不入仓:公开仓每次 clone 与每次 CI checkout(ci.yml 的 lfs: true)都会
 * 把 LFS 对象下一遍,免费带宽额度耗尽后 clone 与 CI 会一起硬失败。脚本幂等 ——
 * 已就位且 sha256 匹配时直接跳过、不碰网络;无外网的打包机见脚本内的离线出路。
 */
function ensureAndroidPlatformToolsBinaries(key: string): void {
  const script = path.join(__dirname, 'scripts', 'ensure-android-platform-tools.mjs');
  const r = spawnSync(process.execPath, [script, `--platform-key=${key}`], { stdio: 'inherit' });
  if (r.error) {
    throw new Error(`[forge] failed to invoke ${script}: ${r.error.message}`);
  }
  if (r.status !== 0) {
    throw new Error(
      `[forge] Android platform-tools ${key} 未能就位(exit ${r.status})——见上方脚本输出的离线出路。`,
    );
  }
}

function stageAndroidPlatformTools(targetPlatform: string, targetArch: string): void {
  const key = targetPlatformKey(targetPlatform, targetArch);
  const srcDir = path.join(__dirname, '..', 'android-platform-tools-bin', key);
  const destDir = path.join(__dirname, 'resources', 'tools', 'android-platform-tools', key);

  // win32 的二进制不入仓,先按 pin 版本下载/校验。注意不能靠 srcDir 是否存在来判断
  // 二进制在不在 —— 同目录的 NOTICE.txt 与 source.properties 是有意入仓的文本
  // (许可清单与版本 pin 都读它们),所以目录一直存在。
  if (targetPlatform === 'win32') {
    ensureAndroidPlatformToolsBinaries(key);
  }

  if (!fs.existsSync(srcDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
    if (targetPlatform !== 'win32') {
      console.log(
        `[forge:prePackage] Android platform-tools ${key} missing; runtime preparation will download it when needed`,
      );
      return;
    }
    throw new Error(`[forge] bundled Android platform-tools missing at ${srcDir}`);
  }

  validateAndroidPlatformToolsSource(srcDir, targetPlatform);
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
  if (process.platform !== 'win32') {
    const adbPath = path.join(destDir, 'adb');
    if (fs.existsSync(adbPath)) fs.chmodSync(adbPath, 0o755);
  }

  console.log(`[forge:prePackage] Android platform-tools ${key} -> ${destDir}`);
}

function isMacForgePlatform(platform: ForgePlatform): boolean {
  return platform === 'darwin' || platform === 'mas';
}

const MACOS_VOICE_HELPER_DEPLOYMENT_TARGET = 'macos10.15';
const MACOS_AGENT_ISLAND_HELPER_DEPLOYMENT_TARGET = 'macos14.0';
const MACOS_COMPUTER_PERMISSION_GUIDE_HELPER_DEPLOYMENT_TARGET = 'macos13.0';
const MACOS_SESSION_DRAG_RELEASE_HELPER_DEPLOYMENT_TARGET = 'macos10.15';
// Swift Charts and the macOS 14 SwiftUI animation APIs.
const MACOS_MENUBAR_HELPER_DEPLOYMENT_TARGET = 'macos14.0';
const MACOS_XBOX_GAMEPAD_HELPER_DEPLOYMENT_TARGET = 'macos11.0';
const MACOS_REMOTE_DESKTOP_INPUT_DEPLOYMENT_TARGET = 'macos10.15';
const MACOS_REGION_SCREENSHOT_HELPER_DEPLOYMENT_TARGET = 'macos10.15';

function swiftArchLabel(arch: ForgeArch, deploymentTarget: string): string {
  return swiftTargetTriplesForForgeArch(arch, deploymentTarget)
    .map((target) => target.split('-')[0])
    .join('+');
}

function compileCObjectForTarget(
  src: string,
  dest: string,
  target: string,
  extraArgs: string[],
  label: string,
): void {
  const r = spawnSync('clang', ['-c', src, '-target', target, ...extraArgs, '-o', dest], {
    stdio: 'inherit',
  });
  if (r.error) throw new Error(`[forge] clang spawn failed for ${label}: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(`[forge] clang failed for ${label} (${target}) with exit code ${r.status}`);
}

function runSwiftcForTarget(
  src: string,
  dest: string,
  target: string,
  extraArgs: string[],
  label: string,
): void {
  const r = spawnSync('swiftc', ['-target', target, src, ...extraArgs, '-o', dest], {
    stdio: 'inherit',
  });
  if (r.error) throw new Error(`[forge] swiftc spawn failed for ${label}: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(`[forge] swiftc failed for ${label} (${target}) with exit code ${r.status}`);
}

function buildSwiftHelperForForgeArch(
  src: string,
  dest: string,
  arch: ForgeArch,
  deploymentTarget: string,
  extraArgs: string[],
  label: string,
): void {
  const targets = swiftTargetTriplesForForgeArch(arch, deploymentTarget);
  if (targets.length === 1) {
    runSwiftcForTarget(src, dest, targets[0], extraArgs, label);
    return;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-swift-helper-'));
  const outputs = targets.map((target) =>
    path.join(tempDir, `${path.basename(dest)}-${target.split('-')[0]}`),
  );
  try {
    targets.forEach((target, index) =>
      runSwiftcForTarget(src, outputs[index], target, extraArgs, label),
    );
    const r = spawnSync('lipo', ['-create', ...outputs, '-output', dest], { stdio: 'inherit' });
    if (r.error) throw new Error(`[forge] lipo spawn failed for ${label}: ${r.error.message}`);
    if (r.status !== 0)
      throw new Error(`[forge] lipo failed for ${label} with exit code ${r.status}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function buildLinuxVoiceInputHelper(platform: ForgePlatform): void {
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const dest = path.join(destDir, 'linux-x11-text-insertion.py');
  if (platform !== 'linux') {
    fs.rmSync(dest, { force: true });
    return;
  }
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, 'native', 'voice-input', 'linux-x11-text-insertion.py'),
    dest,
  );
}

function buildRemoteDesktopInput(platform: ForgePlatform, arch: ForgeArch): void {
  const destDir = path.join(__dirname, 'resources', 'tools', 'remote-desktop');
  fs.mkdirSync(destDir, { recursive: true });
  if (platform === 'linux') {
    fs.copyFileSync(path.join(__dirname, 'native', 'wayland-idle', 'monitor.cjs'), path.join(destDir, 'wayland-idle.cjs'));
    fs.copyFileSync(path.join(__dirname, 'native', 'remote-desktop', 'linux-input-guard.py'), path.join(destDir, 'linux-input-guard.py'));
    fs.copyFileSync(path.join(__dirname, 'native', 'remote-desktop', 'linux-x11-privacy-input.py'), path.join(destDir, 'linux-x11-privacy-input.py'));
    fs.copyFileSync(path.join(__dirname, 'native', 'remote-desktop', 'linux-gnome-display.py'), path.join(destDir, 'linux-gnome-display.py'));
  }
  if (process.platform === 'linux' && platform === 'linux') {
    if (arch !== process.arch)
      throw new Error('Linux desktop input requires a native architecture build');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-input-'));
    try {
      const result = spawnSync(
        process.execPath,
        [path.join(__dirname, 'native', 'remote-desktop', 'linux-input', 'build.mjs'), temporary],
        { stdio: 'inherit' },
      );
      if (result.error || result.status !== 0) throw new Error('Linux desktop input build failed');
      fs.copyFileSync(
        path.join(temporary, 'cindy-linux-desktop-input'),
        path.join(destDir, 'cindy-linux-desktop-input'),
      );
      const capture = spawnSync(
        process.execPath,
        [path.join(__dirname, 'native', 'remote-desktop', 'linux-capture', 'build.mjs'), temporary],
        { stdio: 'inherit' },
      );
      if (capture.error || capture.status !== 0)
        throw new Error('Linux desktop capture build failed');
      fs.copyFileSync(
        path.join(temporary, 'cindy-linux-desktop-capture'),
        path.join(destDir, 'cindy-linux-desktop-capture'),
      );
      // Optional GNOME (Mutter/PipeWire) capture: builders without its headers
      // skip it, and must not ship an earlier checkout's binary instead.
      const gnomeCapture = path.join(destDir, 'cindy-linux-gnome-capture');
      fs.rmSync(gnomeCapture, { force: true });
      if (fs.existsSync(path.join(temporary, 'cindy-linux-gnome-capture')))
        fs.copyFileSync(path.join(temporary, 'cindy-linux-gnome-capture'), gnomeCapture);
      const clipboard = spawnSync(
        process.execPath,
        [
          path.join(__dirname, 'native', 'remote-desktop', 'linux-clipboard', 'build.mjs'),
          temporary,
        ],
        { stdio: 'inherit' },
      );
      if (clipboard.error || clipboard.status !== 0)
        throw new Error('Linux desktop clipboard build failed');
      fs.copyFileSync(
        path.join(temporary, 'cindy-linux-desktop-clipboard'),
        path.join(destDir, 'cindy-linux-desktop-clipboard'),
      );
      fs.copyFileSync(
        path.join(__dirname, 'native', 'remote-desktop', 'linux-viewer-display.py'),
        path.join(destDir, 'linux-viewer-display.py'),
      );
      fs.copyFileSync(
        path.join(__dirname, 'native', 'remote-desktop', 'linux-gnome-clipboard.py'),
        path.join(destDir, 'linux-gnome-clipboard.py'),
      );
      // Optional, ABI-pinned compositor integration. Other Linux distributions
      // still package normally and report privacy unavailable.
      // A skipped optional build must not ship an earlier checkout's plugin.
      for (const extension of ['so', 'json'])
        fs.rmSync(path.join(destDir, `cindy-hyprland-privacy.${extension}`), { force: true });
      const privacyHeaders = spawnSync('pkg-config', ['--modversion', 'hyprland'], {
        encoding: 'utf8',
      });
      if (privacyHeaders.status === 0 && privacyHeaders.stdout.trim() === '0.56.2') {
        const privacy = spawnSync(
          process.execPath,
          [
            path.join(__dirname, 'native', 'remote-desktop', 'hyprland-privacy', 'build.mjs'),
            temporary,
          ],
          { stdio: 'inherit' },
        );
        if (privacy.error || privacy.status !== 0)
          throw new Error('Linux desktop privacy build failed');
        for (const extension of ['so', 'json'])
          fs.copyFileSync(
            path.join(temporary, `cindy-hyprland-privacy.${extension}`),
            path.join(destDir, `cindy-hyprland-privacy.${extension}`),
          );
      }
      const credentialsDir = path.join(destDir, 'linux-credentials');
      fs.mkdirSync(credentialsDir, { recursive: true });
      for (const name of [
        'main.py',
        'channel.py',
        'host.py',
        'storage.py',
        'platform_linux.py',
        'requirements.txt',
      ]) {
        fs.copyFileSync(
          path.join(__dirname, 'native', 'remote-desktop', 'linux-credentials', name),
          path.join(credentialsDir, name),
        );
      }
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  } else if (process.platform === 'darwin' && isMacForgePlatform(platform)) {
    const dest = path.join(destDir, 'cindy-macos-desktop-input');
    const inputBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-input-build-'));
    try {
      const main = path.join(inputBuild, 'main.swift');
      const caller = fs.readFileSync(
        path.resolve(
          __dirname,
          '../../packages/remote-credentials-native/Sources/DesktopNativeCaller/DesktopNativeCaller.swift',
        ),
        'utf8',
      );
      fs.writeFileSync(
        main,
        caller +
          '\n' +
          fs.readFileSync(
            path.join(__dirname, 'native', 'remote-desktop', 'macos-input.swift'),
            'utf8',
          ),
      );
      buildSwiftHelperForForgeArch(
        main,
        dest,
        arch,
        MACOS_REMOTE_DESKTOP_INPUT_DEPLOYMENT_TARGET,
        // Names Cindy in the system owner-verification prompt; identifier unchanged.
        [
          '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist',
          '-Xlinker', path.join(__dirname, 'native', 'remote-desktop', 'macos-input-Info.plist'),
        ],
        'remote desktop input',
      );
    } finally {
      fs.rmSync(inputBuild, { recursive: true, force: true });
    }
    fs.chmodSync(dest, 0o755);
    // The owner's Touch ID control only gets the sensor inside an .app bundle. The bundle
    // sits directly under Contents/ so the helper's own caller check (which walks five
    // levels up to find the enclosing app) still lands on Cindy.app; its executable is a
    // byte-identical copy of the sealed helper (2026-11-24 real-device test).
    const ownerPromptBundle = path.join(destDir, '..', '..', '..', 'CindyOwnerPrompt.app');
    const ownerPromptMacOS = path.join(ownerPromptBundle, 'Contents', 'MacOS');
    fs.mkdirSync(ownerPromptMacOS, { recursive: true });
    fs.copyFileSync(dest, path.join(ownerPromptMacOS, 'cindy-owner-prompt'));
    fs.chmodSync(path.join(ownerPromptMacOS, 'cindy-owner-prompt'), 0o755);
    fs.writeFileSync(
      path.join(ownerPromptBundle, 'Contents', 'Info.plist'),
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>cindy-owner-prompt</string>
<key>CFBundleIdentifier</key><string>app.cindy.owner-prompt</string>
<key>CFBundleName</key><string>Cindy</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>LSMinimumSystemVersion</key><string>14.0</string>
</dict></plist>
`,
    );
    const credentialBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-credential-build-'));
    try {
      const root = path.resolve(__dirname, '../../packages/remote-credentials-native');
      const outputs: string[] = [];
      for (const target of swiftTargetTriplesForForgeArch(arch, 'macos12.0')) {
        const args = [
          'build',
          '--package-path',
          root,
          '-c',
          'release',
          '--product',
          'cindy-macos-remote-credentials',
          '--triple',
          target,
          '--scratch-path',
          path.join(credentialBuild, target),
        ];
        const compiled = spawnSync('swift', args, { stdio: 'inherit' });
        if (compiled.error || compiled.status !== 0)
          throw new Error('Remote credentials native build failed');
        const location = spawnSync('swift', [...args, '--show-bin-path'], { encoding: 'utf8' });
        if (location.error || location.status !== 0)
          throw new Error('Remote credentials output unavailable');
        outputs.push(path.join(location.stdout.trim(), 'cindy-macos-remote-credentials'));
        fs.cpSync(
          path.join(location.stdout.trim(), 'CindyRemoteCredentials_CindyRemoteCredentials.bundle'),
          path.join(destDir, 'CindyRemoteCredentials_CindyRemoteCredentials.bundle'),
          { recursive: true },
        );
      }
      const credential = path.join(destDir, 'cindy-macos-remote-credentials');
      if (outputs.length === 1) fs.copyFileSync(outputs[0], credential);
      else {
        const result = spawnSync('lipo', ['-create', ...outputs, '-output', credential], {
          stdio: 'inherit',
        });
        if (result.error || result.status !== 0)
          throw new Error('Remote credentials universal build failed');
      }
      fs.chmodSync(credential, 0o755);
    } finally {
      fs.rmSync(credentialBuild, { recursive: true, force: true });
    }
    const capture = path.join(destDir, 'cindy-macos-desktop-capture');
    const captureArch =
      arch === 'universal'
        ? ['-arch', 'arm64', '-arch', 'x86_64']
        : ['-arch', arch === 'arm64' ? 'arm64' : 'x86_64'];
    const result = spawnSync(
      'xcrun',
      [
        'clang',
        path.join(__dirname, 'native', 'remote-desktop', 'macos-capture.m'),
        ...captureArch,
        '-mmacosx-version-min=10.15',
        '-fobjc-arc',
        '-fblocks',
        '-O2',
        '-framework',
        'Foundation',
        '-framework',
        'AppKit',
        '-framework',
        'CoreGraphics',
        '-framework',
        'CoreImage',
        '-framework',
        'IOSurface',
        '-framework',
        'ImageIO',
        '-framework',
        'IOKit',
        '-weak_framework',
        'ScreenCaptureKit',
        '-framework',
        'CoreMedia',
        '-framework',
        'CoreVideo',
        '-o',
        capture,
      ],
      { stdio: 'inherit' },
    );
    if (result.error || result.status !== 0) throw new Error('Remote desktop capture build failed');
    fs.chmodSync(capture, 0o755);
  } else if (process.platform === 'win32' && platform === 'win32') {
    if (arch !== 'x64' && arch !== 'arm64')
      throw new Error('Unsupported Windows desktop architecture');
    const target = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    // The host EXE and cdylib otherwise compete for the same PDB filename.
    // Match source-mode builds by isolating their Cargo output directories.
    for (const [helper, buildTarget, artifact, destination] of [
      [
        'windows-input',
        '--bin',
        'cindy-windows-desktop-input.exe',
        'cindy-windows-desktop-input.exe',
      ],
      [
        'windows-host',
        '--bin',
        'cindy-windows-desktop-host.exe',
        'cindy-windows-desktop-host.exe',
      ],
      [
        'windows-host',
        '--lib',
        'cindy_windows_desktop_host.dll',
        'cindy-windows-desktop-host.node',
      ],
    ] as const) {
      const root = path.join(__dirname, 'native', 'remote-desktop', helper);
      const targetDir = path.join(root, 'target', buildTarget === '--lib' ? 'addon' : 'bin');
      const result = spawnSync(
        'cargo',
        [
          'build',
          '--release',
          '--locked',
          '--target',
          target,
          '--config',
          path.join(__dirname, 'native', 'remote-desktop', '.cargo', 'config.toml'),
          '--manifest-path',
          path.join(root, 'Cargo.toml'),
          '--target-dir',
          targetDir,
          buildTarget,
          ...(buildTarget === '--bin' ? [path.parse(artifact).name] : []),
        ],
        { stdio: 'inherit' },
      );
      if (result.error || result.status !== 0)
        throw new Error(`Remote desktop ${helper} build failed`);
      const output = path.join(targetDir, target, 'release');
      fs.copyFileSync(path.join(output, artifact), path.join(destDir, destination));
    }
  }
}

function buildWindowsGamepadHelper(platform: ForgePlatform, arch: ForgeArch): void {
  buildWindowsInputHelper('gamepad', platform, arch);
  buildWindowsInputHelper('micro', platform, arch);
}

function buildWindowsTaskbarAddon(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'win32' || platform !== 'win32') return;
  const target =
    arch === 'arm64' ? 'aarch64-pc-windows-msvc' : arch === 'x64' ? 'x86_64-pc-windows-msvc' : null;
  if (!target) throw new Error(`[forge] Unsupported Windows taskbar architecture: ${arch}`);
  const source = path.join(__dirname, 'native', 'windows-taskbar');
  const build = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-taskbar-build-'));
  try {
    const userCargo = path.join(os.homedir(), '.cargo', 'bin', 'cargo.exe');
    const result = spawnSync(
      fs.existsSync(userCargo) ? userCargo : 'cargo',
      [
        'build',
        '--release',
        '--locked',
        '--target',
        target,
        '--manifest-path',
        path.join(source, 'Cargo.toml'),
        '--target-dir',
        build,
      ],
      { stdio: 'inherit', windowsHide: true },
    );
    if (result.error || result.status !== 0)
      throw new Error(
        `[forge] Windows taskbar build failed: ${result.error?.message ?? result.status}`,
      );
    const dest = path.join(__dirname, 'resources', 'tools', 'windows-taskbar');
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(
      path.join(build, target, 'release', 'cindy_windows_taskbar.dll'),
      path.join(dest, 'cindy-windows-taskbar.node'),
    );
  } finally {
    fs.rmSync(build, { recursive: true, force: true });
  }
}

/** Rust targets of the Agent-Net native engine's Node module, by the platform and architecture being packaged. */
const AGENT_NET_NATIVE_TARGETS: Record<string, string> = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-gnu',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
};

/**
 * The Agent-Net worker's native engine (packages/agent-net-native/node), built from source for the target being packaged and
 * staged beside the worker bundle; the worker runs its transport on it, and on WASM without it (agentNetRuntime.ts
 * `agentNetNative`). A module left from another target or older sources is removed first, so none is ever shipped stale.
 * Windows packaging already needs Cargo (updater, taskbar), so there a failed build fails the package; elsewhere a machine
 * without Rust packages without it, as ordinary builds do not depend on Rust (docs/agent-net-plan.md), unless
 * CINDY_REQUIRE_AGENT_NET_NATIVE=1.
 */
function stageAgentNetNative(platform: ForgePlatform, arch: ForgeArch): void {
  const dest = path.join(__dirname, 'resources', 'agent-net', 'cindy-agent-net.node');
  fs.rmSync(dest, { force: true });
  const required = platform === 'win32' || process.env.CINDY_REQUIRE_AGENT_NET_NATIVE === '1';
  const target = AGENT_NET_NATIVE_TARGETS[`${platform}-${arch}`];
  if (!target) {
    if (required) throw new Error(`[forge] No Agent-Net native engine target for ${platform}-${arch}`);
    console.warn(`[forge:prePackage] Agent-Net native engine: no target for ${platform}-${arch}; the worker uses WASM`);
    return;
  }
  const result = spawnSync(
    process.execPath,
    [path.join(__dirname, '..', '..', 'packages', 'agent-net-native', 'node', 'build.mjs'), '--target', target, '--out', dest],
    { stdio: 'inherit', windowsHide: true },
  );
  if (!result.error && result.status === 0) return;
  fs.rmSync(dest, { force: true });
  const reason = result.error?.message ?? `exited ${result.status}`;
  if (required) throw new Error(`[forge] Agent-Net native engine build failed (${target}): ${reason}`);
  console.warn(`[forge:prePackage] Agent-Net native engine not built for ${target} (${reason}); the worker uses WASM`);
}

function buildWindowsAtomicRenameHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'win32' || platform !== 'win32') return;
  const target =
    arch === 'arm64' ? 'aarch64-pc-windows-msvc' : arch === 'x64' ? 'x86_64-pc-windows-msvc' : null;
  if (!target) throw new Error(`[forge] Unsupported Windows atomic rename architecture: ${arch}`);
  const source = path.join(__dirname, 'native', 'windows-atomic-rename', 'main.rs');
  const build = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-atomic-rename-build-'));
  const output = path.join(build, 'cindy-windows-atomic-rename.exe');
  try {
    const userRustc = path.join(os.homedir(), '.cargo', 'bin', 'rustc.exe');
    const result = spawnSync(
      fs.existsSync(userRustc) ? userRustc : 'rustc',
      [
        source,
        '--edition=2021',
        '-C',
        'opt-level=s',
        '-C',
        'panic=abort',
        '--target',
        target,
        '-o',
        output,
      ],
      { stdio: 'inherit', windowsHide: true },
    );
    if (result.error || result.status !== 0) {
      throw new Error(
        `[forge] Windows atomic rename build failed: ${result.error?.message ?? result.status}`,
      );
    }
    const dest = path.join(__dirname, 'resources', 'tools', 'windows-atomic-rename');
    fs.mkdirSync(dest, { recursive: true });
    fs.copyFileSync(output, path.join(dest, 'cindy-windows-atomic-rename.exe'));
  } finally {
    fs.rmSync(build, { recursive: true, force: true });
  }
}

function buildWindowsInputHelper(
  kind: 'gamepad' | 'micro',
  platform: ForgePlatform,
  arch: ForgeArch,
): void {
  if (process.platform !== 'win32' || platform !== 'win32') return;
  const target =
    arch === 'arm64' ? 'aarch64-pc-windows-msvc' : arch === 'x64' ? 'x86_64-pc-windows-msvc' : null;
  if (!target) throw new Error(`[forge] Unsupported Windows gamepad helper architecture: ${arch}`);
  const group = kind === 'gamepad' ? 'xbox-gamepad' : 'worklouder';
  const source = path.join(__dirname, 'native', group, `windows-${kind}-helper`);
  const userCargo = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, '.cargo', 'bin', 'cargo.exe')
    : 'cargo';
  const result = spawnSync(
    fs.existsSync(userCargo) ? userCargo : 'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--target',
      target,
      '--manifest-path',
      path.join(source, 'Cargo.toml'),
    ],
    { stdio: 'inherit', windowsHide: true },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `[forge] Windows gamepad helper build failed: ${result.error?.message ?? result.status}`,
    );
  const name = `cindy-windows-${kind}-helper.exe`;
  const dest = path.join(__dirname, 'resources', 'tools', group);
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(path.join(source, 'target', target, 'release', name), path.join(dest, name));
}

/**
 * 框选截图的窗口 / 界面元素识别程序 (只产出几何信息)。Windows 用 Rust + UI
 * Automation, macOS 用 Swift + CGWindowList / AX; 缺失时截图照常可用, 只是不吸附。
 */
function buildRegionScreenshotHelper(platform: ForgePlatform, arch: ForgeArch): void {
  const dest = path.join(__dirname, 'resources', 'tools', 'region-screenshot');
  if (process.platform === 'darwin' && isMacForgePlatform(platform)) {
    const src = path.join(__dirname, 'native', 'region-screenshot', 'macos-snapshot.swift');
    fs.mkdirSync(dest, { recursive: true });
    const output = path.join(dest, 'cindy-macos-screenshot-snapshot');
    buildSwiftHelperForForgeArch(
      src,
      output,
      arch,
      MACOS_REGION_SCREENSHOT_HELPER_DEPLOYMENT_TARGET,
      ['-O'],
      'region screenshot snapshot helper',
    );
    fs.chmodSync(output, 0o755);
    return;
  }
  if (process.platform === 'linux' && platform === 'linux') {
    if (arch !== process.arch) {
      throw new Error('Linux region screenshot helper requires a native architecture build');
    }
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-screenshot-'));
    try {
      const result = spawnSync(
        process.execPath,
        [path.join(__dirname, 'native', 'region-screenshot', 'linux-x11-snapshot', 'build.mjs'), temporary],
        { stdio: 'inherit' },
      );
      if (result.error || result.status !== 0) {
        throw new Error(
          `[forge] Linux region screenshot helper build failed: ${result.error?.message ?? result.status}`,
        );
      }
      fs.mkdirSync(dest, { recursive: true });
      const output = path.join(dest, 'cindy-linux-screenshot-snapshot');
      fs.copyFileSync(path.join(temporary, 'cindy-linux-screenshot-snapshot'), output);
      fs.chmodSync(output, 0o755);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
    return;
  }
  if (process.platform !== 'win32' || platform !== 'win32') return;
  const target =
    arch === 'arm64' ? 'aarch64-pc-windows-msvc' : arch === 'x64' ? 'x86_64-pc-windows-msvc' : null;
  if (!target) throw new Error(`[forge] Unsupported region screenshot helper architecture: ${arch}`);
  const source = path.join(__dirname, 'native', 'region-screenshot', 'windows-snapshot');
  const userCargo = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, '.cargo', 'bin', 'cargo.exe')
    : 'cargo';
  const result = spawnSync(
    fs.existsSync(userCargo) ? userCargo : 'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--target',
      target,
      '--manifest-path',
      path.join(source, 'Cargo.toml'),
    ],
    { stdio: 'inherit', windowsHide: true },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `[forge] Region screenshot helper build failed: ${result.error?.message ?? result.status}`,
    );
  const name = 'cindy-windows-screenshot-snapshot.exe';
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(path.join(source, 'target', target, 'release', name), path.join(dest, name));
}

function buildMacXboxGamepadHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(__dirname, 'native', 'xbox-gamepad', 'macos-xbox-gamepad-helper.swift');
  const switch2UsbC = path.join(__dirname, 'native', 'xbox-gamepad', 'switch2_usb.c');
  const switch2UsbH = path.join(__dirname, 'native', 'xbox-gamepad', 'switch2_usb.h');
  const destDir = path.join(__dirname, 'resources', 'tools', 'xbox-gamepad');
  const dest = path.join(destDir, 'cindy-macos-xbox-gamepad-helper');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] Xbox gamepad helper source missing at ${src}`);
  }
  if (!fs.existsSync(switch2UsbC) || !fs.existsSync(switch2UsbH)) {
    throw new Error(`[forge] Switch 2 USB helper source missing at ${switch2UsbC}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const targets = swiftTargetTriplesForForgeArch(arch, MACOS_XBOX_GAMEPAD_HELPER_DEPLOYMENT_TARGET);
  const compileOne = (output: string, target: string, objectDir: string): void => {
    const object = path.join(objectDir, `switch2_usb-${target.split('-')[0]}.o`);
    compileCObjectForTarget(switch2UsbC, object, target, [], 'Xbox gamepad helper C');
    runSwiftcForTarget(
      src,
      output,
      target,
      [
        object,
        '-import-objc-header',
        switch2UsbH,
        '-framework',
        'GameController',
        '-framework',
        'IOKit',
      ],
      'Xbox gamepad helper',
    );
  };
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-xbox-gamepad-helper-'));
  try {
    if (targets.length === 1) {
      compileOne(dest, targets[0], tempDir);
    } else {
      const outputs = targets.map((target) =>
        path.join(tempDir, `${path.basename(dest)}-${target.split('-')[0]}`),
      );
      targets.forEach((target, index) => compileOne(outputs[index], target, tempDir));
      const r = spawnSync('lipo', ['-create', ...outputs, '-output', dest], { stdio: 'inherit' });
      if (r.error)
        throw new Error(`[forge] lipo spawn failed for Xbox gamepad helper: ${r.error.message}`);
      if (r.status !== 0)
        throw new Error(`[forge] lipo failed for Xbox gamepad helper with exit code ${r.status}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  fs.chmodSync(dest, 0o755);
}

function buildLinuxXboxGamepadHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'linux' || platform !== 'linux') return;
  if (arch !== process.arch) {
    throw new Error('[forge] Linux Xbox gamepad helper requires a native architecture build');
  }
  const buildScript = path.join(__dirname, 'native', 'xbox-gamepad', 'build-linux.mjs');
  const destDir = path.join(__dirname, 'resources', 'tools', 'xbox-gamepad');
  const dest = path.join(destDir, 'cindy-linux-xbox-gamepad-helper');
  fs.mkdirSync(destDir, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-linux-gamepad-'));
  try {
    const result = spawnSync(process.execPath, [buildScript, tempDir], { stdio: 'inherit' });
    if (result.error || result.status !== 0) {
      throw new Error('[forge] Linux Xbox gamepad helper build failed');
    }
    fs.copyFileSync(path.join(tempDir, 'cindy-linux-xbox-gamepad-helper'), dest);
    fs.chmodSync(dest, 0o755);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function buildMacVoiceInputTextInsertionHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(__dirname, 'native', 'voice-input', 'macos-text-insertion-helper.swift');
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const dest = path.join(destDir, 'xdt-macos-text-insertion-helper');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS voice input text insertion helper source missing at ${src}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_VOICE_HELPER_DEPLOYMENT_TARGET,
    [],
    'voice input text insertion helper',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS voice input text insertion helper (${swiftArchLabel(arch, MACOS_VOICE_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacVoiceInputModifierShortcutListener(
  platform: ForgePlatform,
  arch: ForgeArch,
): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(
    __dirname,
    'native',
    'voice-input',
    'macos-modifier-shortcut-listener.swift',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const dest = path.join(destDir, 'xdt-macos-modifier-shortcut-listener');
  if (!fs.existsSync(src)) {
    throw new Error(
      `[forge] macOS voice input modifier shortcut listener source missing at ${src}`,
    );
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_VOICE_HELPER_DEPLOYMENT_TARGET,
    [],
    'voice input modifier shortcut listener',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS voice input modifier shortcut listener (${swiftArchLabel(arch, MACOS_VOICE_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildWindowsVoiceInputFunctionKeyListener(targetPlatform: string): void {
  if (process.platform !== 'win32' || targetPlatform !== 'win32') return;
  const sourceRoot = path.join(__dirname, 'native', 'voice-input', 'windows-function-key-listener');
  const manifest = path.join(sourceRoot, 'Cargo.toml');
  if (!fs.existsSync(manifest)) {
    throw new Error(
      `[forge] Windows voice input function key listener source missing at ${manifest}`,
    );
  }
  const cargoBin = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, '.cargo', 'bin', 'cargo.exe')
    : 'cargo';
  const cargo = fs.existsSync(cargoBin) ? cargoBin : 'cargo';
  const result = spawnSync(cargo, ['build', '--release', '--manifest-path', manifest], {
    stdio: 'inherit',
  });
  if (result.error) {
    throw new Error(
      `[forge] failed to invoke cargo (${cargo}) for Windows function key listener: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `[forge] Windows function key listener cargo build failed with exit code ${result.status}`,
    );
  }
  const builtExe = path.join(
    sourceRoot,
    'target',
    'release',
    'cindy-windows-function-key-listener.exe',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'voice-input');
  const dest = path.join(destDir, 'cindy-windows-function-key-listener.exe');
  if (!fs.existsSync(builtExe)) {
    throw new Error(
      `[forge] Windows function key listener build succeeded but ${builtExe} is missing`,
    );
  }
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(builtExe, dest);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] Windows voice input function key listener -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacAgentIslandHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(__dirname, 'native', 'agent-island', 'macos-agent-island-helper.swift');
  const gifSrc = path.join(__dirname, 'native', 'agent-island', 'running-agent.gif');
  const soundsSrc = path.join(__dirname, 'native', 'agent-island', 'sounds');
  const mascotsSrc = path.join(__dirname, 'native', 'agent-island', 'mascots');
  const destDir = path.join(__dirname, 'resources', 'tools', 'agent-island');
  const dest = path.join(destDir, 'xdt-macos-agent-island-helper');
  const gifDest = path.join(destDir, 'running-agent.gif');
  const soundsDest = path.join(destDir, 'sounds');
  const mascotsDest = path.join(destDir, 'mascots');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS agent island helper source missing at ${src}`);
  }
  if (!fs.existsSync(gifSrc)) {
    throw new Error(`[forge] macOS agent island running GIF missing at ${gifSrc}`);
  }
  if (!fs.existsSync(soundsSrc)) {
    throw new Error(`[forge] macOS agent island sounds missing at ${soundsSrc}`);
  }
  if (!fs.existsSync(mascotsSrc)) {
    throw new Error(`[forge] macOS agent island mascots missing at ${mascotsSrc}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_AGENT_ISLAND_HELPER_DEPLOYMENT_TARGET,
    ['-O'],
    'agent island helper',
  );
  fs.copyFileSync(gifSrc, gifDest);
  fs.rmSync(soundsDest, { recursive: true, force: true });
  fs.cpSync(soundsSrc, soundsDest, { recursive: true });
  fs.rmSync(mascotsDest, { recursive: true, force: true });
  fs.cpSync(mascotsSrc, mascotsDest, { recursive: true });
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS agent island helper (${swiftArchLabel(arch, MACOS_AGENT_ISLAND_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacComputerPermissionGuideHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(
    __dirname,
    'native',
    'computer-permission-guide',
    'macos-computer-permission-guide-helper.swift',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'computer-permission-guide');
  const dest = path.join(destDir, 'xdt-macos-computer-permission-guide-helper');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS computer permission guide helper source missing at ${src}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_COMPUTER_PERMISSION_GUIDE_HELPER_DEPLOYMENT_TARGET,
    ['-O'],
    'computer permission guide helper',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS computer permission guide helper (${swiftArchLabel(arch, MACOS_COMPUTER_PERMISSION_GUIDE_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacSessionDragReleaseHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const src = path.join(
    __dirname,
    'native',
    'session-drag-release',
    'macos-session-drag-release-helper.swift',
  );
  const destDir = path.join(__dirname, 'resources', 'tools', 'session-drag-release');
  const dest = path.join(destDir, 'xdt-macos-session-drag-release-helper');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS session drag release helper source missing at ${src}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_SESSION_DRAG_RELEASE_HELPER_DEPLOYMENT_TARGET,
    ['-O'],
    'session drag release helper',
  );
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS session drag release helper (${swiftArchLabel(arch, MACOS_SESSION_DRAG_RELEASE_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

function buildMacMenubarHelper(platform: ForgePlatform, arch: ForgeArch): void {
  if (process.platform !== 'darwin' || !isMacForgePlatform(platform)) return;
  const srcDir = path.join(__dirname, 'native', 'menubar');
  const src = path.join(srcDir, 'macos-menubar-helper.swift');
  const destDir = path.join(__dirname, 'resources', 'tools', 'menubar');
  const dest = path.join(destDir, 'xdt-macos-menubar-helper');
  const assets = [
    'wordmark-light.png',
    'wordmark-dark.png',
    'BarlowCondensed-Light.ttf',
    'BarlowCondensed-Medium.ttf',
    'BarlowCondensed-SemiBold.ttf',
  ];
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] macOS menu bar helper source missing at ${src}`);
  }
  for (const asset of assets) {
    if (!fs.existsSync(path.join(srcDir, asset))) {
      throw new Error(`[forge] macOS menu bar helper asset missing: ${asset}`);
    }
  }
  fs.mkdirSync(destDir, { recursive: true });
  // A single-file AppKit tool still needs an application identity for defaults
  // (including NSStatusItem.autosaveName). Embed it before the normal signing pass.
  const infoPlistPath = `${dest}.Info.plist`;
  const infoPlist = fs.readFileSync(path.join(srcDir, 'Info.plist'), 'utf8')
    .replace('$(PRODUCT_BUNDLE_IDENTIFIER)', `${CINDY_APP_ID}.menubar`);
  fs.writeFileSync(infoPlistPath, infoPlist, 'utf8');
  buildSwiftHelperForForgeArch(
    src,
    dest,
    arch,
    MACOS_MENUBAR_HELPER_DEPLOYMENT_TARGET,
    // The helper uses @main, which requires library parsing mode.
    ['-O', '-parse-as-library',
      '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT', '-Xlinker', '__info_plist', '-Xlinker', infoPlistPath],
    'menu bar helper',
  );
  for (const asset of assets) fs.copyFileSync(path.join(srcDir, asset), path.join(destDir, asset));
  fs.chmodSync(dest, 0o755);
  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[forge:prePackage] macOS menu bar helper (${swiftArchLabel(arch, MACOS_MENUBAR_HELPER_DEPLOYMENT_TARGET)}) -> ${dest} (${sizeMb} MB)`,
  );
}

// MakerNSIS is Windows-only (native dependency), conditionally require to
// avoid import errors on macOS / Linux.
const makers: ForgeConfig['makers'] = [
  new MakerZIP({}, ['darwin']),
  new CindyMakerDeb(
    {
      sharedMimeInfoXml: path.join(__dirname, 'resources', 'linux', 'cindy-mime.xml'),
      options: {
        categories: ['Development'],
        icon: path.join(__dirname, 'resources', 'icon.png'),
        // 双 scheme(cindy 主 + xdt-maker 兼容) + 自有文件关联(.cindy / .cshare)。
        mimeType: linuxDesktopMimeTypes(allDeepLinkSchemes()),
        maintainer: 'Lizi <feedback@cindy.app>',
        // deb 包名规范要求小写;跟随区域 exe 名(cn/global cindy / dev cindydev)。
        name: CINDY_EXE.toLowerCase(),
        bin: CINDY_EXE,
        productName: CINDY_EXE,
      },
    },
    ['linux'],
  ),
];
if (isWin) {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const MakerNSIS = require('@felixrieseberg/electron-forge-maker-nsis').default;
  makers.unshift(
    new MakerNSIS({
      getAppBuilderConfig: async () => ({
        directories: {
          buildResources: path.join(__dirname, 'resources'),
        },
        // NSIS installer(Setup.exe)与 uninstaller(Uninstall <App>.exe)的签名。
        // 这是签卸载器的唯一入口(Issue #998):uninstaller 由 NSIS 编译期两遍生成后
        // 嵌入 installer,postPackage 阶段还不存在、也没有独立成品文件可事后补签,
        // 只能让 electron-builder 在生成时对 installer + uninstaller 都回调 win.sign。
        // 复用包内 exe 同一条外部签名通道(signOneExeWithExternalCommand),逻辑单点;
        // 无 CINDY_WIN_SIGN_CMD(dev / 无签名环境)时跳过,与 postPackage 一致。
        win: {
          // 只用 sha256:不设时 electron-builder 默认 ['sha1','sha256'],会对 installer +
          // uninstaller 各回调 customSign 两趟(sha1 一趟 + sha256 一趟)= 每个文件两次
          // 签名往返,sha1 那趟纯浪费(Windows 早已弃信 sha1 Authenticode)。收敛到单
          // sha256:一趟往返、少一半瞬时失败面。customSign 忽略 hash 参数,签名实现用
          // 自身证书签,与此列表无关——只影响回调次数。
          signingHashAlgorithms: ['sha256'],
          sign: async (cfg: { path: string }) => {
            const signCmd = process.env.CINDY_WIN_SIGN_CMD;
            if (!signCmd) {
              console.log(
                `[forge:nsis:sign] CINDY_WIN_SIGN_CMD not set — skipping ${path.basename(cfg.path)}`,
              );
              return;
            }
            signOneExeWithExternalCommand(cfg.path, signCmd);
          },
        },
        // appId 决定 NSIS 写到 Start Menu 快捷方式上的 System.AppUserModel.ID 属性。
        // Electron 主进程必须用 app.setAppUserModelId() 设同一个值，Windows 通知中枢
        // 才会接收 toast；否则原生 Notification 被静默丢弃。
        // 值按构建区域派生(shared/brandRegion 运行时同源),见文件头身份块。
        appId: CINDY_APP_ID,
        // 安装目录名跟随区域 exe 名(默认装到 …\Programs\<productName>):
        // cn/global 'Cindy'(2026-07-26 显示名统一,双装同目录互抢已被 owner
        // 接受)/ dev 'CindyDev'(仍与正式包隔离)。显式设值防 app-builder
        // 回落 package.json productName 造成 dev 与正式包同目录。
        productName: CINDY_EXE,
        // Setup.exe 与 Uninstall <App>.exe 的 FileDescription 版本资源。
        // app-builder-lib 只从 metadata(= apps/desktop/package.json)取
        // description,没有顶层 config 字段;extraMetadata 是唯一的覆盖通道
        // (packager.ts 在读完 package.json 后 deepAssign 进 metadata)。
        // 不设时回落 package.json 的 npm 包描述,UAC 提权弹窗、文件属性、
        // 快捷方式悬停提示上就会显示那段面向开发者的文本。
        //
        // ⚠️ 取 displayName 而非 CINDY_EXE:展示名两区(含 dev)共用 'Cindy',
        // 而 exe 名 dev 派生为 'CindyDev'。用后者会让 dev 包的安装器显示
        // CindyDev、装完的主 exe 却显示 Cindy(win32metadata 同样取
        // displayName)——安装前后自相矛盾,正是本次要消除的那类不一致。
        // 文件名层的区分由 productName / shortcutName 承担,与展示层解耦。
        //
        // prepackaged 模式下 doPack 直接 return,extraMetadata 不会重写
        // 已由 electron-forge 打好的 app.asar 内 package.json。
        extraMetadata: { description: BRAND_IDENTITY.displayName },
        nsis: {
          oneClick: false,
          allowElevation: true,
          // installer-directory.nsh supplies the directory page with a write-access
          // check before installation. The stock page only elevates for all-users.
          allowToChangeInstallationDirectory: false,
          installerIcon: 'resources/icon.ico',
          uninstallerIcon: 'resources/icon.ico',
          createDesktopShortcut: 'always',
          createStartMenuShortcut: true,
          // 快捷方式显示名,跟随区域 exe 名(cn/global 'Cindy'——同名 .lnk
          // 双装互抢已被 owner 接受 / dev 'CindyDev')。installer.nsh 只清理/
          // 重建自家 .lnk——同机可能并存老 XDMaker 安装,它的 xdt-maker.lnk /
          // XDMaker.lnk 属于老 app,绝不能删(共存红线,见 installer.nsh
          // customInit 注释)。
          shortcutName: CINDY_EXE,
          runAfterFinish: true,
          include: 'resources/installer.nsh',
        },
      }),
    }),
  );
}

const config: ForgeConfig = {
  packagerConfig: {
    // sharp 的底层 libvips 共享库 (libvips-cpp.dylib / libvips-42.dll /
    // libvips-cpp.so) 在不同平台上的位置不同:
    //   - macOS / Linux: 住在独立的 @img/sharp-libvips-{platform}-{arch}/ 包,
    //     该目录里没有 .node, AutoUnpackNativesPlugin (按 **/*.node 匹配) 不会
    //     unpack 它, libvips 库会被 asar 困住。
    //   - Windows: libvips-42.dll / libvips-cpp-*.dll 直接和 sharp.node 一起塞
    //     在 @img/sharp-win32-{arch}/lib/ 里。AutoUnpackNativesPlugin 只 unpack
    //     .node 文件本身, 兄弟 .dll 不跟着出来, dlopen 找不到依赖 DLL 报错
    //     "The specified module could not be found"。
    // 用 brace 同时覆盖两种 layout, AutoUnpackNativesPlugin 的 .node 规则会以
    // ',' 拼接到这条后面。
    //
    // loudness 在 Windows 上自带一个 adjust_get_current_system_volume_vista_plus.exe,
    // node-pty 在 macOS/Linux 上会 posix_spawn 一个无扩展名的 spawn-helper、在
    // Windows 上也带 winpty-agent.exe / DLL 等非 .node 二进制；这些都必须 unpack
    // 到 asar 外才能被 spawn / 动态加载。AutoUnpackNativesPlugin 只 unpack .node,
    // 所以这里显式覆盖 loudness / node-pty 整个目录。sherpa-onnx 平台子包同理:
    // .node 依赖同目录的 onnxruntime 动态库,只解包 .node 会加载失败。
    asar: {
      unpack:
        '**/{@img/{sharp-libvips-*,sharp-win32-*},loudness,native/sqlite-vec,node-pty,sherpa-onnx-{darwin,win,linux}-*}/**',
    },
    // 打包名(out 目录 / mac .app 包名 / Helper 目录名 / 主 plist CFBundleName)
    // 按区域派生:cn/global 'Cindy'(2026-07-26 显示名统一,.app 撞名双装
    // 互覆已被 owner 接受)/ dev 'CindyDev'(显式设值防 packager 回落
    // package.json productName 让 dev 与正式包撞名)。mac 的 Dock/Cmd+Tab/
    // 通知**显示名**由 postPackage 的 applyMacPackagedDisplayName 经
    // CFBundleDisplayName 使用 BRAND_IDENTITY.displayName(对 dev 是唯一显示名来源;
    // CFBundleName 不可动,Electron 靠它找 Helper,见该函数注释)。
    name: CINDY_EXE,
    executableName: CINDY_EXE,
    // mac bundle id(与 Windows AUMID 同值,按区域派生;cn/global 是两个可并存
    // 的系统身份,与 mobile 的 com.xd.cindycn / com.xd.cindy 同一套)。
    appBundleId: CINDY_APP_ID,
    // exe 资源元数据(任务管理器进程名、文件右键属性的显示层)。只影响展示,
    // 与 exe 文件名 / AUMID / userData 等标识符解耦;显示层两区共用 Cindy
    // (与 mac 显示名口径一致)。FileDescription 走 BRAND_IDENTITY.displayName,
    // 与 NSIS maker 的 extraMetadata.description 同一表达式——安装器/卸载器
    // 与主 exe 的「说明」字段必须同值,否则 dev 包会安装前后显示两个名字。
    win32metadata: {
      CompanyName: 'XD',
      ProductName: 'Cindy',
      FileDescription: BRAND_IDENTITY.displayName,
    },
    icon: 'resources/icon',
    // 自定义 URL scheme: xdt-maker://session/<id> | xdt-maker://project/<encoded-workingDir>
    // macOS: electron-packager 把这里的项写进 Info.plist 的 CFBundleURLTypes,
    //        系统 LaunchServices 据此把 xdt-maker:// 链接路由到本 app。
    // Windows: 不读这个字段(走 app.setAsDefaultProtocolClient 写注册表), 见
    //          main/deepLink.ts registerDeepLinkProtocol()。
    protocols: [
      // 双 scheme 注册:cindy:// 主 + xdt-maker:// 永久兼容(存量分享链接不死)。
      { name: 'Cindy Deep Link', schemes: [...allDeepLinkSchemes()] },
    ],
    // macOS 文件夹右键 "打开方式 → Cindy" 入口:
    //   声明 app 能接受 public.folder, Finder 自动把 Cindy 出现在 "打开方式" 列表。
    //   LSHandlerRank=Alternate: 不抢 Finder 默认 handler, 仅作为可选项之一。
    //   CFBundleTypeRole=Editor: 用户对该类型有 "打开+操作" 能力 (而非 Viewer 只看)。
    //   触发后 macOS 通过 app.on('open-file') 事件把目录路径推给 main 进程,
    //   main 端把它当作 --open-folder 同语义处理 (见 bootstrap-electron 中 open-file
    //   handler 注释,Windows 走 argv,macOS 走该事件,殊途同归)。
    //
    //   Windows / Linux 完全忽略此字段。
    extendInfo: {
      NSMicrophoneUsageDescription: 'Cindy uses the microphone for voice input and screen recordings.',
      NSAudioCaptureUsageDescription: 'Cindy captures computer audio for screen recordings and your connected remote desktop.',
      // agent 会话中访问受 TCC 保护的目录(桌面/文稿/下载)时，macOS 需要这些声明才能向
      // 用户展示授权弹窗；缺失时系统直接静默拒绝，不弹窗。
      NSDesktopFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files on your Desktop.",
      NSDocumentsFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files in your Documents folder.",
      NSDownloadsFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files in your Downloads folder.",
      // 通讯录插件(cindy-contacts)的 Node 工作进程经 osascript 向"通讯录"发 Apple Events
      // 导入名片; macOS 按 Cindy 应用授权。缺这条声明会不弹授权窗直接拒绝(-1743)。
      NSAppleEventsUsageDescription:
        'Cindy uses Apple Events to read Contacts you import and to add or update Contacts you explicitly export.',
      NSContactsUsageDescription:
        'Cindy accesses Contacts only when you import them or explicitly export additions or updates.',
      // Device Link 局域网直连(direct-link-v1)。
      NSLocalNetworkUsageDescription:
        'Cindy uses your local network to connect directly, with encryption, to your other devices signed in to the same account.',
      CFBundleDocumentTypes: [
        {
          CFBundleTypeName: 'Folder',
          CFBundleTypeRole: 'Editor',
          LSHandlerRank: 'Alternate',
          LSItemContentTypes: ['public.folder'],
        },
        // Cindy 卡带 (.cindy):Finder 双击 → open-file 事件 → 装入 + 停靠
        // (卡带系统;Windows 半边走注册表自注册,见 brain/fileAssociation.ts)。
        // LSItemContentTypes 指向下方 UTExportedTypeDeclarations 声明的自有 UTI
        // (UTI 里带扩展名 + MIME 映射);CFBundleTypeExtensions 保留作旧系统
        // 兜底(LSItemContentTypes 存在时会被忽略)。Owner 表示本 app 是该类型
        // 的归属方。⚠️ 仅打包生效,mac 真机轮验证。
        {
          CFBundleTypeName: 'Cindy Cartridge',
          CFBundleTypeRole: 'Viewer',
          LSHandlerRank: 'Owner',
          LSItemContentTypes: [`${CINDY_UTI_PREFIX}.cindy`],
          CFBundleTypeExtensions: ['cindy'],
        },
      ],
      // 自有文件格式的 UTI + MIME 声明:LaunchServices 扫到 app 后即在系统层
      // 登记「.cindy → application/x-xd-cindy」「.cshare → application/x-xd-cshare」
      // (MIME 未经 IANA 注册,按惯例走 x- 前缀)。.cshare(会话分享)只声明
      // 类型、不进 CFBundleDocumentTypes —— 双击导入链路尚未实现,先不认领
      // 打开行为;导入入口仍是拖入窗口 / 设置页按钮。
      UTExportedTypeDeclarations: [
        {
          UTTypeIdentifier: `${CINDY_UTI_PREFIX}.cindy`,
          UTTypeDescription: 'Cindy Cartridge',
          UTTypeConformsTo: ['public.data'],
          UTTypeTagSpecification: {
            'public.filename-extension': ['cindy'],
            'public.mime-type': ['application/x-xd-cindy'],
          },
        },
        {
          UTTypeIdentifier: `${CINDY_UTI_PREFIX}.cshare`,
          UTTypeDescription: 'Cindy Session Share',
          UTTypeConformsTo: ['public.data'],
          UTTypeTagSpecification: {
            'public.filename-extension': ['cshare'],
            'public.mime-type': ['application/x-xd-cshare'],
          },
        },
      ],
    },
    // Electron captures microphone input from renderer/helper processes, so the
    // helper bundles also need the usage description for macOS TCC to register
    // the packaged app correctly in Privacy & Security > Microphone.
    extendHelperInfo: {
      NSMicrophoneUsageDescription: 'Cindy uses the microphone for voice input and screen recordings.',
      NSAudioCaptureUsageDescription: 'Cindy captures computer audio for screen recordings and your connected remote desktop.',
      NSDesktopFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files on your Desktop.",
      NSDocumentsFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files in your Documents folder.",
      NSDownloadsFolderUsageDescription:
        "Cindy's AI agent needs access to read and write files in your Downloads folder.",
    },
    // chat-data-localization F1：drizzle SQL migration 文件需要随包发出，
    // main 通过 process.resourcesPath/drizzle 读取。dev 模式 main 走源码路径，
    // packaged 模式由 process.resourcesPath 拼出。
    // cc-manager/ + anthropic-compat-proxy/ 这两个目录由 scripts/build-remote-bundles.mjs
    // 在 prepackage / prebuild hook 阶段填充 (bundle + stage)。它们 gitignore,
    // 不入仓 — 详见 build-remote-bundles.mjs 与 .gitignore 注释。两个目录里各放一个
    // self-contained ESM bundle (cc-mgr.mjs / proxy.mjs), 通过 SSH stdin pipe 部署
    // 到远端机器, desktop main 通过 process.resourcesPath 解析路径。
    extraResource: extraResourcesForTarget(requestedTargetPlatform()),
    // 注意：不要在这里手动设 `ignore`。@electron-forge/plugin-vite 会自动把
    // `ignore` 设成「除了 .vite/ 之外全部排除」——因为 Vite 打包产物都在
    // .vite/build 下。手动覆盖会让大量源码 / node_modules 误打进 release。
    // Version 由 release 脚本通过 APP_VERSION 环境变量注入,
    // 避免 Win/Mac release 都回写 package.json 引发 git 冲突。
    // 未设置时由 electron-packager 回落到 package.json 里的占位版本(仅 dev 用)。
    ...(process.env.APP_VERSION ? { appVersion: process.env.APP_VERSION } : {}),
    afterCopyExtraResources: [
      (buildPath, _electronVersion, platform, _arch, callback) => {
        try {
          prunePackagedMigrationSnapshots(packagedResourcesPath(buildPath, platform));
          if (platform === 'darwin' || platform === 'mas') {
            stageMacPermissionLocales(packagedResourcesPath(buildPath, platform));
          }
          callback();
        } catch (err) {
          callback(err as Error);
        }
      },
    ],
    afterCopy: [
      (buildPath, electronVersion, platform, arch, callback) => {
        (async () => {
          try {
            bundleNativeDeps(buildPath, platform, arch);
            await rebuildNativeDepsInPackage(buildPath, electronVersion, platform, arch);
            copySqliteVecBinary(buildPath, platform, arch);
            callback();
          } catch (err) {
            callback(err as Error);
          }
        })();
      },
    ],
  },
  rebuildConfig: {},
  hooks: {
    generateAssets: async (_config, platform, arch) => {
      if (process.platform !== 'win32' || platform !== 'win32') return;
      const source = path.join(__dirname, 'native', 'file-preview');
      const result = spawnSync(process.execPath, [
        _require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', '--release', '--arch=' + arch,
      ], { cwd: source, stdio: 'inherit' });
      if (result.status !== 0) throw new Error('Windows Shell preview helper build failed');
      const dest = path.join(__dirname, 'resources', 'tools', 'file-preview');
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(path.join(source, 'build', 'Release', 'cindy-file-preview.exe'), path.join(dest, 'cindy-file-preview.exe'));
    },
    // Builds cindy-updater.exe before electron-packager copies resources/ into
    // the package — guarantees the shipped updater matches HEAD.
    prePackage: async (_forgeConfig, platform, arch) => {
      const targetPlatform = requestedTargetPlatform();
      const targetArch = requestedTargetArch();
      if (REMOTE_DAEMON_RELEASE_DIR && REMOTE_DAEMON_RESOURCE) {
        await stageRemoteDaemonExtraResource(REMOTE_DAEMON_RELEASE_DIR, REMOTE_DAEMON_RESOURCE, {
          platform: targetPlatform,
          arch: targetArch,
        });
      }
      stageCindySourceMetadata();
      if (targetPlatform === 'win32') {
        if (targetArch !== 'x64') {
          throw new Error(
            `[forge] Windows updater app-local Runtime is x64-only; unsupported target arch: ${targetArch}`,
          );
        }
        const runtimeManifest = validateBundledWindowsUpdaterRuntime(
          path.join(__dirname, 'resources'),
        );
        console.log(
          `[forge:prePackage] verified Windows updater app-local Runtime ${runtimeManifest.version} x64`,
        );
        buildCindyUpdater();
      }
      stageRipgrep(targetPlatform, targetArch);
      stageAndroidPlatformTools(targetPlatform, targetArch);
      buildWindowsVoiceInputFunctionKeyListener(targetPlatform);
      buildMacVoiceInputTextInsertionHelper(platform, arch);
      buildMacXboxGamepadHelper(platform, arch);
      buildWindowsGamepadHelper(platform, arch);
      buildLinuxXboxGamepadHelper(platform, arch);
      buildWindowsAtomicRenameHelper(platform, arch);
      buildWindowsTaskbarAddon(platform, arch);
      stageAgentNetNative(platform, arch);
      if (platform === 'darwin') {
        const desktopBlurBuild = spawnSync(
          process.execPath,
          [path.join(__dirname, 'native/desktop-blur/build.mjs'),
            path.join(__dirname, 'resources/tools/desktop-blur/cindy-desktop-blur.node'), arch],
          { stdio: 'inherit' },
        );
        if (desktopBlurBuild.error || desktopBlurBuild.status !== 0)
          throw new Error('Native desktop blur build failed');
        const loginItemBuild = spawnSync(process.execPath, [
          path.join(__dirname, 'native/login-item/build.mjs'),
          path.join(__dirname, 'resources/tools/login-item/cindy-login-item.node'), arch,
        ], { stdio: 'inherit' });
        if (loginItemBuild.error || loginItemBuild.status !== 0)
          throw new Error('Native login item build failed');
        const trackpadBuild = spawnSync(
          process.execPath,
          [
            path.join(__dirname, 'native/trackpad/build.mjs'),
            path.join(__dirname, 'resources/tools/trackpad/cindy-trackpad.node'),
            arch,
          ],
          { stdio: 'inherit' },
        );
        if (trackpadBuild.error || trackpadBuild.status !== 0)
          throw new Error('Native trackpad build failed');
        runAgentActivityBuild([
          'addon',
          path.join(__dirname, 'resources/tools/agent-island/cindy-agent-activity.node'),
          arch,
        ]);
        runDesktopWidgetsBuild([
          'addon',
          path.join(__dirname, 'resources/tools/desktop-widgets/cindy-desktop-widgets.node'),
          arch,
        ]);
      }
      buildMacVoiceInputModifierShortcutListener(platform, arch);
      buildLinuxVoiceInputHelper(platform);
      buildMacAgentIslandHelper(platform, arch);
      buildMacComputerPermissionGuideHelper(platform, arch);
      buildMacSessionDragReleaseHelper(platform, arch);
      buildMacMenubarHelper(platform, arch);
      buildRemoteDesktopInput(platform, arch);
      buildRegionScreenshotHelper(platform, arch);
    },
    // packaged dir 产出后、makers 跑之前签内部 .exe。这样 NSIS 包出来的
    // Setup.exe 内嵌的、和 publish 阶段从同一 packagedDir 打的热更 ZIP 内嵌的，
    // 都是已签名版本。详见 signPackagedExes() 注释。
    postPackage: async (_forgeConfig, opts) => {
      try {
        for (const buildPath of opts.outputPaths) {
          stageLinuxBuildInfo(
            buildPath,
            opts.platform,
            opts.arch,
            process.env.APP_VERSION || DESKTOP_PACKAGE_VERSION,
            CINDY_REGION,
          );
          const noticeName = stagePackagedThirdPartyNotices(buildPath, opts.platform);
          console.log(`[forge:postPackage] staged ${noticeName} + restricted component disclosure`);
          signPackagedExes(buildPath);
          applyMacPackagedDisplayName(buildPath, opts.platform);
          for (const bundle of stageMacOwnerPromptBundle({
            buildPath,
            sourceRoot: __dirname,
            platform: opts.platform,
          })) {
            console.log(`[forge:postPackage] staged ${bundle}`);
          }
          await applyMacUniqueExecutableUuid(buildPath, opts.platform);
          installMacAgentActivityExtension(buildPath, opts.platform, opts.arch);
          installMacDesktopWidgetsExtension(buildPath, opts.platform, opts.arch);
        }
      } finally {
        removeCindySourceMetadata();
      }
    },
  },
  makers,
  plugins: [
    // chat-data-localization F1：自动 unpack 任何 *.node 原生模块（better-sqlite3）
    // 使其在 packaged 应用中可以被 require()——asar 会阻止原生模块的 dlopen 调用。
    new PersonalNativeLaunchPlugin({}),
    ...(usePrebuiltPersonalInterface ? [] : [new VitePlugin({
      // Dev keeps all watcher targets in one process. Build them serially at
      // startup so the initial graph does not multiply the same high baseline;
      // packaged builds retain Forge's normal concurrency.
      concurrent: isDev ? false : true,
      build: [
        {
          entry: 'src/main/index.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/main/localDb/worker/dbWorker.ts',
          config: 'vite.db-worker.config.ts',
          // 借用 preload target 的 CJS 单文件输出；这里运行时是 Node worker_threads，
          // 不是 Electron preload。
          target: 'preload',
        },
        {
          entry: 'src/main/localDb/dbSlimmingMaintenanceProcess.ts',
          config: 'vite.db-slimming-worker.config.ts',
          // DELETE / VACUUM can run for minutes on a large database. An OS-killable
          // utility process keeps Main responsive and lets users cancel before swap.
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/libraryDbWorker.ts',
          config: 'vite.library-db-worker.config.ts',
          // 插件 Library SQLite 隔离在 per-plugin worker：恶意慢查询只饿死
          // 自己的线程，宿主可 terminate（WAL 保证不损坏库）。
          target: 'preload',
        },
        {
          entry: 'src/main/im/wechat/silkWorker.ts',
          config: 'vite.silk-worker.config.ts',
          // SILK/WASM 解码隔离在线程中，避免阻塞 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/voice-input/speaker/speakerGateWorker.ts',
          config: 'vite.speaker-gate-worker.config.ts',
          // 声纹过滤的 ONNX 推理是同步 CPU 计算，隔离在线程中，避免阻塞 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/voice-input/local-asr/localAsrWorker.ts',
          config: 'vite.speaker-gate-worker.config.ts',
          // 本机识别在独立 utilityProcess 中加载 sherpa，超时可单独回收。
          target: 'preload',
        },
        {
          entry: 'src/main/im/imessage/archiveWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/bot-import/openclawCronWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/maker-host/claudeCliStatusWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/performance-trace/traceRedactionWorker.ts',
          config: 'vite.node-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/worktree/recoveryArchiveWorker.ts',
          config: 'vite.recovery-archive-worker.config.ts',
          // Physical ASAR bytes belong in recovery archives; isolate noAsar from main.
          target: 'preload',
        },
        {
          entry: 'src/main/process-monitor/windowsProcessScanWorker.ts',
          config: 'vite.process-scan-worker.config.ts',
          // Windows PowerShell 的进程管道偶发 ENOTCONN；一次性 worker 隔离后
          // 只降级资源用量快照，不能再变成 Electron main 的 uncaughtException。
          target: 'preload',
        },
        {
          entry: 'src/main/mcp-integrations/forgeIconConversionProcess.ts',
          config: 'vite.forge-icon-conversion-process.config.ts',
          // Sharp/libvips 转换在一次性 utility process 中执行；超时可 kill，
          // 不把不可取消的 native 任务留在 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/reviewer/reviewPdfUtilityProcess.ts',
          config: 'vite.review-pdf-process.config.ts',
          // 正式包关闭 RunAsNode；PDF.js 在一次性 utility process 中执行，
          // 超时直接 kill，不阻塞 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/doc-tools/docsOutputWriterUtilityProcess.ts',
          config: 'vite.preload.config.ts',
          // 最终文档落盘绑定到已验证父目录的 cwd capability，避免 main 侧
          // realpath 与 write/rename 之间被 symlink 替换。
          target: 'preload',
        },
        {
          entry: 'src/main/skillhub/customizationScanProcess.ts',
          config: 'vite.node-worker.config.ts',
          // File approvals can stall native scandir indefinitely. Keep discovery
          // in a killable utility process so Main can time out and recover.
          target: 'preload',
        },
        {
          entry: 'src/main/watcher-host/watcherHostProcess.ts',
          config: 'vite.watcher-host.config.ts',
          // 同 dbWorker:借 preload target 出 CJS 单文件；运行时是 Electron
          // utilityProcess（@parcel/watcher 的 native 崩溃隔离，见 watcher-host/）。
          target: 'preload',
        },
        {
          entry: 'src/main/worklouder-codex/workLouderCodexHostProcess.ts',
          config: 'vite.preload.config.ts',
          // 私有 Work Louder SDK + node-hid 只在独立 utilityProcess 内加载；
          // SDK 缺失或原生崩溃都不能影响 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/piSubagentRunnerProcess.ts',
          config: 'vite.preload.config.ts',
          // 正式包关闭 RunAsNode；Pi Subagent 后台管理程序通过固定的
          // utility-process 入口执行，开发版和正式包保持同一进程边界。
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/nodeRuntimeWorkerProcess.desktop.ts',
          config: 'vite.preload.config.ts',
          // 正式包关闭 RunAsNode fuse；随包插件改由 Electron utilityProcess
          // 承载。独立 CJS entry 与 main bundle 同目录，dev / packaged 同路径。
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/forgeScaffoldWorkerProcess.ts',
          config: 'vite.preload.config.ts',
          // Stable-parent scaffold publish/cleanup runs in a utility process;
          // the worker's cwd is the validated parent directory capability.
          target: 'preload',
        },
        {
          entry: 'src/main/cindy-brain/ghostSnapshotWorkerProcess.ts',
          config: 'vite.preload.config.ts',
          // Approval snapshot mutation is cwd-relative inside a stable-parent worker.
          target: 'preload',
        },
        {
          entry: 'src/preload/preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/desktopCapturePreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // 全局框选截图浮层与贴图窗口: 各自只暴露截图的固定通道和只读外观快照。
          entry: 'src/preload/regionScreenshotPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/regionScreenshotPinPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/regionScreenshotEditorPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/recordingPreviewPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // 资源用量独立窗不加载主应用的通用 bridge 与模块级同步初始化。
          entry: 'src/preload/resourceUsagePreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/quotaTrayPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/cloudLoginWindowPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/remoteDesktopViewerPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // 设备终端窗口：只有窗口外观与本窗口 SSH 会话的读写。
          entry: 'src/preload/deviceTerminalPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // 右侧栏独立子窗口专用 preload:最小权限 bridge,不加载主 preload 完整桥。
          entry: 'src/preload/sidebarWindowPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // RSB 内置浏览器 webview 的 guest 注入层(页面评论 overlay)。由
          // main 的 webview hardener 在 will-attach-webview 时按
          // `path.join(__dirname, 'browserCommentPreload.js')` 强制注入,
          // renderer 端 `<webview preload>` 写什么都不认。
          entry: 'src/preload/browserCommentPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/browserPopupSwipePreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/preload/ghostPagePreload.ts',
          config: 'vite.ghost-preload.config.ts',
          target: 'preload',
        },
        {
          // 意识电子脑管子桥，独立于插件可见页面的最小选模桥。
          entry: 'src/preload/ghostPreload.ts',
          config: 'vite.ghost-preload.config.ts',
          target: 'preload',
        },
      ],
      renderer: [
        { name: 'desktop_capture', config: 'vite.capture.config.ts' },
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    })]),
    // FusesPlugin conflicts with VitePlugin on `start` command — only load for package/make
    ...(isDev
      ? []
      : [
          new FusesPlugin({
            version: FuseVersion.V1,
            [FuseV1Options.RunAsNode]: false,
            [FuseV1Options.EnableCookieEncryption]: true,
            [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
            [FuseV1Options.EnableNodeCliInspectArguments]: false,
            [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
            [FuseV1Options.OnlyLoadAppFromAsar]: true,
          }),
        ]),
  ],
};

export default config;

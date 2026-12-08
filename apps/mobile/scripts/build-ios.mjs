#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs';
import { dirname, resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, homedir } from 'node:os';
import {
  parseArgs,
  assertProductionGitGate,
  assertPublicEnv,
  SELF_HOST_PUBLIC_ENV_KEYS,
  formatBakedEnvLines,
} from './release-lib.mjs';
import { archiveIosSymbols, buildExportOptionsPlist, resolveIosSigningEnv } from './lib/ios-local.mjs';
import { clearBundlerCache } from './lib/bundler-cache.mjs';
import { podInstallBounded, withUserCargoOnPath, withUserGemPodOnPath } from './sim-pod-install.mjs';
import { readEmbeddedRuntimeVersionFromIpa } from './lib/embedded-runtime.mjs';
import {
  mobileClientBundleEnv,
  mobileClientBundleProcessEnv,
} from '../../../scripts/shared/client-endpoint-build-env.mjs';
import { SELF_HOST_REGIONS, loadSelfHostRegions, missingSelfHostBakeFields, stripSelfHostRegionEnv } from './lib/self-host-region.mjs';

const MOBILE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function log(msg) { console.error(msg); }

const IOS_BUILD_FAILURE_STAGE = Object.freeze({
  arguments: 'arguments',
  regionConfig: 'region-config',
  buildPlan: 'build-plan',
  preflight: 'preflight',
  toolchain: 'toolchain',
  artifactValidation: 'artifact-validation',
  output: 'output',
});

let iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.arguments;

function reportIosBuildFailure() {
  switch (iosBuildFailureStage) {
    case IOS_BUILD_FAILURE_STAGE.arguments:
      console.error('iOS 构建失败（参数检查）：请确认已传 --region cn|global|dev，且其它参数合法。');
      break;
    case IOS_BUILD_FAILURE_STAGE.regionConfig:
      console.error('iOS 构建失败（区域配置）：请检查 apps/mobile/scripts/self-host-regions.json 及对应 endpoint 配置是否存在且有效。');
      break;
    case IOS_BUILD_FAILURE_STAGE.buildPlan:
      console.error('iOS 构建失败（构建计划）：请检查 apps/mobile/app.json 与区域产物配置。');
      break;
    case IOS_BUILD_FAILURE_STAGE.preflight:
      console.error('iOS 构建失败（构建前检查）：请检查 Git 门禁、签名描述符、macOS/Xcode 与必需的 EXPO_PUBLIC_* 配置。');
      break;
    case IOS_BUILD_FAILURE_STAGE.toolchain:
      console.error('iOS 构建失败（工具链）：请查看上方 Expo/CocoaPods/Xcode 输出；若无输出，请检查 npx、CocoaPods、Xcode 与本机签名材料。');
      break;
    case IOS_BUILD_FAILURE_STAGE.artifactValidation:
      console.error('iOS 构建失败（产物校验）：请检查 IPA 路径与内嵌 runtimeVersion。');
      break;
    case IOS_BUILD_FAILURE_STAGE.output:
      console.error('iOS 构建失败（复制产物）：请检查 --out 目录权限与磁盘空间。');
      break;
    default:
      console.error('iOS 构建失败；未能确定失败阶段。');
  }
}

function selfhostEnv(region, desktopVersion) {
  const env = {
    ...mobileClientBundleProcessEnv({ authRegion: region.authRegion }),
    EXPO_PUBLIC_XDT_OTA_SELFHOST: '1',
  };
  delete env.EXPO_PUBLIC_XDT_OTA_URL;
  if (desktopVersion) env.EXPO_PUBLIC_DESKTOP_VERSION = desktopVersion;
  return stripSelfHostRegionEnv(env);
}

function bakedDisplayEnv(region, desktopVersion) {
  return {
    ...mobileClientBundleEnv({ authRegion: region.authRegion }),
    EXPO_PUBLIC_XDT_OTA_SELFHOST: '1',
    ...(desktopVersion ? { EXPO_PUBLIC_DESKTOP_VERSION: desktopVersion } : {}),
  };
}

function readAppJson() {
  return JSON.parse(readFileSync(resolve(MOBILE_DIR, 'app.json'), 'utf8'));
}

function findWorkspace() {
  const iosDir = resolve(MOBILE_DIR, 'ios');
  if (!existsSync(iosDir)) return null;
  const ws = readdirSync(iosDir).find((f) => f.endsWith('.xcworkspace'));
  if (!ws) return null;
  return { path: join(iosDir, ws), scheme: basename(ws, '.xcworkspace') };
}

function ensureProfileInstalled(sign) {
  if (!sign.profilePath) {
    log('  warn: 未配 iosSigning.profilePath;假设描述文件已装入系统(~/Library/MobileDevice/Provisioning Profiles)');
    return;
  }
  if (!existsSync(sign.profilePath)) throw new Error(`描述文件不存在:${sign.profilePath}`);
  const dest = join(homedir(), 'Library/MobileDevice/Provisioning Profiles');
  if (!existsSync(dest)) mkdirSync(dest, { recursive: true });
  copyFileSync(sign.profilePath, join(dest, basename(sign.profilePath)));
  log(`  ✓ 已安装描述文件 ${basename(sign.profilePath)}`);
}

function run(cmd, args, opts = {}) {
  log(`  $ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: MOBILE_DIR, stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(`命令失败(${r.status}): ${cmd} ${args.join(' ')}`);
}

async function buildIpa(env, region) {
  const sign = resolveIosSigningEnv(region);
  const podEnv = withUserCargoOnPath({ env: withUserGemPodOnPath({ env }) });
  run(NPX, ['--yes', 'expo', 'prebuild', '--platform', 'ios', '--clean', '--no-install'], { env: podEnv });
  await podInstallBounded({ iosDir: join(MOBILE_DIR, 'ios'), env: podEnv });

  const ws = findWorkspace();
  if (!ws) throw new Error('prebuild 后未找到 ios/*.xcworkspace');
  log(`→ workspace=${basename(ws.path)} scheme=${ws.scheme}`);

  const outDir = mkdtempSync(join(tmpdir(), 'cindy-ios-build-'));
  const archivePath = join(outDir, 'app.xcarchive');
  const exportDir = join(outDir, 'export');
  const plistPath = join(outDir, 'ExportOptions.plist');
  writeFileSync(plistPath, buildExportOptionsPlist({
    teamId: sign.teamId,
    bundleId: region.iosBundleId,
    profileName: sign.profileName,
    signingCertificate: sign.identity,
    method: sign.exportMethod,
  }));

  clearBundlerCache({ mobileDir: MOBILE_DIR, log });

  ensureProfileInstalled(sign);
  run('xcodebuild', [
    '-workspace', ws.path, '-scheme', ws.scheme, '-configuration', 'Release',
    '-archivePath', archivePath, '-sdk', 'iphoneos', 'archive',
    'CODE_SIGN_STYLE=Manual', `DEVELOPMENT_TEAM=${sign.teamId}`,
    `PROVISIONING_PROFILE_SPECIFIER=${sign.profileName}`, `CODE_SIGN_IDENTITY=${sign.identity}`,
    'SWIFT_ENABLE_EXPLICIT_MODULES=NO', 'CLANG_ENABLE_EXPLICIT_MODULES=NO',
  ], { env });
  run('xcodebuild', ['-exportArchive', '-archivePath', archivePath, '-exportOptionsPlist', plistPath, '-exportPath', exportDir], { env });

  const ipa = readdirSync(exportDir).find((f) => f.endsWith('.ipa'));
  if (!ipa) throw new Error(`export 未产出 .ipa:${exportDir}`);
  const ipaPath = join(exportDir, ipa);
  const symbolsPath = archiveIosSymbols({
    archivePath,
    ipaPath,
    zip: (from, to) => run('ditto', ['-c', '-k', '--keepParent', from, to]),
    fs: { existsSync, readdirSync },
  });
  return { ipaPath, symbolsPath };
}

async function main() {
  iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.arguments;
  const args = parseArgs(process.argv.slice(2));
  const rawRegion = typeof args.region === 'string' ? args.region.trim() : '';
  if (!rawRegion) {
    throw new Error('必须显式指定 --region cn|global|dev(不提供默认值);例:pnpm mobile:build:ios -- --region global');
  }
  if (!SELF_HOST_REGIONS.includes(rawRegion)) {
    throw new Error(`--region 只能是 ${SELF_HOST_REGIONS.join(' 或 ')},收到: ${rawRegion}`);
  }
  iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.regionConfig;
  const region = loadSelfHostRegions({ mode: 'local' })[rawRegion];
  if (!region.iosBundleId?.trim()) {
    throw new Error(`self-host-regions.json 的 ${region.authRegion}.iosBundleId 未填(构建必需)`);
  }
  iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.buildPlan;
  const desktopVersion = typeof args.desktopVersion === 'string' ? args.desktopVersion : '';
  const env = selfhostEnv(region, desktopVersion);
  const appJson = readAppJson();
  const version = appJson?.expo?.version ?? '';
  const buildNumber = appJson?.expo?.ios?.buildNumber ?? '';

  const missingBake = missingSelfHostBakeFields(region);

  if (args.execute) {
    iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.preflight;
    if (!args.skipGitGate) assertProductionGitGate();
    else log('  warn: --skip-git-gate,跳过 main/clean/HEAD 校验(仅本地迭代用)');
    if (missingBake.length) {
      throw new Error(
        `self-host-regions.json 的 ${region.authRegion} 缺少 selfhost 构建必填字段: ${missingBake.join(', ')} ` +
          '(prebuild 期 app.config.js 硬校验; tapdb 为包内统计防漏填, global 的 google 为 Google 登录配置)',
      );
    }
    resolveIosSigningEnv(region);
  }

  console.log('');
  console.log(`target: iOS 纯构建(region=${region.authRegion}, ${region.iosBundleId})`);
  console.log(`version / buildNumber: ${version} / ${buildNumber || '(app.json 未填)'}(取 app.json 现值,构建脚本不做版本决策)`);
  const sPreview = (name, value) => value?.trim() || `(${region.authRegion}.iosSigning.${name} 未填,--execute 时必填)`;
  const iosS = region.iosSigning ?? {};
  console.log(`sign: team=${sPreview('teamId', iosS.teamId)} profile=${sPreview('profileName', iosS.profileName)} identity="${sPreview('signIdentity', iosS.signIdentity)}" export=${iosS.exportMethod?.trim() || 'development'}(来自 self-host-regions.json 的 ${region.authRegion}.iosSigning)`);
  console.log('steps: prebuild → pod-install → xcodebuild archive/export → 从 .ipa 回读 runtimeVersion(仅构建,无上传/发布)');
  if (missingBake.length) {
    console.log(`selfhost 必填缺失: ${missingBake.join(', ')}(--execute 前须在 self-host-regions.json 补齐;prebuild 期 app.config.js 硬校验)`);
  }
  const display = bakedDisplayEnv(region, desktopVersion);
  for (const line of formatBakedEnvLines(display)) console.log(line);
  const injectedKeys = new Set(Object.keys(display));
  const inheritedPublicKeys = Object.keys(env).filter((k) => k.startsWith('EXPO_PUBLIC_') && !injectedKeys.has(k)).sort();
  console.log(`打包机 env 继承的 EXPO_PUBLIC_*(将随构建一并烤入,仅列键名): ${inheritedPublicKeys.join(', ') || '(无)'}`);
  if (!args.execute) {
    console.log('dry-run: 传 --execute 才真正构建(需 macOS + Xcode + 已装证书/描述文件)');
    return;
  }

  iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.preflight;
  if (process.platform !== 'darwin') throw new Error('--execute 需在 macOS 上运行(xcodebuild)');

  assertPublicEnv(env, { variant: 'production', requiredKeys: SELF_HOST_PUBLIC_ENV_KEYS });

  iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.toolchain;
  const { ipaPath, symbolsPath } = await buildIpa(env, region);
  log(`  ✓ ipa: ${ipaPath}`);
  log(symbolsPath
    ? `  ✓ symbols: ${symbolsPath}`
    : '  warn: archive 未包含 dSYM;这个包的线上崩溃日志将无法还原成函数名');

  iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.artifactValidation;
  const runtimeVersion = readEmbeddedRuntimeVersionFromIpa(ipaPath);
  log(`  ✓ runtimeVersion(读自 .ipa 内嵌 fingerprint): ${runtimeVersion}`);

  let finalPath = ipaPath;
  let finalSymbolsPath = symbolsPath;
  if (typeof args.out === 'string' && args.out) {
    iosBuildFailureStage = IOS_BUILD_FAILURE_STAGE.output;
    const outDir = resolve(String(args.out));
    if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
    finalPath = join(outDir, basename(ipaPath));
    copyFileSync(ipaPath, finalPath);
    if (symbolsPath) {
      finalSymbolsPath = join(outDir, basename(symbolsPath));
      copyFileSync(symbolsPath, finalSymbolsPath);
    }
  }

  console.log('');
  console.log('==================== iOS 构建完成 ====================');
  console.log(`  ipa            : ${finalPath}`);
  console.log(`  symbols        : ${finalSymbolsPath ?? '(无:archive 未包含 dSYM)'}`);
  console.log(`  version        : ${version} (${buildNumber})`);
  console.log(`  runtimeVersion : ${runtimeVersion}`);
  console.log('  注意:本脚本只构建;签名为本机证书所签,分发/发布由发布方流程另行处理。');
  console.log('  符号:.dSYMs.zip 请与该 .ipa 一起留存;没有它,Xcode Organizer 里这个版本的崩溃日志读不出函数名。');
  console.log('======================================================');
}

main().catch(() => {
  reportIosBuildFailure();
  process.exit(1);
});

#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, copyFileSync } from 'node:fs';
import { dirname, resolve, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs,
  assertProductionGitGate,
  assertPublicEnv,
  SELF_HOST_PUBLIC_ENV_KEYS,
  formatBakedEnvLines,
} from './release-lib.mjs';
import {
  assertAndroidUploadCertificateSha256,
  readAndroidVersionCode,
  readAndroidCertificateSha256FromPemOutput,
  resolveAndroidArtifactKinds,
  resolveAndroidUploadCertificateSha256,
  androidGradleTasksForArtifacts,
  patchBuildGradleDistributionFlavors,
  GOOGLE_PLAY_MANIFEST_OVERLAY,
  assertAndroidInstallPermissionPresent,
  assertGooglePlayInstallPermissionAbsent,
  resolveAndroidSigningEnv,
  patchBuildGradleSigning,
  patchGradlePropertiesMemory,
} from './lib/android-local.mjs';
import { archiveNativeSymbols } from './lib/android-native-symbols.mjs';
import { resolveJavaRuntimeEnv } from './java-runtime-env.mjs';
import { clearBundlerCache } from './lib/bundler-cache.mjs';
import {
  readEmbeddedRuntimeVersionFromAab,
  readEmbeddedRuntimeVersionFromApk,
} from './lib/embedded-runtime.mjs';
import {
  mobileClientBundleEnv,
  mobileClientBundleProcessEnv,
} from '../../../scripts/shared/client-endpoint-build-env.mjs';
import { SELF_HOST_REGIONS, loadSelfHostRegions, missingSelfHostBakeFields, stripSelfHostRegionEnv } from './lib/self-host-region.mjs';

const MOBILE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const NPX = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function log(msg) { console.error(msg); }

const ANDROID_BUILD_FAILURE_STAGE = Object.freeze({
  arguments: 'arguments',
  regionConfig: 'region-config',
  buildPlan: 'build-plan',
  preflight: 'preflight',
  toolchain: 'toolchain',
  artifactValidation: 'artifact-validation',
  output: 'output',
});

let androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.arguments;

function reportAndroidBuildFailure() {
  switch (androidBuildFailureStage) {
    case ANDROID_BUILD_FAILURE_STAGE.arguments:
      console.error('Android 构建失败（参数检查）：请确认已传 --region cn|global|dev，且 --artifacts、--version-code 等参数合法。');
      break;
    case ANDROID_BUILD_FAILURE_STAGE.regionConfig:
      console.error('Android 构建失败（区域配置）：请检查 apps/mobile/scripts/self-host-regions.json 及对应 endpoint 配置是否存在且有效。');
      break;
    case ANDROID_BUILD_FAILURE_STAGE.buildPlan:
      console.error('Android 构建失败（构建计划）：请检查 apps/mobile/app.json、android-version.json 与区域产物配置。');
      break;
    case ANDROID_BUILD_FAILURE_STAGE.preflight:
      console.error('Android 构建失败（构建前检查）：请检查 Git 门禁、签名配置、JDK 17+ 与必需的 EXPO_PUBLIC_* 配置。');
      break;
    case ANDROID_BUILD_FAILURE_STAGE.toolchain:
      console.error('Android 构建失败（工具链）：请查看上方 Expo/Gradle 输出；若无输出，请检查 npx、JDK 17+、Android SDK 与 Gradle wrapper。');
      break;
    case ANDROID_BUILD_FAILURE_STAGE.artifactValidation:
      console.error('Android 构建失败（产物校验）：请检查 APK/AAB 路径、包名、versionCode、runtimeVersion 与签名证书配置。');
      break;
    case ANDROID_BUILD_FAILURE_STAGE.output:
      console.error('Android 构建失败（复制产物）：请检查 --out 目录权限与磁盘空间。');
      break;
    default:
      console.error('Android 构建失败；未能确定失败阶段。');
  }
}

function selfhostEnv(region, versionCode, desktopVersion) {
  const env = {
    ...mobileClientBundleProcessEnv({ authRegion: region.authRegion }),
    EXPO_PUBLIC_XDT_OTA_SELFHOST: '1',
    XDT_ANDROID_VERSION_CODE: String(versionCode),
  };
  delete env.EXPO_PUBLIC_XDT_OTA_URL;
  if (desktopVersion) env.EXPO_PUBLIC_DESKTOP_VERSION = desktopVersion;
  return stripSelfHostRegionEnv(env);
}

function bakedDisplayEnv(region, versionCode, desktopVersion) {
  return {
    ...mobileClientBundleEnv({ authRegion: region.authRegion }),
    EXPO_PUBLIC_XDT_OTA_SELFHOST: '1',
    ...(desktopVersion ? { EXPO_PUBLIC_DESKTOP_VERSION: desktopVersion } : {}),
    XDT_ANDROID_VERSION_CODE: String(versionCode),
  };
}

function readAppJson() {
  return JSON.parse(readFileSync(resolve(MOBILE_DIR, 'app.json'), 'utf8'));
}

function run(cmd, args, opts = {}) {
  log(`  $ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { cwd: MOBILE_DIR, stdio: 'inherit', ...opts });
  if (r.status !== 0) throw new Error(`命令失败(${r.status}): ${cmd} ${args.join(' ')}`);
}

function patchGradleSigning() {
  const gradlePath = resolve(MOBILE_DIR, 'android/app/build.gradle');
  if (!existsSync(gradlePath)) throw new Error(`prebuild 后未找到 ${gradlePath}`);
  writeFileSync(gradlePath, patchBuildGradleSigning(readFileSync(gradlePath, 'utf8')));
  log('  ✓ 已 patch android/app/build.gradle:release 用自有 keystore 自签(口令走 env,不落盘)');
}

function configureGooglePlayVariant() {
  const gradlePath = resolve(MOBILE_DIR, 'android/app/build.gradle');
  writeFileSync(gradlePath, patchBuildGradleDistributionFlavors(readFileSync(gradlePath, 'utf8')));
  const overlayPath = resolve(MOBILE_DIR, 'android/app/src/play/AndroidManifest.xml');
  mkdirSync(dirname(overlayPath), { recursive: true });
  writeFileSync(overlayPath, GOOGLE_PLAY_MANIFEST_OVERLAY);
  log('  ✓ 官网 APK 保留安装权限；Play AAB 变体在 manifest 合并时移除该权限');
}

function patchGradleProps() {
  const props = resolve(MOBILE_DIR, 'android/gradle.properties');
  if (!existsSync(props)) throw new Error(`prebuild 后未找到 ${props}`);
  writeFileSync(props, patchGradlePropertiesMemory(readFileSync(props, 'utf8')));
  log('  ✓ 已 patch android/gradle.properties(bump heap/metaspace)');
}

function findSingleArtifact(dir, extension, taskName) {
  const matches = existsSync(dir)
    ? readdirSync(dir).filter((file) => file.endsWith(extension)).sort()
    : [];
  if (matches.length !== 1) {
    throw new Error(`${taskName} 期望唯一 ${extension} 产物,实际 ${matches.length} 个:${dir}`);
  }
  return join(dir, matches[0]);
}

function buildAndroidArtifacts(env, region, artifactKinds) {
  const signEnv = resolveAndroidSigningEnv(region, env);

  run(NPX, ['--yes', 'expo', 'prebuild', '--platform', 'android', '--clean'], { env });
  patchGradleSigning();
  if (region.authRegion === 'global') configureGooglePlayVariant();
  patchGradleProps();

  clearBundlerCache({ mobileDir: MOBILE_DIR, log });

  const javaEnv = resolveJavaRuntimeEnv({ ...env, ...signEnv });
  const tasks = androidGradleTasksForArtifacts(artifactKinds, {
    splitGooglePlay: region.authRegion === 'global',
  });
  log(`  → gradle ${tasks.join(' ')}(已解析 JDK 17+ 运行时)`);
  const androidDir = resolve(MOBILE_DIR, 'android');
  const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
  run(gradlew, tasks, { cwd: androidDir, env: javaEnv });

  const artifacts = {};
  const mappings = {};
  const variants = [];
  if (artifactKinds.includes('apk')) {
    const apkVariant = region.authRegion === 'global' ? 'websiteRelease' : 'release';
    artifacts.apk = findSingleArtifact(
      join(androidDir, region.authRegion === 'global'
        ? 'app/build/outputs/apk/website/release' : 'app/build/outputs/apk/release'),
      '.apk',
      region.authRegion === 'global' ? 'assembleWebsiteRelease' : 'assembleRelease',
    );
    variants.push(apkVariant);
    const apkMapping = join(androidDir, 'app/build/outputs/mapping', apkVariant, 'mapping.txt');
    if (existsSync(apkMapping)) mappings[apkVariant] = apkMapping;
  }
  if (artifactKinds.includes('aab')) {
    artifacts.aab = findSingleArtifact(
      join(androidDir, 'app/build/outputs/bundle/playRelease'),
      '.aab',
      'bundlePlayRelease',
    );
    variants.push('playRelease');
    const aabMapping = join(androidDir, 'app/build/outputs/mapping/playRelease/mapping.txt');
    if (existsSync(aabMapping)) mappings.playRelease = aabMapping;
  }
  return { androidDir, artifacts, mappings, variants, javaEnv };
}

function locateAapt2() {
  const bin = process.platform === 'win32' ? 'aapt2.exe' : 'aapt2';
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (sdk) {
    const btRoot = join(sdk, 'build-tools');
    if (existsSync(btRoot)) {
      const versions = readdirSync(btRoot).sort().reverse();
      for (const v of versions) {
        const p = join(btRoot, v, bin);
        if (existsSync(p)) return p;
      }
    }
  }
  const probe = spawnSync(bin, ['version'], { encoding: 'utf8' });
  return probe.status === 0 ? bin : null;
}

function validateApkMetadata(apkPath, expectPackage, expectVersionCode) {
  const aapt2 = locateAapt2();
  if (!aapt2) {
    log('  warn: aapt2 未找到(Android SDK build-tools 不在 ANDROID_HOME/PATH),跳过 APK manifest 校验');
    return;
  }
  const r = spawnSync(aapt2, ['dump', 'badging', apkPath], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`aapt2 dump badging 失败:${r.stderr || r.stdout || `exit ${r.status}`}`);
  const pkg = r.stdout.match(/^package: name='([^']+)' versionCode='([^']+)'/m);
  if (!pkg) throw new Error('无法从 aapt2 badging 输出解析 package/versionCode');
  if (pkg[1] !== expectPackage) throw new Error(`APK package 不符:期望 ${expectPackage},实际 ${pkg[1]}`);
  if (String(pkg[2]) !== String(expectVersionCode)) {
    throw new Error(`APK versionCode 不符:期望 ${expectVersionCode},实际 ${pkg[2]}`);
  }
  log(`  ✓ APK manifest 校验通过(package=${expectPackage}, versionCode=${expectVersionCode})`);
}

function validateDistributionPermissions(artifacts) {
  if (artifacts.apk) {
    const aapt2 = locateAapt2();
    if (!aapt2) throw new Error('缺少 aapt2，无法验证官网 APK 的安装权限');
    const result = spawnSync(aapt2, ['dump', 'permissions', artifacts.apk], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error('无法读取官网 APK 的权限');
    assertAndroidInstallPermissionPresent(result.stdout);
    log('  ✓ 官网 APK 保留 REQUEST_INSTALL_PACKAGES');
  }
  if (artifacts.aab) {
    const entry = 'base/manifest/AndroidManifest.xml';
    let result = spawnSync('unzip', ['-p', artifacts.aab, entry], { maxBuffer: 8 * 1024 * 1024 });
    if (result.error?.code === 'ENOENT') {
      result = spawnSync('tar', ['-xOf', artifacts.aab, entry], { maxBuffer: 8 * 1024 * 1024 });
    }
    if (result.status !== 0) throw new Error('无法读取 Play AAB 的最终 manifest');
    assertGooglePlayInstallPermissionAbsent(result.stdout);
    log('  ✓ Play AAB 不包含 REQUEST_INSTALL_PACKAGES');
  }
}

function readJsonFile(filePath, label) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`${label}读取/解析失败(${filePath}):${err?.message ?? err}`);
  }
}

function validateAabMetadata(aabPath, androidDir, expectPackage, expectVersionCode, expectVersionName) {
  const bundleMetadataPath = join(
    androidDir,
    'app/build/intermediates/bundle_ide_model/playRelease/producePlayReleaseBundleIdeListingFile/output-metadata.json',
  );
  const manifestMetadataPath = join(
    androidDir,
    'app/build/intermediates/merged_manifests/playRelease/processPlayReleaseManifest/output-metadata.json',
  );
  const bundle = readJsonFile(bundleMetadataPath, 'AAB bundle metadata');
  const manifest = readJsonFile(manifestMetadataPath, 'AAB manifest metadata');
  const bundleElement = Array.isArray(bundle?.elements) && bundle.elements.length === 1
    ? bundle.elements[0]
    : null;
  const manifestElement = Array.isArray(manifest?.elements) && manifest.elements.length === 1
    ? manifest.elements[0]
    : null;
  if (bundle?.artifactType?.type !== 'BUNDLE' || !bundleElement) {
    throw new Error('AAB bundle metadata 结构无效(期望 artifactType=BUNDLE 且唯一 element)');
  }
  if (!manifestElement) {
    throw new Error('AAB manifest metadata 结构无效(期望唯一 element)');
  }
  if (bundle.applicationId !== expectPackage || manifest.applicationId !== expectPackage) {
    throw new Error(
      `AAB package 不符:期望 ${expectPackage},bundle=${bundle.applicationId ?? '(空)'},manifest=${manifest.applicationId ?? '(空)'}`,
    );
  }
  if (basename(String(bundleElement.outputFile ?? '')) !== basename(aabPath)) {
    throw new Error(
      `AAB metadata 输出文件不符:期望 ${basename(aabPath)},实际 ${String(bundleElement.outputFile ?? '(空)')}`,
    );
  }
  if (String(manifestElement.versionCode) !== String(expectVersionCode)) {
    throw new Error(
      `AAB versionCode 不符:期望 ${expectVersionCode},实际 ${String(manifestElement.versionCode ?? '(空)')}`,
    );
  }
  if (String(manifestElement.versionName ?? '') !== String(expectVersionName ?? '')) {
    throw new Error(
      `AAB versionName 不符:期望 ${expectVersionName},实际 ${String(manifestElement.versionName ?? '(空)')}`,
    );
  }
  log(`  ✓ AAB metadata 校验通过(package=${expectPackage}, version=${expectVersionName}, versionCode=${expectVersionCode})`);
}

function validateAabSignature(aabPath, javaEnv, expectedCertificateSha256) {
  const r = spawnSync('jarsigner', ['-verify', aabPath], { encoding: 'utf8', env: javaEnv });
  if (r.error?.code === 'ENOENT') {
    throw new Error('未找到 jarsigner(JDK 17+ 应自带),无法确认 AAB 已使用 release keystore 签名');
  }
  if (r.status !== 0) {
    throw new Error(`AAB jarsigner 校验失败:${r.stderr || r.stdout || `exit ${r.status}`}`);
  }

  const cert = spawnSync('keytool', ['-printcert', '-jarfile', aabPath, '-rfc'], {
    encoding: 'utf8',
    env: javaEnv,
  });
  if (cert.error?.code === 'ENOENT') {
    throw new Error('未找到 keytool(JDK 17+ 应自带),无法读取 AAB 签名证书');
  }
  if (cert.status !== 0) {
    throw new Error(`AAB 签名证书读取失败:${cert.stderr || cert.stdout || `exit ${cert.status}`}`);
  }
  const actualCertificateSha256 = readAndroidCertificateSha256FromPemOutput(
    cert.stdout,
    'AAB 实际签名证书',
  );
  assertAndroidUploadCertificateSha256(actualCertificateSha256, expectedCertificateSha256);
  log('  ✓ AAB 签名完整且与已 pin 的 Google Play 上传证书一致');
}

async function main() {
  androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.arguments;
  const args = parseArgs(process.argv.slice(2));
  const rawRegion = typeof args.region === 'string' ? args.region.trim() : '';
  if (!rawRegion) {
    throw new Error('必须显式指定 --region cn|global|dev(不提供默认值);例:pnpm mobile:build:android -- --region global');
  }
  if (!SELF_HOST_REGIONS.includes(rawRegion)) {
    throw new Error(`--region 只能是 ${SELF_HOST_REGIONS.join(' 或 ')},收到: ${rawRegion}`);
  }
  androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.regionConfig;
  const region = loadSelfHostRegions({ mode: 'local' })[rawRegion];
  if (!region.androidPackage?.trim()) {
    throw new Error(`self-host-regions.json 的 ${region.authRegion}.androidPackage 未填(构建必需)`);
  }
  androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.buildPlan;
  const artifactKinds = resolveAndroidArtifactKinds(region.authRegion, args.artifacts);
  const appJson = readAppJson();
  const version = appJson?.expo?.version ?? '';
  const ANDROID_MAX_VERSION_CODE = 2100000000;
  const rawVersionCode = args.versionCode != null ? String(args.versionCode).trim() : '';
  if (args.versionCode != null && (!/^[1-9]\d*$/.test(rawVersionCode) || Number(rawVersionCode) > ANDROID_MAX_VERSION_CODE)) {
    throw new Error(`--version-code 必须是 1..${ANDROID_MAX_VERSION_CODE} 的正整数,收到: ${String(args.versionCode)}`);
  }
  const versionCode = rawVersionCode || readAndroidVersionCode(MOBILE_DIR);
  const desktopVersion = typeof args.desktopVersion === 'string' ? args.desktopVersion : '';

  const missingBake = missingSelfHostBakeFields(region);

  let expectedUploadCertificateSha256 = null;
  if (args.execute) {
    androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.preflight;
    if (!args.skipGitGate) assertProductionGitGate();
    else log('  warn: --skip-git-gate,跳过 main/clean/HEAD 校验(仅本地迭代用)');
    if (missingBake.length) {
      throw new Error(
        `self-host-regions.json 的 ${region.authRegion} 缺少 selfhost 构建必填字段: ${missingBake.join(', ')} ` +
          '(prebuild 期 app.config.js 硬校验; tapdb 为包内统计防漏填, global 的 google 为 Google 登录配置)',
      );
    }
    resolveAndroidSigningEnv(region, process.env);
    if (artifactKinds.includes('aab')) {
      expectedUploadCertificateSha256 = resolveAndroidUploadCertificateSha256(
        region.authRegion,
        process.env,
      );
    }
  }

  const env = selfhostEnv(region, versionCode, desktopVersion);

  console.log('');
  console.log(`target: Android 纯构建(region=${region.authRegion}, ${region.androidPackage})`);
  console.log(`artifacts: ${artifactKinds.join(' + ')}${args.artifacts == null ? ' (按 region 默认)' : ' (--artifacts 覆盖)'}`);
  console.log(`version / versionCode: ${version} / ${versionCode}${args.versionCode != null ? ' (--version-code 覆盖)' : ' (取 android-version.json 现值)'}`);
  const suffix = String(region.authRegion).toUpperCase();
  const aSign = region.androidSigning ?? {};
  const pwPreview = (base) => (process.env[`${base}_${suffix}`]?.trim() || (suffix === 'CN' ? process.env[base]?.trim() : '')) ? 'set' : '未设';
  const uploadCertPreview = artifactKinds.includes('aab')
    ? pwPreview('XDT_ANDROID_UPLOAD_CERT_SHA256')
    : '不适用';
  console.log(`sign: 自有 keystore 自签,path=${aSign.keystorePath || '(JSON 未填)'} alias=${aSign.keyAlias || '(JSON 未填)'} storePw(env ${suffix})=${pwPreview('XDT_ANDROID_KEYSTORE_PASSWORD')} keyPw(env ${suffix})=${pwPreview('XDT_ANDROID_KEY_PASSWORD')} uploadCertSha256(env ${suffix})=${uploadCertPreview}`);
  const gradleTasks = androidGradleTasksForArtifacts(artifactKinds, {
    splitGooglePlay: region.authRegion === 'global',
  });
  console.log(`steps: prebuild → patch build.gradle 签名 → gradlew ${gradleTasks.join(' ')} → 回读/核对 runtimeVersion → metadata/签名校验(仅构建,无上传/发布)`);
  if (missingBake.length) {
    console.log(`selfhost 必填缺失: ${missingBake.join(', ')}(--execute 前须在 self-host-regions.json 补齐;prebuild 期 app.config.js 硬校验)`);
  }
  const display = bakedDisplayEnv(region, versionCode, desktopVersion);
  for (const line of formatBakedEnvLines(display, { extraKeys: ['XDT_ANDROID_VERSION_CODE'] })) console.log(line);
  const injectedKeys = new Set(Object.keys(display));
  const inheritedPublicKeys = Object.keys(env).filter((k) => k.startsWith('EXPO_PUBLIC_') && !injectedKeys.has(k)).sort();
  console.log(`打包机 env 继承的 EXPO_PUBLIC_*(将随构建一并烤入,仅列键名): ${inheritedPublicKeys.join(', ') || '(无)'}`);
  if (!args.execute) {
    console.log('dry-run: 传 --execute 才真正构建(需 Android SDK + JDK 17 + keystore 口令 env)');
    return;
  }

  androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.preflight;
  assertPublicEnv(env, { variant: 'production', requiredKeys: SELF_HOST_PUBLIC_ENV_KEYS });

  androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.toolchain;
  const built = buildAndroidArtifacts(env, region, artifactKinds);
  for (const kind of artifactKinds) log(`  ✓ ${kind}: ${built.artifacts[kind]}`);

  androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.artifactValidation;
  const runtimeVersions = {};
  if (built.artifacts.apk) {
    runtimeVersions.apk = readEmbeddedRuntimeVersionFromApk(built.artifacts.apk);
    log(`  ✓ runtimeVersion(APK assets/fingerprint): ${runtimeVersions.apk}`);
    validateApkMetadata(built.artifacts.apk, region.androidPackage, versionCode);
  }
  if (built.artifacts.aab) {
    runtimeVersions.aab = readEmbeddedRuntimeVersionFromAab(built.artifacts.aab);
    log(`  ✓ runtimeVersion(AAB base/assets/fingerprint): ${runtimeVersions.aab}`);
    validateAabMetadata(
      built.artifacts.aab,
      built.androidDir,
      region.androidPackage,
      versionCode,
      version,
    );
    validateAabSignature(
      built.artifacts.aab,
      built.javaEnv,
      expectedUploadCertificateSha256,
    );
  }
  const uniqueRuntimeVersions = [...new Set(Object.values(runtimeVersions))];
  if (uniqueRuntimeVersions.length !== 1) {
    throw new Error(`APK/AAB runtimeVersion 不一致:${JSON.stringify(runtimeVersions)}`);
  }
  const runtimeVersion = uniqueRuntimeVersions[0];
  if (region.authRegion === 'global') validateDistributionPermissions(built.artifacts);

  const symbols = resolve(MOBILE_DIR, 'artifacts/android-native-symbols', rawRegion, String(versionCode));
  try {
    const { archived, missing, dynamic } = archiveNativeSymbols(built.androidDir, built.variants, symbols);
    log(`  Native 符号归档 ${archived} 个库，其中仅动态符号 ${dynamic} 个，缺失或已剥离 ${missing} 项，私有目录 ${symbols}`);
    if (!archived) log('  警告：本次无可用 Native 符号，请检查 NDK 和 Gradle 中间产物。');
  } catch {
    log('  警告：Native 符号归档未完成，请检查 ANDROID_NDK_HOME 和归档目录。');
  }

  const finalArtifacts = { ...built.artifacts };
  const finalMappings = { ...built.mappings };
  if (typeof args.out === 'string' && args.out) {
    androidBuildFailureStage = ANDROID_BUILD_FAILURE_STAGE.output;
    const outDir = resolve(String(args.out));
    if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
    for (const kind of artifactKinds) {
      const source = built.artifacts[kind];
      const destination = join(outDir, basename(source));
      copyFileSync(source, destination);
      finalArtifacts[kind] = destination;
    }
    for (const [variant, source] of Object.entries(built.mappings)) {
      const destination = join(outDir, `mapping-${variant}.txt`);
      copyFileSync(source, destination);
      finalMappings[variant] = destination;
    }
  }

  console.log('');
  console.log('==================== Android 构建完成 ====================');
  for (const kind of artifactKinds) {
    console.log(`  ${kind.padEnd(14)} : ${finalArtifacts[kind]}`);
  }
  for (const [variant, mappingPath] of Object.entries(finalMappings)) {
    console.log(`  ${`mapping(${variant})`.padEnd(14)} : ${mappingPath}`);
  }
  console.log(`  version        : ${version} (${versionCode})`);
  console.log(`  runtimeVersion : ${runtimeVersion}`);
  console.log('  注意:本脚本只构建;APK/AAB 使用同一 release keystore,分发/商店上传由发布方流程另行处理。');
  console.log('==========================================================');
}

main().catch(() => {
  reportAndroidBuildFailure();
  process.exit(1);
});

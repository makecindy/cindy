#!/usr/bin/env node

import { execFileSync, execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopDaemonTarget } from '../../remote-daemon/scripts/desktop-target.mjs';
import { ensureBinary } from '../../../scripts/ensure-agent-binaries.mjs';
import { openPinPullRequest, updateVendors, verifyPinnedVendors } from '../../../scripts/vendor-update.mjs';
import { installPinnedPlatform as installPinnedRipgrep } from '../../../tools/ripgrep/update.mjs';
import { desktopClientBuildEnv } from '../../../scripts/shared/client-endpoint-build-env.mjs';
import { desktopLogUploadBuildEnv, LOG_UPLOAD_TARGET_ENV } from '../../../scripts/shared/log-upload-build-env.mjs';
import {
  DESKTOP_ROOT,
  RELEASE_DIR,
  PACKAGED_APP_NAME,
  packagedAppName,
  loadDotenv,
  exec,
  writePackageVersion,
  runDbValidate,
  verifyPackagedDrizzle,
  verifyPackagedSkillVersionRecords,
  runSmokeTest,
  fetchExistingManifestIfAvailable,
  findInstallerArtifact,
  ensureLinuxRuntimeAssets,
  logLinuxPackagingRequirements,
  writeMacEntitlements,
  adhocSignMacApp,
  resolveAppleIdentity,
  fileEntry,
  verifyMacAppArch,
  signAndPackMacApp,
} from './ci/lib.mjs';
import {
  parsePackageArgs,
  resolvePackageVersion,
  resetArtifactDir,
  fillArtifactDir,
  assertCiArtifactEnvironment,
  artifactBaseName,
  buildBuildInfo,
  packagedDesktopLayout,
  debianArch,
  pageManualBuildInfo,
  assertPageManualCommitted,
  buildWindowsAuthenticodeAuditCommand,
  createWindowsHotfixZip,
  MANAGED_HOST_UNVERIFIED,
  shouldRunStartupInPackageDesktop,
} from './ci/package-lib.mjs';
import { PLUGIN_PAGE_MANUAL_SKILL_PATH } from '../src/shared/pluginPageManual.mjs';
import { applyMacSigningConfigToEnv, applyReleaseCdnBaseUrlToEnv } from './ci/release-regions.mjs';
import { startupSupport } from './ci/startup-host.mjs';
import { createMacUpdateParts } from './ci/update-parts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function collectBuildMeta() {
  const journal = JSON.parse(
    fs.readFileSync(path.join(DESKTOP_ROOT, 'drizzle', 'meta', '_journal.json'), 'utf8'),
  );
  const entries = Array.isArray(journal.entries) ? journal.entries : [];
  const schemaVersionMax = entries.reduce(
    (max, e) => (typeof e.idx === 'number' && e.idx > max ? e.idx : max),
    -1,
  );
  const migrationFiles = fs
    .readdirSync(path.join(DESKTOP_ROOT, 'drizzle'))
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();

  let commitSha = '';
  try {
    commitSha = execSync('git rev-parse HEAD', { encoding: 'utf8', cwd: DESKTOP_ROOT }).trim();
  } catch { }

  let electronVersion = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
    electronVersion = pkg.devDependencies?.electron ?? '';
  } catch { }

  return { schemaVersionMax, migrationFiles, commitSha, electronVersion };
}

function verifyPackagedSourceMetadata({ appName, platform, arch, expectedCommit }) {
  const packagedDir = path.join(DESKTOP_ROOT, 'out', `${appName}-${platform}-${arch}`);
  const metadataPath = path.join(packagedDir, ...packagedDesktopLayout(platform, appName).resources.split('/'), 'cindy-source.json');
  if (!fs.existsSync(metadataPath)) {
    throw new Error(`packaged Cindy source metadata missing at ${metadataPath}`);
  }
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  } catch (err) {
    throw new Error(`packaged Cindy source metadata is invalid JSON: ${err.message}`);
  }
  if (
    !metadata ||
    typeof metadata.sourceCommit !== 'string' ||
    !metadata.sourceCommit ||
    typeof metadata.builtAt !== 'string' ||
    !metadata.builtAt ||
    Number.isNaN(Date.parse(metadata.builtAt))
  ) {
    throw new Error(`packaged Cindy source metadata has invalid sourceCommit/builtAt: ${metadataPath}`);
  }
  if (expectedCommit && metadata.sourceCommit !== expectedCommit) {
    throw new Error(
      `packaged Cindy source metadata commit mismatch: expected ${expectedCommit}, got ${metadata.sourceCommit}`,
    );
  }
  console.log(`    verified packaged source metadata: ${metadata.sourceCommit}`);
}

async function fetchCdnBaselineVersion(platformKey, region) {
  applyReleaseCdnBaseUrlToEnv(region);
  const manifest = await fetchExistingManifestIfAvailable(platformKey, region);
  if (!manifest) {
    throw new Error(`CDN 上没有 ${platformKey} 的 manifest,无法计算 bump 基线;请显式传 --version x.y.z`);
  }
  return manifest.app?.version ?? '';
}

function cleanOutDir() {
  const outDir = path.join(DESKTOP_ROOT, 'out');
  if (!fs.existsSync(outDir)) return;
  console.log('==> Cleaning previous build output...');
  try {
    fs.rmSync(outDir, { recursive: true, force: true });
  } catch (err) {
    console.error(`ERROR: Cannot remove ${outDir} — is ${PACKAGED_APP_NAME} still running or antivirus scanning it?`);
    console.error(err.message);
    process.exit(1);
  }
}

function runForgeMake({
  managedHost,
  platform,
  arch,
  region,
  version,
  versionless,
  ciArtifact,
  noSign,
  webAuthnAppleTeamId,
  deferMacSigning,
}) {
  console.log('==> Building remote bundles...');
  execSync('node scripts/build-remote-bundles.mjs', { cwd: DESKTOP_ROOT, stdio: 'inherit' });

  console.log(`==> Running electron-forge make (${platform}-${arch}, region=${region})...`);
  const daemonRoot = path.resolve(DESKTOP_ROOT, '../remote-daemon');
  let release = process.env.CINDY_REMOTE_DAEMON_RELEASE_DIR?.trim();
  if (!release) {
    const daemonVersion = versionless ? '0.0.1' : version;
    const bundleId = region === 'cn' ? 'com.xd.cindycn.remote-daemon' : 'com.xd.cindy.remote-daemon';
    const target = desktopDaemonTarget(daemonRoot, platform, arch, bundleId);
    execFileSync(process.execPath, ['scripts/package-release.mjs', '--version', daemonVersion,
      '--bundle-id', bundleId, ...target.args], {
      cwd: daemonRoot, stdio: 'inherit',
    });
    release = path.join(target.releaseBase, daemonVersion);
  }
  const forgeEnv = {
    ...process.env,
    NODE_ENV: 'production',
    CINDY_REMOTE_DAEMON_RELEASE_DIR: release,
    ...desktopClientBuildEnv({ allowEnvOverride: false, authRegion: region }),
    ...(ciArtifact ? { [LOG_UPLOAD_TARGET_ENV]: '' } :
      desktopLogUploadBuildEnv({ authRegion: region, allowMissing: versionless })),
    CINDY_AUTH_REGION: region,
    APP_VERSION: version,
    CINDY_WEBAUTHN_APPLE_TEAM_ID: webAuthnAppleTeamId ?? '',
    CINDY_FORGE_DEFER_MAC_SIGNING: deferMacSigning ? '1' : '',
    CINDY_FORGE_CI_ARTIFACT: ciArtifact ? '1' : '',
  };
  for (const key of Object.keys(forgeEnv)) {
    if (['nodefaultcurrentdirectoryinexepath', 'cindy_forge_handover'].includes(key.toLowerCase())) delete forgeEnv[key];
  }
  if (managedHost) forgeEnv.CINDY_FORGE_HANDOVER = managedHost;
  if (noSign) delete forgeEnv.CINDY_WIN_SIGN_CMD;
  execFileSync(process.execPath, [
    path.join(__dirname, 'forge-cli.mjs'), 'make', '--platform', platform, '--arch', arch,
  ], {
    cwd: DESKTOP_ROOT,
    stdio: 'inherit',
    env: forgeEnv,
  });
}

function psq(value) {
  return String(value).replaceAll("'", "''");
}

function isPhysicalArm64Mac() {
  try {
    return execSync('sysctl -in hw.optional.arm64', { encoding: 'utf8' }).trim() === '1';
  } catch {
    return false;
  }
}

function verifyMacBinaryArch(appName, arch) {
  try {
    verifyMacAppArch(path.join(DESKTOP_ROOT, 'out', `${appName}-darwin-${arch}`, `${appName}.app`), arch);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

function findSetupExe(makeBaseDir) {
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(full);
        if (found) return found;
      } else if (entry.name.endsWith('.exe') && entry.name.toLowerCase().includes('setup')) {
        return full;
      }
    }
    return null;
  }
  return walk(makeBaseDir);
}

async function finishWindows({ artifactDir, baseName, appName, arch, versionless, allowUnsigned, noSign }) {
  const makeBaseDir = path.join(DESKTOP_ROOT, 'out', 'make');
  const packagedDir = path.join(DESKTOP_ROOT, 'out', `${appName}-win32-${arch}`);
  if (!fs.existsSync(packagedDir)) {
    console.error(`ERROR: ${packagedDir} not found`);
    process.exit(1);
  }
  const setupExe = findSetupExe(makeBaseDir);
  if (!setupExe) {
    console.error(`ERROR: No Setup.exe found under ${makeBaseDir}`);
    process.exit(1);
  }

  const winSignCmd = noSign ? undefined : process.env.CINDY_WIN_SIGN_CMD;
  let installerSigned = false;
  if (noSign) {
    console.log('==> --no-sign: installer / uninstaller / internal binaries are UNSIGNED');
  } else if (winSignCmd) {
    const badSigStatuses = ['NotSigned', 'HashMismatch'];
    const sigStatus = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-AuthenticodeSignature '${psq(setupExe)}').Status`],
      { encoding: 'utf8' },
    ).trim();
    if (badSigStatuses.includes(sigStatus)) {
      console.error(`ERROR: CINDY_WIN_SIGN_CMD 已设置且 make 成功,但 Setup.exe 签名状态为 ${sigStatus}。`);
      console.error('       外部签名命令疑似 no-op 或签名后文件被改动,请检查 CINDY_WIN_SIGN_CMD 配置与构建流程。');
      process.exit(1);
    }
    const resourcesDir = path.join(packagedDir, 'resources');
    const badBinaries = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        buildWindowsAuthenticodeAuditCommand(packagedDir, resourcesDir),
      ],
      { encoding: 'utf8' },
    ).trim();
    if (badBinaries) {
      console.error('ERROR: packaged 目录内以下 PE 文件(.exe / .dll / .node)签名不可用(未签 / 签名后被改动;forge 签名范围可能有遗漏):');
      console.error(badBinaries);
      process.exit(1);
    }
    installerSigned = true;
  } else if (!versionless && !allowUnsigned) {
    console.error('ERROR: 有版本的 Windows 打包要求 CINDY_WIN_SIGN_CMD(安装包 / 卸载器 / 包内 PE 均在 forge make 阶段签名)。');
    console.error('       缺签名的包在严格策略 Windows 机器上热更/启动/卸载会被拦。');
    console.error('       确要产出未签名包时加 --allow-unsigned。');
    process.exit(1);
  } else {
    console.log('==> CINDY_WIN_SIGN_CMD not set — installer / uninstaller / internal binaries are UNSIGNED');
  }

  const installerPath = path.join(artifactDir, `${baseName}-Setup.exe`);
  fs.copyFileSync(setupExe, installerPath);

  const files = [fileEntry('installer', installerPath)];

  if (!versionless) {
    const hotfixZipPath = path.join(artifactDir, `${baseName}-hotfix.zip`);
    console.log('==> Creating hotfix ZIP from packaged app...');
    createWindowsHotfixZip({ packagedDir, hotfixZipPath });
    files.push(fileEntry('hotfix', hotfixZipPath));
  }

  return { files, signing: { installerSigned, internalExesSigned: Boolean(winSignCmd) } };
}

async function finishDarwin({
  artifactDir,
  baseName,
  appName,
  arch,
  version,
  versionless,
  allowUnsigned,
  noSign,
  macSigningIdentity,
  webAuthnProvisioningProfile,
  updateParts,
}) {
  const packagedDir = path.join(DESKTOP_ROOT, 'out', `${appName}-darwin-${arch}`);
  const appPath = path.join(packagedDir, `${appName}.app`);
  if (!fs.existsSync(appPath)) {
    console.error(`ERROR: ${appPath} not found`);
    process.exit(1);
  }

  const applePassword = noSign ? undefined : process.env.APPLE_APP_PASSWORD;
  const wantsRealSigning = !versionless && !noSign;

  if (wantsRealSigning && !applePassword && !allowUnsigned) {
    console.error('ERROR: 有版本的 macOS 打包要求 APPLE_APP_PASSWORD(Developer ID 签名 + 公证)。');
    console.error('       确要降级 ad-hoc 签名时加 --allow-unsigned(产物无法过 Gatekeeper 分发)。');
    console.error('       打包机不持有签名密钥时用 --stage build,再在签名机跑 sign-desktop.mjs。');
    process.exit(1);
  }

  if (wantsRealSigning && applePassword) {
    const files = signAndPackMacApp({
      packagedDir,
      appName,
      arch,
      artifactDir,
      baseName,
      identity: macSigningIdentity ?? { ...resolveAppleIdentity(), applePassword },
      webAuthnProvisioningProfile,
    });
    if (updateParts) {
      console.log('==> Creating update parts...');
      files.push(...await createMacUpdateParts({ appPath, artifactDir, baseName: `${baseName}-${arch}`, version, arch }));
    }
    return { files, signing: { mode: 'developer-id+notarized' } };
  }

  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const helperEntitlementsPath = path.join(RELEASE_DIR, 'build-helper.entitlements');
  const mainEntitlementsPath = path.join(RELEASE_DIR, 'build-main.entitlements');
  writeMacEntitlements(helperEntitlementsPath);
  writeMacEntitlements(mainEntitlementsPath, { appleEvents: true });
  adhocSignMacApp(appPath, helperEntitlementsPath, mainEntitlementsPath, arch);
  verifyMacBinaryArch(appName, arch);
  const appZipPath = path.join(artifactDir, `${baseName}-${arch}.zip`);
  console.log('==> Creating app ZIP (ad-hoc signed)...');
  if (fs.existsSync(appZipPath)) fs.unlinkSync(appZipPath);
  exec(`/usr/bin/ditto -c -k --keepParent "${appPath}" "${appZipPath}"`);
  return { files: [fileEntry('installer', appZipPath)], signing: { mode: 'adhoc' } };
}

async function finishDarwinBuildStage({ artifactDir, baseName, appName, arch, webAuthnAppleTeamId }) {
  const packagedDir = path.join(DESKTOP_ROOT, 'out', `${appName}-darwin-${arch}`);
  verifyMacBinaryArch(appName, arch);
  const payloadPath = path.join(artifactDir, `${baseName}-${arch}-unsigned.zip`);
  console.log('==> Archiving unsigned app for the signing machine...');
  exec(`/usr/bin/ditto -c -k "${packagedDir}" "${payloadPath}"`);
  return {
    files: [fileEntry('unsigned-app', payloadPath)],
    signing: { mode: 'pending', webAuthnAppleTeamId: webAuthnAppleTeamId ?? null },
  };
}

function assertStartupPossible(platform, archs) {
  for (const arch of archs) {
    const support = startupSupport({ platform, arch });
    if (support.ok) continue;
    console.error(`ERROR: 打包前检查没通过:${platform}-${arch} 打好后无法在本机做启动检查。`);
    console.error(`       ${support.reason}`);
    if (platform === 'darwin') {
      console.error('       也可以加 --stage build 分步打包,签名后在能启动它的 Mac 上执行 release:verify-startup。');
    }
    process.exit(1);
  }
}

function verifyStartup(buildInfoPath) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/verify-startup.mts', '--build-info', buildInfoPath], {
    cwd: DESKTOP_ROOT,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('最终包没有通过启动检查,已删除本次产物。');
}

async function finishLinux({ artifactDir, baseName, arch }) {
  const makeBaseDir = path.join(DESKTOP_ROOT, 'out', 'make');
  const debPath = findInstallerArtifact(makeBaseDir, 'deb');
  if (!debPath) {
    console.error(`ERROR: No .deb found under ${makeBaseDir}`);
    process.exit(1);
  }
  const installerPath = path.join(artifactDir, `${baseName}-${debianArch(arch)}.deb`);
  fs.copyFileSync(debPath, installerPath);
  return { files: [fileEntry('installer', installerPath)], signing: { mode: 'none' } };
}

async function main() {
  let args;
  try {
    args = parsePackageArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  const { platform, archs, region, versionSpec, skipSmoke, allowUnsigned, noSign, ciArtifact } = args;
  if (ciArtifact) {
    assertCiArtifactEnvironment(process.env, DESKTOP_ROOT);
  } else {
    loadDotenv(undefined, { refreshReleaseConfig: false });
  }
  const buildStage = args.stage === 'build';
  const { mustStart, managedHostUnverified, startsHere } = shouldRunStartupInPackageDesktop({
    versionSpec,
    ciArtifact,
    stage: args.stage,
    managedHost: args.managedHost,
    platform,
  });
  process.env.CINDY_AUTH_REGION = region;
  if (platform === 'darwin' && !noSign && !buildStage) applyMacSigningConfigToEnv(region);

  if (platform !== process.platform) {
    console.error(`ERROR: 不支持交叉打包(当前 ${process.platform},目标 ${platform});请在目标平台机器上执行。`);
    process.exit(1);
  }

  if (startsHere) assertStartupPossible(platform, archs);

  const { version, versionless } = await resolvePackageVersion(versionSpec, () =>
    fetchCdnBaselineVersion(platform === 'darwin' ? 'darwin-arm64' : `${platform}-${archs[0]}`, region),
  );
  const applePassword =
    platform === 'darwin' && !versionless && !noSign && !buildStage ? process.env.APPLE_APP_PASSWORD : undefined;
  const macSigningIdentity = applePassword
    ? { ...resolveAppleIdentity(), applePassword }
    : undefined;
  const webAuthnProfileValue =
    macSigningIdentity && process.env.CINDY_MAC_WEBAUTHN_PROVISIONING_PROFILE?.trim();
  const webAuthnProvisioningProfile = webAuthnProfileValue
    ? path.resolve(DESKTOP_ROOT, webAuthnProfileValue)
    : undefined;
  if (
    webAuthnProvisioningProfile &&
    (!fs.existsSync(webAuthnProvisioningProfile) ||
      !fs.statSync(webAuthnProvisioningProfile).isFile())
  ) {
    throw new Error(
      `CINDY_MAC_WEBAUTHN_PROVISIONING_PROFILE is not a file: ${webAuthnProvisioningProfile}`,
    );
  }
  if (macSigningIdentity && !webAuthnProvisioningProfile) {
    console.warn(
      'WARN: macOS Touch ID WebAuthn is disabled: set CINDY_MAC_WEBAUTHN_PROVISIONING_PROFILE to a Developer ID provisioning profile that authorizes keychain-access-groups.',
    );
  }
  const webAuthnAppleTeamId = buildStage
    ? process.env.APPLE_TEAM_ID?.trim() || undefined
    : webAuthnProvisioningProfile ? macSigningIdentity?.teamId : undefined;

  console.log('='.repeat(60));
  console.log(`==> Package Cindy desktop`);
  console.log(`    platform: ${archs.map((a) => `${platform}-${a}`).join(' + ')}`);
  console.log(`    region:   ${region}`);
  console.log(`    version:  ${versionless ? `(版本无关,占位 ${version},不参与热更新)` : version}`);
  console.log('='.repeat(60));

  const vendorsMode = args.vendors;
  let vendors = null;
  let vendorsDirtyBefore = [];
  if (vendorsMode === 'pinned') {
    console.log('==> Agent runtimes: pinned — verifying upstream SHA-256, not executing');
    const { verified, components } = await verifyPinnedVendors({ platforms: archs.map((a) => `${platform}-${a}`) });
    vendors = { mode: 'pinned', changes: [], gate: [], verified, components };
    for (const platformKey of archs.map((a) => `${platform}-${a}`)) await installPinnedRipgrep(platformKey);
  } else if (vendorsMode) {
    const target = vendorsMode === 'latest'
      ? vendorsMode
      : JSON.parse(fs.readFileSync(path.resolve(vendorsMode), 'utf8')).vendors?.components;
    if (!target) throw new Error(`--vendors ${vendorsMode}: build-info.json 里没有 vendors.components`);
    console.log(`==> Agent runtimes: ${typeof target === 'string' ? target : `versions from ${vendorsMode}`} + smoke/integration gate`);
    if (!versionless && !buildStage) console.log('WARN: 这会在本机运行刚下载的上游二进制;本机若持有签名密钥,请改用缺省的 --vendors pinned。');
    const { changes, steps, dirtyBefore, components, rejected } = await updateVendors({ target });
    vendors = { mode: typeof target === 'string' ? target : 'from-build-info', changes, gate: steps, components, rejected };
    vendorsDirtyBefore = dirtyBefore;
  }

  if (platform === 'linux') {
    for (const platformKey of archs.map((a) => `${platform}-${a}`)) {
      await ensureLinuxRuntimeAssets({ platformKey });
    }
    logLinuxPackagingRequirements();
  } else {
    for (const platformKey of archs.map((a) => `${platform}-${a}`)) {
      await ensureBinary('ripgrep', platformKey);
    }
  }

  runDbValidate();

  const pageManualRepoPath = path.join('resources', 'system-skills', ...PLUGIN_PAGE_MANUAL_SKILL_PATH.split('/'));
  assertPageManualCommitted({
    porcelain: versionless
      ? ''
      : execFileSync('git', ['status', '--porcelain', '--', pageManualRepoPath], { cwd: DESKTOP_ROOT, encoding: 'utf8' }),
    versionless,
    manualPath: `apps/desktop/${pageManualRepoPath}`,
  });

  writePackageVersion(version);

  const appName = packagedAppName(region);
  const baseName = artifactBaseName({ version, versionless });
  const finishers = { win32: finishWindows, darwin: finishDarwin, linux: finishLinux };
  const meta = collectBuildMeta();
  const results = [];

  for (const arch of archs) {
    const platformKey = `${platform}-${arch}`;

    const artifactDir = resetArtifactDir(RELEASE_DIR, { region, version, versionless, platformKey, ciArtifact });

    cleanOutDir();
    runForgeMake({
      managedHost: args.managedHost && JSON.stringify({
        root: args.managedHost, publicKey: args.managedHostKey, commit: meta.commitSha, handover: args.managedHostSwitch,
      }),
      platform,
      arch,
      region,
      version,
      versionless,
      ciArtifact,
      noSign,
      webAuthnAppleTeamId,
      deferMacSigning: Boolean(macSigningIdentity) || buildStage || arch === 'x64',
    });

    verifyPackagedSourceMetadata({
      appName,
      platform,
      arch,
      expectedCommit: meta.commitSha,
    });

    const drizzleOut = path.join(
      DESKTOP_ROOT, 'out', `${appName}-${platformKey}`, ...packagedDesktopLayout(platform, appName).resources.split('/'), 'drizzle',
    );
    verifyPackagedDrizzle(drizzleOut);
    verifyPackagedSkillVersionRecords(path.join(path.dirname(drizzleOut), 'system-skills'));

    const packagedManual = path.join(path.dirname(drizzleOut), 'system-skills', ...PLUGIN_PAGE_MANUAL_SKILL_PATH.split('/'));
    const mcpAppsManual = pageManualBuildInfo(fs.existsSync(packagedManual) ? fs.readFileSync(packagedManual) : null);

    if (skipSmoke) {
      console.log('==> Skipping packaged smoke test (--skip-smoke)');
    } else if (!versionless) {
      if (managedHostUnverified) console.warn(`WARN: ${MANAGED_HOST_UNVERIFIED}`);
      else console.log(buildStage
        ? '==> 启动检查在签名后进行:release:sign 完成后执行 release:verify-startup'
        : '==> 启动检查将在签名和生成安装包之后,用最终包进行');
    } else if (platform === 'darwin' && arch === 'arm64' && !isPhysicalArm64Mac()) {
      verifyMacBinaryArch(appName, arch);
      console.log('==> Skipping smoke: arm64 artifact not runnable on Intel host (binary arch verified)');
    } else {
      runSmokeTest(platform, arch, region);
    }

    const { files, buildInfoPath } = await fillArtifactDir(artifactDir, async () => {
      const { files, signing } = await (buildStage ? finishDarwinBuildStage : finishers[platform])({
        artifactDir,
        baseName,
        appName,
        arch,
        version,
        versionless,
        allowUnsigned,
        noSign,
        macSigningIdentity,
        webAuthnProvisioningProfile,
        webAuthnAppleTeamId,
        updateParts: args.updateParts,
      });

      const buildInfo = buildBuildInfo({
        version,
        versionless,
        region,
        platform,
        arch,
        commitSha: meta.commitSha,
        electronVersion: meta.electronVersion,
        schemaVersionMax: meta.schemaVersionMax,
        migrationFiles: meta.migrationFiles,
        files,
        signing,
        mcpAppsManual,
        vendors,
        managedHost: Boolean(args.managedHost),
        managedHostSwitch: args.managedHostSwitch,
        awaitingStartup: mustStart,
      });
      if (ciArtifact) buildInfo.purpose = 'ci-functional';
      const buildInfoPath = path.join(artifactDir, 'build-info.json');
      fs.writeFileSync(buildInfoPath, JSON.stringify(buildInfo, null, 2) + '\n');
      if (startsHere) verifyStartup(buildInfoPath);
      return { files, buildInfoPath };
    });

    results.push({ platformKey, artifactDir, files, buildInfoPath });
  }

  console.log('');
  console.log('=== Package complete ===');
  for (const r of results) {
    console.log(`Artifacts:  ${r.artifactDir}`);
    for (const f of r.files) {
      console.log(`  [${f.role}] ${f.name}  ${(f.size / 1024 / 1024).toFixed(1)} MB  sha256=${f.sha256.slice(0, 12)}…`);
    }
    console.log(`Build info: ${r.buildInfoPath}`);
  }
  if (managedHostUnverified) console.warn(`WARN: ${MANAGED_HOST_UNVERIFIED}`);
  if (versionless) {
    console.log('注意: 版本无关包(0.0.0)不参与热更新,仅供本地/社区使用,不能作为发布产物。');
  }
  if (vendors?.changes.length) {
    try {
      openPinPullRequest({ changes: vendors.changes, steps: vendors.gate, dirtyBefore: vendorsDirtyBefore });
    } catch (err) {
      console.warn(`WARN: 升级后的 pin 未能自动提交(${err.message});请提交 tools/*/latest.json、SDK package.json 与 pnpm-lock.yaml。`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

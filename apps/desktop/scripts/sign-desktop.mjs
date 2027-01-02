#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  DESKTOP_ROOT,
  loadDotenv,
  packagedAppName,
  resolveAppleIdentity,
  sha256,
  signAndPackMacApp,
} from './ci/lib.mjs';
import { artifactBaseName, assertManagedHostSha256, assertSignableBuildInfo, readManagedHost, signedBuildInfo } from './ci/package-lib.mjs';
import { applyMacSigningConfigToEnv } from './ci/release-regions.mjs';

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(1);
}

function assertNoLinksOut(dir, { allowInternal }) {
  const root = fs.realpathSync(dir);
  for (const rel of fs.readdirSync(root, { recursive: true })) {
    const full = path.join(root, rel);
    if (!fs.lstatSync(full).isSymbolicLink()) continue;
    let target;
    try {
      target = fs.realpathSync(full);
    } catch {
      throw new Error(`${full} 是无法解析的链接(${fs.readlinkSync(full)}),拒绝签名`);
    }
    if (!allowInternal || !target.startsWith(root + path.sep)) throw new Error(`${full} 是指向 ${target} 的链接,拒绝签名`);
  }
}

function main() {
  loadDotenv(undefined, { refreshReleaseConfig: false });
  const { values } = parseArgs({ options: { 'build-info': { type: 'string' }, 'managed-host-sha256': { type: 'string' } } });
  if (!values['build-info']) fail('用法: sign-desktop.mjs --build-info <package-desktop.mjs --stage build 写出的 build-info.json> [--managed-host-sha256 <签 Host 时记下的摘要>]');
  const hostSha256 = values['managed-host-sha256'];
  if (hostSha256 !== undefined) assertManagedHostSha256(hostSha256);
  if (process.platform !== 'darwin') fail('macOS 签名与公证只能在 macOS 上执行');

  const buildInfoPath = path.resolve(values['build-info']);
  const artifactDir = path.dirname(buildInfoPath);
  if (fs.lstatSync(artifactDir).isSymbolicLink()) fail(`${artifactDir} 是链接,请拷贝真实目录`);
  assertNoLinksOut(artifactDir, { allowInternal: false });
  const pending = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
  let region, arch, version, unsignedName;
  try {
    ({ region, arch, version, unsignedName } = assertSignableBuildInfo(pending));
  } catch (err) {
    fail(`${buildInfoPath} 不是可签名的 --stage build 产物: ${err.message}`);
  }
  if (readManagedHost(pending) !== Boolean(hostSha256)) {
    fail(hostSha256 ? '传了 --managed-host-sha256,但 build-info 说包里没有 Host' : '这个包带了 Host,必须传 --managed-host-sha256。填签 Host 时独立记下的摘要');
  }
  const unsigned = pending.files.find((f) => f.role === 'unsigned-app');
  const payloadPath = path.join(artifactDir, unsignedName);
  if (!fs.existsSync(payloadPath)) fail(`未签名包不存在: ${payloadPath}`);
  const actual = { sha256: sha256(payloadPath), size: fs.statSync(payloadPath).size };
  if (actual.sha256 !== unsigned.sha256 || actual.size !== unsigned.size) {
    fail(`${unsignedName} 与 build-info 记录不符(sha256 ${actual.sha256} / ${unsigned.sha256},size ${actual.size} / ${unsigned.size})`);
  }

  let headCommit = '';
  try {
    headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: DESKTOP_ROOT, encoding: 'utf8' }).trim();
  } catch { }
  if (headCommit && pending.commitSha && headCommit !== pending.commitSha) {
    console.warn(`WARN: 签名机 checkout ${headCommit.slice(0, 12)} 与包的 commit ${pending.commitSha.slice(0, 12)} 不同;entitlements 与 DMG 背景取自签名机的 checkout。`);
  }

  applyMacSigningConfigToEnv(region);
  const applePassword = process.env.APPLE_APP_PASSWORD;
  if (!applePassword) fail('签名机缺 APPLE_APP_PASSWORD(Developer ID 签名 + 公证)');
  const identity = { ...resolveAppleIdentity(), applePassword };
  signedBuildInfo(pending, { files: [], teamId: identity.teamId });

  const bakedTeamId = pending.signing.webAuthnAppleTeamId;
  const profileValue = process.env.CINDY_MAC_WEBAUTHN_PROVISIONING_PROFILE?.trim();
  let webAuthnProvisioningProfile;
  if (bakedTeamId) {
    if (!profileValue) fail(`包里烘焙了 WebAuthn Team ID ${bakedTeamId},签名机需要 CINDY_MAC_WEBAUTHN_PROVISIONING_PROFILE`);
    webAuthnProvisioningProfile = path.resolve(DESKTOP_ROOT, profileValue);
    if (!fs.existsSync(webAuthnProvisioningProfile) || !fs.statSync(webAuthnProvisioningProfile).isFile()) {
      fail(`CINDY_MAC_WEBAUTHN_PROVISIONING_PROFILE is not a file: ${webAuthnProvisioningProfile}`);
    }
  } else {
    console.warn('WARN: macOS Touch ID WebAuthn is disabled: the build machine did not bake APPLE_TEAM_ID into this package.');
  }

  const appName = packagedAppName(region);
  const baseName = artifactBaseName({ version, versionless: false });
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-sign-'));
  const packagedDir = path.join(workDir, `${appName}-darwin-${arch}`);
  const stageDir = path.join(workDir, 'out');
  const outputs = [`${baseName}-${arch}.dmg`, `${baseName}-${arch}-hotfix.zip`]
    .map((name) => path.join(artifactDir, name));
  try {
    console.log(`==> Unpacking ${unsignedName}...`);
    const entries = execFileSync('/usr/bin/zipinfo', ['-1', payloadPath], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
      .split('\n').filter(Boolean);
    const escaping = entries.find((e) => e.startsWith('/') || e.split('/').includes('..'));
    if (escaping) throw new Error(`${unsignedName} 含越界条目 ${escaping}`);
    execFileSync('/usr/bin/ditto', ['-x', '-k', payloadPath, packagedDir], { stdio: 'inherit' });
    assertNoLinksOut(packagedDir, { allowInternal: true });
    fs.mkdirSync(stageDir);
    const files = signAndPackMacApp({
      packagedDir,
      appName,
      arch,
      artifactDir: stageDir,
      baseName,
      identity,
      webAuthnProvisioningProfile,
      managedHost: { sha256: hostSha256, version, region, commit: pending.commitSha },
    });
    for (const { name } of files) {
      const dest = path.join(artifactDir, name);
      fs.rmSync(dest, { force: true });
      fs.copyFileSync(path.join(stageDir, name), dest, fs.constants.COPYFILE_EXCL);
    }
    const signed = signedBuildInfo(pending, { files, teamId: identity.teamId });
    const tmpPath = path.join(artifactDir, `.build-info.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(signed, null, 2) + '\n', { flag: 'wx' });
      fs.renameSync(tmpPath, buildInfoPath);
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
  } catch (err) {
    for (const file of outputs) fs.rmSync(file, { force: true });
    throw err;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  fs.rmSync(payloadPath);

  console.log('');
  console.log('=== Sign complete ===');
  for (const f of JSON.parse(fs.readFileSync(buildInfoPath, 'utf8')).unverifiedFiles) {
    console.log(`  [${f.role}] ${f.name}  ${(f.size / 1024 / 1024).toFixed(1)} MB  sha256=${f.sha256.slice(0, 12)}…`);
  }
  console.log(`Build info: ${buildInfoPath}`);
  console.log('');
  console.log(`还不能发布:签名机不启动 App。把整个 ${path.basename(artifactDir)} 目录拷到能启动 ${arch} 包的 Mac,`);
  console.log('在同一提交的仓库里执行 pnpm --dir apps/desktop release:verify-startup --build-info <build-info.json>。');
}

try {
  main();
} catch (err) {
  console.error(err);
  process.exit(1);
}

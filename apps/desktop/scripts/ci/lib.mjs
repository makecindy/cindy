import { computeDirSha256Sync } from '../../../remote-daemon/scripts/release-digest.mjs';
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { resolveReleaseCdnBaseUrl } from '../../../../scripts/shared/release-env.mjs';
import {
  CDN_BASE,
  OSS_BUCKET,
  OSS_PREFIX,
  OSS_REGION,
  resolveOssConfig,
  resolveOssCredentials,
  resolveReleaseRegion,
  refreshOssConfig,
  sha256,
  gzipFile,
  createOSSClient,
  uploadToOSS,
} from '../../../../scripts/shared/oss.mjs';
import { packWithManagedHost } from './managed-host-digest.mjs';
import { LINUX_STARTUP_PACKAGES } from './package-lib.mjs';

export {
  CDN_BASE,
  OSS_BUCKET,
  OSS_PREFIX,
  OSS_REGION,
  resolveOssConfig,
  resolveOssCredentials,
  resolveReleaseRegion,
  refreshOssConfig,
  sha256,
  gzipFile,
  createOSSClient,
  uploadToOSS,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SCRIPTS_DIR = path.resolve(__dirname, '..');
const APP_EXTENSION_ENTITLEMENTS_PATH = path.resolve(
  __dirname, '../../native/agent-island/live-activity/extension.entitlements',
);
const DESKTOP_WIDGETS_EXTENSION = 'CindyDesktopWidgets.appex';
export const DESKTOP_ROOT = path.resolve(SCRIPTS_DIR, '..');
export const PROJECT_ROOT = path.resolve(DESKTOP_ROOT, '../..');
export const RELEASE_DIR = path.join(DESKTOP_ROOT, 'release');

export const PACKAGED_APP_NAME = 'Cindy';

export const PACKAGED_APP_NAME_BY_REGION = Object.freeze({
  cn: 'Cindy',
  global: 'Cindy',
  dev: 'CindyDev',
});

export function packagedAppName(region = 'global') {
  const name = PACKAGED_APP_NAME_BY_REGION[region];
  if (!name) throw new Error(`unknown region: ${region}`);
  return name;
}

export const RELEASE_ARTIFACT_BASENAME_BY_REGION = Object.freeze({
  cn: 'cindy',
  global: 'cindy',
  dev: 'cindy-dev',
});

export function releaseArtifactBasename(region = 'global') {
  const name = RELEASE_ARTIFACT_BASENAME_BY_REGION[region];
  if (!name) throw new Error(`unknown region: ${region}`);
  return name;
}

export function assertNotPublishingCindyToLegacyChannel(ossPrefix) {
  if (process.env.XDT_ALLOW_LEGACY_CHANNEL_RELEASE === '1') return;
  if (PACKAGED_APP_NAME === 'Cindy' && ossPrefix === 'xdt-maker') {
    throw new Error(
      '[channel-freeze] 拒绝把 Cindy 身份的产物发布到已冻结的 /xdt-maker 渠道:'
      + '存量用户更新器会因 exe 布局变化(Cindy.exe)当场断裂。'
      + '等新渠道 OSS 前缀就绪后再发布;演练可设 XDT_ALLOW_LEGACY_CHANNEL_RELEASE=1 覆盖。',
    );
  }
}

export function resolveAppleIdentity() {
  const appleId = process.env.APPLE_ID?.trim();
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  const signIdentity = process.env.APPLE_SIGN_IDENTITY?.trim();
  const missing = [
    !appleId && 'APPLE_ID',
    !teamId && 'APPLE_TEAM_ID',
    !signIdentity && 'APPLE_SIGN_IDENTITY',
  ].filter(Boolean);
  if (missing.length > 0) {
    throw new Error(
      `mac 签名/公证身份缺失: ${missing.join(' / ')}。` +
        '配置途径(推荐): apps/desktop/scripts/release-regions.json 的 <region>.macSigning' +
        '(appleId / teamId / signIdentity);或直接设置同名环境变量。身份无代码默认值。',
    );
  }
  return { appleId, teamId, signIdentity };
}

export function loadDotenv(
  envFilePath = path.join(DESKTOP_ROOT, '.env'),
  { refreshReleaseConfig = true } = {},
) {
  try {
    const envFile = fs.readFileSync(envFilePath, 'utf8');
    for (const line of envFile.split('\n')) {
      const match = line.match(/^\s*([^#=]+?)\s*=\s*(.*?)\s*$/);
      if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
    }
  } catch { }
  if (refreshReleaseConfig) refreshOssConfig();
}

export function exec(cmd, opts = {}) {
  console.log(`    $ ${cmd}`);
  return execSync(cmd, { stdio: 'inherit', ...opts });
}

const PACKAGE_JSON_PATH = path.join(DESKTOP_ROOT, 'package.json');
let originalPackageJson = null;

export function writePackageVersion(version) {
  if (originalPackageJson === null) {
    originalPackageJson = fs.readFileSync(PACKAGE_JSON_PATH, 'utf8');
    process.on('exit', restorePackageJson);
    process.on('SIGINT', () => { restorePackageJson(); process.exit(130); });
    process.on('SIGTERM', () => { restorePackageJson(); process.exit(143); });
  }
  const pkg = JSON.parse(originalPackageJson);
  pkg.version = version;
  fs.writeFileSync(PACKAGE_JSON_PATH, JSON.stringify(pkg, null, 2) + '\n');
}

function restorePackageJson() {
  if (originalPackageJson === null) return;
  try { fs.writeFileSync(PACKAGE_JSON_PATH, originalPackageJson); } catch { }
}

export async function fetchExistingManifestIfAvailable(platformKey, region = 'global') {
  const cdnBase = resolveReleaseCdnBaseUrl(region);
  const canaryUrl = `${cdnBase}/manifest-${platformKey}-canary.json?t=${Date.now()}`;
  const canaryRes = await fetch(canaryUrl);
  if (canaryRes.ok) {
    return await canaryRes.json();
  }
  if (canaryRes.status !== 404) {
    throw new Error(`Failed to fetch canary manifest (${canaryRes.status}): ${canaryUrl}`);
  }
  const stableUrl = `${cdnBase}/manifest-${platformKey}.json?t=${Date.now()}`;
  const stableRes = await fetch(stableUrl);
  if (stableRes.ok) {
    return await stableRes.json();
  }
  if (stableRes.status === 404) {
    return null;
  }
  throw new Error(`Failed to fetch stable manifest (${stableRes.status}): ${stableUrl}`);
}

export async function fetchExistingManifest(platformKey) {
  const manifest = await fetchExistingManifestIfAvailable(platformKey);
  if (manifest) return manifest;
  throw new Error(`No manifest found for ${platformKey}`);
}

export async function fetchReferenceManifest(platformKeys) {
  for (const platformKey of platformKeys) {
    const manifest = await fetchExistingManifestIfAvailable(platformKey);
    if (manifest) {
      return { manifest, platformKey };
    }
  }
  throw new Error(`No reference manifest found for: ${platformKeys.join(', ')}`);
}

export function createInitialManifest(version, options = {}) {
  return {
    app: {
      version,
      ...(options.releaseNotes ? { releaseNotes: options.releaseNotes } : {}),
    },
    claudeCode: {
      version: '0.0.0',
      file: '',
      sha256: '',
      size: 0,
    },
  };
}

export function createLinuxFirstReleaseManifest(version, baseManifest, installer) {
  const releaseNotes = baseManifest?.app?.releaseNotes;
  const manifest = baseManifest
    ? JSON.parse(JSON.stringify(baseManifest))
    : createInitialManifest(version, { releaseNotes });
  manifest.app = {
    ...(manifest.app ?? {}),
    version,
  };
  delete manifest.app.hotfix;
  delete manifest.app.requireRelogin;
  delete manifest.installer;
  if (installer?.file && installer.sha256) {
    manifest.app.installer = {
      file: installer.file,
      sha256: installer.sha256,
      size: typeof installer.size === 'number' ? installer.size : 0,
    };
  } else {
    delete manifest.app.installer;
  }
  delete manifest.claudeCode;
  delete manifest.codex;
  delete manifest.ripgrep;
  return manifest;
}

export function linuxHostPlatformKey() {
  return `linux-${process.arch}`;
}
const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';
const MIN_LINUX_RUNTIME_ASSET_SIZE_BYTES = 1024;

function readFilePrefix(filePath, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function linuxRuntimeAssetPaths(platformKey = linuxHostPlatformKey()) {
  return [
    path.join(DESKTOP_ROOT, 'native', 'sqlite-vec', platformKey, 'vec0.so'),
  ];
}

export function collectLinuxRuntimeAssetProblems(assetPaths = linuxRuntimeAssetPaths()) {
  const missing = [];
  const invalid = [];
  for (const filePath of assetPaths) {
    if (!fs.existsSync(filePath)) {
      missing.push(filePath);
      continue;
    }
    const stat = fs.statSync(filePath);
    const prefix = readFilePrefix(filePath, LFS_POINTER_PREFIX.length);
    if (stat.size < MIN_LINUX_RUNTIME_ASSET_SIZE_BYTES || prefix === LFS_POINTER_PREFIX) {
      invalid.push(filePath);
    }
  }
  return { missing, invalid };
}

export async function ensureLinuxRuntimeAssets({
  label = 'Linux runtime assets',
  platformKey = linuxHostPlatformKey(),
} = {}) {
  const sqliteVecPath = path.join(DESKTOP_ROOT, 'native', 'sqlite-vec', platformKey, 'vec0.so');
  const { missing, invalid } = collectLinuxRuntimeAssetProblems([sqliteVecPath]);
  if (missing.length === 0 && invalid.length === 0) return;
  if (missing.length > 0) {
    console.error(`ERROR: ${label} missing:`);
    for (const filePath of missing) {
      console.error(`  - ${filePath}`);
    }
  }
  if (invalid.length > 0) {
    console.error(`ERROR: ${label} invalid or still stored as Git LFS pointers:`);
    for (const filePath of invalid) {
      console.error(`  - ${filePath}`);
    }
  }
  console.error('sqlite-vec is still Git-LFS managed; run `git lfs pull` to materialize it before release.');
  process.exit(1);
}

export function logLinuxPackagingRequirements() {
  console.log('==> Linux first release packaging note:');
  console.log('    - Current packaging target is .deb (MakerDeb), not AppImage.');
  console.log('    - Linux builders need Debian packaging tools: fakeroot, dpkg, desktop-file-utils.');
  console.log('    - Native rebuild still needs the usual Electron toolchain: python3, make, gcc/g++.');
  console.log(`    - The release startup check needs ${LINUX_STARTUP_PACKAGES}; no desktop session is required.`);
}

export function findInstallerArtifact(makeBaseDir, extension) {
  const stack = [makeBaseDir];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) break;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (entry.name.endsWith(`.${extension}`)) return full;
    }
  }
  return null;
}

export function writeReleaseManifest(destPath, ctx) {
  const journalPath = path.join(DESKTOP_ROOT, 'drizzle', 'meta', '_journal.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8'));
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
    commitSha = execSync('git rev-parse HEAD', { encoding: 'utf-8', cwd: DESKTOP_ROOT }).trim();
  } catch { }

  let electronVersion = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf-8'));
    electronVersion = (pkg.devDependencies && pkg.devDependencies.electron) || '';
  } catch { }

  const manifest = {
    version: ctx.version,
    commit_sha: commitSha,
    build_time: new Date().toISOString(),
    platform: ctx.platformKey.split('-')[0],
    arch: ctx.arch,
    schema_version_max: schemaVersionMax,
    migration_files: migrationFiles,
    node_version: process.version,
    electron_version: electronVersion,
  };
  fs.writeFileSync(destPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(`==> Release manifest written: ${destPath}`);
}

export function verifyPackagedSkillVersionRecords(systemSkillsOut) {
  const count = (dir) => (fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.md')).length
    : 0);
  const packaged = path.join(systemSkillsOut, '_versions');
  console.log(`==> Verifying packaged built-in Skill version records at ${packaged} ...`);
  const expected = count(path.join(DESKTOP_ROOT, 'resources', 'system-skills', '_versions'));
  const actual = count(packaged);
  if (expected < 1 || actual !== expected) {
    console.error(`ERROR: packaged built-in Skill version records: expected ${expected}, found ${actual} at ${packaged}`);
    process.exit(1);
  }
  console.log(`    OK (${actual} records)`);
}

export function verifyPackagedDrizzle(drizzleOut) {
  console.log(`==> Verifying packaged drizzle/ at ${drizzleOut} ...`);
  if (!fs.existsSync(drizzleOut)) {
    console.error(`ERROR: packaged drizzle/ missing at ${drizzleOut}`);
    process.exit(1);
  }
  const journalPath = path.join(drizzleOut, 'meta', '_journal.json');
  if (!fs.existsSync(journalPath)) {
    console.error(`ERROR: packaged meta/_journal.json missing at ${journalPath}`);
    process.exit(1);
  }
  const srcDrizzle = path.join(DESKTOP_ROOT, 'drizzle');
  const expectedSql = fs
    .readdirSync(srcDrizzle)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f));
  if (expectedSql.length === 0) {
    console.error(`ERROR: source drizzle/ has no NNNN_*.sql files`);
    process.exit(1);
  }
  for (const f of expectedSql) {
    const out = path.join(drizzleOut, f);
    if (!fs.existsSync(out)) {
      console.error(`ERROR: packaged drizzle/${f} missing at ${out}`);
      process.exit(1);
    }
  }
  console.log(`    verified ${expectedSql.length} sql file(s) + journal`);
}

export function runDbValidate() {
  console.log('==> Running db:validate pre-flight...');
  const result = spawnSync('pnpm', ['db:validate'], {
    stdio: 'inherit',
    cwd: DESKTOP_ROOT,
    shell: true,
  });
  if (result.status !== 0) {
    console.error('ERROR: db:validate failed; aborting.');
    process.exit(1);
  }
}

const APPLE_TEAM_ID_PATTERN = /^[A-Z0-9]{10}$/;
const MAC_BUNDLE_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;

export function macWebAuthnKeychainAccessGroup(teamId, bundleId) {
  const normalizedTeamId = String(teamId ?? '').trim();
  const normalizedBundleId = String(bundleId ?? '').trim();
  if (!APPLE_TEAM_ID_PATTERN.test(normalizedTeamId)) {
    throw new Error(`invalid Apple Team ID for WebAuthn: ${normalizedTeamId || '(empty)'}`);
  }
  if (!MAC_BUNDLE_ID_PATTERN.test(normalizedBundleId) || normalizedBundleId.includes('..')) {
    throw new Error(`invalid macOS bundle id for WebAuthn: ${normalizedBundleId || '(empty)'}`);
  }
  return `${normalizedTeamId}.${normalizedBundleId}.webauthn`;
}

function entitlementValueAllows(values, requestedValue) {
  return values.some((value) => {
    if (typeof value !== 'string') return false;
    if (value === requestedValue) return true;
    return value.endsWith('*') && requestedValue.startsWith(value.slice(0, -1));
  });
}

export function assertMacWebAuthnProvisioningProfile(
  profile,
  { teamId, bundleId, keychainAccessGroup, now = new Date() },
) {
  const profileTeams = Array.isArray(profile?.TeamIdentifier) ? profile.TeamIdentifier : [];
  if (!profileTeams.includes(teamId)) {
    throw new Error(`WebAuthn provisioning profile does not authorize Apple Team ID ${teamId}`);
  }
  const expiresAt = new Date(profile?.ExpirationDate ?? Number.NaN);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= now) {
    throw new Error('WebAuthn provisioning profile is expired or has no valid expiration date');
  }
  const entitlements = profile?.Entitlements;
  if (!entitlements || typeof entitlements !== 'object' || Array.isArray(entitlements)) {
    throw new Error('WebAuthn provisioning profile has no entitlement allowlist');
  }
  if (entitlements['com.apple.developer.team-identifier'] !== teamId) {
    throw new Error(`WebAuthn provisioning profile entitlement Team ID does not match ${teamId}`);
  }
  const requestedApplicationId = `${teamId}.${bundleId}`;
  const applicationId =
    entitlements['com.apple.application-identifier'] ?? entitlements['application-identifier'];
  if (!entitlementValueAllows([applicationId], requestedApplicationId)) {
    throw new Error(`WebAuthn provisioning profile does not authorize ${requestedApplicationId}`);
  }
  const keychainAccessGroups = entitlements['keychain-access-groups'];
  if (
    !Array.isArray(keychainAccessGroups) ||
    !entitlementValueAllows(keychainAccessGroups, keychainAccessGroup)
  ) {
    throw new Error(
      `WebAuthn provisioning profile does not authorize keychain group ${keychainAccessGroup}`,
    );
  }
}

export function embedMacWebAuthnProvisioningProfile(
  appPath,
  profilePath,
  expected,
  dependencies = {},
) {
  const spawnCommand = dependencies.spawnCommand ?? spawnSync;
  const decodeResult = spawnCommand('/usr/bin/security', ['cms', '-D', '-i', profilePath], {
    encoding: 'utf8',
  });
  if (decodeResult.error || decodeResult.status !== 0) {
    throw new Error(
      `failed to decode WebAuthn provisioning profile: ${decodeResult.error?.message ?? decodeResult.stderr?.trim() ?? `exit ${decodeResult.status}`}`,
    );
  }
  const decodedProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-webauthn-profile-'));
  const decodedProfilePath = path.join(decodedProfileDir, 'decoded.plist');
  try {
    fs.writeFileSync(decodedProfilePath, decodeResult.stdout);

    const extractProfileField = (field, format) => {
      const result = spawnCommand(
        '/usr/bin/plutil',
        ['-extract', field, format, '-o', '-', '--', decodedProfilePath],
        { encoding: 'utf8' },
      );
      if (result.error || result.status !== 0) {
        throw new Error(
          `failed to inspect WebAuthn provisioning profile: ${field} extraction failed: ${result.error?.message ?? result.stderr?.trim() ?? `exit ${result.status}`}`,
        );
      }
      return result.stdout;
    };

    let profile;
    try {
      profile = {
        TeamIdentifier: JSON.parse(extractProfileField('TeamIdentifier', 'json')),
        ExpirationDate: extractProfileField('ExpirationDate', 'raw').trim(),
        Entitlements: JSON.parse(extractProfileField('Entitlements', 'json')),
      };
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(
          'failed to inspect WebAuthn provisioning profile: plist field extraction returned invalid JSON',
          { cause: error },
        );
      }
      throw error;
    }
    assertMacWebAuthnProvisioningProfile(profile, expected);
  } finally {
    fs.rmSync(decodedProfileDir, { recursive: true, force: true });
  }
  const embeddedPath = path.join(appPath, 'Contents', 'embedded.provisionprofile');
  fs.copyFileSync(profilePath, embeddedPath);
  return embeddedPath;
}

function escapeXmlText(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function writeMacEntitlements(destPath, { appleEvents = false, keychainAccessGroup } = {}) {
  const appleEventsEntitlement = appleEvents
    ? `    <key>com.apple.security.automation.apple-events</key>
    <true/>
`
    : '';
  const keychainAccessGroupEntitlement = keychainAccessGroup
    ? `    <key>keychain-access-groups</key>
    <array>
        <string>${escapeXmlText(keychainAccessGroup)}</string>
    </array>
`
    : '';
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>com.apple.security.cs.allow-jit</key>
    <true/>
    <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
    <true/>
    <key>com.apple.security.cs.disable-library-validation</key>
    <true/>
    <key>com.apple.security.device.audio-input</key>
    <true/>
${appleEventsEntitlement}${keychainAccessGroupEntitlement}</dict>
</plist>`;
  fs.writeFileSync(destPath, content);
}

function readCodesignEntitlements(bundlePath) {
  const result = spawnSync(
    '/usr/bin/codesign',
    ['-d', '--entitlements', '-', '--xml', bundlePath],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    throw new Error(`codesign entitlement inspection failed for ${bundlePath}: ${result.stderr || result.stdout}`);
  }
  return `${result.stdout || ''}${result.stderr || ''}`;
}

export function parseCodesignTeamIdentifier(output) {
  return (
    String(output ?? '')
      .match(/^TeamIdentifier=(.+)$/m)?.[1]
      ?.trim() ?? ''
  );
}

function readCodesignTeamIdentifier(bundlePath) {
  const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', bundlePath], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(
      `codesign identity inspection failed for ${bundlePath}: ${result.stderr || result.stdout}`,
    );
  }
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  return parseCodesignTeamIdentifier(output);
}

function hasAppleEventsEntitlement(entitlements) {
  return /<key>com\.apple\.security\.automation\.apple-events<\/key>\s*<true\s*\/>/.test(
    entitlements,
  );
}

function hasKeychainAccessGroup(entitlements, keychainAccessGroup) {
  const escaped = keychainAccessGroup.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `<key>keychain-access-groups<\\/key>\\s*<array>[\\s\\S]*?<string>${escaped}<\\/string>[\\s\\S]*?<\\/array>`,
  ).test(entitlements);
}

function readPlistString(infoPlistPath, key) {
  const result = spawnSync(
    '/usr/libexec/PlistBuddy',
    ['-c', `Print :${key}`, infoPlistPath],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    throw new Error(`packaged Info.plist is missing ${key}: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

export function readMacBundleIdentifier(appPath) {
  return readPlistString(path.join(appPath, 'Contents', 'Info.plist'), 'CFBundleIdentifier');
}

export function verifyMacContactsPermissions(appPath, { keychainAccessGroup, signingTeamId } = {}) {
  const infoPlistPath = path.join(appPath, 'Contents', 'Info.plist');
  const appleEventsUsage = readPlistString(infoPlistPath, 'NSAppleEventsUsageDescription');
  const contactsUsage = readPlistString(infoPlistPath, 'NSContactsUsageDescription');
  for (const [key, value] of [
    ['NSAppleEventsUsageDescription', appleEventsUsage],
    ['NSContactsUsageDescription', contactsUsage],
  ]) {
    if (!/import/i.test(value) || !/(add|update|export)/i.test(value)) {
      throw new Error(`${key} must accurately describe Contacts import and explicit export/update`);
    }
  }

  const mainEntitlements = readCodesignEntitlements(appPath);
  if (!hasAppleEventsEntitlement(mainEntitlements)) {
    throw new Error('main app is missing com.apple.security.automation.apple-events=true');
  }
  if (keychainAccessGroup && !hasKeychainAccessGroup(mainEntitlements, keychainAccessGroup)) {
    throw new Error(`main app is missing WebAuthn keychain access group ${keychainAccessGroup}`);
  }
  if (signingTeamId) {
    const actualTeamId = readCodesignTeamIdentifier(appPath);
    if (actualTeamId !== signingTeamId) {
      throw new Error(
        `macOS signature TeamIdentifier mismatch: expected ${signingTeamId}, got ${actualTeamId || '(empty)'}`,
      );
    }
  }
  if (
    keychainAccessGroup &&
    !fs.existsSync(path.join(appPath, 'Contents', 'embedded.provisionprofile'))
  ) {
    throw new Error('main app is missing the WebAuthn provisioning profile');
  }

  const frameworksDir = path.join(appPath, 'Contents', 'Frameworks');
  const helperApps = fs.readdirSync(frameworksDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.app'))
    .map((entry) => path.join(frameworksDir, entry.name));
  for (const helperApp of helperApps) {
    if (hasAppleEventsEntitlement(readCodesignEntitlements(helperApp))) {
      throw new Error(`helper app must not receive Apple Events entitlement: ${helperApp}`);
    }
    if (
      keychainAccessGroup &&
      hasKeychainAccessGroup(readCodesignEntitlements(helperApp), keychainAccessGroup)
    ) {
      throw new Error(`helper app must not receive WebAuthn keychain access group: ${helperApp}`);
    }
  }
  console.log(
    `==> Verified macOS Contacts usage descriptions and main-only Apple Events${keychainAccessGroup ? ' / WebAuthn' : ''} entitlements`,
  );
}

export function signMacRemoteDaemon(appPath, identity) {
  const helperEntitlementsPath = path.join(DESKTOP_ROOT, '../remote-daemon/native-macos/daemon.entitlements.plist');
  const root = path.join(appPath, 'Contents', 'Resources', 'remote-daemon');
  if (!fs.existsSync(root)) return;
  const release = path.join(root, 'release');
  const bundle = path.join(release, 'CindyRemoteDaemon.app');
  const sign = (file, entitlements = []) => execFileSync('/usr/bin/codesign', [
    '--force', ...(identity === '-' ? [] : ['--timestamp']), '--options', 'runtime',
    '--sign', identity, ...entitlements, file,
  ], { stdio: 'inherit' });
  for (const directory of [path.join(release, 'native'), path.join(bundle, 'Contents/Resources/tools/remote-desktop')]) {
    for (const name of fs.readdirSync(directory)) {
      sign(path.join(directory, name), name === 'node' ? ['--entitlements', helperEntitlementsPath] : []);
    }
  }
  sign(bundle, ['--entitlements', helperEntitlementsPath]);
  const file = path.join(root, 'release-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...manifest, ...computeDirSha256Sync(release) }, null, 2) + '\n');
}

export function adhocSignMacApp(appPath, helperEntitlementsPath, mainEntitlementsPath, arch) {
  console.log('==> Ad-hoc signing macOS app for local packaged testing...');
  const signBase = '/usr/bin/codesign --force --options runtime --sign -';
  signMacRemoteDaemon(appPath, '-');
  const frameworksDir = path.join(appPath, 'Contents', 'Frameworks');

  const asarUnpackedDir = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked');
  if (fs.existsSync(asarUnpackedDir)) {
    exec(`find "${asarUnpackedDir}" -type f | while IFS= read -r f; do if file "$f" | grep -qE "Mach-O"; then ${signBase} "$f"; fi; done`);
  }

  const resourceToolsDir = path.join(appPath, 'Contents', 'Resources', 'tools');
  if (fs.existsSync(resourceToolsDir)) {
    exec(`find "${resourceToolsDir}" -type f | while IFS= read -r f; do if file "$f" | grep -qE "Mach-O"; then ${signBase} "$f"; fi; done`);
    exec(`find "${resourceToolsDir}" -depth -type d -name "*.app" -exec ${signBase} "{}" \\;`);
  }

  exec(`find "${frameworksDir}" -type f | while IFS= read -r f; do if file "$f" | grep -qE "Mach-O"; then ${signBase} "$f"; fi; done`);
  exec(`find "${frameworksDir}" -name "*.app" -exec ${signBase} --entitlements "${helperEntitlementsPath}" "{}" \\;`);
  exec(`find "${frameworksDir}" -maxdepth 1 -name "*.framework" -exec ${signBase} "{}" \\;`);
  exec(`${signBase} --entitlements "${mainEntitlementsPath}" "${appPath}"`);
  exec(`/usr/bin/codesign --verify --deep --strict "${appPath}"`);
  verifyMacContactsPermissions(appPath);
}

/**
 * Developer ID 由内向外逐层签名(Electron app 不能依赖 --deep)。
 * @param {{ signIdentity: string, teamId: string }} identity
 */
export function signMacAppWithIdentity(
  appPath,
  helperEntitlementsPath,
  mainEntitlementsPath,
  identity,
  { keychainAccessGroup, arch } = {},
) {
  console.log('    Removing provenance attributes...');
  exec(`/usr/bin/xattr -dr com.apple.provenance "${appPath}" 2>/dev/null || true`);

  const signBase = `/usr/bin/codesign ${macSignOptions.join(' ')} "${identity.signIdentity}"`;
  signMacRemoteDaemon(appPath, identity.signIdentity);
  const frameworksDir = path.join(appPath, 'Contents', 'Frameworks');

  const asarUnpackedDir = path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked');
  if (fs.existsSync(asarUnpackedDir)) {
    console.log('    Signing native modules in app.asar.unpacked/...');
    exec(`find "${asarUnpackedDir}" -type f | while IFS= read -r f; do if file "$f" | grep -qE "Mach-O"; then ${signBase} "$f"; fi; done`);
  }

  const resourceToolsDir = path.join(appPath, 'Contents', 'Resources', 'tools');
  if (fs.existsSync(resourceToolsDir)) {
    console.log('    Signing bundled CLI tools in Contents/Resources/tools/...');
    exec(`find "${resourceToolsDir}" -type f | while IFS= read -r f; do if file "$f" | grep -qE "Mach-O"; then ${signBase} "$f"; fi; done`);
    console.log('    Signing bundled resource app bundles...');
    exec(`find "${resourceToolsDir}" -depth -type d -name "*.app" -exec ${signBase} "{}" \\;`);
  }

  const agentNetAddon = path.join(appPath, 'Contents', 'Resources', 'agent-net', 'cindy-agent-net.node');
  if (fs.existsSync(agentNetAddon)) {
    console.log('    Signing Agent-Net native module...');
    exec(`${signBase} "${agentNetAddon}"`);
  }

  console.log('    Signing all Mach-O binaries...');
  exec(`find "${frameworksDir}" -type f | while IFS= read -r f; do if file "$f" | grep -qE "Mach-O"; then ${signBase} "$f"; fi; done`);

  console.log('    Signing helper apps...');
  exec(`find "${frameworksDir}" -name "*.app" -exec ${signBase} --entitlements "${helperEntitlementsPath}" "{}" \\;`);

  console.log('    Signing frameworks...');
  exec(`find "${frameworksDir}" -maxdepth 1 -name "*.framework" -exec ${signBase} "{}" \\;`);

  const plugInsDir = path.join(appPath, 'Contents', 'PlugIns');
  if (fs.existsSync(plugInsDir)) {
    console.log('    Signing app extensions in Contents/PlugIns/...');
    for (const name of fs.readdirSync(plugInsDir).filter((entry) => entry.endsWith('.appex'))) {
      const appex = path.join(plugInsDir, name);
      const entitlements = name === DESKTOP_WIDGETS_EXTENSION
        ? ['--preserve-metadata=entitlements']
        : ['--entitlements', APP_EXTENSION_ENTITLEMENTS_PATH];
      signMacCode(appex, identity, entitlements);
    }
  }

  console.log('    Signing main app...');
  signMacCode(appPath, identity, ['--entitlements', mainEntitlementsPath]);

  console.log('    Verifying signature...');
  exec(`/usr/bin/codesign --verify --deep --strict "${appPath}"`);
  verifyMacContactsPermissions(appPath, {
    keychainAccessGroup,
    signingTeamId: identity.teamId,
  });
}

const NOTARYTOOL_TIMEOUT_MS = 90 * 60_000;
const NOTARYTOOL_MAX_OUTPUT = 32 * 1024 * 1024;

function spawnOutputText(value) {
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return value == null ? '' : String(value);
}

function redactApplePassword(value, applePassword) {
  const text = spawnOutputText(value);
  return applePassword ? text.split(applePassword).join('****') : text;
}

function logCapturedNotarytoolOutput(result, operation, identity, logger) {
  const output = [result.stdout, result.stderr]
    .map((value) => redactApplePassword(value, identity.applePassword).trim())
    .filter(Boolean)
    .join('\n');
  if (output) {
    logger.error(`    notarytool ${operation} output:`);
    logger.error(output);
  }
}

function attachNotarytoolOutput(error, result) {
  error.notarytoolStdout = spawnOutputText(result?.stdout);
  error.notarytoolStderr = spawnOutputText(result?.stderr);
  return error;
}

function runNotarytool(operation, args, identity, { spawnCommand, logger }) {
  let result;
  try {
    result = spawnCommand('/usr/bin/xcrun', args, {
      encoding: 'utf8',
      timeout: NOTARYTOOL_TIMEOUT_MS,
      maxBuffer: NOTARYTOOL_MAX_OUTPUT,
    });
  } catch (error) {
    const message = redactApplePassword(error?.message ?? error, identity.applePassword);
    throw new Error(`notarytool ${operation} 无法执行:${message}`);
  }

  if (result.error || result.signal || result.status !== 0) {
    logCapturedNotarytoolOutput(result, operation, identity, logger);
  }
  if (result.error) {
    const message = redactApplePassword(result.error.message, identity.applePassword);
    throw new Error(`notarytool ${operation} 无法执行:${message}`);
  }
  if (result.signal) {
    throw attachNotarytoolOutput(
      new Error(
        `notarytool ${operation} 被信号 ${result.signal} 终止(可能公证超时);公证未通过。`,
      ),
      result,
    );
  }
  if (result.status !== 0) {
    throw attachNotarytoolOutput(
      new Error(`notarytool ${operation} 失败(exit ${result.status});公证未通过。`),
      result,
    );
  }
  return {
    stdout: spawnOutputText(result.stdout),
    stderr: spawnOutputText(result.stderr),
  };
}

function parseNotarytoolSubmitResponse(stdout) {
  let response;
  try {
    response = JSON.parse(stdout);
  } catch {
    throw new Error('notarytool submit 未返回有效 JSON;公证结果无法确认。');
  }
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error('notarytool submit JSON 结构无效;公证结果无法确认。');
  }
  const status = typeof response.status === 'string' ? response.status.trim() : '';
  const id = typeof response.id === 'string' ? response.id.trim() : '';
  if (!status) {
    throw new Error('notarytool submit JSON 缺少 status;公证结果无法确认。');
  }
  return { id, status };
}

function tryParseNotarytoolSubmitResponse(stdout) {
  try {
    return parseNotarytoolSubmitResponse(stdout);
  } catch {
    return null;
  }
}

const macSignOptions = ['--force', '--timestamp', '--options', 'runtime', '--sign'];

export function signMacCode(file, identity, options, execute = (cmd, args) => { execFileSync(cmd, args, { stdio: 'inherit' }); }) {
  execute('/usr/bin/codesign', [...macSignOptions, identity.signIdentity, ...options, file]);
}

function notaryLogArgs(submissionId, identity) {
  return [
    'notarytool',
    'log',
    submissionId,
    '--apple-id',
    identity.appleId,
    '--password',
    identity.applePassword,
    '--team-id',
    identity.teamId,
  ];
}

export function readMacNotaryLog(submissionId, identity, { spawnCommand = spawnSync, logger = console } = {}) {
  return runNotarytool('log', notaryLogArgs(submissionId, identity), identity, { spawnCommand, logger }).stdout;
}

function printNotarizationFailureLog(submissionId, status, identity, dependencies) {
  const { logger } = dependencies;
  if (!submissionId) {
    logger.error(
      `    Apple 公证返回 ${status}，但响应缺少 submission id，无法拉取详细日志。`,
    );
    return;
  }

  const logArgs = notaryLogArgs(submissionId, identity);
  logger.log(
    `    $ /usr/bin/xcrun notarytool log ${JSON.stringify(submissionId)} ` +
      `--apple-id ${JSON.stringify(identity.appleId)} --password "****" ` +
      `--team-id ${JSON.stringify(identity.teamId)}`,
  );
  try {
    const result = runNotarytool('log', logArgs, identity, dependencies);
    const output = [result.stdout, result.stderr]
      .map((value) => redactApplePassword(value, identity.applePassword).trim())
      .filter(Boolean)
      .join('\n');
    logger.error('    Apple notarization log:');
    logger.error(output || '(empty log)');
  } catch (error) {
    const message = redactApplePassword(error?.message ?? error, identity.applePassword);
    logger.error(`    WARN: 无法获取 Apple notarization log: ${message}`);
  }
}

/**
 * Apple notarytool 公证 + staple。
 * @param {{ appleId: string, teamId: string, applePassword: string }} identity
 * @param {{
 *   execCommand?: typeof exec,
 *   spawnCommand?: typeof spawnSync,
 *   unlinkFile?: typeof fs.unlinkSync,
 *   logger?: Console,
 * }} dependencies
 */
export function notarizeMacApp(appPath, identity, {
  execCommand = exec,
  spawnCommand = spawnSync,
  unlinkFile = fs.unlinkSync,
  logger = console,
} = {}) {
  const zipPath = appPath + '.zip';
  const dependencies = { spawnCommand, logger };

  logger.log('    Compressing for notarization...');
  execCommand(`/usr/bin/ditto -c -k --keepParent "${appPath}" "${zipPath}"`);

  submitMacArchive(zipPath, identity, dependencies);
  unlinkFile(zipPath);

  logger.log('    Stapling notarization ticket...');
  execCommand(`/usr/bin/xcrun stapler staple "${appPath}"`);
}

export function submitMacArchive(zipPath, identity, { spawnCommand = spawnSync, logger = console } = {}) {
  const dependencies = { spawnCommand, logger };
  logger.log('    Submitting to Apple notarization service (this may take a few minutes)...');
  const submitArgs = [
    'notarytool',
    'submit',
    zipPath,
    '--apple-id',
    identity.appleId,
    '--password',
    identity.applePassword,
    '--team-id',
    identity.teamId,
    '--wait',
    '--output-format',
    'json',
  ];
  logger.log(
    `    $ /usr/bin/xcrun notarytool submit ${JSON.stringify(zipPath)} ` +
      `--apple-id ${JSON.stringify(identity.appleId)} --password "****" ` +
      `--team-id ${JSON.stringify(identity.teamId)} --wait --output-format json`,
  );
  let submitResult;
  try {
    submitResult = runNotarytool('submit', submitArgs, identity, dependencies);
  } catch (error) {
    const salvaged = tryParseNotarytoolSubmitResponse(error?.notarytoolStdout ?? '');
    if (salvaged && salvaged.status !== 'Accepted') {
      printNotarizationFailureLog(salvaged.id, salvaged.status, identity, dependencies);
    }
    throw error;
  }
  let submission;
  try {
    submission = parseNotarytoolSubmitResponse(submitResult.stdout);
  } catch (error) {
    logCapturedNotarytoolOutput(submitResult, 'submit', identity, logger);
    throw error;
  }
  logger.log(
    `    Apple notarization status: ${submission.status}` +
      (submission.id ? ` (${submission.id})` : ''),
  );

  if (submission.status !== 'Accepted') {
    printNotarizationFailureLog(submission.id, submission.status, identity, dependencies);
    throw new Error(
      `Apple 公证未通过: status=${submission.status}` +
        (submission.id ? `, submission=${submission.id}` : '') +
        '。',
    );
  }

  return submission;
}

const DMGBUILD_VERSION = '1.6.7';

const PYTHON_MIN_MINOR = 10;

function findPython3() {
  const candidates = ['python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'];
  for (const cand of candidates) {
    const r = spawnSync(cand, ['--version'], { encoding: 'utf8' });
    if (r.status !== 0) continue;
    const m = `${r.stdout}${r.stderr}`.match(/Python 3\.(\d+)/);
    if (m && Number(m[1]) >= PYTHON_MIN_MINOR) return cand;
  }
  throw new Error(
    `No python3 >= 3.${PYTHON_MIN_MINOR} found (required by dmgbuild ${DMGBUILD_VERSION}); ` +
      'install one via https://python.org or homebrew',
  );
}

function ensureDmgbuild() {
  const venvDir = path.join(os.homedir(), '.cache', `cindy-dmgbuild-venv-${DMGBUILD_VERSION}`);
  const bin = path.join(venvDir, 'bin', 'dmgbuild');
  if (fs.existsSync(bin)) return bin;
  console.log(`    Installing dmgbuild ${DMGBUILD_VERSION} (one-time venv)...`);
  exec(`"${findPython3()}" -m venv "${venvDir}"`);
  exec(`"${path.join(venvDir, 'bin', 'pip')}" install --quiet dmgbuild==${DMGBUILD_VERSION}`);
  return bin;
}

export function macDmgWorkingSizeKb(appPath) {
  const usedKb = Number.parseInt(execFileSync('/usr/bin/du', ['-sk', appPath], { encoding: 'utf8' }), 10);
  if (!(usedKb > 0)) throw new Error(`读不出应用大小: ${appPath}`);
  return usedKb * 2 + 256 * 1024;
}

function macAppEntries(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    const name = `${prefix}${entry.name}`.normalize('NFC');
    if (entry.isDirectory()) return [name, ...macAppEntries(file, `${name}/`)];
    return entry.isFile() ? `${name} (${fs.lstatSync(file).size})` : name;
  });
}

export function verifyMacDMG(appPath, dmgPath, execute = (cmd, args) => { execFileSync(cmd, args, { stdio: 'inherit' }); }) {
  const mountDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-dmg-verify-'));
  try {
    execute('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mountDir, dmgPath]);
    const packedApp = path.join(mountDir, path.basename(appPath));
    const packed = new Set(macAppEntries(packedApp));
    const missing = macAppEntries(appPath).filter((entry) => !packed.has(entry));
    if (missing.length > 0) {
      throw new Error(`DMG 里的应用缺 ${missing.length} 项或大小不对: ${missing.slice(0, 5).join(', ')}`);
    }
    execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', packedApp]);
  } finally {
    for (const options of [[], ['-force']]) {
      try {
        execute('/usr/bin/hdiutil', ['detach', ...options, mountDir]);
        break;
      } catch (error) {
        console.warn(`    WARN: 卸载 DMG 失败: ${error.message}`);
      }
    }
    try {
      fs.rmdirSync(mountDir);
    } catch (error) {
      console.warn(`    WARN: 挂载目录没有清掉: ${error.message}`);
    }
  }
}

/**
 * 生成带品牌安装界面的 UDZO DMG 并签名:Splash 风浅色背景(高清立绘 + CINDY
 * 字标 + 手写体 + 拖拽箭头,PDF 矢量高清)、app 居左 / Applications 软链居右、
 * 660×460 固定窗口。
 * 布局坐标与 resources/dmg/render-background.swift 内的品牌块/箭头位置联动,改动需两边同步。
 * @param {{ signIdentity: string }} identity
 */
export function createMacDMG(appPath, dmgPath, volumeName, identity) {
  const dmgbuildBin = ensureDmgbuild();
  const backgroundPath = path.join(DESKTOP_ROOT, 'resources', 'dmg', 'background.pdf');
  if (!fs.existsSync(backgroundPath)) {
    throw new Error(`DMG background missing: ${backgroundPath}`);
  }

  const appName = path.basename(appPath);
  const py = (s) => JSON.stringify(s);
  const settings = [
    `files = [${py(appPath)}]`,
    `symlinks = {'Applications': '/Applications'}`,
    `background = ${py(backgroundPath)}`,
    `format = 'UDZO'`,
    `size = '${macDmgWorkingSizeKb(appPath)}K'`,
    `window_rect = ((200, 140), (660, 460))`,
    `icon_size = 110`,
    `text_size = 13`,
    `icon_locations = {`,
    `    ${py(appName)}: (175, 335),`,
    `    'Applications': (485, 335),`,
    `    '.background.pdf': (1600, 1200),`,
    `}`,
  ].join('\n');
  const settingsPath = path.join(os.tmpdir(), `cindy-dmg-settings-${process.pid}.py`);
  fs.writeFileSync(settingsPath, settings);

  if (fs.existsSync(dmgPath)) fs.unlinkSync(dmgPath);
  console.log('    Creating DMG (dmgbuild)...');
  try {
    exec(`"${dmgbuildBin}" -s "${settingsPath}" "${volumeName}" "${dmgPath}"`);
  } finally {
    fs.rmSync(settingsPath, { force: true });
  }

  console.log('    Signing DMG...');
  exec(`/usr/bin/codesign --force --timestamp --sign "${identity.signIdentity}" "${dmgPath}"`);

  console.log('    Verifying DMG contents...');
  verifyMacDMG(appPath, dmgPath);
}

export function fileEntry(role, filePath) {
  return {
    role,
    name: path.basename(filePath),
    sha256: sha256(filePath),
    size: fs.statSync(filePath).size,
  };
}

export function verifyMacAppArch(appPath, arch) {
  const exePath = path.join(appPath, 'Contents', 'MacOS', path.basename(appPath, '.app'));
  const archInfo = execSync(`lipo -archs "${exePath}"`, { encoding: 'utf8' }).trim();
  const want = arch === 'arm64' ? 'arm64' : 'x86_64';
  if (!archInfo.includes(want)) {
    throw new Error(`expected ${want} binary but lipo reports "${archInfo}" (${exePath})`);
  }
}

/**
 * Developer ID 签名 + 公证 + DMG + 热更 ZIP。单步打包(package-desktop.mjs)与分机签名
 * (sign-desktop.mjs)共用:packagedDir 是 forge 产出的 `<appName>-darwin-<arch>` 目录
 * 或签名机解开的同一份内容。只在 Team ID 已烘焙进包且给了描述文件时才开 WebAuthn。
 * @returns {Array<{ role: string, name: string, sha256: string, size: number }>}
 */
export function signAndPackMacApp({ managedHost, ...options }) {
  const appPath = path.join(options.packagedDir, `${options.appName}.app`);
  if (!fs.existsSync(appPath)) throw new Error(`${appPath} not found`);
  return packWithManagedHost({ appPath, arch: options.arch, managedHost }, () => signAndPack(appPath, options));
}

function signAndPack(appPath, {
  packagedDir,
  appName,
  arch,
  artifactDir,
  baseName,
  identity,
  webAuthnProvisioningProfile,
}) {
  fs.mkdirSync(RELEASE_DIR, { recursive: true });
  const helperEntitlementsPath = path.join(RELEASE_DIR, 'build-helper.entitlements');
  const mainEntitlementsPath = path.join(RELEASE_DIR, 'build-main.entitlements');
  const bundleId = readMacBundleIdentifier(appPath);
  const keychainAccessGroup = webAuthnProvisioningProfile
    ? macWebAuthnKeychainAccessGroup(identity.teamId, bundleId)
    : undefined;
  writeMacEntitlements(helperEntitlementsPath);
  writeMacEntitlements(mainEntitlementsPath, { appleEvents: true, keychainAccessGroup });
  if (keychainAccessGroup) {
    embedMacWebAuthnProvisioningProfile(appPath, webAuthnProvisioningProfile, {
      teamId: identity.teamId,
      bundleId,
      keychainAccessGroup,
    });
  }
  console.log('==> Signing (Developer ID)...');
  signMacAppWithIdentity(appPath, helperEntitlementsPath, mainEntitlementsPath, identity, { keychainAccessGroup, arch });
  console.log('==> Notarizing...');
  notarizeMacApp(appPath, identity);
  verifyMacAppArch(appPath, arch);

  const dmgPath = path.join(artifactDir, `${baseName}-${arch}.dmg`);
  console.log('==> Creating DMG...');
  createMacDMG(appPath, dmgPath, `${appName} Installer`, identity);

  const hotfixZipPath = path.join(artifactDir, `${baseName}-${arch}-hotfix.zip`);
  console.log('==> Creating hotfix ZIP...');
  if (fs.existsSync(hotfixZipPath)) fs.unlinkSync(hotfixZipPath);
  exec(`/usr/bin/ditto -c -k "${packagedDir}" "${hotfixZipPath}"`);
  return [fileEntry('installer', dmgPath), fileEntry('hotfix', hotfixZipPath)];
}

export function runSmokeTest(platform, arch, region = 'global') {
  console.log('==> Running packaged smoke test...');
  const result = spawnSync(
    'node',
    [
      'scripts/smoke-packaged.mjs',
      `--platform=${platform}`,
      `--arch=${arch}`,
      `--app-name=${packagedAppName(region)}`,
    ],
    { stdio: 'inherit', cwd: DESKTOP_ROOT, shell: false },
  );
  if (result.status !== 0) {
    console.error('ERROR: packaged smoke test failed; aborting.');
    process.exit(1);
  }
}

export function getLocalClaudeCodeVersion(platformKey, binaryName = 'claude') {
  const binPath = path.join(PROJECT_ROOT, 'apps', 'claude-code-bin', platformKey, binaryName);
  if (!fs.existsSync(binPath)) return null;
  try { fs.chmodSync(binPath, 0o755); } catch {}
  try {
    const output = execSync(`"${binPath}" -v`, { encoding: 'utf8', timeout: 10000 });
    const match = output.match(/^([\d.]+)/);
    return match ? match[1] : null;
  } catch (err) {
    console.warn(`    WARN: failed to exec ${binPath} --version: ${err.message}`);
    return null;
  }
}

export async function maybeBuildClaudeCodeGz({ platformKey, manifest, binaryName }) {
  const localCCVersion = getLocalClaudeCodeVersion(platformKey, binaryName);
  const cdnCCVersion = manifest.claudeCode?.version || '0.0.0';
  const cdnCCBinaryHash = manifest.claudeCode?.binarySha256 || '';

  console.log(`\n==> Claude Code compare (${platformKey})`);
  if (!localCCVersion) {
    console.log(`    SKIP: local bin missing or --version failed`);
    return null;
  }

  const binPath = path.join(PROJECT_ROOT, 'apps', 'claude-code-bin', platformKey, binaryName);
  const binSize = fs.statSync(binPath).size;
  const localBinHash = sha256(binPath);

  console.log(`    bin path:         ${binPath}`);
  console.log(`    bin size:         ${(binSize / 1024 / 1024).toFixed(1)} MB (${binSize} bytes)`);
  console.log(`    local  version:   ${localCCVersion}`);
  console.log(`    local  sha256:    ${localBinHash}`);
  console.log(`    CDN    version:   ${cdnCCVersion}`);
  console.log(`    CDN    sha256:    ${cdnCCBinaryHash || '(none)'}`);

  const versionDiffers = localCCVersion !== cdnCCVersion;
  const hashDiffers = cdnCCBinaryHash ? localBinHash !== cdnCCBinaryHash : false;

  if (!versionDiffers && !hashDiffers) {
    console.log(`    → verdict: SKIP (version and binary hash match CDN)`);
    return null;
  }

  const reasons = [];
  if (versionDiffers) reasons.push(`version ${cdnCCVersion} → ${localCCVersion}`);
  if (hashDiffers) reasons.push('binary content changed');
  console.log(`    → verdict: UPLOAD (${reasons.join(', ')})`);

  const gzName = binaryName === 'claude.exe' ? 'claude.exe.gz' : `claude-${platformKey.split('-')[1]}.gz`;
  const gzPath = path.join(RELEASE_DIR, gzName);
  console.log(`    Compressing → ${gzName} ...`);
  await gzipFile(binPath, gzPath);
  const ccHash = sha256(gzPath);
  const ccSize = fs.statSync(gzPath).size;
  console.log(`    gz size:          ${(ccSize / 1024 / 1024).toFixed(1)} MB (${ccSize} bytes)`);
  console.log(`    gz sha256:        ${ccHash}`);

  return {
    localCCVersion,
    localBinHash,
    gzPath,
    gzName: binaryName === 'claude.exe' ? 'claude.exe.gz' : 'claude.gz',
    ccHash,
    ccSize,
  };
}

function getLocalCodexVersion(platformKey, binaryName = 'codex') {
  const binPath = path.join(PROJECT_ROOT, 'apps', 'codex-bin', platformKey, binaryName);
  if (!fs.existsSync(binPath)) return null;
  try { fs.chmodSync(binPath, 0o755); } catch {}
  try {
    const output = execSync(`"${binPath}" --version`, { encoding: 'utf8', timeout: 10000 });
    const match = output.match(/(\d+\.\d+\.\d+)/);
    return match ? match[1] : null;
  } catch (err) {
    console.warn(`    WARN: failed to exec ${binPath} --version: ${err.message}`);
    return null;
  }
}

export async function maybeBuildCodexGz({ platformKey, manifest, binaryName }) {
  const localCodexVersion = getLocalCodexVersion(platformKey, binaryName);
  const cdnCodexVersion = manifest.codex?.version || '0.0.0';
  const cdnCodexBinaryHash = manifest.codex?.binarySha256 || '';

  console.log(`\n==> Codex compare (${platformKey})`);
  if (!localCodexVersion) {
    console.log('    SKIP: local bin missing or --version failed');
    return null;
  }

  const binPath = path.join(PROJECT_ROOT, 'apps', 'codex-bin', platformKey, binaryName);
  const binSize = fs.statSync(binPath).size;
  const localBinHash = sha256(binPath);

  console.log(`    bin path:         ${binPath}`);
  console.log(`    bin size:         ${(binSize / 1024 / 1024).toFixed(1)} MB (${binSize} bytes)`);
  console.log(`    local  version:   ${localCodexVersion}`);
  console.log(`    local  sha256:    ${localBinHash}`);
  console.log(`    CDN    version:   ${cdnCodexVersion}`);
  console.log(`    CDN    sha256:    ${cdnCodexBinaryHash || '(none)'}`);

  const versionDiffers = localCodexVersion !== cdnCodexVersion;
  const hashDiffers = cdnCodexBinaryHash ? localBinHash !== cdnCodexBinaryHash : false;

  if (!versionDiffers && !hashDiffers) {
    console.log('    -> verdict: SKIP (version and binary hash match CDN)');
    return null;
  }

  const reasons = [];
  if (versionDiffers) reasons.push(`version ${cdnCodexVersion} -> ${localCodexVersion}`);
  if (hashDiffers) reasons.push('binary content changed');
  console.log(`    -> verdict: UPLOAD (${reasons.join(', ')})`);

  const gzPath = path.join(RELEASE_DIR, binaryName === 'codex.exe' ? 'codex.exe.gz' : `codex-${platformKey.split('-')[1]}.gz`);
  console.log(`    Compressing -> ${path.basename(gzPath)} ...`);
  await gzipFile(binPath, gzPath);
  const codexHash = sha256(gzPath);
  const codexSize = fs.statSync(gzPath).size;
  console.log(`    gz size:          ${(codexSize / 1024 / 1024).toFixed(1)} MB (${codexSize} bytes)`);
  console.log(`    gz sha256:        ${codexHash}`);

  return {
    localCodexVersion,
    localBinHash,
    gzPath,
    gzName: binaryName === 'codex.exe' ? 'codex.exe.gz' : 'codex.gz',
    codexHash,
    codexSize,
  };
}

async function headVersionedGz(client, ossKey) {
  try {
    const res = await client.head(ossKey);
    const headers = res?.res?.headers ?? {};
    const meta = res?.meta ?? {};
    return {
      gzSha256: meta['gz-sha256'] ?? headers['x-oss-meta-gz-sha256'] ?? null,
      binarySha256: meta['binary-sha256'] ?? headers['x-oss-meta-binary-sha256'] ?? null,
      gzSize: Number(headers['content-length']) || 0,
    };
  } catch (err) {
    const status = err?.status ?? err?.res?.status;
    if (status === 404 || err?.code === 'NoSuchKey') return null;
    throw err;
  }
}

async function computeRemoteGzInfo(client, ossKey) {
  const tmpGz = path.join(os.tmpdir(), `xdt-immutable-check-${process.pid}-${Date.now()}.gz`);
  const tmpBin = `${tmpGz}.bin`;
  try {
    await client.get(ossKey, tmpGz);
    const gzSha256 = sha256(tmpGz);
    const gzSize = fs.statSync(tmpGz).size;
    await pipeline(fs.createReadStream(tmpGz), createGunzip(), fs.createWriteStream(tmpBin));
    const binarySha256 = sha256(tmpBin);
    return { gzSha256, gzSize, binarySha256 };
  } finally {
    try { fs.unlinkSync(tmpGz); } catch { }
    try { fs.unlinkSync(tmpBin); } catch { }
  }
}

/**
 * 上传版本化 .gz 到 OSS,遵守 immutable 守卫(见上方大注释)。
 *
 * @returns {{ uploaded: boolean, gzSha256: string, gzSize: number, binarySha256: string }}
 *   写入 manifest 时必须使用返回值里的 gzSha256/gzSize/binarySha256(reuse 场景下是
 *   远端对象的值,与本地新压的 gz 不同),不要继续用本地计算的值。
 * @throws 远端存在不同内容且未 force 时抛错(调用方按各自流程中止/标记失败)。
 */
export async function uploadVersionedGzImmutable({
  client,
  ossKey,
  gzPath,
  gzSha256,
  gzSize,
  binarySha256,
  force = false,
}) {
  let remote = await headVersionedGz(client, ossKey);

  if (remote && (!remote.binarySha256 || !remote.gzSha256 || !remote.gzSize)) {
    console.log(`    immutable guard: remote object missing sha meta or size — downloading to verify: ${ossKey}`);
    remote = await computeRemoteGzInfo(client, ossKey);
  }

  if (remote && remote.binarySha256 === binarySha256) {
    console.log(`    immutable guard: ${ossKey} already holds the same binary — reusing remote sha256/size, no upload`);
    return { uploaded: false, gzSha256: remote.gzSha256, gzSize: remote.gzSize, binarySha256: remote.binarySha256 };
  }

  if (remote) {
    const rel = ossKey.startsWith(`${OSS_PREFIX}/`) ? ossKey.slice(OSS_PREFIX.length + 1) : ossKey;
    if (!force) {
      throw new Error(
        `immutable guard: ${ossKey} already exists with DIFFERENT binary content ` +
        `(remote binary sha256 ${remote.binarySha256} != local ${binarySha256}). ` +
        `版本化路径不允许覆盖上传——覆盖会与 CDN 边缘缓存产生字节分裂,导致客户端 sha256 校验失败 ` +
        `(2026-07-03 事故)。确认远端内容确实过期时,用对应 release-*.mjs 加 --force 覆盖,` +
        `覆盖后必须刷新内外网 CDN 该 URL 的缓存。`,
      );
    }
    console.warn(`    !! FORCE overwrite of existing versioned object: ${ossKey}`);
    console.warn('    !! 上传完成后必须手动刷新内外网 CDN 缓存,否则边缘节点会继续下发旧字节:');
    console.warn(`       - ${CDN_BASE}/${rel}`);
    console.warn('       - 以及发布方内网 CDN 域名下的同路径(如有)');
  }

  await uploadToOSS(client, ossKey, gzPath, {
    meta: { 'gz-sha256': gzSha256, 'binary-sha256': binarySha256 },
  });
  return { uploaded: true, gzSha256, gzSize, binarySha256 };
}

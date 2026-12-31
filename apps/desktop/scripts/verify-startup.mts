import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DESKTOP_ROOT, RELEASE_DIR, fileEntry, packagedAppName } from './ci/lib.mjs';
import {
  assertManagedHostBuildInfoConsistency,
  buildStartupCommand,
  hasBundledManagedHost,
  verifyBundledManagedHostPackage,
} from './ci/managed-host-startup.mts';
import {
  assertPublishable,
  extractWindowsHotfixZip,
  MANAGED_HOST_UNVERIFIED,
  managedHostStartupSupported,
  packagedDesktopLayout,
  startupPayload,
  startupSubject,
  startupVerifiedBuildInfo,
} from './ci/package-lib.mjs';
import { linuxStartupCommand, startupSupport } from './ci/startup-host.mjs';

const LAUNCH_SECONDS = 120;
const TRANSLATED_LAUNCH_SECONDS = 480;

function openPayload(platform: string, file: string, workDir: string) {
  const unpacked = path.join(workDir, 'package');
  fs.mkdirSync(unpacked);
  if (platform === 'darwin' && file.endsWith('.dmg')) {
    execFileSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', unpacked, file], { stdio: 'pipe' });
    return { directory: unpacked, close: () => execFileSync('hdiutil', ['detach', '-force', unpacked], { stdio: 'ignore' }) };
  }
  if (platform === 'darwin') execFileSync('/usr/bin/ditto', ['-x', '-k', file, unpacked]);
  else if (platform === 'win32') extractWindowsHotfixZip({ zipPath: file, destination: unpacked });
  else {
    execFileSync('dpkg-deb', ['-x', file, unpacked]);
    const libraries = path.join(unpacked, 'usr', 'lib');
    const app = fs.readdirSync(libraries).find((name) => fs.existsSync(path.join(libraries, name, 'resources', 'app.asar')));
    if (!app) throw new Error(`${path.basename(file)} 里没有找到 App`);
    return { directory: path.join(libraries, app), close: () => {} };
  }
  return { directory: unpacked, close: () => {} };
}

function writeAtomically(file: string, value: unknown) {
  const temporary = path.join(path.dirname(file), `.build-info.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { 'build-info': { type: 'string' }, check: { type: 'boolean', default: false } } });
  if (!values['build-info']) throw new Error('用法: release:verify-startup --build-info <build-info.json> [--check]');
  const buildInfoPath = path.resolve(values['build-info']);
  const artifactDir = path.dirname(buildInfoPath);
  const info = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
  const { platform, arch, region, version, status, files } = startupSubject(info);
  const target = `${version} ${platform}-${arch} (${region})`;
  const actual = (name: string) => fileEntry('actual', path.join(artifactDir, name));

  if (values.check || status === 'passed') {
    assertPublishable(info, actual);
    console.log(`==> ${target} 已通过启动检查,可以发布`);
    return;
  }
  for (const file of files) {
    const found = actual(file.name);
    if (found.sha256 !== file.sha256 || found.size !== file.size) throw new Error(`${file.name} 与 build-info 记录不符`);
  }
  const support = startupSupport({ platform, arch });
  if (!support.ok) throw new Error(support.reason);

  const startedAt = Date.now();
  const evidence = path.join(RELEASE_DIR, 'startup-evidence', region, version, `${platform}-${arch}`);
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-verify-startup-')));
  const report = path.join(workDir, 'report.json');
  const launchSeconds = support.translated ? TRANSLATED_LAUNCH_SECONDS : LAUNCH_SECONDS;
  const appName = packagedAppName(region);
  fs.rmSync(evidence, { recursive: true, force: true });
  const payload = openPayload(platform, path.join(artifactDir, startupPayload({ platform, files }).name), workDir);
  try {
    const layout = packagedDesktopLayout(platform, appName);
    if (!fs.existsSync(path.join(payload.directory, layout.app))) throw new Error(`安装包里没有 ${appName}`);
    const hasManagedHost = hasBundledManagedHost(payload.directory, layout);
    assertManagedHostBuildInfoConsistency(info, hasManagedHost);
    if (hasManagedHost) {
      if (!managedHostStartupSupported(platform)) throw new Error(MANAGED_HOST_UNVERIFIED);
      console.log(`==> 校验带 Host 最终包冷启动完整性: ${target}`);
      await verifyBundledManagedHostPackage({
        payloadDir: payload.directory,
        layout,
        platform,
        arch,
        region,
        version,
        commitSha: info.commitSha,
      });
    }
    // 带 Host 的包有三个各自限时 launchSeconds 的阶段(首次启动、内置 Host 启动、附着重启),再加停止与收尾余量;
    // 总看门狗必须覆盖三段,否则慢速但有效的运行(如 Rosetta 下的 x64)会在 relaunch 完成前被误杀。
    const totalSeconds = hasManagedHost ? launchSeconds * 3 + 120 : launchSeconds * 2 + 60;
    console.log(
      hasManagedHost
        ? `==> 启动带 Host 最终包两次(含实启内置 Host 与客户端附着): ${target}${support.translated ? ',通过 Rosetta' : ''}`
        : `==> 启动最终包两次: ${target}${support.translated ? ',通过 Rosetta' : ''}`,
    );
    const command = buildStartupCommand({
      desktopRoot: DESKTOP_ROOT,
      arch,
      appName,
      payloadDir: payload.directory,
      evidence,
      report,
      launchSeconds,
      totalSeconds,
      managedHost: hasManagedHost,
      region,
      version,
      commitSha: info.commitSha,
    });
    const [executable, ...args] = platform === 'linux' ? linuxStartupCommand(command, totalSeconds + 30) : command;
    const result = spawnSync(executable, args, { cwd: DESKTOP_ROOT, stdio: 'inherit', timeout: (totalSeconds + 60) * 1000, killSignal: 'SIGKILL' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${target} 启动检查没有通过,这个包不能发布。日志和截图: ${evidence}`);
    writeAtomically(buildInfoPath, startupVerifiedBuildInfo(info, {
      checkedAt: new Date().toISOString(),
      host: `${process.platform}-${process.arch}${support.translated ? '+rosetta' : ''}`,
      seconds: Math.round((Date.now() - startedAt) / 1000),
      ...JSON.parse(fs.readFileSync(report, 'utf8')),
    }));
    console.log(`==> ${target} 启动检查通过,用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒,可以发布`);
  } finally {
    payload.close();
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  }
}

main().catch((error) => {
  console.error(`ERROR: ${(error as Error).message}`);
  process.exitCode = 1;
});

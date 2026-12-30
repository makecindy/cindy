import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { discoverRemoteDaemon, openDaemonApi } from '../src/bridgeClient.ts';
import { buildRemoteDaemonPaths, contentTaggedVersion, versionDirectoryFor } from '../src/paths.ts';
import { readDaemonRelease } from '../src/service/release.ts';
import { computeDirectorySha256 } from '../src/upgrade/versionedStore.ts';

function check(ok, code) {
  if (!ok) throw new Error('VIDEO_VERIFY_' + code);
}

function samePath(a, b) {
  return path.relative(a, b) === '';
}

export async function verifyInstalledRelease(resources, root, version) {
  const release = await readDaemonRelease(path.join(resources, 'release'),
    path.join(resources, 'release-manifest.json'), process);
  check(version === release.version, 'PACKAGE_VERSION');
  const paths = buildRemoteDaemonPaths(root);
  const pointer = JSON.parse(await readFile(paths.currentPointerFile, 'utf8'));
  const installedVersion = pointer.version;
  check([version, contentTaggedVersion(version, release.sha256)].includes(installedVersion), 'ACTIVE_VERSION');
  const expected = versionDirectoryFor(paths, installedVersion);
  const current = await realpath(paths.currentLink);
  check(samePath(current, await realpath(expected)), 'ACTIVE_DIRECTORY');
  const state = JSON.parse(await readFile(paths.upgradeStateFile, 'utf8'));
  check(state.activeVersion === installedVersion &&
    !state.pendingCommitVersion && !state.stagedVersion, 'UPGRADE_INCOMPLETE');
  check(await computeDirectorySha256(release.sourceDir) === release.sha256, 'PACKAGE_DIGEST');
  check(await computeDirectorySha256(current) === release.sha256, 'INSTALLED_DIGEST');
  return { current, digest: release.sha256, installedVersion };
}

function processes(daemon, media) {
  check([daemon, media].every(p => Number.isSafeInteger(p) && p > 0), 'PID');
  const run = (bin, args) => execFileSync(bin, args, {
    encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (process.platform === 'win32') {
    const script = [
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)',
      `Get-CimInstance Win32_Process -Filter "ProcessId=${daemon} OR ProcessId=${media}" |`,
      'Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
    ];
    return JSON.parse(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script.join('\n')]));
  }
  check(process.platform === 'darwin', 'PLATFORM');
  const supervisor = run('/bin/ps', ['-p', String(daemon), '-o', 'ppid=']);
  check(/^\d+$/.test(supervisor) && Number(supervisor) > 1, 'SUPERVISOR_PID');
  const capture = run('/usr/bin/pgrep', ['-P', String(media)]);
  check(/^\d+$/.test(capture), 'CAPTURE_PID');
  return run('/bin/ps', ['-ww', '-p', [supervisor, daemon, media, capture].join(','), '-o', 'pid=,ppid=,comm='])
    .split('\n').map(line => {
      const [, pid, parent, file] = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
      return { ProcessId: Number(pid), ParentProcessId: Number(parent), ExecutablePath: file };
    });
}

export async function verifyWindowsMediaRuntime(current, executable) {
  const name = 'cindy-remote-media.exe';
  const runtime = path.resolve(current, '../../state', name);
  check(samePath(await realpath(executable), runtime), 'MEDIA_PATH');
  const stat = await lstat(runtime);
  check(stat.isFile() && stat.nlink === 1 && stat.size > 0, 'MEDIA_FILE');
  const digest = async file => {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  };
  check(await digest(runtime) === await digest(path.join(current, 'native', name)), 'MEDIA_DIGEST');
}

export async function verifyProcesses(current, daemon, media, list = processes(daemon, media)) {
  const mac = process.platform === 'darwin';
  const contents = path.join(current, 'CindyRemoteDaemon.app', 'Contents');
  const tools = mac ? path.join(contents, 'Resources', 'tools', 'remote-desktop') : path.join(current, 'native');
  const host = list.find(p => p.ProcessId === daemon);
  const child = list.find(p => p.ProcessId === media && p.ParentProcessId === daemon);
  check(host && child, 'PROCESS_TREE');
  const suffix = process.platform === 'win32' ? '.exe' : '';
  const entry = mac ? path.join(contents, 'MacOS', 'CindyRemoteDaemon') : path.join(tools, 'node' + suffix);
  check(samePath(await realpath(host.ExecutablePath), entry), 'DAEMON_PATH');
  if (!mac) {
    const arg = host.CommandLine?.match(/^(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))\s+start\b/);
    check(arg && samePath(await realpath(arg[1] || arg[2]), path.join(current, 'daemon.mjs')), 'DAEMON_SCRIPT');
  }
  if (process.platform === 'win32') {
    await verifyWindowsMediaRuntime(current, child.ExecutablePath);
  } else {
    check(samePath(await realpath(child.ExecutablePath), path.join(tools, 'cindy-remote-media')), 'MEDIA_PATH');
  }
  if (mac) {
    const supervisor = list.find(p => p.ProcessId === host.ParentProcessId);
    const expected = path.resolve(current, '../../state/CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon');
    check(supervisor && supervisor.ParentProcessId === 1 &&
      samePath(await realpath(supervisor.ExecutablePath), expected), 'SUPERVISOR_PATH');
    const capture = list.find(p => p.ParentProcessId === media);
    check(capture && samePath(await realpath(capture.ExecutablePath),
      path.join(tools, 'cindy-macos-h264-capture')), 'CAPTURE_PATH');
  }
}

function checkProgress(first, last) {
  check(first?.stream && last?.stream === first.stream && first.pid === last.pid, 'STREAM_CHANGED');
  check(first.hd60 === true && last.hd60 === true, 'SELECT_HD_60');
  check([first.directUhdFrames, last.directUhdFrames, first.otherFrames, last.otherFrames]
    .every(n => Number.isSafeInteger(n) && n >= 0), 'COUNTERS');
  check(last.otherFrames === first.otherFrames, 'HARDWARE_OR_RESOLUTION_FALLBACK');
  const frames = last.directUhdFrames - first.directUhdFrames;
  check(frames > 0, 'NO_NEW_4K_FRAMES');
}

export function checkWindow(first, last, elapsedMs, intermediate = []) {
  let previous = first;
  for (const sample of [...intermediate, last]) {
    checkProgress(previous, sample);
    previous = sample;
  }
  const frames = last.directUhdFrames - first.directUhdFrames;
  check(Number.isFinite(elapsedMs) && elapsedMs >= 10000, 'WINDOW_TOO_SHORT');
  const senderFps = frames * 1000 / elapsedMs;
  check(senderFps >= 50, 'BELOW_50_FPS');
  return { frames, senderFps: Math.round(senderFps * 10) / 10 };
}

export async function verifyLiveVideo(resources, root, version) {
  const { current, digest, installedVersion } = await verifyInstalledRelease(resources, root, version);
  const daemon = await openDaemonApi(root).catch(() => null);
  check(daemon, 'DAEMON_API');
  try {
    return await verifyRunningVideo(daemon, { resources, root, version, installedVersion, current, digest });
  } finally {
    daemon.close();
  }
}

async function verifyRunningVideo(daemon, { resources, root, version, installedVersion, current, digest }) {
  const { endpoint } = daemon;
  check(endpoint.daemonVersion === installedVersion, 'ENDPOINT_VERSION');
  const get = async route => {
    const response = await daemon.request(route, { timeoutMs: 6000 }).catch(() => null);
    check(response?.status === 200, 'DAEMON_API');
    return response.body;
  };
  const sample = async () => {
    const status = await get('/api/status');
    check(status.pid === endpoint.pid && status.instanceId === endpoint.instanceId &&
      status.daemonVersion === installedVersion && status.upgrade?.status === 'idle', 'DAEMON_CHANGED');
    check(status.upstream?.attached && status.upstream.kind === 'desktop' &&
      status.upstream.appVersion === version, 'DESKTOP_ATTACHMENT');
    check(status.activeRemoteDesktop?.controlling, 'NO_ACTIVE_CONTROL_SESSION');
    const stats = await get('/api/remote-desktop/video-stats');
    check(stats, 'NO_CONNECTED_VIDEO');
    return stats;
  };
  const verifyPermissions = async () => {
    const permissions = await get('/api/remote-desktop/permissions');
    if (process.platform === 'darwin') check(permissions.macSupervisor === true, 'MAC_SUPERVISOR');
    check(permissions.capture === true && permissions.control === true, 'PERMISSIONS');
  };
  await verifyPermissions();
  const initial = await sample();
  await verifyProcesses(current, endpoint.pid, initial.pid);
  const first = await sample();
  const start = performance.now();
  const measurements = [];
  do {
    await delay(500);
    measurements.push(await sample());
  } while (performance.now() - start < 10000);
  const last = measurements.pop();
  const result = checkWindow(first, last, performance.now() - start, measurements);
  await verifyPermissions();
  check(initial.stream === first.stream && initial.pid === first.pid, 'STREAM_CHANGED');
  await verifyProcesses(current, endpoint.pid, last.pid);
  check((await discoverRemoteDaemon(root))?.endpoint.instanceId === endpoint.instanceId, 'DAEMON_CHANGED');
  const after = await verifyInstalledRelease(resources, root, version);
  check(after.digest === digest && samePath(after.current, current), 'RELEASE_CHANGED');
  return { version, installedVersion, digest, ...result, encoder: process.platform === 'darwin' ? 'VideoToolbox' : 'D3D11-MF' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [resources, root, version] = process.argv.slice(2);
  try {
    check(resources && root && version && process.argv.length === 5, 'EXPECTED_RESOURCES_ROOT_VERSION');
    const result = await verifyLiveVideo(resources, root, version);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(/^VIDEO_VERIFY_[A-Z0-9_]+$/.test(error.message) ? error.message : 'VIDEO_VERIFY_INSPECTION_FAILED');
    process.exitCode = 1;
  }
}

import { extractFile, uncache } from '@electron/asar';
import fs from 'node:fs';
import path from 'node:path';
import { desktopMain, verifyDesktopReleasePin } from '../../forge-managed-host.ts';
import { checksumPin, coldStartVerifier, readReleaseFile, type ReleasePin } from '../../src/main/releaseHandoverCore.ts';

export type PackagedLayout = {
  app: string;
  executable: string;
  resources: string;
};

export type VerifiedHostEndpoint = {
  pid: number;
  baseUrl: string;
  instanceId: string;
  version?: string;
  commit?: string;
  region?: string;
};

export type HostIdentityExpectation = {
  pid: number;
  region: string;
  version: string;
  commit: string;
};

const COMMIT_RE = /^[a-f0-9]{40}$/;
const MODULES_RE = /^[1-9]\d*$/;
const INSTANCE_RE = /^[a-f0-9-]{36}$/;

function assertNotSymlink(target: string, label: string) {
  const stat = fs.lstatSync(target, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error(`${label} 不能是符号链接: ${target}`);
  return stat;
}

export function hasBundledManagedHost(payloadDir: string, layout: PackagedLayout): boolean {
  const hostRoot = path.join(payloadDir, ...layout.resources.split('/'), 'cindy-host');
  const stat = fs.lstatSync(hostRoot, { bigint: true, throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`安装包内的 resources/cindy-host 不是合法目录: ${hostRoot}`);
  }
  return true;
}

export function assertManagedHostBuildInfoConsistency(info: Record<string, unknown>, hasHost: boolean): void {
  if (!('managedHost' in info) || info.managedHost === undefined) return;
  if (typeof info.managedHost !== 'boolean') {
    throw new Error(`build-info 的 managedHost 字段非法: ${JSON.stringify(info.managedHost)}`);
  }
  if (info.managedHost && !hasHost) {
    throw new Error('build-info 标记了 managedHost=true,但安装包内缺少 resources/cindy-host');
  }
  if (!info.managedHost && hasHost) {
    throw new Error('build-info 标记了 managedHost=false,但安装包内包含 resources/cindy-host');
  }
}

export async function verifyBundledManagedHostPackage(input: {
  payloadDir: string;
  layout: PackagedLayout;
  platform: string;
  arch: string;
  region: string;
  version: string;
  commitSha: string;
  extractFileImpl?: typeof extractFile;
}): Promise<ReleasePin> {
  const { payloadDir, layout, platform, arch, region, version, commitSha } = input;
  if (region !== 'cn' && region !== 'global') {
    throw new Error(`内置 Host 启动检查只支持 cn 或 global 区域(got ${JSON.stringify(region)})`);
  }
  if (typeof commitSha !== 'string' || !COMMIT_RE.test(commitSha)) {
    throw new Error(`build-info 缺少合法的 40 位 commitSha: ${JSON.stringify(commitSha)}`);
  }

  const appPath = path.join(payloadDir, ...layout.app.split('/'));
  const rawResources = path.join(payloadDir, ...layout.resources.split('/'));
  const rawExecutable = path.join(payloadDir, ...layout.executable.split('/'));
  assertNotSymlink(appPath, '安装包应用目录');
  assertNotSymlink(rawResources, '安装包资源目录');
  assertNotSymlink(rawExecutable, '安装包主程序');

  const resources = fs.realpathSync.native(rawResources);
  const executable = fs.realpathSync.native(rawExecutable);
  const hostRoot = path.join(resources, 'cindy-host');
  assertNotSymlink(hostRoot, 'resources/cindy-host');

  const releaseBytes = readReleaseFile(fs, path.join(hostRoot, 'release.json'));
  const release = JSON.parse(releaseBytes.toString('utf8')) as Record<string, unknown>;
  if (typeof release?.modules !== 'string' || !MODULES_RE.test(release.modules)) {
    throw new Error('内置 Host 的 release.json 缺少合法的 modules 字段');
  }
  if (release.commit !== commitSha) {
    throw new Error(`内置 Host 的 commit (${String(release.commit)}) 与 build-info (${commitSha}) 不一致`);
  }

  const pin: ReleasePin = {
    sha256: checksumPin(fs, hostRoot),
    commit: commitSha,
    modules: release.modules,
  };
  const archive = path.join(resources, 'app.asar');
  try {
    const main = desktopMain(resources, input.extractFileImpl ?? extractFile);
    await verifyDesktopReleasePin(main, pin);
  } finally {
    if (!input.extractFileImpl) uncache(archive);
  }

  const verify = coldStartVerifier(fs, pin, {
    platform,
    arch,
    region,
    version,
    resources,
    executable,
    packaged: true,
    custom: false,
    reset: false,
    api: false,
    unused: false,
  });
  if (!verify) {
    throw new Error('内置 Host 冷启动校验未生效,无法确认发行包完整性');
  }
  (await verify())();
  return pin;
}

export function resolveBundledHostPaths(bundleRoot: string, layout: PackagedLayout, platform: NodeJS.Platform) {
  const resources = path.join(bundleRoot, ...layout.resources.split('/'));
  const hostRoot = path.join(resources, 'cindy-host');
  const nodeBinary = path.join(hostRoot, 'bin', platform === 'win32' ? 'node.exe' : 'node');
  const hostEntry = path.join(hostRoot, 'bin', 'host.mjs');
  const hostStat = assertNotSymlink(hostRoot, 'cindy-host');
  if (!hostStat.isDirectory()) throw new Error(`cindy-host 不是目录: ${hostRoot}`);
  const nodeStat = assertNotSymlink(nodeBinary, 'cindy-host node');
  if (!nodeStat.isFile()) throw new Error(`cindy-host node 不存在: ${nodeBinary}`);
  const entryStat = assertNotSymlink(hostEntry, 'cindy-host host.mjs');
  if (!entryStat.isFile()) throw new Error(`cindy-host host.mjs 不存在: ${hostEntry}`);
  return { hostRoot, nodeBinary, hostEntry };
}

export function buildDesktopLaunchArgs(input: {
  platform: NodeJS.Platform;
  profile: string;
  port: number;
}): string[] {
  return [
    '--no-protocol-registration',
    '--use-mock-keychain',
    `--user-data-dir=${input.profile}`,
    `--remote-debugging-port=${input.port}`,
    '--remote-debugging-address=127.0.0.1',
    '--enable-logging=stderr',
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
    ...(input.platform === 'linux' ? ['--password-store=basic'] : []),
  ];
}

export function buildManagedHostEnv(
  baseEnv: NodeJS.ProcessEnv,
  input: { profile: string; home: string; region: string; platform: NodeJS.Platform },
): NodeJS.ProcessEnv {
  const appDataDir =
    input.platform === 'darwin'
      ? path.join(input.home, 'Library', 'Application Support')
      : input.platform === 'win32'
        ? (baseEnv.APPDATA ?? path.join(input.home, 'AppData', 'Roaming'))
        : path.join(input.home, '.config');
  return {
    ...baseEnv,
    CINDY_HOST_DATA_DIR: input.profile,
    CINDY_HOST_APP_DATA_DIR: appDataDir,
    CINDY_HOST_REGION: input.region,
    CINDY_HOST_PORT: '0',
  };
}

export function readVerifiedHostEndpoint(
  profile: string,
  expected: HostIdentityExpectation,
): { endpoint: VerifiedHostEndpoint; token: string } | undefined {
  const endpointFile = path.join(profile, 'host-endpoint.json');
  const tokenFile = path.join(profile, 'host-api-token');
  const endpointStat = fs.lstatSync(endpointFile, { bigint: true, throwIfNoEntry: false });
  const tokenStat = fs.lstatSync(tokenFile, { bigint: true, throwIfNoEntry: false });
  if (!endpointStat || !tokenStat) return undefined;
  if (endpointStat.isSymbolicLink() || !endpointStat.isFile() || endpointStat.nlink !== 1n) {
    throw new Error('host-endpoint.json 不是合法的常规文件');
  }
  if (tokenStat.isSymbolicLink() || !tokenStat.isFile() || tokenStat.nlink !== 1n) {
    throw new Error('host-api-token 不是合法的常规文件');
  }
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  if (!token) return undefined;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('host-endpoint.json 内容非法');
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.baseUrl !== 'string' || typeof record.instanceId !== 'string' || typeof record.pid !== 'number') {
    throw new Error('host-endpoint.json 缺少必需字段');
  }
  const parsedUrl = new URL(record.baseUrl);
  if (
    parsedUrl.protocol !== 'http:' ||
    (parsedUrl.hostname !== '127.0.0.1' && parsedUrl.hostname !== '[::1]') ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.origin !== record.baseUrl ||
    !parsedUrl.port
  ) {
    throw new Error(`host-endpoint.json baseUrl 非法: ${record.baseUrl}`);
  }
  if (!INSTANCE_RE.test(record.instanceId)) {
    throw new Error(`host-endpoint.json instanceId 非法: ${record.instanceId}`);
  }
  if (!Number.isSafeInteger(record.pid) || record.pid !== expected.pid) {
    throw new Error(`host-endpoint.json pid (${record.pid}) 与已启动的 Host (${expected.pid}) 不一致`);
  }
  if (record.version !== expected.version) {
    throw new Error(`host-endpoint.json version (${String(record.version)}) 与预期 (${expected.version}) 不一致`);
  }
  if (record.commit !== expected.commit) {
    throw new Error(`host-endpoint.json commit (${String(record.commit)}) 与预期 (${expected.commit}) 不一致`);
  }
  if (record.region !== expected.region) {
    throw new Error(`host-endpoint.json region (${String(record.region)}) 与预期 (${expected.region}) 不一致`);
  }

  return {
    endpoint: {
      pid: record.pid,
      baseUrl: record.baseUrl,
      instanceId: record.instanceId,
      version: record.version as string,
      commit: record.commit as string,
      region: record.region as string,
    },
    token,
  };
}

export async function verifyHostHealth(
  endpoint: VerifiedHostEndpoint,
  token: string,
  expected: HostIdentityExpectation,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(`${endpoint.baseUrl}/health`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': endpoint.instanceId,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw new Error(`Host /health 返回状态码 ${response.status}`);
  }
  const health = (await response.json()) as Record<string, unknown>;
  if (health?.status !== 'ok' || health?.service !== 'cindy-host') {
    throw new Error(`Host /health 返回非健康响应: ${JSON.stringify(health)}`);
  }
  if (health.instanceId !== endpoint.instanceId) {
    throw new Error(`Host /health instanceId (${String(health.instanceId)}) 与 endpoint (${endpoint.instanceId}) 不一致`);
  }
  if (health.pid !== expected.pid) {
    throw new Error(`Host /health pid (${String(health.pid)}) 与预期 (${expected.pid}) 不一致`);
  }
  if (health.region !== expected.region) {
    throw new Error(`Host /health region (${String(health.region)}) 与预期 (${expected.region}) 不一致`);
  }
  if (health.version !== expected.version) {
    throw new Error(`Host /health version (${String(health.version)}) 与预期 (${expected.version}) 不一致`);
  }
  if (health.commit !== expected.commit) {
    throw new Error(`Host /health commit (${String(health.commit)}) 与预期 (${expected.commit}) 不一致`);
  }
  const runtime = health.runtime as Record<string, unknown> | undefined;
  if (runtime && (runtime.state === 'error' || runtime.state === 'blocked')) {
    throw new Error(`Host runtime 状态异常: ${String(runtime.state)} (${String(runtime.detail ?? '')})`);
  }
  return health;
}

export async function requestControlledBundledHostStop(
  endpoint: VerifiedHostEndpoint,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${endpoint.baseUrl}/control/stop`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-cindy-host-instance': endpoint.instanceId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ instanceId: endpoint.instanceId }),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export function buildStartupCommand(input: {
  nodeExecutable?: string;
  desktopRoot: string;
  arch: string;
  appName: string;
  payloadDir: string;
  evidence: string;
  report: string;
  launchSeconds: number;
  totalSeconds: number;
  managedHost: boolean;
  region?: string;
  version?: string;
  commitSha?: string;
}): string[] {
  const command = [
    input.nodeExecutable ?? process.execPath,
    '--import',
    'tsx',
    path.join(input.desktopRoot, 'scripts', 'startup-packaged.mts'),
    `--arch=${input.arch}`,
    `--app-name=${input.appName}`,
    `--out-dir=${input.payloadDir}`,
    `--evidence=${input.evidence}`,
    `--report=${input.report}`,
    `--timeout-seconds=${input.launchSeconds}`,
    `--total-seconds=${input.totalSeconds}`,
  ];
  if (input.managedHost) {
    if (!input.region || !input.version || !input.commitSha) {
      throw new Error('带 Host 的启动检查命令缺少 region、version 或 commitSha');
    }
    command.push(
      '--managed-host',
      `--region=${input.region}`,
      `--expected-version=${input.version}`,
      `--expected-commit=${input.commitSha}`,
    );
  }
  return command;
}

export const STARTUP_PERSISTENCE_COOKIE = Object.freeze({
  name: 'cindy_startup_persist',
  value: 'persisted-host-cookie',
  url: 'https://cindy.startup.test',
});

export function hasStartupPersistenceCookie(
  cookies: readonly { name: string; value: string }[],
): boolean {
  return cookies.some(
    (cookie) =>
      cookie.name === STARTUP_PERSISTENCE_COOKIE.name
      && cookie.value === STARTUP_PERSISTENCE_COOKIE.value,
  );
}

export function writeDisabledHardwareAccelerationPolicy(
  profileDir: string,
  now: Date = new Date(),
): string {
  const filePath = path.join(profileDir, 'gpu-rendering-policy.json');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        version: 1,
        disableHardwareAcceleration: true,
        reason: 'user',
        updatedAt: now.toISOString(),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  return filePath;
}

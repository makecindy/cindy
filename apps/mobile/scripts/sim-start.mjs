#!/usr/bin/env node

import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { applySimMockArg, readSimEnvironment } from './lib/sim-environment.mjs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mobileClientBundleEnv } from '../../../scripts/shared/client-endpoint-build-env.mjs';
import {
  resolvePnpmInvocation,
  usablePnpmExecPath,
} from '../../../scripts/shared/pnpm-invocation.mjs';
import { maybeDetachDevCommandInDarwinTerminal } from '../../../scripts/dev-terminal.mjs';
import { ensureMobileEnv, formatMobileEnvStatus } from './ensure-mobile-env.mjs';
import {
  ensureWindowsAndroidEmulator,
  extractAndroidSimulatorArgs,
} from './lib/android-simulator.mjs';
import {
  extractMobileDevRegionArgs,
  withLocalMobileRegionConfig,
} from './lib/mobile-dev-region.mjs';
import { metroLogEnv, prepareMetroLog, removeMetroLog } from './lib/sim-logcheck.mjs';
import {
  classifySimMetroListener,
  extractSimMetroPortArgs,
  extractSimTakeoverArgs,
  resolveSimMetroHandoff,
} from './lib/sim-whoami.mjs';
import {
  ensureMobileLocalRegionConfig,
  formatMobileLocalConfigStatus,
} from './lib/mobile-local-config.mjs';
import {
  clearMetroOwner,
  gitSourceIdentity,
  isMetroPid,
  portInUse,
  probeMetroOwnership,
  terminateMetro,
  writeMetroOwner,
} from './sim-metro.mjs';

const mobileDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const worktreeRoot = resolve(mobileDir, '../..');
const DEFAULT_PORT = 8081;
const { detached: detachedInTerminal, passthrough: terminalPassthrough } = maybeDetachDevCommandInDarwinTerminal({
  scriptName: 'mobile:sim:start',
  label: 'mobile',
  rootDir: worktreeRoot,
  argv: process.argv.slice(2),
});
if (detachedInTerminal) process.exit(0);
const { region, passthrough: regionPassthrough } = extractMobileDevRegionArgs(applySimMockArg(terminalPassthrough));
const { takeover, passthrough: takeoverPassthrough } = extractSimTakeoverArgs(regionPassthrough);
const androidArgs = extractAndroidSimulatorArgs(takeoverPassthrough);
const portArgs = extractSimMetroPortArgs(androidArgs.passthrough, DEFAULT_PORT);
if (takeover && portArgs.explicit) {
  console.error(`✗ --takeover 只用于隐式默认端口 ${DEFAULT_PORT},不能和显式 --port 混用。`);
  process.exit(1);
}
const localConfigResult = ensureMobileLocalRegionConfig({ mobileDir });
const localConfigStatus = formatMobileLocalConfigStatus(localConfigResult, worktreeRoot);
if (localConfigStatus) console.log(localConfigStatus);
const buildEnv = withLocalMobileRegionConfig(
  mobileClientBundleEnv({ authRegion: region }),
);

const envResult = ensureMobileEnv({ mobileDir, authRegion: region, endpointEnv: buildEnv });
console.log(formatMobileEnvStatus(envResult, worktreeRoot));
const envChanged = envResult.created || envResult.addedKeys.length > 0;
const { loginScenario, uiMock, envFingerprint } = readSimEnvironment(mobileDir, buildEnv);
if (uiMock) console.log('› --mock:免登录的 UI 模拟数据(docs/dev-rules/ui-mock-data.md)');

function git(args) {
  try {
    return execFileSync('git', args, { cwd: mobileDir, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

const branch = git(['branch', '--show-current']) || git(['rev-parse', '--short', 'HEAD']);
const commit = git(['rev-parse', '--short', 'HEAD']);
const sourceIdentity = gitSourceIdentity(worktreeRoot);

async function ensureAndroidTarget() {
  if (!androidArgs.startEmulator) return;
  await ensureWindowsAndroidEmulator({ avd: androidArgs.avd, port: portArgs.port });
}

const args = ['exec', 'expo', 'start', '--dev-client', ...portArgs.passthrough];
if (portArgs.port === DEFAULT_PORT) {
  if (await portInUse(DEFAULT_PORT)) {
    const ownership = probeMetroOwnership(DEFAULT_PORT);
    const pid = ownership?.pid ?? null;
    const cwd = ownership?.cwd ?? null;
    const runningSource = ownership?.source ?? null;
    const listener = classifySimMetroListener({
      cwd,
      source: runningSource,
      targetWorktree: worktreeRoot,
    });
    const listenerWorktreeExists = Boolean(listener.worktree && existsSync(listener.worktree));
    const decision = resolveSimMetroHandoff({
      port: DEFAULT_PORT,
      cwd,
      takeover,
      envChanged,
      currentSource: sourceIdentity,
      runningSource,
      currentRegion: region,
      runningRegion: ownership?.region,
      currentEnvFingerprint: envFingerprint,
      runningEnvFingerprint: ownership?.envFingerprint,
      listener,
      listenerWorktreeExists,
    });
    if (decision.action === 'reuse') {
      for (const line of decision.lines) console.log(line);
      await ensureAndroidTarget();
      process.exit(0);
    }
    if (decision.action === 'refuse') {
      for (const line of decision.lines) console.error(line);
      process.exit(1);
    }

    const confirmedMetro = process.platform === 'win32'
      ? Boolean(ownership?.cwd && ownership?.source)
      : Boolean(pid && isMetroPid(pid));
    if (!pid || !confirmedMetro) {
      console.error(`✗ ${DEFAULT_PORT} 上的进程不是可确认的 Metro,拒绝接管。`);
      process.exit(1);
    }
    const stopped = await terminateMetro(ownership?.launcherPid ?? pid, { worktreeRoot: listener.worktree });
    if (!stopped) {
      console.error(`✗ 无法在限定时间内停止旧 Metro(pid=${pid}),拒绝继续。`);
      process.exit(1);
    }
    if (decision.code === 'occupied-orphan') {
      console.log(`✓ 已停止已删除 worktree 的孤儿 Metro(pid=${pid}, cwd=${cwd})。`);
    } else if (listener.isTarget) {
      console.log(`✓ 已重启当前 worktree 的 Metro(pid=${pid}, cwd=${cwd})。`);
    } else {
      console.log(`✓ 已接管其他 Cindy worktree 的 Metro(pid=${pid}, cwd=${cwd})。`);
    }
  }
} else if (await portInUse(portArgs.port)) {
  console.error(`✗ Metro port ${portArgs.port} is already in use; stop its owner or choose another --port.`);
  process.exit(1);
}
await ensureAndroidTarget();
args.push('--port', String(portArgs.port));

console.log(`› sim:start — region=${region} source=${sourceIdentity}`);
const portArgIdx = args.indexOf('--port');
if (portArgIdx >= 0) console.log(`  Metro 端口:${args[portArgIdx + 1]}(模拟器 build label 会显示 host:port,确认没连错分支)`);
console.log('  注入 EXPO_PUBLIC_XDT_GIT_SOURCE / EXPO_PUBLIC_XDT_GIT_BRANCH / EXPO_PUBLIC_XDT_GIT_COMMIT 给 __DEV__ build label\n');

const metroLog = prepareMetroLog(portArgs.port, { source: sourceIdentity, region });
console.log(metroLog
  ? `  Metro 日志:${metroLog}(验证后运行 pnpm mobile:sim:logcheck)\n`
  : '  ⚠ 无法创建 Metro 日志,mobile:sim:logcheck 将无法判定\n');

const invocation = resolvePnpmInvocation(args, {
  npmExecPath: usablePnpmExecPath(process.env.npm_execpath, existsSync),
});
const child = spawn(invocation.command, invocation.args, {
  cwd: mobileDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    ...buildEnv,
    ...(invocation.env ?? {}),
    ...metroLogEnv(metroLog, process.env.NODE_OPTIONS),
    CINDY_METRO_PROJECT_DIR: mobileDir,
    EXPO_PUBLIC_XDT_GIT_BRANCH: branch,
    EXPO_PUBLIC_XDT_GIT_COMMIT: commit,
    EXPO_PUBLIC_XDT_GIT_SOURCE: sourceIdentity,
  },
  shell: invocation.shell,
  windowsVerbatimArguments: invocation.windowsVerbatimArguments,
});

if (Number.isInteger(child.pid)) {
  child.once('exit', () => {
    clearMetroOwner(portArgs.port, child.pid);
    removeMetroLog(metroLog);
  });
  try {
    writeMetroOwner(portArgs.port, {
      pid: child.pid,
      launcherPid: child.pid,
      source: sourceIdentity,
      region,
      loginScenario,
      envFingerprint,
      worktreeRoot,
      metroLogPath: metroLog,
    });
  } catch (error) {
    const stopped = await terminateMetro(child.pid, { worktreeRoot });
    removeMetroLog(metroLog);
    console.error(stopped
      ? `✗ 无法写入 Metro 归属记录,已停止 Metro: ${error.message}`
      : `✗ 无法写入 Metro 归属记录,且未能在限定时间内停止 Metro(pid=${child.pid}): ${error.message}`);
    process.exit(1);
  }
}

child.once('error', (error) => {
  removeMetroLog(metroLog);
  console.error(`✗ 无法启动 Metro: ${error.message}`);
  process.exit(1);
});
child.on('exit', (code) => process.exit(code ?? 0));

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    try {
      child.kill(signal);
    } catch {
    }
  });
}

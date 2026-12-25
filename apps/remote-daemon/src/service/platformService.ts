import path from 'node:path';
import { buildRemoteDaemonPaths } from '../paths.js';

export const MAC_RESTART_INTERVAL_SECONDS = 60;
export const WINDOWS_LAUNCHER = 'cindy-remote-launcher.exe';
export const WINDOWS_TASK_LAUNCHER = 'cindy-remote-launcher-v2.exe';
export const WINDOWS_TASK_RETRY_EXIT_CODE = 75;

export interface PlatformServiceSpec {
  platform: NodeJS.Platform;
  serviceName: string;
  unitPath: string;
  content: string;
  installHint: string;
  uninstallHint: string;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function assertNoControlChars(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`INVALID_SERVICE_VALUE(${label}): control characters are forbidden`);
  }
}

function systemdQuote(value: string): string {
  assertNoControlChars(value, 'systemd');
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

function psSingleQuote(value: string, label: string): string {
  assertNoControlChars(value, label);
  return `'${value.replace(/'/g, "''")}'`;
}

function psDoubleQuoteArg(value: string, label: string): string {
  assertNoControlChars(value, label);
  if (value.includes('"')) {
    throw new Error(`INVALID_SERVICE_VALUE(${label}): double quotes are forbidden in Windows paths`);
  }
  return `"${value}"`;
}

export function buildPlatformServiceSpec(options: {
  platform: NodeJS.Platform;
  homeDir: string;
  daemonRoot: string;
  nodeExecutable: string;
  appBundleExecutable?: string;
  macSupervisorExecutable?: string;
  brandSlug?: string;
}): PlatformServiceSpec {
  const { platform, homeDir, daemonRoot, nodeExecutable, appBundleExecutable } = options;
  assertNoControlChars(homeDir, 'homeDir');
  assertNoControlChars(daemonRoot, 'daemonRoot');
  assertNoControlChars(nodeExecutable, 'nodeExecutable');
  if (appBundleExecutable) assertNoControlChars(appBundleExecutable, 'appBundleExecutable');
  const slug = (options.brandSlug ?? 'cindy').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const paths = buildRemoteDaemonPaths(daemonRoot, platform);

  if (platform === 'darwin') {
    const label = `app.${slug}.remote-daemon`;
    const unitPath = path.posix.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
    const stdoutLog = path.posix.join(paths.logsDir, 'remote-daemon.stdout.log');
    const stderrLog = path.posix.join(paths.logsDir, 'remote-daemon.stderr.log');
    const supervisor = options.macSupervisorExecutable;
    if (supervisor) assertNoControlChars(supervisor, 'macSupervisorExecutable');
    const args = supervisor ? [supervisor, 'supervise'] : [nodeExecutable, paths.supervisorFile, 'supervise'];
    if (appBundleExecutable) args.push('--app-bundle-exec', appBundleExecutable);
    const programArgs = args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CINDY_REMOTE_DAEMON_ROOT</key>
    <string>${xmlEscape(paths.root)}</string>
    ${supervisor ? '<key>CINDY_REMOTE_DAEMON_MAC_SUPERVISOR</key>\n    <string>1</string>' :
      `<key>CINDY_REMOTE_DAEMON_NODE</key>\n    <string>${xmlEscape(nodeExecutable)}</string>`}
    <key>PATH</key>
    <string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>${MAC_RESTART_INTERVAL_SECONDS}</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(stderrLog)}</string>
</dict>
</plist>
`;
    return {
      platform,
      serviceName: label,
      unitPath,
      content,
      installHint: `launchctl bootstrap gui/$(id -u) "${unitPath}"`,
      uninstallHint: `launchctl bootout gui/$(id -u)/${label}`,
    };
  }

  if (platform === 'linux') {
    const serviceName = `${slug}-remote-daemon.service`;
    const unitPath = path.posix.join(homeDir, '.config', 'systemd', 'user', serviceName);
    const content = `[Unit]
Description=Cindy Independent Remote Connection & Remote Desktop Daemon
After=graphical-session.target network-online.target

[Service]
Type=simple
Environment=${systemdQuote('CINDY_REMOTE_DAEMON_ROOT=' + paths.root)}
ExecStart=${systemdQuote(nodeExecutable)} ${systemdQuote(paths.supervisorFile)} supervise
Restart=always
RestartSec=1
KillMode=mixed

[Install]
WantedBy=default.target
`;
    return {
      platform,
      serviceName,
      unitPath,
      content,
      installHint: `systemctl --user daemon-reload && systemctl --user enable --now ${serviceName}`,
      uninstallHint: `systemctl --user disable --now ${serviceName}`,
    };
  }

  const serviceName = `${slug}-remote-daemon`;
  const unitPath = path.win32.join(paths.stateDir, `${serviceName}-register.ps1`);
  const taskArg = `${psDoubleQuoteArg(paths.supervisorFile, 'entry')} supervise --root ${psDoubleQuoteArg(paths.root, 'daemonRoot')}`;
  const previousLauncher = path.win32.join(paths.stateDir, WINDOWS_LAUNCHER);
  const launcher = path.win32.join(paths.stateDir, WINDOWS_TASK_LAUNCHER);
  const launcherArgs = `${psDoubleQuoteArg(nodeExecutable, 'nodeExecutable')} ${taskArg}`;
  const content = `\uFEFFparam([switch]$MigrateOnly)
$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${psSingleQuote(launcher, 'launcher')} -Argument ${psSingleQuote(launcherArgs, 'launcherArgs')}
if ($MigrateOnly) {
  try {
    $task = Get-ScheduledTask -TaskPath '\\' -TaskName ${psSingleQuote(serviceName, 'serviceName')} -ErrorAction Stop
    if (!$task -or @($task.Actions).Count -ne 1) { Write-Output 'TASK_UNEXPECTED'; return }
    $current = $task.Actions[0]
    $directNode = $current.Execute -eq ${psSingleQuote(nodeExecutable, 'nodeExecutable')} -and $current.Arguments -eq ${psSingleQuote(taskArg, 'taskArg')}
    $previousLauncher = $current.Execute -eq ${psSingleQuote(previousLauncher, 'previousLauncher')} -and $current.Arguments -eq $action.Arguments
    if ($directNode -or $previousLauncher) {
      Set-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Action $action | Out-Null
      if ($directNode) { Write-Output 'MIGRATED_LEGACY_NODE' } else { Write-Output 'MIGRATED_PREVIOUS_LAUNCHER' }
    } else {
      Write-Output 'TASK_CURRENT'
    }
  } catch {
    if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*,Get-ScheduledTask') { Write-Output 'TASK_MISSING'; return }
    if ($_.CategoryInfo.Category -in 'PermissionDenied', 'SecurityError', 'ObjectNotFound') { throw }
    exit ${WINDOWS_TASK_RETRY_EXIT_CODE}
  }
  return
}
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName ${psSingleQuote(serviceName, 'serviceName')} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName ${psSingleQuote(serviceName, 'serviceName')}
`;
  return {
    platform,
    serviceName,
    unitPath,
    content,
    installHint: `powershell -ExecutionPolicy Bypass -File "${unitPath}"`,
    uninstallHint: `powershell -NoProfile -Command "Unregister-ScheduledTask -TaskName '${serviceName}' -Confirm:$false"`,
  };
}

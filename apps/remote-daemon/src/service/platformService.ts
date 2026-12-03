import path from 'node:path';
import { buildRemoteDaemonPaths } from '../paths.js';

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

/**
 * Generates platform-native supervisor definitions (macOS LaunchAgent, Linux user
 * systemd unit, Windows Scheduled Task script) that always launch from
 * `<remoteRoot>/current/`. When the Remote Daemon applies an idle-only upgrade,
 * it flips `current` atomically and exits cleanly; the OS supervisor immediately
 * respawns the newly activated version in ~1s.
 */
export function buildPlatformServiceSpec(options: {
  platform: NodeJS.Platform;
  homeDir: string;
  daemonRoot: string;
  nodeExecutable: string;
  /** Optional signed macOS bundle executable (`<root>/current/CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon`). */
  appBundleExecutable?: string;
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
    const entry = path.posix.join(paths.currentLink, 'daemon.mjs');
    const unitPath = path.posix.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`);
    const stdoutLog = path.posix.join(paths.logsDir, 'remote-daemon.stdout.log');
    const stderrLog = path.posix.join(paths.logsDir, 'remote-daemon.stderr.log');
    const programArgs = appBundleExecutable
      ? `    <string>${xmlEscape(appBundleExecutable)}</string>\n    <string>start</string>`
      : `    <string>${xmlEscape(nodeExecutable)}</string>\n    <string>${xmlEscape(entry)}</string>\n    <string>start</string>`;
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
    <key>CINDY_REMOTE_DAEMON_NODE</key>
    <string>${xmlEscape(nodeExecutable)}</string>
    <key>PATH</key>
    <string>/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>2</integer>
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
    const entry = path.posix.join(paths.currentLink, 'daemon.mjs');
    const unitPath = path.posix.join(homeDir, '.config', 'systemd', 'user', serviceName);
    const content = `[Unit]
Description=Cindy Independent Remote Connection & Remote Desktop Daemon
After=graphical-session.target network-online.target

[Service]
Type=simple
Environment=CINDY_REMOTE_DAEMON_ROOT=${systemdQuote(paths.root)}
ExecStart=${systemdQuote(nodeExecutable)} ${systemdQuote(entry)} start
Restart=always
RestartSec=1
KillMode=process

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

  // Windows: scheduled task supervisor script launching from <root>\current\daemon.mjs.
  const serviceName = `${slug}-remote-daemon`;
  const entry = path.win32.join(paths.currentLink, 'daemon.mjs');
  const unitPath = path.win32.join(paths.stateDir, `${serviceName}-register.ps1`);
  const taskArg = `${psDoubleQuoteArg(entry, 'entry')} start --root ${psDoubleQuoteArg(paths.root, 'daemonRoot')}`;
  const content = `$ErrorActionPreference = 'Stop'
$action = New-ScheduledTaskAction -Execute ${psSingleQuote(nodeExecutable, 'nodeExecutable')} -Argument ${psSingleQuote(taskArg, 'taskArg')}
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName ${psSingleQuote(serviceName, 'serviceName')} -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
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

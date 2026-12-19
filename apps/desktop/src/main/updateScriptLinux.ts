import path from 'node:path';
import userInstallerSource from '../../resources/linux/install-user.sh?raw';
import { linuxUserDesktopName, type LinuxUserInstallation } from './linuxInstallation';

export interface LinuxUpdateScriptTimings {
  exitKillAfterSeconds: number;
  exitAbortAfterSeconds: number;
  verifyTimeoutSeconds: number;
  verifyRetryAtSeconds: number;
  verifyStableSeconds: number;
  lockHeartbeatSeconds: number;
}

export const DEFAULT_LINUX_UPDATE_SCRIPT_TIMINGS: LinuxUpdateScriptTimings = {
  exitKillAfterSeconds: 120,
  exitAbortAfterSeconds: 135,
  verifyTimeoutSeconds: 30,
  verifyRetryAtSeconds: 15,
  verifyStableSeconds: 5,
  lockHeartbeatSeconds: 5,
};

const LINUX_RELAUNCH_DISPLAY_SWITCHES = new Set([
  'ozone-platform',
  'ozone-platform-hint',
  'enable-features',
  'disable-features',
  'enable-wayland-ime',
  'wayland-text-input-version',
  'disable-gpu',
  'disable-gpu-compositing',
  'use-gl',
  'use-angle',
  'gtk-version',
  'force-device-scale-factor',
]);

export function linuxRelaunchDisplayArgs(argv: readonly string[]): string[] {
  const kept: string[] = [];
  for (const arg of argv.slice(1)) {
    if (arg === '--') break;
    const match = /^--([a-z0-9-]+)(?:=([\w.,:/+=-]{0,1024}))?$/.exec(arg);
    if (match && LINUX_RELAUNCH_DISPLAY_SWITCHES.has(match[1])) kept.push(arg);
  }
  return kept;
}

export interface LinuxUpdateScriptParams {
  pid: number;
  debPath: string;
  sha256: string;
  sizeBytes: number;
  exePath: string;
  lockFilePath: string;
  logPath: string;
  userInstallation?: LinuxUserInstallation & { version: string };
  relaunchArgs?: string[];
  timings?: Partial<LinuxUpdateScriptTimings>;
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function escapeEre(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeLinuxDebSha256(value: string): string | null {
  const hex = value.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

export function buildLinuxUpdateScript(params: LinuxUpdateScriptParams): string {
  const { pid, debPath, exePath, lockFilePath, logPath } = params;
  const sha256 = normalizeLinuxDebSha256(params.sha256);
  if (!sha256) {
    throw new Error('Linux update script requires a 64-char sha256 of the staged .deb');
  }
  const sizeBytes = Math.max(1, Math.floor(params.sizeBytes));
  if (!Number.isFinite(sizeBytes)) {
    throw new Error('Linux update script requires a finite deb size');
  }
  const t = { ...DEFAULT_LINUX_UPDATE_SCRIPT_TIMINGS, ...params.timings };
  const qLog = shellSingleQuote(logPath);
  const qDeb = shellSingleQuote(debPath);
  const qExe = shellSingleQuote(exePath);
  const qLock = shellSingleQuote(lockFilePath);
  const qSha = shellSingleQuote(sha256);
  const userInstallation = params.userInstallation;
  const launchPath = userInstallation ? `${userInstallation.prefix}/current/Cindy` : exePath;
  const launch = [launchPath, ...(params.relaunchArgs ?? [])].map(shellSingleQuote).join(' ');
  const qAppLog = shellSingleQuote(path.posix.join(path.posix.dirname(logPath), 'cindy-relaunch.log'));

  return [
    '#!/bin/bash',
    'set -u',
    `echo updating $$ > ${qLock}`,
    'LOCK_PARENT=$$',
    'LOCK_PGID=$$',
    `INSTALL_PID_FILE=${qLock}.install`,
    'scan_group_others() {',
    `    GROUPFILE=$(mktemp "\${TMPDIR:-/tmp}/cindy-group.XXXXXX") 2>/dev/null || { OTHERS=1; return 0; }`,
    `    if ! pgrep -g "$LOCK_PGID" > "$GROUPFILE" 2>/dev/null; then`,
    '        rm -f "$GROUPFILE"',
    '        OTHERS=1',
    '        return 0',
    '    fi',
    '    OTHERS=0',
    '    while read -r GPID; do',
    '        [ -z "$GPID" ] && continue',
    '        [ "$GPID" = "$BASHPID" ] && continue',
    '        [ "$GPID" = "$LOCK_PARENT" ] && continue',
    '        [ -n "${LOCK_HEARTBEAT_PID:-}" ] && [ "$GPID" = "$LOCK_HEARTBEAT_PID" ] && continue',
    '        OTHERS=1',
    '        break',
    `    done < "$GROUPFILE"`,
    '    rm -f "$GROUPFILE"',
    '}',
    'start_app() {',
    `    if [ ! -e ${qAppLog} ] || [ -f ${qAppLog} ]; then`,
    `        { : > ${qAppLog}; } 2>/dev/null`,
    '    fi',
    `    if [ -f ${qAppLog} ] && [ -w ${qAppLog} ]; then`,
    `        setsid nohup ${launch} >> ${qAppLog} 2>&1 &`,
    '    else',
    `        setsid nohup ${launch} >/dev/null 2>&1 &`,
    '    fi',
    '    LAUNCHED_PID=$!',
    '}',
    'relaunch_app() {',
    `    kill "$LOCK_HEARTBEAT_PID" 2>/dev/null`,
    `    wait "$LOCK_HEARTBEAT_PID" 2>/dev/null`,
    '    rm -f "$INSTALL_PID_FILE"',
    `    rm -f ${qLock}`,
    '    start_app',
    '}',
    '(',
    '    while true; do',
    '        if kill -0 "$LOCK_PARENT" 2>/dev/null; then',
    `            echo updating "$LOCK_PARENT" > ${qLock}`,
    `            sleep ${t.lockHeartbeatSeconds}`,
    '            continue',
    '        fi',
    '        # 父 bash 死了。安装链是否还在,看本进程组里除自己和父之外',
    '        # 还有没有活成员。',
    '        scan_group_others',
    '        if [ "$OTHERS" -eq 1 ]; then',
    '            # 用 $BASHPID 写锁:子 shell 里 $$ 仍是父 shell 的 PID,',
    '            # 写它等于宣告一个已死的持有者。',
    `            echo updating "$BASHPID" > ${qLock}`,
    `            sleep ${t.lockHeartbeatSeconds}`,
    '            continue',
    '        fi',
    '        # 父死且组内没有别的成员:确实没有人在替换文件,清锁退出。',
    '        rm -f "$INSTALL_PID_FILE"',
    `        rm -f ${qLock}`,
    '        exit 0',
    '    done',
    ') &',
    'LOCK_HEARTBEAT_PID=$!',
    'cleanup() {',
    '    # 收到可捕获信号时,先扫进程组:pkexec 已死但其提权 Bash /',
    '    # apt-get / dpkg 后代仍在覆盖安装时,锁和心跳都留下,由心跳接管。',
    '    # 心跳自己已被排除在扫描外,不会让 cleanup 误判成「还有别人」。',
    '    scan_group_others',
    '    if [ "$OTHERS" -eq 1 ]; then',
    '        return',
    '    fi',
    '    kill "$LOCK_HEARTBEAT_PID" 2>/dev/null',
    '    wait "$LOCK_HEARTBEAT_PID" 2>/dev/null',
    '    rm -f "$INSTALL_PID_FILE"',
    `    rm -f ${qLock}`,
    '}',
    'trap cleanup EXIT',
    '',
    `echo "[$(date)] Update script started, waiting for PID ${pid}" >> ${qLog}`,
    `printf '[%s] deb=%s exe=%s\\n' "$(date)" ${qDeb} ${qExe} >> ${qLog}`,
    '',
    'WAITED=0',
    `while kill -0 ${pid} 2>/dev/null; do`,
    '    sleep 1',
    '    WAITED=$((WAITED+1))',
    `    if [ "$WAITED" -eq ${t.exitKillAfterSeconds} ]; then`,
    `        echo "[$(date)] PID ${pid} still alive after ${t.exitKillAfterSeconds}s — exit appears hung, sending SIGKILL" >> ${qLog}`,
    `        kill -9 ${pid} 2>/dev/null`,
    '    fi',
    `    if [ "$WAITED" -ge ${t.exitAbortAfterSeconds} ]; then`,
    `        echo "[$(date)] FATAL: PID ${pid} survived SIGKILL — aborting update" >> ${qLog}`,
    '        exit 1',
    '    fi',
    'done',
    `echo "[$(date)] Process ${pid} exited, waiting for filesystem to settle" >> ${qLog}`,
    'sleep 2',
    '',
    ...(userInstallation ? [
      `INSTALLER=${shellSingleQuote(userInstallerSource)}`,
      `bash -c "$INSTALLER" cindy-user-install --apply ${qDeb} ${qSha} ${sizeBytes} ${shellSingleQuote(userInstallation.prefix)} ${shellSingleQuote(userInstallation.version)} ${shellSingleQuote(userInstallation.region)} ${shellSingleQuote(userInstallation.current)} >> ${qLog} 2>&1 &`,
    ] : [
    'PKEXEC=/usr/bin/pkexec',
    'if [ ! -x "$PKEXEC" ]; then',
    '    PKEXEC=$(command -v pkexec 2>/dev/null || true)',
    'fi',
    'if [ -z "$PKEXEC" ] || [ ! -x "$PKEXEC" ]; then',
    `    echo "[$(date)] FATAL: pkexec not found — cannot install .deb" >> ${qLog}`,
    '    relaunch_app',
    '    exit 1',
    'fi',
    '',
    `if [ ! -f ${qDeb} ]; then`,
    `    echo "[$(date)] FATAL: staged .deb missing before install" >> ${qLog}`,
    '    relaunch_app',
    '    exit 1',
    'fi',
    'ELEVATED=\'set -eu',
    'TMP=$(mktemp -d "${TMPDIR:-/tmp}/cindy-deb.XXXXXX")',
    'chmod 700 "$TMP"',
    'cleanup_e() { rm -rf "$TMP"; }',
    'trap cleanup_e EXIT',
    'if [ -L "$2" ] || [ ! -f "$2" ]; then',
    '    echo "staged package is not a regular file" >&2',
    '    exit 1',
    'fi',
    'CAP=$(( ($3 / 1048576) + 2 ))',
    'dd if="$2" of="$TMP/update.deb" iflag=nofollow,nonblock bs=1048576 count="$CAP" 2>/dev/null',
    'WRITTEN=$(stat -c %s "$TMP/update.deb")',
    'if [ "$WRITTEN" != "$3" ]; then',
    '    echo "size mismatch: expected $3 got $WRITTEN" >&2',
    '    exit 1',
    'fi',
    `ACTUAL=$(sha256sum "$TMP/update.deb" | awk "{print \\$1}")`,
    'if [ "$ACTUAL" != "$1" ]; then',
    '    echo "sha256 mismatch: expected $1 got $ACTUAL" >&2',
    '    exit 1',
    'fi',
    'if [ -x /usr/bin/apt-get ]; then',
    '    apt-get install --yes --allow-downgrades "$TMP/update.deb"',
    'elif [ -x /usr/bin/dpkg ]; then',
    '    dpkg --install "$TMP/update.deb"',
    'else',
    '    exit 127',
    'fi\'',
    '',
    `echo "[$(date)] invoking elevated installer via pkexec" >> ${qLog}`,
    `"$PKEXEC" /bin/bash -c "$ELEVATED" bash ${qSha} ${qDeb} ${sizeBytes} >> ${qLog} 2>&1 &`,
    ]),
    'INSTALL_PID=$!',
    `echo "$INSTALL_PID" > "$INSTALL_PID_FILE"`,
    'wait "$INSTALL_PID"',
    'INSTALL_EXIT=$?',
    'rm -f "$INSTALL_PID_FILE"',
    `echo "[$(date)] install exit code: $INSTALL_EXIT" >> ${qLog}`,
    '',
    'if [ "$INSTALL_EXIT" -ne 0 ]; then',
    `    echo "[$(date)] INSTALL FAILED — relaunching previous binary" >> ${qLog}`,
    '    relaunch_app',
    '    exit 1',
    'fi',
    '',
    ...(userInstallation?.region === 'cn' ? [
      `USER_DESKTOP="\${XDG_DATA_HOME:-$HOME/.local/share}/applications/${linuxUserDesktopName(userInstallation.prefix)}"`,
      `REGISTER_HELPER=${shellSingleQuote(`${userInstallation.prefix}/current/resources/linux/register-desktop.sh`)}`,
      'if [ -f "$USER_DESKTOP" ] && [ ! -L "$USER_DESKTOP" ] && [ -O "$USER_DESKTOP" ] && [ -f "$REGISTER_HELPER" ] && [ ! -L "$REGISTER_HELPER" ] && [ -O "$REGISTER_HELPER" ] && ! grep -q "x-scheme-handler/cindycn" "$USER_DESKTOP" 2>/dev/null; then',
      `    bash "$REGISTER_HELPER" ${shellSingleQuote(userInstallation.prefix)} >> ${qLog} 2>&1 || echo "[$(date)] WARNING: could not refresh user desktop registration" >> ${qLog}`,
      'fi',
      '',
    ] : []),
    `printf '[%s] Starting app: %s\\n' "$(date)" ${shellSingleQuote(launchPath)} >> ${qLog}`,
    'relaunch_app',
    'OPEN_EXIT=$?',
    `echo "[$(date)] relaunch spawn exit code: $OPEN_EXIT" >> ${qLog}`,
    '',
    'VERIFIED=0',
    'RETRIED=0',
    'ALIVE_FOR=0',
    `for i in $(seq 1 ${t.verifyTimeoutSeconds}); do`,
    '    sleep 1',
    `    if kill -0 "$LAUNCHED_PID" 2>/dev/null; then`,
    '        ALIVE_FOR=$((ALIVE_FOR+1))',
    `        if [ "$ALIVE_FOR" -ge ${t.verifyStableSeconds} ]; then`,
    '            VERIFIED=1',
    '            break',
    '        fi',
    '    elif [ "$ALIVE_FOR" -ge 0 ]; then',
    '        wait "$LAUNCHED_PID" 2>/dev/null',
    '        LAUNCH_EXIT=$?',
    `        echo "[$(date)] launched pid $LAUNCHED_PID exited with code $LAUNCH_EXIT (seen alive \${ALIVE_FOR}s)" >> ${qLog}`,
    `        if [ -f ${qAppLog} ]; then`,
    `            tail -c 4096 ${qAppLog} 2>/dev/null | awk '{ print "    app: " $0 }' >> ${qLog}`,
    '        fi',
    '        ALIVE_FOR=-1',
    '        if [ "$RETRIED" -eq 1 ]; then',
    '            break',
    '        fi',
    '    fi',
    `    if [ "$ALIVE_FOR" -lt 0 ] && [ "$RETRIED" -eq 0 ] && [ "$i" -ge ${t.verifyRetryAtSeconds} ]; then`,
    `        echo "[$(date)] still not up after \${i}s — retrying relaunch" >> ${qLog}`,
    '        start_app',
    '        RETRIED=1',
    '        ALIVE_FOR=0',
    '    fi',
    'done',
    'if [ "$VERIFIED" -eq 1 ]; then',
    `    echo "[$(date)] PROCESS VERIFIED: launched pid $LAUNCHED_PID stayed up for ${t.verifyStableSeconds}s" >> ${qLog}`,
    'else',
    `    echo "[$(date)] WARNING: relaunch not verified — no launched process stayed up for ${t.verifyStableSeconds}s within ${t.verifyTimeoutSeconds}s" >> ${qLog}`,
    'fi',
    '',
    `echo "[$(date)] Update script finished" >> ${qLog}`,
  ].join('\n') + '\n';
}

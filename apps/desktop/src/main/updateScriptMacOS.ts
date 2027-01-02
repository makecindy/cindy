import path from 'node:path';

import { MACOS_UPDATE_RELAUNCH_ARG } from './updateRelaunchSafety';

export interface MacUpdateScriptTimings {
  exitKillAfterSeconds: number;
  exitAbortAfterSeconds: number;
  verifyTimeoutSeconds: number;
  verifyRetryAtSeconds: number;
}

export const DEFAULT_MAC_UPDATE_SCRIPT_TIMINGS: MacUpdateScriptTimings = {
  exitKillAfterSeconds: 120,
  exitAbortAfterSeconds: 135,
  verifyTimeoutSeconds: 30,
  verifyRetryAtSeconds: 15,
};

export interface MacUpdateScriptParams {
  pid: number;
  appPath: string;
  appName: string;
  extractDir: string;
  preparedApp?: string;
  zipPath: string;
  lockFilePath: string;
  scriptPath: string;
  logPath: string;
  timings?: Partial<MacUpdateScriptTimings>;
}

export function escapeEre(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildMacOSUpdateScript(params: MacUpdateScriptParams): string {
  const {
    pid, appPath, appName, extractDir, preparedApp, zipPath, lockFilePath, scriptPath, logPath,
  } = params;
  const t = { ...DEFAULT_MAC_UPDATE_SCRIPT_TIMINGS, ...params.timings };
  const appBinEre = escapeEre(`${appPath}/Contents/MacOS/`);
  const appBundleEre = escapeEre(`${appPath}/`);
  const swapPrefix = path.posix.join(path.posix.dirname(appPath), `.${path.posix.basename(appPath)}.cindy-update-`);
  const incomingPath = `${swapPrefix}$$-incoming`;
  const previousPath = `${swapPrefix}$$-previous`;
  const newAppDir = preparedApp ? path.posix.dirname(preparedApp) : extractDir;

  return [
    '#!/bin/bash',
    `echo "[$(date)] Update script started, waiting for PID ${pid}" >> "${logPath}"`,
    `echo "[$(date)] target app=\\"${appPath}\\" appName=\\"${appName}\\"" >> "${logPath}"`,
    '',
    'keep_old_app() {',
    `    rm -rf "${incomingPath}" "${extractDir}" 2>>"${logPath}"`,
    `    rm -f "${lockFilePath}"`,
    `    if [ -d "${appPath}" ]; then`,
    `        echo "[$(date)] UPDATE NOT APPLIED — reopening the installed version" >> "${logPath}"`,
    `        open "${appPath}" --args "${MACOS_UPDATE_RELAUNCH_ARG}" >> "${logPath}" 2>&1`,
    '    fi',
    '    exit 1',
    '}',
    '',
    'WAITED=0',
    `while kill -0 ${pid} 2>/dev/null; do`,
    '    sleep 1',
    '    WAITED=$((WAITED+1))',
    `    if [ "$WAITED" -eq ${t.exitKillAfterSeconds} ]; then`,
    `        echo "[$(date)] PID ${pid} still alive after ${t.exitKillAfterSeconds}s — exit appears hung, sending SIGKILL" >> "${logPath}"`,
    `        kill -9 ${pid} 2>/dev/null`,
    '    fi',
    `    if [ "$WAITED" -ge ${t.exitAbortAfterSeconds} ]; then`,
    `        echo "[$(date)] FATAL: PID ${pid} survived SIGKILL — aborting update" >> "${logPath}"`,
    '        exit 1',
    '    fi',
    'done',
    `echo "[$(date)] Process ${pid} exited, waiting for filesystem to settle" >> "${logPath}"`,
    'sleep 2',
    '',
    `echo updating > "${lockFilePath}"`,
    '',
    ...(preparedApp ? [`echo "[$(date)] Using the prepared app ${preparedApp}" >> "${logPath}"`] : [
      `mkdir -p "${extractDir}"`,
      `echo "[$(date)] Extracting: ditto -x -k \\"${zipPath}\\" \\"${extractDir}\\"" >> "${logPath}"`,
      `/usr/bin/ditto -x -k "${zipPath}" "${extractDir}" >> "${logPath}" 2>&1`,
      'DITTO_EXIT=$?',
      `echo "[$(date)] ditto exit code: $DITTO_EXIT" >> "${logPath}"`,
      'if [ $DITTO_EXIT -ne 0 ]; then',
      `    echo "[$(date)] DITTO FAILED — aborting, app left intact" >> "${logPath}"`,
      '    keep_old_app',
      'fi',
    ]),
    '',
    'NEW_APP=""',
    ...(preparedApp ? [`[ -d "${preparedApp}" ] && [ ! -L "${preparedApp}" ] && NEW_APP="${preparedApp}"`] : [
      `for candidate in "${extractDir}"/*.app; do`,
      '    if [ -d "$candidate" ]; then',
      '        NEW_APP="$candidate"',
      '        break',
      '    fi',
      'done',
    ]),
    'if [ -z "$NEW_APP" ]; then',
    `    echo "[$(date)] FATAL: no .app found in ${newAppDir} — zip layout unexpected" >> "${logPath}"`,
    '    keep_old_app',
    'fi',
    `echo "[$(date)] new app found: $NEW_APP" >> "${logPath}"`,
    '',
    `TEAM_ID=$(codesign -dv "${appPath}" 2>&1 | sed -n 's/^TeamIdentifier=//p')`,
    'if [[ "$TEAM_ID" =~ ^[A-Z0-9]{10}$ ]]; then',
    '    SIGNED_BY="=anchor apple generic and certificate leaf[subject.OU] = \\"$TEAM_ID\\""',
    `    if ! codesign --verify --deep --strict -R "$SIGNED_BY" "$NEW_APP" >> "${logPath}" 2>&1; then`,
    `        echo "[$(date)] SIGNATURE REJECTED — update is not signed by the installed app's developer, app left intact" >> "${logPath}"`,
    `        rm -f "${zipPath}"`,
    ...(preparedApp ? [`        rm -rf "${newAppDir}"`] : []),
    '        keep_old_app',
    '    fi',
    `    echo "[$(date)] signature verified for team $TEAM_ID" >> "${logPath}"`,
    'else',
    `    echo "[$(date)] installed app has no developer team — signature check skipped" >> "${logPath}"`,
    'fi',
    '',
    `[ -d "${appPath}" ] && rm -rf "${swapPrefix}"* 2>>"${logPath}"`,
    `echo "[$(date)] Staging new app next to the installed one" >> "${logPath}"`,
    `if [ -e "${incomingPath}" ] || [ -e "${previousPath}" ] || ! mv "$NEW_APP" "${incomingPath}" 2>>"${logPath}"; then`,
    `    echo "[$(date)] STAGING FAILED — installed app left intact" >> "${logPath}"`,
    '    keep_old_app',
    'fi',
    `/usr/bin/xattr -cr "${incomingPath}" 2>>"${logPath}"`,
    `echo "[$(date)] xattr cleared" >> "${logPath}"`,
    '',
    `STRAY_PIDS=$(pgrep -f "${appBundleEre}")`,
    'if [ -n "$STRAY_PIDS" ]; then',
    `    echo "[$(date)] instance(s) launched during update ($STRAY_PIDS) — terminating before swap" >> "${logPath}"`,
    '    kill $STRAY_PIDS 2>/dev/null',
    '    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do',
    `        pgrep -f "${appBundleEre}" >/dev/null || break`,
    '        sleep 1',
    '    done',
    'fi',
    `STRAY_PIDS=$(pgrep -f "${appBundleEre}")`,
    'if [ -n "$STRAY_PIDS" ]; then',
    `    echo "[$(date)] SIGKILL stragglers just before swap: $STRAY_PIDS" >> "${logPath}"`,
    '    kill -9 $STRAY_PIDS 2>/dev/null',
    'fi',
    '',
    `echo "[$(date)] Setting old app aside: ${appPath}" >> "${logPath}"`,
    `if [ -e "${appPath}" ] && ! mv "${appPath}" "${previousPath}" 2>>"${logPath}"; then`,
    `    echo "[$(date)] SWAP FAILED — could not set the installed app aside" >> "${logPath}"`,
    '    keep_old_app',
    'fi',
    `echo "[$(date)] Moving new app into place" >> "${logPath}"`,
    `mv "${incomingPath}" "${appPath}" 2>>"${logPath}"`,
    'MV_EXIT=$?',
    `echo "[$(date)] mv exit code: $MV_EXIT" >> "${logPath}"`,
    `if [ $MV_EXIT -ne 0 ] || [ ! -d "${appPath}" ]; then`,
    `    echo "[$(date)] SWAP FAILED — restoring the previous app" >> "${logPath}"`,
    `    if [ -d "${previousPath}" ]; then`,
    `        rm -rf "${appPath}" 2>>"${logPath}"`,
    `        mv "${previousPath}" "${appPath}" 2>>"${logPath}"`,
    '    fi',
    `    [ -d "${appPath}" ] || echo "[$(date)] FATAL: APP MISSING at \\"${appPath}\\"; previous copy kept at \\"${previousPath}\\"" >> "${logPath}"`,
    '    keep_old_app',
    'fi',
    `rm -rf "${previousPath}" 2>>"${logPath}"`,
    '',
    `rm -f "${lockFilePath}"`,
    '',
    `echo "[$(date)] Starting app: open \\"${appPath}\\" --args \\"${MACOS_UPDATE_RELAUNCH_ARG}\\"" >> "${logPath}"`,
    `open "${appPath}" --args "${MACOS_UPDATE_RELAUNCH_ARG}" >> "${logPath}" 2>&1`,
    'OPEN_EXIT=$?',
    `echo "[$(date)] open exit code: $OPEN_EXIT" >> "${logPath}"`,
    '',
    'VERIFIED=0',
    `for i in $(seq 1 ${t.verifyTimeoutSeconds}); do`,
    `    if pgrep -f "${appBinEre}" >/dev/null 2>&1; then`,
    '        VERIFIED=1',
    '        break',
    '    fi',
    `    if [ "$i" -eq ${t.verifyRetryAtSeconds} ] && [ "$OPEN_EXIT" -ne 0 ]; then`,
    `        echo "[$(date)] initial open failed (exit $OPEN_EXIT), still not up after ${t.verifyRetryAtSeconds}s — retrying open" >> "${logPath}"`,
    `        open "${appPath}" --args "${MACOS_UPDATE_RELAUNCH_ARG}" >> "${logPath}" 2>&1`,
    '        OPEN_EXIT=$?',
    '    fi',
    '    sleep 1',
    'done',
    'if [ "$VERIFIED" -eq 1 ]; then',
    `    echo "[$(date)] PROCESS VERIFIED: ${appName} main process is running; window activation is a separate presentation state" >> "${logPath}"`,
    'else',
    `    echo "[$(date)] PROCESS START FAILED: ${appName} NOT running ${t.verifyTimeoutSeconds}s after open — likely Gatekeeper-blocked or new bundle is corrupt" >> "${logPath}"`,
    'fi',
    '',
    `rm -rf "${newAppDir}"`,
    `rm -f "${zipPath}"`,
    `echo "[$(date)] Cleanup done" >> "${logPath}"`,
    `rm -f "${scriptPath}"`,
  ].join('\n');
}

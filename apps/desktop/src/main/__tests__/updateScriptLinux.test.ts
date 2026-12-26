import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildLinuxUpdateScript,
  shellSingleQuote,
  DEFAULT_LINUX_UPDATE_SCRIPT_TIMINGS,
  linuxRelaunchDisplayArgs,
  type LinuxUpdateScriptParams,
} from '../updateScriptLinux';

const STAGED_SHA = 'a'.repeat(64);

const STAGED_SIZE = 166_000_000;

function makeParams(overrides: Partial<LinuxUpdateScriptParams> = {}): LinuxUpdateScriptParams {
  return {
    pid: 12345,
    debPath: '/tmp/cindy-0.0.2-amd64.deb',
    sha256: STAGED_SHA,
    sizeBytes: STAGED_SIZE,
    exePath: '/usr/lib/cindy/Cindy',
    lockFilePath: '/tmp/cindy-update.lock',
    logPath: '/tmp/cindy-update.log',
    ...overrides,
  };
}

describe('shellSingleQuote', () => {
  it('wraps paths in single quotes and escapes embedded quotes', () => {
    expect(shellSingleQuote(`/tmp/cindy's.deb`)).toBe(`'/tmp/cindy'\\''s.deb'`);
    expect(shellSingleQuote('/usr/lib/cindy/Cindy')).toBe(`'/usr/lib/cindy/Cindy'`);
  });
});

describe('linuxRelaunchDisplayArgs', () => {
  it('keeps the launcher display switches and drops URLs, task and debug arguments', () => {
    expect(linuxRelaunchDisplayArgs([
      '/opt/Cindy/Cindy',
      '--ozone-platform=wayland',
      '--enable-features=WaylandWindowDecorations,UseOzonePlatform',
      '--enable-wayland-ime',
      '--password-store=kwallet6',
      '--remote-debugging-port=9222',
      'cindy://open?task=1',
      '--ozone-platform=$(touch /tmp/x)',
      '--',
      '--ozone-platform=x11',
    ])).toEqual([
      '--ozone-platform=wayland',
      '--enable-features=WaylandWindowDecorations,UseOzonePlatform',
      '--enable-wayland-ime',
    ]);
  });
});

describe('buildLinuxUpdateScript structure', () => {
  const script = buildLinuxUpdateScript(makeParams());

  it('uses the embedded transaction and stable launcher for a managed user install', () => {
    const portable = buildLinuxUpdateScript(makeParams({
      userInstallation: { prefix: '/home/user/Cindy', current: 'releases/1.0.0-aaa', region: 'global', version: '1.0.1' },
      relaunchArgs: ['--password-store=gnome-libsecret'],
    }));
    expect(portable).not.toContain('PKEXEC=');
    expect(portable).not.toContain('apt-get install');
    expect(portable).toContain('cindy-user-install --apply');
    expect(portable).toContain("nohup '/home/user/Cindy/current/Cindy' '--password-store=gnome-libsecret'");
    expect(portable).toContain('flock -n 9');
    expect(portable).toContain('INSTALL_EXIT=$?');
    expect(portable).not.toContain('x-scheme-handler/cindycn');
    if (process.platform !== 'win32') execFileSync('bash', ['-n'], { input: portable });
  });

  it('refreshes an existing opt-in CN user desktop entry after install completes and before relaunch', () => {
    const cnPortable = buildLinuxUpdateScript(makeParams({
      userInstallation: { prefix: '/home/user/cindy-cn', current: 'releases/1.0.0-aaa', region: 'cn', version: '1.0.1' },
    }));
    const waitIdx = cnPortable.indexOf('wait "$INSTALL_PID"');
    const refreshIdx = cnPortable.indexOf('x-scheme-handler/cindycn');
    const relaunchIdx = cnPortable.lastIndexOf('relaunch_app');
    expect(waitIdx).toBeGreaterThan(-1);
    expect(refreshIdx).toBeGreaterThan(waitIdx);
    expect(relaunchIdx).toBeGreaterThan(refreshIdx);
    expect(cnPortable).toContain('[ -f "$USER_DESKTOP" ] && [ ! -L "$USER_DESKTOP" ] && [ -O "$USER_DESKTOP" ]');
    expect(cnPortable).toContain(`bash "$REGISTER_HELPER" '/home/user/cindy-cn'`);
    expect(cnPortable).toContain('WARNING: could not refresh user desktop registration');
    if (process.platform !== 'win32') execFileSync('bash', ['-n'], { input: cnPortable });
  });

  it('installs the staged .deb through one pkexec bash shell', () => {
    expect(script).toContain('PKEXEC=/usr/bin/pkexec');
    expect(script).toContain('ELEVATED=\'set -eu');
    expect(script).toContain('"$PKEXEC" /bin/bash -c "$ELEVATED"');
    expect(script).toContain('apt-get install --yes --allow-downgrades');
    expect(script).toContain('dpkg --install');
    expect(script).toContain(`'/tmp/cindy-0.0.2-amd64.deb'`);
  });

  it('passes the manifest sha256 and deb path as argv to the elevated shell', () => {
    expect(script).toContain(
      `"$PKEXEC" /bin/bash -c "$ELEVATED" bash '${STAGED_SHA}' '/tmp/cindy-0.0.2-amd64.deb'`,
    );
  });

  it('never hands the user-replaceable log path to the elevated root shell', () => {
    const elevated = script.slice(script.indexOf('ELEVATED='), script.indexOf("fi'", script.indexOf('ELEVATED=')) + 3);
    expect(elevated).not.toContain('cindy-update.log');
    expect(script).toContain(
      `"$PKEXEC" /bin/bash -c "$ELEVATED" bash '${STAGED_SHA}' '/tmp/cindy-0.0.2-amd64.deb' ${STAGED_SIZE} >> '/tmp/cindy-update.log' 2>&1`,
    );
  });

  it('copies the .deb to a root-owned 0700 temp dir and hashes before installing', () => {
    const elevated = script.slice(script.indexOf('ELEVATED='), script.indexOf('"$PKEXEC" /bin/bash'));
    const copyIdx = elevated.indexOf('dd if="$2" of="$TMP/update.deb"');
    const hashIdx = elevated.indexOf('if [ "$ACTUAL" != "$1" ]');
    const aptIdx = elevated.indexOf('apt-get install');
    expect(copyIdx).toBeGreaterThan(-1);
    expect(hashIdx).toBeGreaterThan(copyIdx);
    expect(aptIdx).toBeGreaterThan(hashIdx);
    expect(elevated).toContain('TMP=$(mktemp -d "${TMPDIR:-/tmp}/cindy-deb.XXXXXX")');
    expect(elevated).toContain('chmod 700 "$TMP"');
  });

  it('opens the staged source atomically with nofollow and a size-bounded copy', () => {
    const elevated = script.slice(script.indexOf('ELEVATED='), script.indexOf('"$PKEXEC" /bin/bash'));
    expect(elevated).toContain('if [ -L "$2" ] || [ ! -f "$2" ]; then');
    expect(elevated).toContain('dd if="$2" of="$TMP/update.deb" iflag=nofollow,nonblock');
    expect(elevated).toContain('if [ "$WRITTEN" != "$3" ]; then');
    expect(script).toContain(
      `"$PKEXEC" /bin/bash -c "$ELEVATED" bash '${STAGED_SHA}' '/tmp/cindy-0.0.2-amd64.deb' ${STAGED_SIZE} >> '/tmp/cindy-update.log' 2>&1`,
    );
  });

  it('does not run dpkg/apt outside the elevated pkexec shell', () => {
    const outside = script.slice(script.indexOf('ELEVATED='));
    const pkexecCalls = outside.match(/"\$PKEXEC"/g) ?? [];
    expect(pkexecCalls).toHaveLength(1);
    expect(outside).toContain('"$PKEXEC" /bin/bash -c "$ELEVATED"');
  });

  it('keeps the update lock alive and writes the updater pid into it', () => {
    const lockIdx = script.indexOf(`echo updating $$ > '/tmp/cindy-update.lock'`);
    const pkexecIdx = script.indexOf('"$PKEXEC" /bin/bash');
    expect(lockIdx).toBeGreaterThan(-1);
    expect(pkexecIdx).toBeGreaterThan(lockIdx);
    const heartbeatLines = script.split('\n').filter((l) => l.includes('echo updating'));
    expect(heartbeatLines.length).toBeGreaterThanOrEqual(2);
    expect(script).toContain('LOCK_HEARTBEAT_PID=$!');
    expect(script).toContain('trap cleanup EXIT');
    expect(script).toContain("rm -f '/tmp/cindy-update.lock'");
    expect(script).toContain('if kill -0 "$LOCK_PARENT" 2>/dev/null; then');
    expect(script).toContain('scan_group_others()');
    expect(script).toContain('GROUPFILE=');
    expect(script).toContain('echo updating "$BASHPID" >');
    expect(script).toContain('[ "$GPID" = "$LOCK_HEARTBEAT_PID" ] && continue');
    expect(script).toContain('GROUPFILE=$(mktemp "');
    expect(script).toContain('|| { OTHERS=1; return 0; }');
    expect(script).toContain('if ! pgrep -g "$LOCK_PGID" > "$GROUPFILE" 2>/dev/null; then');
    expect(script).not.toContain('cindy-update.lock.group');
    expect(script).toContain('relaunch_app()');
    expect(script).toContain('setsid nohup');
    const logIdx = script.indexOf("Update script started");
    expect(lockIdx).toBeGreaterThan(-1);
    expect(logIdx).toBeGreaterThan(lockIdx);
  });

  it('rejects a missing or malformed sha256 instead of installing unverified bytes', () => {
    expect(() => buildLinuxUpdateScript(makeParams({ sha256: 'abc' }))).toThrow(/sha256/);
  });

  it('escalates SIGKILL at exitKillAfterSeconds and aborts at exitAbortAfterSeconds', () => {
    const t = DEFAULT_LINUX_UPDATE_SCRIPT_TIMINGS;
    const killIdx = script.indexOf(`-eq ${t.exitKillAfterSeconds} `);
    const abortIdx = script.indexOf(`-ge ${t.exitAbortAfterSeconds} `);
    expect(killIdx).toBeGreaterThan(-1);
    expect(abortIdx).toBeGreaterThan(killIdx);
    const abortBlock = script.slice(abortIdx, script.indexOf('done', abortIdx));
    expect(abortBlock).toContain('exit 1');
    expect(script.slice(killIdx, abortIdx)).toContain('kill -9 12345');
  });

  it('relaunches the previous binary if install fails', () => {
    expect(script).toContain('INSTALL FAILED — relaunching previous binary');
    expect(script).toContain(`nohup '/usr/lib/cindy/Cindy' >/dev/null 2>&1 &`);
  });

  it('releases the lock before relaunch and verifies by spawned child pid', () => {
    const relaunchStart = script.indexOf('relaunch_app() {');
    const relaunch = script.slice(relaunchStart, script.indexOf('\n}', relaunchStart));
    const rmIdx = relaunch.indexOf(`rm -f '/tmp/cindy-update.lock'`);
    expect(rmIdx).toBeGreaterThan(-1);
    expect(relaunch.indexOf('start_app')).toBeGreaterThan(rmIdx);
    expect(script).toContain('LAUNCHED_PID=$!');
    expect(script).toContain('if kill -0 "$LAUNCHED_PID" 2>/dev/null; then');
  });

  it('waits for the heartbeat to exit before removing the lock', () => {
    const killIdx = script.indexOf(`kill "$LOCK_HEARTBEAT_PID" 2>/dev/null`);
    expect(killIdx).toBeGreaterThan(-1);
    const waitIdx = script.indexOf(`wait "$LOCK_HEARTBEAT_PID" 2>/dev/null`);
    expect(waitIdx).toBeGreaterThan(killIdx);
    const firstLockRm = script.indexOf(`rm -f '/tmp/cindy-update.lock'`);
    expect(firstLockRm).toBeGreaterThan(waitIdx);
    const waitCount = (script.match(/wait "\$LOCK_HEARTBEAT_PID" 2>\/dev\/null/g) ?? []).length;
    expect(waitCount).toBeGreaterThanOrEqual(2);
  });

  it.runIf(process.platform !== 'win32')('renders to valid bash (bash -n)', () => {
    const tmp = path.join(os.tmpdir(), `cindy-linux-script-syntax-${process.pid}.sh`);
    fs.writeFileSync(tmp, script, { mode: 0o755 });
    try {
      execFileSync('/bin/bash', ['-n', tmp]);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
});

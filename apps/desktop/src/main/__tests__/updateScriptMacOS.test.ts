import { describe, expect, it } from 'vitest';
import { execFileSync, execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildMacOSUpdateScript,
  escapeEre,
  DEFAULT_MAC_UPDATE_SCRIPT_TIMINGS,
  type MacUpdateScriptParams,
} from '../updateScriptMacOS';
import { MACOS_UPDATE_RELAUNCH_ARG } from '../updateRelaunchSafety';

const isDarwin = process.platform === 'darwin';

function makeParams(overrides: Partial<MacUpdateScriptParams> = {}): MacUpdateScriptParams {
  return {
    pid: 12345,
    appPath: '/Applications/xdt-maker.app',
    appName: 'xdt-maker',
    extractDir: '/tmp/xdt-maker-update-1',
    zipPath: '/tmp/xdt-maker-0.0.0-arm64.zip',
    lockFilePath: '/tmp/xdt-update.lock',
    scriptPath: '/tmp/xdt-maker-update-1.sh',
    logPath: '/tmp/cindy-update.log',
    ...overrides,
  };
}

describe('escapeEre', () => {
  it('escapes ERE metacharacters so bundle paths match literally', () => {
    expect(escapeEre('/Applications/xdt-maker.app/')).toBe('/Applications/xdt-maker\\.app/');
    expect(escapeEre('/tmp/fake (2).app/')).toBe('/tmp/fake \\(2\\)\\.app/');
    expect(escapeEre('a[b]c+d^e$f|g*h?i{j}k\\l')).toBe(
      'a\\[b\\]c\\+d\\^e\\$f\\|g\\*h\\?i\\{j\\}k\\\\l',
    );
  });

  it('leaves plain paths untouched', () => {
    expect(escapeEre('/Applications/plain/')).toBe('/Applications/plain/');
  });
});

describe('buildMacOSUpdateScript structure', () => {
  const script = buildMacOSUpdateScript(makeParams());

  it('uses ERE-escaped patterns for every pgrep call site', () => {
    const pgrepLines = script.split('\n').filter((l) => l.includes('pgrep -f'));
    expect(pgrepLines.length).toBeGreaterThanOrEqual(4);
    for (const line of pgrepLines) {
      expect(line).toContain('xdt-maker\\.app');
      expect(line).not.toMatch(/pgrep -f "[^"]*[^\\]\.app/);
    }
  });

  it('clear-out matches the whole bundle, verification only the main binary', () => {
    const clearOut = script.slice(0, script.indexOf('Setting old app aside'));
    const verify = script.slice(script.indexOf('VERIFIED=0'));
    expect(clearOut).toContain('pgrep -f "/Applications/xdt-maker\\.app/"');
    expect(clearOut).not.toContain('pgrep -f "/Applications/xdt-maker\\.app/Contents/MacOS/"');
    expect(verify).toContain('pgrep -f "/Applications/xdt-maker\\.app/Contents/MacOS/"');
  });

  it('escalates SIGKILL at exitKillAfterSeconds and aborts (exit 1) at exitAbortAfterSeconds', () => {
    const t = DEFAULT_MAC_UPDATE_SCRIPT_TIMINGS;
    const killIdx = script.indexOf(`-eq ${t.exitKillAfterSeconds} `);
    const abortIdx = script.indexOf(`-ge ${t.exitAbortAfterSeconds} `);
    expect(killIdx).toBeGreaterThan(-1);
    expect(abortIdx).toBeGreaterThan(killIdx);
    const abortBlock = script.slice(abortIdx, script.indexOf('done', abortIdx));
    expect(abortBlock).toContain('exit 1');
    expect(script.slice(killIdx, abortIdx)).toContain('kill -9 12345');
  });

  it('final SIGKILL sweep sits directly before the swap with no sleep between', () => {
    const sweepIdx = script.indexOf('SIGKILL stragglers just before swap');
    const setAsideIdx = script.indexOf('! mv "/Applications/xdt-maker.app" ');
    expect(sweepIdx).toBeGreaterThan(-1);
    expect(setAsideIdx).toBeGreaterThan(sweepIdx);
    expect(script.slice(sweepIdx, setAsideIdx)).not.toContain('sleep');
  });

  it('puts the complete new app beside the installed one before touching it', () => {
    const stagedIdx = script.indexOf('mv "$NEW_APP" "/Applications/.xdt-maker.app.cindy-update-$$-incoming"');
    expect(stagedIdx).toBeGreaterThan(-1);
    expect(script.indexOf('! mv "/Applications/xdt-maker.app" ')).toBeGreaterThan(stagedIdx);
    expect(script.slice(0, script.indexOf('SWAP FAILED — restoring the previous app')))
      .not.toContain('rm -rf "/Applications/xdt-maker.app"');
  });

  it('gates the open retry on the first open having failed', () => {
    expect(script).toContain('] && [ "$OPEN_EXIT" -ne 0 ]; then');
  });

  it('finds the top-level app bundle without GNU-only find options', () => {
    expect(script).toContain('for candidate in "/tmp/xdt-maker-update-1"/*.app; do');
    expect(script).toContain('if [ -d "$candidate" ]; then');
    expect(script).not.toContain('-maxdepth');
  });

  it('marks update-launched candidates so the app can recover presentation after unlock', () => {
    const openLines = script.split('\n').filter((line) => /^\s*open /.test(line));
    expect(openLines).toHaveLength(3);
    for (const line of openLines) {
      expect(line).toContain(`--args "${MACOS_UPDATE_RELAUNCH_ARG}"`);
    }
  });

  it.runIf(process.platform !== 'win32')('renders to valid bash (bash -n)', () => {
    const tmp = path.join(os.tmpdir(), `xdt-script-syntax-${process.pid}.sh`);
    fs.writeFileSync(tmp, script, { mode: 0o755 });
    try {
      execFileSync('/bin/bash', ['-n', tmp]);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
});

interface Sandbox {
  appPath: string;
  logPath: string;
  binDir: string;
  params: MacUpdateScriptParams;
  launchRequest: string;
  children: { child: ChildProcess; closed: Promise<void> }[];
}

function shellScript(body: string): string {
  return `#!/bin/bash\n${body}\n`;
}

const fakeApp = shellScript('exec -a "$0" /bin/sleep 30');

function makeSandbox(root: string, openBehavior: 'launch' | 'noop', includeNewApp: boolean): Sandbox {
  const appPath = path.join(root, 'Installed', 'fake (2).app');
  const helperDir = path.join(appPath, 'Contents', 'Frameworks', 'fake Helper (Renderer).app', 'Contents', 'MacOS');
  const mainDir = path.join(appPath, 'Contents', 'MacOS');
  fs.mkdirSync(helperDir, { recursive: true });
  fs.mkdirSync(mainDir, { recursive: true });
  fs.writeFileSync(path.join(mainDir, 'fakemain'), fakeApp, { mode: 0o755 });
  fs.writeFileSync(path.join(helperDir, 'fakehelper'), fakeApp, { mode: 0o755 });
  fs.writeFileSync(path.join(appPath, 'Contents', 'version.txt'), 'old');

  const stage = path.join(root, 'stage');
  if (includeNewApp) {
    const newApp = path.join(stage, 'fake (2).app');
    fs.mkdirSync(path.join(newApp, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(
      path.join(newApp, 'Contents', 'MacOS', 'fakemain'),
      fakeApp,
      { mode: 0o755 },
    );
    fs.writeFileSync(path.join(newApp, 'Contents', 'version.txt'), 'new');
  } else {
    fs.mkdirSync(path.join(stage, 'not-an-app'), { recursive: true });
    fs.writeFileSync(path.join(stage, 'not-an-app', 'README.txt'), 'no bundle');
  }
  const zipPath = path.join(root, 'update.zip');
  execFileSync('/usr/bin/ditto', ['-c', '-k', stage, zipPath]);

  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  const launchRequest = path.join(binDir, 'launch-request');
  fs.writeFileSync(launchRequest, '');
  const openBody = openBehavior === 'launch'
    ? 'echo "$1" >> "${0%/*}/launch-request"'
    : 'exit 0';
  fs.writeFileSync(path.join(binDir, 'open'), shellScript(openBody), { mode: 0o755 });

  const logPath = path.join(root, 'cindy-update.log');
  const params = makeParams({
    appPath,
    appName: 'fake (2)',
    extractDir: path.join(root, 'extract'),
    zipPath,
    lockFilePath: path.join(root, 'update.lock'),
    scriptPath: path.join(root, 'update.sh'),
    logPath,
    timings: {
      exitKillAfterSeconds: 2,
      exitAbortAfterSeconds: 6,
      verifyTimeoutSeconds: 3,
      verifyRetryAtSeconds: 2,
    },
  });
  return { appPath, logPath, binDir, params, launchRequest, children: [] };
}

function trackChild(sb: Sandbox, child: ChildProcess): ChildProcess {
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  sb.children.push({ child, closed });
  return child;
}

function startFakeProcess(sb: Sandbox, cmd: string, args: string[] = []): ChildProcess {
  return trackChild(sb, spawn(cmd, args, { stdio: 'ignore' }));
}

function requirePid(child: ChildProcess): number {
  if (child.pid === undefined) {
    child.once('error', () => {});
    throw new Error('fixture process failed to spawn');
  }
  return child.pid;
}

async function withSandbox(
  openBehavior: 'launch' | 'noop',
  run: (sb: Sandbox) => Promise<void>,
  includeNewApp = true,
): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-upd-test-'));
  try {
    const sb = makeSandbox(root, openBehavior, includeNewApp);
    try {
      await run(sb);
    } finally {
      for (const { child } of sb.children) {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      }
      await Promise.all(sb.children.map(({ closed }) => closed));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runScript(sb: Sandbox): Promise<void> {
  const script = buildMacOSUpdateScript(sb.params);
  fs.writeFileSync(sb.params.scriptPath, script, { mode: 0o755 });
  const watcher = fs.watch(sb.launchRequest);
  try {
    await new Promise<void>((resolve, reject) => {
      watcher.once('error', reject);
      watcher.once('change', () => {
        watcher.close();
        try {
          expect(fs.readFileSync(sb.launchRequest, 'utf8')).toBe(`${sb.appPath}\n`);
          startFakeProcess(sb, path.join(sb.appPath, 'Contents', 'MacOS', 'fakemain')).once('error', reject);
        } catch (err) {
          reject(err);
        }
      });
      trackChild(sb, execFile('/bin/bash', [sb.params.scriptPath], {
        env: { ...process.env, PATH: `${sb.binDir}:${process.env.PATH}` },
        timeout: 60_000,
      }, (err) => (err && err.killed ? reject(err) : resolve())));
    });
  } finally {
    watcher.close();
  }
}

describe.runIf(isDarwin)('generated script behavior (darwin)', () => {
  it('SIGKILLs a hung app PID, clears a surviving Frameworks helper, swaps and verifies', async () => {
    await withSandbox('launch', async (sb) => {
      const hung = startFakeProcess(sb, '/bin/sleep', ['30']);
      const helper = startFakeProcess(
        sb,
        path.join(sb.appPath, 'Contents', 'Frameworks', 'fake Helper (Renderer).app', 'Contents', 'MacOS', 'fakehelper'),
      );
      sb.params.pid = requirePid(hung);
      requirePid(helper);

      await runScript(sb);
      const log = fs.readFileSync(sb.logPath, 'utf8');

      expect(log).toContain('exit appears hung, sending SIGKILL');
      expect(hung.signalCode).toBe('SIGKILL');
      expect(log).toMatch(/terminating before swap|SIGKILL stragglers just before swap/);
      expect(helper.signalCode).not.toBeNull();
      expect(log.indexOf('terminating before swap')).toBeLessThan(log.indexOf('Setting old app aside'));
      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe('new');
      expect(log).toContain('PROCESS VERIFIED');
      expect(fs.existsSync(sb.params.lockFilePath)).toBe(false);
      expect(fs.existsSync(sb.params.zipPath)).toBe(false);
      expect(fs.readdirSync(path.dirname(sb.appPath))).toEqual([path.basename(sb.appPath)]);
    });
  }, 60_000);

  it('installs an app that was already put together, without unpacking anything', async () => {
    await withSandbox('launch', async (sb) => {
      sb.params.pid = requirePid(startFakeProcess(sb, '/bin/sleep', ['1']));
      const updateRoot = path.dirname(sb.params.zipPath);
      const preparedDir = path.join(updateRoot, 'cindy-parts');
      fs.renameSync(path.join(updateRoot, 'stage'), preparedDir);
      const [name] = fs.readdirSync(preparedDir);
      sb.params.preparedApp = path.join(preparedDir, name!);
      fs.mkdirSync(path.join(preparedDir, 'A.app'));
      fs.writeFileSync(sb.params.zipPath, 'not an archive');

      await runScript(sb);

      expect(fs.readFileSync(sb.logPath, 'utf8')).toContain('PROCESS VERIFIED');
      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe('new');
      for (const leftover of [preparedDir, sb.params.zipPath, sb.params.extractDir]) {
        expect(fs.existsSync(leftover)).toBe(false);
      }
    });
  }, 60_000);

  it('logs PROCESS START FAILED when the relaunched app never comes up', async () => {
    await withSandbox('noop', async (sb) => {
      sb.params.pid = requirePid(startFakeProcess(sb, '/bin/sleep', ['1']));

      await runScript(sb);
      const log = fs.readFileSync(sb.logPath, 'utf8');

      expect(log).toContain(`PROCESS START FAILED: fake (2) NOT running ${sb.params.timings!.verifyTimeoutSeconds}s after open`);
      expect(log).not.toContain('PROCESS VERIFIED');
      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe('new');
    });
  }, 60_000);

  it('keeps the old bundle and releases the lock when the archive has no app bundle', async () => {
    await withSandbox('noop', async (sb) => {
      sb.params.pid = requirePid(startFakeProcess(sb, '/bin/sleep', ['1']));

      await runScript(sb);
      const log = fs.readFileSync(sb.logPath, 'utf8');

      expect(log).toContain(`FATAL: no .app found in ${sb.params.extractDir}`);
      expect(log).not.toContain('Setting old app aside');
      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe('old');
      expect(fs.existsSync(sb.params.lockFilePath)).toBe(false);
    }, false);
  }, 60_000);

  it('keeps the old bundle when the prepared app is a link', async () => {
    await withSandbox('noop', async (sb) => {
      sb.params.pid = requirePid(startFakeProcess(sb, '/bin/sleep', ['1']));
      const updateRoot = path.dirname(sb.params.zipPath);
      const stage = path.join(updateRoot, 'stage');
      const preparedDir = path.join(updateRoot, 'cindy-parts');
      sb.params.preparedApp = path.join(preparedDir, 'Cindy.app');
      fs.mkdirSync(preparedDir);
      fs.symlinkSync(path.join(stage, fs.readdirSync(stage)[0]!), sb.params.preparedApp);

      await runScript(sb);

      expect(fs.readFileSync(sb.logPath, 'utf8')).toContain(`FATAL: no .app found in ${preparedDir}`);
      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe('old');
    });
  }, 60_000);

  it.each([
    ['installs an update signed by the same developer', 'TEAMAAAAAA', 'TEAMAAAAAA', 'new', 'signature verified for team TEAMAAAAAA'],
    ['rejects an update signed by another developer', 'TEAMAAAAAA', 'TEAMBBBBBB', 'old', 'SIGNATURE REJECTED'],
    ['rejects a prepared app signed by another developer', 'TEAMAAAAAA', 'TEAMBBBBBB', 'old', 'SIGNATURE REJECTED', true],
    ['rejects an unsigned update', 'TEAMAAAAAA', '', 'old', 'SIGNATURE REJECTED'],
    ['still updates an installed app without a developer team', 'not set', '', 'new', 'signature check skipped'],
  ] as [string, string, string, string, string, boolean?][])('%s', async (_name, installedTeam, updateTeam, version, message, prepared) => {
    await withSandbox('launch', async (sb) => {
      sb.params.pid = requirePid(startFakeProcess(sb, 'sleep', ['1']));
      const preparedDir = path.join(path.dirname(sb.params.zipPath), 'cindy-parts');
      if (prepared) {
        fs.renameSync(path.join(path.dirname(sb.params.zipPath), 'stage'), preparedDir);
        sb.params.preparedApp = path.join(preparedDir, fs.readdirSync(preparedDir)[0]!);
      }
      fs.writeFileSync(path.join(sb.binDir, 'codesign'), shellScript([
        `if [ "$1" = -dv ]; then echo 'TeamIdentifier=${installedTeam}' >&2; exit 0; fi`,
        `case "$*" in *'leaf[subject.OU] = "${updateTeam}"'*) exit 0 ;; esac`,
        'exit 3',
      ].join('\n')), { mode: 0o755 });

      await runScript(sb);
      const log = fs.readFileSync(sb.logPath, 'utf8');

      expect(log).toContain(message);
      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe(version);
      expect(fs.readFileSync(sb.launchRequest, 'utf8')).toBe(`${sb.appPath}\n`);
      expect(fs.existsSync(sb.params.lockFilePath)).toBe(false);
      expect(fs.existsSync(sb.params.zipPath)).toBe(false);
      expect(fs.existsSync(preparedDir)).toBe(false);
      if (version === 'old') expect(log).not.toContain('Staging new app');
    });
  }, 60_000);

  it('rejects a modified bundle and a different team with the system codesign', () => {
    const script = buildMacOSUpdateScript(makeParams());
    const requirement = script.split('\n').find((line) => line.includes('SIGNED_BY='))!.trim();
    const verify = (team: string, target: string) => spawnSync('bash', ['-c',
      `TEAM_ID=${team}; ${requirement}; codesign --verify --strict -R "$SIGNED_BY" "$1"`, 'verify', target]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-upd-sign-'));
    try {
      const binary = path.join(root, 'tool');
      fs.copyFileSync('/bin/ls', binary);
      execFileSync('codesign', ['--force', '--sign', '-', binary], { stdio: 'ignore' });
      const result = verify('TEAMAAAAAA', binary);
      expect(result.status).toBe(3);
      expect(result.stderr.toString()).toContain('failed to satisfy specified code requirement');
      fs.appendFileSync(binary, 'changed');
      expect(verify('TEAMAAAAAA', binary).status).toBe(1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['staging the new app', '*cindy-update-*-incoming', 'STAGING FAILED'],
    ['setting the old app aside', '*cindy-update-*-previous', 'could not set the installed app aside'],
    ['moving the new app into place', '*/Installed/fake\\ \\(2\\).app', 'SWAP FAILED — restoring the previous app'],
  ] as const)('keeps the old app installed and reopens it when %s fails', async (_step, failingTarget, message) => {
    await withSandbox('launch', async (sb) => {
      sb.params.pid = requirePid(startFakeProcess(sb, 'sleep', ['1']));
      const failOnce = path.join(sb.binDir, 'mv-failed');
      fs.writeFileSync(path.join(sb.binDir, 'mv'), shellScript([
        `case "$2" in ${failingTarget}) [ -e "${failOnce}" ] || { : > "${failOnce}"; exit 1; } ;; esac`,
        'exec /bin/mv "$@"',
      ].join('\n')), { mode: 0o755 });

      await runScript(sb);
      const log = fs.readFileSync(sb.logPath, 'utf8');

      expect(fs.existsSync(failOnce)).toBe(true);
      expect(log).toContain(message);
      expect(log).toContain('UPDATE NOT APPLIED — reopening the installed version');
      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe('old');
      expect(fs.readFileSync(sb.launchRequest, 'utf8')).toBe(`${sb.appPath}\n`);
      expect(fs.readdirSync(path.dirname(sb.appPath))).toEqual([path.basename(sb.appPath)]);
      expect(fs.existsSync(sb.params.lockFilePath)).toBe(false);
      expect(fs.existsSync(sb.params.zipPath)).toBe(true);
    });
  }, 60_000);

  it('leaves the old app untouched when its folder is not writable', async () => {
    await withSandbox('launch', async (sb) => {
      sb.params.pid = requirePid(startFakeProcess(sb, 'sleep', ['1']));
      const folder = path.dirname(sb.appPath);
      fs.chmodSync(folder, 0o555);
      try {
        await runScript(sb);
      } finally {
        fs.chmodSync(folder, 0o755);
      }

      expect(fs.readFileSync(sb.logPath, 'utf8')).toContain('STAGING FAILED');
      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe('old');
      expect(fs.existsSync(path.join(sb.appPath, 'Contents', 'MacOS', 'fakemain'))).toBe(true);
    });
  }, 60_000);

  it('clears leftovers from an interrupted update', async () => {
    await withSandbox('launch', async (sb) => {
      sb.params.pid = requirePid(startFakeProcess(sb, 'sleep', ['1']));
      const folder = path.dirname(sb.appPath);
      for (const kind of ['incoming', 'previous']) {
        fs.mkdirSync(path.join(folder, `.${path.basename(sb.appPath)}.cindy-update-1-${kind}`, 'Contents'), { recursive: true });
      }

      await runScript(sb);

      expect(fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8')).toBe('new');
      expect(fs.readdirSync(folder)).toEqual([path.basename(sb.appPath)]);
    });
  }, 60_000);

  async function waitForFile(filePath: string, timeoutMs = 5_000): Promise<void> {
    if (fs.existsSync(filePath)) return;
    await new Promise<void>((resolve, reject) => {
      const watcher = fs.watch(path.dirname(filePath), () => {
        if (fs.existsSync(filePath)) {
          clearTimeout(timer);
          watcher.close();
          resolve();
        }
      });
      const timer = setTimeout(() => {
        watcher.close();
        reject(new Error(`Timed out waiting for fixture file: ${filePath}`));
      }, timeoutMs);
      watcher.once('error', (error) => {
        clearTimeout(timer);
        watcher.close();
        reject(error);
      });
      if (fs.existsSync(filePath)) {
        clearTimeout(timer);
        watcher.close();
        resolve();
      }
    });
  }

  async function runStrayExitScenario(mode: 'exit-at-8s' | 'never-exits' | 'exit-immediately') {
    let result!: {
      log: string;
      straySleeps: number;
      sawTerm: boolean;
      helperExitCode: number | null;
      helperSignal: NodeJS.Signals | null;
      version: string;
    };
    await withSandbox('launch', async (sb) => {
      const helperPath = path.join(
        sb.appPath,
        'Contents',
        'Frameworks',
        'fake Helper (Renderer).app',
        'Contents',
        'MacOS',
        'fakehelper',
      );
      const sawTermFile = path.join(sb.binDir, 'saw-term');
      const allowExitFile = path.join(sb.binDir, 'allow-exit');
      const helperReadyFile = path.join(sb.binDir, 'helper-ready');
      const straySleepsFile = path.join(sb.binDir, 'stray-sleeps');
      fs.writeFileSync(straySleepsFile, '0');

      const helperBody = mode === 'exit-immediately'
        ? [
          `trap 'touch "${sawTermFile}"; kill $CHILD 2>/dev/null; exit 0' TERM`,
          '/bin/sleep 30 &',
          'CHILD=$!',
          `touch "${helperReadyFile}"`,
          'wait $CHILD',
        ].join('\n')
        : [
          `trap 'touch "${sawTermFile}"' TERM`,
          `touch "${helperReadyFile}"`,
          'while true; do',
          `  if [ -f "${allowExitFile}" ]; then`,
          '    exit 0',
          '  fi',
          '  /bin/sleep 0.02',
          'done',
        ].join('\n');
      fs.writeFileSync(helperPath, shellScript(helperBody), { mode: 0o755 });

      const helper = startFakeProcess(sb, helperPath);
      const helperPid = requirePid(helper);
      await waitForFile(helperReadyFile);

      const sleepStub = [
        `if [ -f "${sb.logPath}" ] && grep -q "terminating before swap" "${sb.logPath}" && ! grep -q "Setting old app aside" "${sb.logPath}"; then`,
        `  COUNT=$(cat "${straySleepsFile}")`,
        '  COUNT=$((COUNT + 1))',
        `  echo "$COUNT" > "${straySleepsFile}"`,
        `  if [ "${mode}" = "exit-at-8s" ] && [ "$COUNT" -eq 8 ]; then`,
        `    touch "${allowExitFile}"`,
        '    for _ in $(seq 1 200); do',
        `      kill -0 ${helperPid} 2>/dev/null || break`,
        '      /bin/sleep 0.01',
        '    done',
        '  else',
        '    /bin/sleep 0.02',
        '  fi',
        '  exit 0',
        'fi',
        '/bin/sleep 0.02',
      ].join('\n');
      fs.writeFileSync(path.join(sb.binDir, 'sleep'), shellScript(sleepStub), { mode: 0o755 });

      const exiting = startFakeProcess(sb, '/bin/sleep', ['0.05']);
      sb.params.pid = requirePid(exiting);

      await runScript(sb);
      await Promise.all(sb.children.filter(({ child }) => child === helper).map(({ closed }) => closed));

      result = {
        log: fs.readFileSync(sb.logPath, 'utf8'),
        straySleeps: Number(fs.readFileSync(straySleepsFile, 'utf8').trim()),
        sawTerm: fs.existsSync(sawTermFile),
        helperExitCode: helper.exitCode,
        helperSignal: helper.signalCode,
        version: fs.readFileSync(path.join(sb.appPath, 'Contents', 'version.txt'), 'utf8'),
      };
    });
    return result;
  }

  it('waits for a stray process that exits at 8s without SIGKILL and swaps right after', async () => {
    const res = await runStrayExitScenario('exit-at-8s');
    expect(res.sawTerm).toBe(true);
    expect(res.helperSignal).toBeNull();
    expect(res.helperExitCode).toBe(0);
    expect(res.straySleeps).toBe(8);
    expect(res.log).not.toContain('SIGKILL stragglers just before swap');
    expect(res.version).toBe('new');
    expect(res.log).toContain('PROCESS VERIFIED');
  }, 60_000);

  it('SIGKILLs a stray process only after 20s and still completes the update', async () => {
    const res = await runStrayExitScenario('never-exits');
    expect(res.sawTerm).toBe(true);
    expect(res.helperSignal).toBe('SIGKILL');
    expect(res.straySleeps).toBe(20);
    expect(res.log).toContain('SIGKILL stragglers just before swap');
    expect(res.version).toBe('new');
    expect(res.log).toContain('PROCESS VERIFIED');
  }, 60_000);

  it('continues immediately without extra waiting when a stray process exits quickly', async () => {
    const res = await runStrayExitScenario('exit-immediately');
    expect(res.sawTerm).toBe(true);
    expect(res.helperSignal).toBeNull();
    expect(res.helperExitCode).toBe(0);
    expect(res.straySleeps).toBeLessThanOrEqual(1);
    expect(res.log).not.toContain('SIGKILL stragglers just before swap');
    expect(res.version).toBe('new');
    expect(res.log).toContain('PROCESS VERIFIED');
  }, 60_000);
});

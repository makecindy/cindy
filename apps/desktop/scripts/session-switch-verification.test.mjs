import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { scanProcessTable } from '../../../scripts/desktop-whoami.mjs';
import { resolveDevCliFlags } from '../src/main/devCliFlags';
import { resolveRegionUserDataDirName } from '../src/main/regionUserData';
import {
  assertIsolatedUserDataDir,
  buildPackagedLaunchSpec,
  buildProdBundleLaunchSpec,
  ensureIsolatedLocalSession,
  extractUserDataDirArg,
  verifyConnectedDesktopProfile,
} from './session-switch-verification.e2e.mjs';

let tempRoot;
let appDataRoot;
let officialCindyDir;
let officialGlobalDir;

function createSandboxDir(name) {
  const dir = path.join(appDataRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeRegistration(profileDir, pid, record) {
  const dir = path.join(profileDir, '.dev-instances');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify(record));
}

function makeBrowserCdp(processInfo) {
  return {
    send: async (method) => {
      if (method !== 'SystemInfo.getProcessInfo') throw new Error(`Unexpected CDP method: ${method}`);
      return { processInfo };
    },
  };
}

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-switch-verify-test-'));
  appDataRoot = path.join(tempRoot, 'Application Support');
  officialCindyDir = path.join(appDataRoot, 'Cindy');
  officialGlobalDir = path.join(appDataRoot, 'CindyGlobal');
  fs.mkdirSync(officialCindyDir, { recursive: true });
  fs.mkdirSync(officialGlobalDir, { recursive: true });
});

afterAll(() => {
  if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('session-switch-verification launch configuration', () => {
  it('passes --user-data-dir and preserves XDT_USER_DATA_DIR so packaged startup stays in isolated profile', () => {
    const profile = createSandboxDir('CindyGlobal-dev2-switch-verify-pkg01');
    const appPath = path.join(tempRoot, 'FakeCindy');

    const unisolatedArgv = [appPath, '--remote-debugging-port=9222', '--mock', '--passive'];
    expect(resolveRegionUserDataDirName({
      isPackaged: true,
      region: 'global',
      argv: unisolatedArgv,
      envUserDataDir: profile,
    })).toBe('CindyGlobal');
    expect(resolveDevCliFlags({
      argv: unisolatedArgv,
      isPackaged: true,
      envUserDataDir: profile,
      defaultUserDataDir: officialGlobalDir,
      appDataDir: appDataRoot,
      envIsolated: undefined,
      envIsolationName: undefined,
      envUserDataDirEpoch: undefined,
      envDeviceIdOverride: undefined,
      envSchedulerPassive: undefined,
      envEndpointsCdn: undefined,
    }).userDataDirOverride).toBeNull();

    const spec = buildPackagedLaunchSpec({
      appPath,
      port: 19333,
      profile,
      baseEnv: {
        PATH: process.env.PATH,
        XDT_USER_DATA_DIR_EPOCH: '1',
        XDT_ISOLATED_NAME: 'stale',
        CINDY_HOST_API: 'http://127.0.0.1:9999',
      },
    });

    expect(spec.command).toBe(appPath);
    expect(spec.args).toContain(`--user-data-dir=${profile}`);
    expect(spec.args).toContain('--remote-debugging-port=19333');
    expect(spec.args).toContain('--no-protocol-registration');
    expect(spec.args).toContain('--use-mock-keychain');
    expect(spec.args).toContain('--mock');
    expect(spec.args).toContain('--passive');
    expect(spec.env.XDT_USER_DATA_DIR).toBe(profile);
    expect(spec.env.XDT_MOCK_AUTH).toBeUndefined();
    expect(spec.env.XDT_USER_DATA_DIR_EPOCH).toBeUndefined();
    expect(spec.env.XDT_ISOLATED_NAME).toBeUndefined();
    expect(spec.env.CINDY_HOST_API).toBeUndefined();

    const packagedArgv = [spec.command, ...spec.args];
    expect(resolveRegionUserDataDirName({
      isPackaged: true,
      region: 'global',
      argv: packagedArgv,
      envUserDataDir: spec.env.XDT_USER_DATA_DIR,
    })).toBeNull();
  });

  it('delivers --user-data-dir with spaces and XDT_USER_DATA_DIR to a fake packaged process', () => {
    const profile = createSandboxDir('CindyGlobal-dev2-switch-verify-spawn');
    const fakeApp = path.join(tempRoot, 'fake-packaged-app.mjs');
    fs.writeFileSync(
      fakeApp,
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), envDir: process.env.XDT_USER_DATA_DIR }));\n',
    );
    const spec = buildPackagedLaunchSpec({
      appPath: fakeApp,
      port: 19444,
      profile,
      baseEnv: { PATH: process.env.PATH },
    });

    const stdout = execFileSync(process.execPath, [spec.command, ...spec.args], {
      env: spec.env,
      encoding: 'utf8',
    });
    const observed = JSON.parse(stdout);
    expect(observed.argv).toContain(`--user-data-dir=${profile}`);
    expect(observed.envDir).toBe(profile);
  });

  it('refuses to build packaged launch args against an official Cindy userData directory', () => {
    for (const officialDir of [officialCindyDir, officialGlobalDir, path.join(appDataRoot, 'CindyDev')]) {
      expect(() => buildPackagedLaunchSpec({
        appPath: '/fake/Cindy',
        port: 19333,
        profile: officialDir,
        baseEnv: {},
      })).toThrow(/official Cindy userData/i);
    }
    expect(() => buildPackagedLaunchSpec({
      appPath: '/fake/Cindy',
      port: 19333,
      profile: 'relative-profile',
      baseEnv: {},
    })).toThrow(/absolute path/i);
  });

  it('builds prod-bundle launch configuration compatible with dev isolated-sandbox rules', () => {
    const sandbox = 'switch-verify-prod01';
    const profile = createSandboxDir(`CindyGlobal-dev2-${sandbox}`);
    const spec = buildProdBundleLaunchSpec({
      electronBin: '/fake/electron',
      appDir: '/fake/apps/desktop',
      port: 19555,
      sandbox,
      profile,
      baseEnv: { MAIN_WINDOW_VITE_DEV_SERVER_URL: 'http://localhost:5173' },
    });

    expect(spec.args).toEqual(['/fake/apps/desktop', '--remote-debugging-port=19555']);
    expect(spec.env.XDT_ISOLATED).toBe('1');
    expect(spec.env.XDT_ISOLATED_NAME).toBe(sandbox);
    expect(spec.env.XDT_USER_DATA_DIR).toBe(profile);
    expect(spec.env.XDT_USER_DATA_DIR_EPOCH).toBe('1');
    expect(spec.env.MAIN_WINDOW_VITE_DEV_SERVER_URL).toBeUndefined();

    const devFlags = resolveDevCliFlags({
      argv: [spec.command, ...spec.args],
      isPackaged: false,
      envUserDataDir: spec.env.XDT_USER_DATA_DIR,
      defaultUserDataDir: officialGlobalDir,
      appDataDir: appDataRoot,
      envIsolated: spec.env.XDT_ISOLATED,
      envIsolationName: spec.env.XDT_ISOLATED_NAME,
      envUserDataDirEpoch: spec.env.XDT_USER_DATA_DIR_EPOCH,
      envDeviceIdOverride: undefined,
      envSchedulerPassive: undefined,
      envEndpointsCdn: undefined,
    });
    expect(devFlags.isolated).toBe(true);
    expect(devFlags.profileKind).toBe('isolated-sandbox');
    expect(devFlags.userDataDirOverride).toBe(profile);
  });
});

describe('extractUserDataDirArg', () => {
  it('parses unquoted paths with spaces, quoted paths, and space-separated forms', () => {
    expect(extractUserDataDirArg(
      '/Applications/Cindy.app/Contents/MacOS/Cindy --user-data-dir=/Users/dev/Library/Application Support/CindyGlobal-dev2-abc --remote-debugging-port=9222 --mock',
    )).toBe('/Users/dev/Library/Application Support/CindyGlobal-dev2-abc');
    expect(extractUserDataDirArg(
      '/Applications/Cindy.app/Contents/MacOS/Cindy --user-data-dir=/Users/dev/Library/Application Support/Cindy --mock',
    )).toBe('/Users/dev/Library/Application Support/Cindy');
    expect(extractUserDataDirArg(
      'Cindy.exe --user-data-dir="C:\\Users\\Dev\\AppData\\Roaming\\CindyGlobal-dev2-abc" --passive',
    )).toBe('C:\\Users\\Dev\\AppData\\Roaming\\CindyGlobal-dev2-abc');
    expect(extractUserDataDirArg(
      'Cindy "--user-data-dir=/tmp/spaced dir/profile" --mock',
    )).toBe('/tmp/spaced dir/profile');
    expect(extractUserDataDirArg(
      'Cindy --user-data-dir /tmp/isolated/profile --passive',
    )).toBe('/tmp/isolated/profile');
    expect(extractUserDataDirArg(
      'Cindy --user-data-dir=/tmp/first --user-data-dir=/tmp/second --mock',
    )).toBe('/tmp/second');
  });

  it('ignores embedded flag values and missing values', () => {
    expect(extractUserDataDirArg('Cindy --label=--user-data-dir=/tmp/fake --mock')).toBeNull();
    expect(extractUserDataDirArg('Cindy --user-data-dir --mock')).toBeNull();
    expect(extractUserDataDirArg('Cindy --mock --passive')).toBeNull();
  });
});

describe('assertIsolatedUserDataDir', () => {
  it('accepts the isolated temp directory and nested subdirectories after realpath normalization', async () => {
    const profile = createSandboxDir('CindyGlobal-dev2-switch-verify-ok01');
    const nested = path.join(profile, 'nested-profile');
    fs.mkdirSync(nested, { recursive: true });

    const exact = await assertIsolatedUserDataDir({
      actualUserDataDir: profile,
      expectedProfileDir: profile,
    });
    expect(exact.canonicalActual).toBe(fs.realpathSync(profile));

    const child = await assertIsolatedUserDataDir({
      actualUserDataDir: nested,
      expectedProfileDir: profile,
    });
    expect(child.canonicalActual).toBe(fs.realpathSync(nested));
  });

  it('rejects official directories, missing/outside paths, prefix collisions, and symlinks', async () => {
    const profile = createSandboxDir('CindyGlobal-dev2-switch-verify-guard');
    const sibling = createSandboxDir('CindyGlobal-dev2-switch-verify-guard-extra');
    const symlinkToOfficial = path.join(profile, 'escape-link');
    fs.symlinkSync(officialCindyDir, symlinkToOfficial);
    const symlinkProfile = path.join(tempRoot, 'symlink-profile');
    fs.symlinkSync(profile, symlinkProfile);

    await expect(assertIsolatedUserDataDir({
      actualUserDataDir: null,
      expectedProfileDir: profile,
    })).rejects.toThrow(/Cannot determine target Desktop userData directory/);

    await expect(assertIsolatedUserDataDir({
      actualUserDataDir: officialCindyDir,
      expectedProfileDir: profile,
    })).rejects.toThrow(/official Cindy userData/);

    await expect(assertIsolatedUserDataDir({
      actualUserDataDir: officialGlobalDir,
      expectedProfileDir: profile,
    })).rejects.toThrow(/official Cindy userData/);

    await expect(assertIsolatedUserDataDir({
      actualUserDataDir: sibling,
      expectedProfileDir: profile,
    })).rejects.toThrow(/outside isolated sandbox/);

    await expect(assertIsolatedUserDataDir({
      actualUserDataDir: symlinkToOfficial,
      expectedProfileDir: profile,
    })).rejects.toThrow(/official Cindy userData/);

    await expect(assertIsolatedUserDataDir({
      actualUserDataDir: profile,
      expectedProfileDir: symlinkProfile,
    })).rejects.toThrow(/not a symlink/);

    await expect(assertIsolatedUserDataDir({
      actualUserDataDir: officialCindyDir,
      expectedProfileDir: officialCindyDir,
    })).rejects.toThrow(/official Cindy userData/);
  });
});

describe('verifyConnectedDesktopProfile', () => {
  it('accepts packaged mode when registration and process args match the isolated temp directory', async () => {
    const profile = createSandboxDir('CindyGlobal-dev2-switch-verify-pkg-ok');
    writeRegistration(profile, 4100, {
      schemaVersion: 1,
      pid: 4100,
      isolated: false,
      profileKind: 'production-shared',
      state: 'ready',
      userDataDir: profile,
    });
    const browserCdp = makeBrowserCdp([
      { type: 'browser', id: 4100 },
      { type: 'renderer', id: 4101 },
    ]);

    const result = await verifyConnectedDesktopProfile({
      browserCdp,
      expectedProfileDir: profile,
      mode: 'packaged',
      scanProcesses: () => ({
        error: null,
        processes: [
          { pid: 4100, ppid: 1, command: `/Applications/Cindy.app/Contents/MacOS/Cindy --user-data-dir=${profile} --remote-debugging-port=9222 --mock --passive` },
          { pid: 4101, ppid: 4100, command: `/Applications/Cindy.app/Contents/Frameworks/Cindy Helper.app/Contents/MacOS/Cindy Helper --type=renderer --user-data-dir=${profile}` },
        ],
      }),
    });

    expect(result.browserPid).toBe(4100);
    expect(result.rendererPid).toBe(4101);
    expect(result.actualUserDataDir).toBe(fs.realpathSync(profile));
  });

  it('accepts dev and prod-bundle modes with isolated-sandbox registration and child user-data-dir', async () => {
    for (const mode of ['dev', 'prod-bundle']) {
      const profile = createSandboxDir(`CindyGlobal-dev2-switch-verify-${mode}-ok`);
      writeRegistration(profile, 4200, {
        schemaVersion: 1,
        pid: 4200,
        isolated: true,
        profileKind: 'isolated-sandbox',
        state: 'ready',
        userDataDir: profile,
      });
      const browserCdp = makeBrowserCdp([
        { type: 'browser', id: 4200 },
        { type: 'renderer', id: 4201 },
      ]);

      const result = await verifyConnectedDesktopProfile({
        browserCdp,
        expectedProfileDir: profile,
        mode,
        scanProcesses: () => ({
          error: null,
          processes: [
            { pid: 4200, ppid: 1, command: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron /repo/apps/desktop --remote-debugging-port=9222' },
            { pid: 4201, ppid: 4200, command: `/repo/node_modules/electron/dist/Electron Helper --type=renderer --user-data-dir=${profile}` },
          ],
        }),
      });

      expect(result.browserPid).toBe(4200);
      expect(result.actualUserDataDir).toBe(fs.realpathSync(profile));
    }
  });

  it('fails closed before any write when packaged app runs against official Cindy userData', async () => {
    const profile = createSandboxDir('CindyGlobal-dev2-switch-verify-unisolated');
    const browserCdp = makeBrowserCdp([
      { type: 'browser', id: 5100 },
      { type: 'renderer', id: 5101 },
    ]);
    let writes = 0;

    await expect((async () => {
      await verifyConnectedDesktopProfile({
        browserCdp,
        expectedProfileDir: profile,
        mode: 'packaged',
        scanProcesses: () => ({
          error: null,
          processes: [
            { pid: 5100, ppid: 1, command: '/Applications/Cindy.app/Contents/MacOS/Cindy --remote-debugging-port=9222 --mock --passive' },
            { pid: 5101, ppid: 5100, command: `/Applications/Cindy.app/Contents/Frameworks/Cindy Helper --type=renderer --user-data-dir=${officialGlobalDir}` },
          ],
        }),
      });
      writes += 1;
    })()).rejects.toThrow(/official Cindy userData/);
    expect(writes).toBe(0);
  });

  it('fails closed when registration is missing, mismatched, symlinked, or process info is unavailable', async () => {
    const scenarios = [
      'missing-registration',
      'record-points-to-official',
      'record-pid-mismatch',
      'record-symlink',
      'missing-browser-user-data-flag',
      'renderer-contradicts-profile',
      'dev-not-isolated',
      'scan-error',
      'cdp-no-browser',
    ];

    for (const scenario of scenarios) {
      const profile = createSandboxDir(`CindyGlobal-dev2-switch-verify-fail-${scenario}`);
      const pid = 6100;
      let mode = 'packaged';
      let processInfo = [
        { type: 'browser', id: pid },
        { type: 'renderer', id: pid + 1 },
      ];
      let scanResult = {
        error: null,
        processes: [
          { pid, ppid: 1, command: `/Applications/Cindy.app/Contents/MacOS/Cindy --user-data-dir=${profile} --remote-debugging-port=9222` },
          { pid: pid + 1, ppid: pid, command: `/Applications/Cindy Helper --type=renderer --user-data-dir=${profile}` },
        ],
      };

      if (scenario !== 'missing-registration' && scenario !== 'record-symlink') {
        writeRegistration(profile, pid, {
          schemaVersion: 1,
          pid: scenario === 'record-pid-mismatch' ? pid + 99 : pid,
          isolated: false,
          profileKind: 'production-shared',
          state: 'ready',
          userDataDir: scenario === 'record-points-to-official' ? officialCindyDir : profile,
        });
      }
      if (scenario === 'record-symlink') {
        const regDir = path.join(profile, '.dev-instances');
        fs.mkdirSync(regDir, { recursive: true });
        const realFile = path.join(tempRoot, 'external-record.json');
        fs.writeFileSync(realFile, JSON.stringify({ pid, userDataDir: profile, state: 'ready' }));
        fs.symlinkSync(realFile, path.join(regDir, `${pid}.json`));
      }
      if (scenario === 'missing-browser-user-data-flag') {
        scanResult.processes[0].command = '/Applications/Cindy.app/Contents/MacOS/Cindy --remote-debugging-port=9222 --mock';
      }
      if (scenario === 'renderer-contradicts-profile') {
        scanResult.processes[1].command = `/Applications/Cindy Helper --type=renderer --user-data-dir=${officialCindyDir}`;
      }
      if (scenario === 'dev-not-isolated') {
        mode = 'dev';
      }
      if (scenario === 'scan-error') {
        scanResult = { error: { code: 'EACCES', message: 'ps denied' }, processes: [] };
      }
      if (scenario === 'cdp-no-browser') {
        processInfo = [{ type: 'renderer', id: pid + 1 }];
      }

      let writes = 0;
      await expect((async () => {
        await verifyConnectedDesktopProfile({
          browserCdp: makeBrowserCdp(processInfo),
          expectedProfileDir: profile,
          mode,
          scanProcesses: () => scanResult,
        });
        writes += 1;
      })()).rejects.toThrow();
      expect(writes).toBe(0);
    }
  });

  it('verifies long isolated paths when ps runs under narrow COLUMNS via scanProcessTable -ww', async () => {
    const profile = createSandboxDir(`CindyGlobal-dev2-switch-verify-${'long-segment-'.repeat(6)}pkg`);
    writeRegistration(profile, 7100, {
      schemaVersion: 1,
      pid: 7100,
      isolated: false,
      profileKind: 'production-shared',
      state: 'ready',
      userDataDir: profile,
    });
    const browserRow = `  7100     1 /Applications/Cindy.app/Contents/MacOS/Cindy --user-data-dir=${profile} --remote-debugging-port=9222 --mock --passive\n`;
    const rendererRow = `  7101  7100 /Applications/Cindy.app/Contents/Frameworks/Cindy Helper --type=renderer --user-data-dir=${profile}\n`;
    const columnsLimit = 128;
    const runCommand = (_command, args) => {
      const unlimited = args.includes('-ww');
      const rows = [browserRow, rendererRow].map(row => (unlimited ? row : `${row.slice(0, columnsLimit)}\n`)).join('');
      return { status: 0, stdout: rows };
    };

    const result = await verifyConnectedDesktopProfile({
      browserCdp: makeBrowserCdp([
        { type: 'browser', id: 7100 },
        { type: 'renderer', id: 7101 },
      ]),
      expectedProfileDir: profile,
      mode: 'packaged',
      scanProcesses: () => scanProcessTable({ platform: 'linux', runCommand }),
    });

    expect(result.browserPid).toBe(7100);
    expect(result.actualUserDataDir).toBe(fs.realpathSync(profile));
  });
});

function createFakePage(electronAPI) {
  return {
    evaluate: async (fn, arg) => {
      const prevWindow = globalThis.window;
      globalThis.window = { electronAPI };
      try {
        return await fn(arg);
      } finally {
        if (prevWindow === undefined) delete globalThis.window;
        else globalThis.window = prevWindow;
      }
    },
  };
}

describe('ensureIsolatedLocalSession', () => {
  it('enters local mode and readies local-v1 database when a fresh packaged profile starts signed-out', async () => {
    const calls = [];
    let mode = 'signed-out';
    const page = createFakePage({
      authInitialize: async () => {
        calls.push('authInitialize');
        return mode === 'local'
          ? { mode: 'local', isAuthenticated: false, dataOwnerId: 'local-v1', canEnterApp: true }
          : { mode: 'signed-out', isAuthenticated: false, dataOwnerId: null, canEnterApp: false };
      },
      authEnterLocal: async () => {
        calls.push('authEnterLocal');
        mode = 'local';
        return { mode: 'local', isAuthenticated: false, dataOwnerId: 'local-v1', canEnterApp: true };
      },
      localDb: {
        ensureReady: async (ownerId) => {
          calls.push(`ensureReady:${ownerId}`);
          return { ready: true };
        },
      },
    });

    const result = await ensureIsolatedLocalSession(page, { timeoutMs: 1000, pollIntervalMs: 10 });
    expect(result).toEqual({ mode: 'local', dataOwnerId: 'local-v1', enteredLocalMode: true });
    expect(calls).toEqual(['authInitialize', 'authEnterLocal', 'ensureReady:local-v1']);
  });

  it('keeps an already-local isolated dev session without re-entering local mode', async () => {
    let enterLocalCalls = 0;
    const ensureReadyOwners = [];
    const page = createFakePage({
      authInitialize: async () => ({ mode: 'local', isAuthenticated: false, dataOwnerId: 'local-v1', canEnterApp: true }),
      authEnterLocal: async () => {
        enterLocalCalls += 1;
        return { mode: 'local', isAuthenticated: false, dataOwnerId: 'local-v1', canEnterApp: true };
      },
      localDb: {
        ensureReady: async (ownerId) => {
          ensureReadyOwners.push(ownerId);
          return { ready: true };
        },
      },
    });

    const result = await ensureIsolatedLocalSession(page, { timeoutMs: 1000, pollIntervalMs: 10 });
    expect(result).toEqual({ mode: 'local', dataOwnerId: 'local-v1', enteredLocalMode: false });
    expect(enterLocalCalls).toBe(0);
    expect(ensureReadyOwners).toEqual(['local-v1']);
  });

  it('retries transient IPC startup races before entering local mode', async () => {
    let attempts = 0;
    const page = createFakePage({
      authInitialize: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('No handler registered for auth:initialize');
        return { mode: 'signed-out', isAuthenticated: false, dataOwnerId: null, canEnterApp: false };
      },
      authEnterLocal: async () => ({ mode: 'local', isAuthenticated: false, dataOwnerId: 'local-v1', canEnterApp: true }),
      localDb: {
        ensureReady: async () => ({ ready: true }),
      },
    });

    const result = await ensureIsolatedLocalSession(page, { timeoutMs: 1000, pollIntervalMs: 10 });
    expect(attempts).toBe(2);
    expect(result.dataOwnerId).toBe('local-v1');
  });

  it('fails fast when signed-out cannot enter local mode, when cloud auth is active, or when localDb is not ready', async () => {
    const missingEnterLocal = createFakePage({
      authInitialize: async () => ({ mode: 'signed-out', isAuthenticated: false, dataOwnerId: null, canEnterApp: false }),
      localDb: { ensureReady: async () => ({ ready: true }) },
    });
    await expect(ensureIsolatedLocalSession(missingEnterLocal, { timeoutMs: 500, pollIntervalMs: 10 }))
      .rejects.toThrow(/authEnterLocal/);

    let cloudDbCalls = 0;
    const cloudSession = createFakePage({
      authInitialize: async () => ({ mode: 'cloud', isAuthenticated: true, dataOwnerId: 'user-123', canEnterApp: true }),
      authEnterLocal: async () => ({ mode: 'local', isAuthenticated: false, dataOwnerId: 'local-v1', canEnterApp: true }),
      localDb: {
        ensureReady: async () => {
          cloudDbCalls += 1;
          return { ready: true };
        },
      },
    });
    await expect(ensureIsolatedLocalSession(cloudSession, { timeoutMs: 500, pollIntervalMs: 10 }))
      .rejects.toThrow(/isolated local session/i);
    expect(cloudDbCalls).toBe(0);

    const dbFailed = createFakePage({
      authInitialize: async () => ({ mode: 'local', isAuthenticated: false, dataOwnerId: 'local-v1', canEnterApp: true }),
      localDb: { ensureReady: async () => ({ ready: false, error: { code: 'DB_OPEN_FAILED', message: 'locked' } }) },
    });
    await expect(ensureIsolatedLocalSession(dbFailed, { timeoutMs: 500, pollIntervalMs: 10 }))
      .rejects.toThrow(/DB_OPEN_FAILED/);
  });
});

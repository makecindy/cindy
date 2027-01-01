import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

export function resolveWindowsInstallerArch(
  argv = process.argv.slice(2),
  hostArch = process.arch,
) {
  let requested;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--arch') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --arch (expected x64 or arm64).');
      }
      requested = next;
      i += 1;
    } else if (arg.startsWith('--arch=')) {
      requested = arg.slice('--arch='.length);
      if (!requested) {
        throw new Error('Missing value for --arch (expected x64 or arm64).');
      }
    }
  }
  const resolved = (requested ?? hostArch).trim().toLowerCase();
  if (resolved === 'arm64' || resolved === 'x64') {
    return resolved;
  }
  throw new Error(
    `Unsupported Windows installer check architecture: ${resolved} (expected x64 or arm64).`,
  );
}

export function resolveElectronBuilderArch(archName, Arch) {
  if (archName === 'arm64') return Arch.arm64;
  if (archName === 'x64') return Arch.x64;
  throw new Error(
    `Unsupported Windows installer check architecture: ${archName} (expected x64 or arm64).`,
  );
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const entry = fileURLToPath(import.meta.url);
  try {
    return realpathSync(process.argv[1]) === realpathSync(entry);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(entry);
  }
}

async function main() {
  const require = createRequire(import.meta.url);
  const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const resources = path.join(desktop, 'resources');
  const { build, Platform, Arch } = require('app-builder-lib');

  if (process.platform !== 'win32')
    throw new Error('This check requires Windows and the NSIS toolchain.');
  const archName = resolveWindowsInstallerArch();
  const targetArch = resolveElectronBuilderArch(archName, Arch);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-installer-check-'));
  console.log(`Installer check directory: ${root} (arch: ${archName})`);
  try {
    const payload = path.join(root, 'payload');
    await fs.mkdir(path.join(payload, 'resources'), { recursive: true });
    await fs.writeFile(
      path.join(payload, 'CindyInstallerProbe.exe'),
      'Compile fixture; never execute.',
    );
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'cindy-installer-probe',
        version: '0.0.1',
        description: 'Installer compile check',
        author: 'Test',
      }),
    );
    await build({
      projectDir: root,
      prepackaged: payload,
      targets: Platform.WINDOWS.createTarget('nsis', targetArch),
    config: {
      appId: 'app.cindy.installer-test',
      productName: 'CindyInstallerProbe',
      electronVersion: '42.11.16',
      compression: 'store',
      directories: { output: path.join(root, 'out'), buildResources: resources },
      win: { signAndEditExecutable: false, sign: async () => {} },
      nsis: {
        oneClick: false,
        allowElevation: true,
        allowToChangeInstallationDirectory: false,
        include: path.join(resources, 'installer.nsh'),
        uninstallerIcon: path.join(resources, 'icon.ico'),
        artifactName: 'compile-only.exe',
      },
    },
  });
  console.log('PASS: production installer and uninstaller compile (warnings are errors)');

  const { NSIS_PATH, nsisTemplatesDir } = require('app-builder-lib/out/targets/nsis/nsisUtil');
  const nsis = await NSIS_PATH();
  const compile = spawnSync(
    path.join(nsis, 'Bin', 'makensis.exe'),
    [
      '/WX',
      '/V2',
      '/INPUTCHARSET',
      'UTF8',
      `/DTEST_ROOT=${root}`,
      `/DBUILD_RESOURCES_DIR=${resources}`,
      `/X!addincludedir "${resources}"`,
      `/X!addincludedir "${path.join(nsisTemplatesDir, 'include')}"`,
      path.join(desktop, 'scripts', 'fixtures', 'installer-directory-check.nsi'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000 },
  );
  assert.equal(compile.status, 0, compile.error?.message ?? compile.stdout + compile.stderr);

  const writable = path.join(root, '目录 with spaces', 'CindyInstallerProbe');
  await fs.mkdir(writable, { recursive: true });
  const icon = path.join(writable, 'uninstallerIcon.ico');
  const originalIcon = 'existing icon contents must not change';
  await fs.writeFile(icon, originalIcon);
  const fileAsDirectory = path.join(root, 'ordinary-file');
  await fs.writeFile(fileAsDirectory, 'not a directory');

  async function runCase(
    name,
    { directory = writable, admin = 0, elevationResult = 1223, childExit = 0 } = {},
  ) {
    const ini = `[input]\r\ncase=${name}\r\ndirectory=${directory}\r\nadmin=${admin}\r\nelevationResult=${elevationResult}\r\nchildExit=${childExit}\r\n`;
    await fs.writeFile(path.join(root, 'case.ini'), '\ufeff' + ini, 'utf16le');
    await fs.writeFile(path.join(root, 'result.ini'), '\ufeff', 'utf16le');
    const processResult = spawnSync(path.join(root, 'directory-check.exe'), [], {
      windowsHide: true,
      timeout: 15_000,
      encoding: 'utf8',
    });
    assert.ifError(processResult.error);
    const resultText = await fs.readFile(path.join(root, 'result.ini'), 'utf16le');
    const result = Object.fromEntries(
      resultText
        .split(/\r?\n/)
        .filter((line) => line.includes('='))
        .map((line) => {
          const split = line.indexOf('=');
          return [line.slice(0, split), line.slice(split + 1)];
        }),
    );
    console.log(`Native case: ${name} (exit ${processResult.status})`);
    return { ...result, exit: processResult.status };
  }

  const writableResult = await runCase('writable');
  assert.equal(writableResult.failed, '0');
  assert.equal(writableResult.elevations, '0');
  assert.equal(writableResult.directory, writable);
  assert.match(writableResult.sid, /^S-1-/);
  assert.deepEqual(await fs.readdir(writable), ['uninstallerIcon.ico']);
  assert.equal(await fs.readFile(icon, 'utf8'), originalIcon);

  const protectedDirectory = path.join(root, 'protected');
  await fs.mkdir(protectedDirectory);
  const acl = (args) => {
    const result = spawnSync('icacls.exe', [protectedDirectory, ...args], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr);
  };
  acl(['/deny', `*${writableResult.sid}:(WD,AD)`]);
  try {
    for (const directory of [
      protectedDirectory,
      path.join(protectedDirectory, 'CindyInstallerProbe'),
    ]) {
      const denied = await runCase('protected-directory', { directory });
      assert.equal(denied.error, '5');
      assert.equal(denied.elevations, '1');
      assert.equal(denied.failed, '1');
      assert.equal(denied.prepare, '0');
    }
    assert.deepEqual(await fs.readdir(protectedDirectory), []);
  } finally {
    acl(['/remove:d', `*${writableResult.sid}`]);
  }

  const missing = path.join(writable, 'new', 'nested');
  assert.equal((await runCase('missing', { directory: missing })).failed, '0');
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
  const invalid = await runCase('file-as-directory', { directory: fileAsDirectory });
  assert.equal(invalid.error, '267');
  assert.equal(invalid.failed, '1');
  assert.equal(invalid.elevations, '0');

  const locked = await runCase('locked');
  assert.equal(locked.error, '32');
  assert.equal(locked.elevations, '0');
  assert.equal(locked.failed, '1');

  await fs.chmod(icon, 0o444);
  try {
    const cancelled = await runCase('cancelled');
    assert.equal(cancelled.error, '5');
    assert.equal(cancelled.elevations, '1');
    assert.equal(cancelled.failed, '1');
    assert.equal(cancelled.directory, writable);
    assert.equal(cancelled.prepare, '0');

    const alreadyAdmin = await runCase('already-admin', { admin: 1 });
    assert.equal(alreadyAdmin.failed, '1');
    assert.equal(alreadyAdmin.elevations, '0');

    const differentUser = await runCase('different-user', { elevationResult: 0, childExit: 49617 });
    assert.equal(differentUser.failed, '1');
    assert.equal(differentUser.prepare, '0');
    assert.equal(differentUser.mode, 'CurrentUser');

    for (const childExit of [0, 5]) {
      const completed = await runCase('completed-child', { elevationResult: 0, childExit });
      assert.equal(completed.exit, childExit);
      assert.equal(
        completed.directory,
        undefined,
        'outer process must not continue after child exits',
      );
    }
  } finally {
    await fs.chmod(icon, 0o666);
  }

  const resumedUser = await runCase('resume-user', { admin: 1 });
  assert.equal(resumedUser.directory, writable);
  assert.equal(resumedUser.mode, 'CurrentUser');
  assert.equal(resumedUser.prepare, '1');
  const resumedOther = await runCase('resume-other', { admin: 1 });
  assert.equal(resumedOther.exit, 49617);
  assert.equal(resumedOther.prepare, undefined);
  const resumedAll = await runCase('resume-all', { admin: 1 });
  assert.equal(resumedAll.directory, writable);
  assert.equal(resumedAll.mode, 'all');
  assert.equal(resumedAll.prepare, '1');
  assert.equal(await fs.readFile(icon, 'utf8'), originalIcon);
  assert.deepEqual(await fs.readdir(writable), ['uninstallerIcon.ico']);
  console.log(
    'PASS: directory access, locked/read-only files, cancellation, child exit and identity/scope preservation',
  );

  const normRoot = path.join(root, 'normalize-cases');
  const normFresh = path.join(normRoot, 'fresh', 'CindyInstallerProbe');
  const normEmpty = path.join(normRoot, 'empty', 'CindyInstallerProbe');
  const normExistingExe = path.join(normRoot, 'existing-exe', 'CindyInstallerProbe');
  const normExistingUninst = path.join(normRoot, 'existing-uninst', 'CindyInstallerProbe');
  const normUserOwned = path.join(normRoot, 'user-owned', 'cindyinstallerprobe');
  const normParentContains = path.join(normRoot, 'Users', 'cindyinstallerprobe', 'Documents');
  const normSubstring = path.join(normRoot, 'MyCindyInstallerProbe');
  const normAppsDir = path.join(normRoot, 'Apps');
  const normNestedParent = path.join(normRoot, 'nested-collision');
  const normNestedChild = path.join(normNestedParent, 'CindyInstallerProbe');
  const normFileParent = path.join(normRoot, 'file-collision');
  const normFileChild = path.join(normFileParent, 'CindyInstallerProbe');
  const normMultiRoot = path.join(normRoot, 'multi-collision');
  const normMultiL1 = path.join(normMultiRoot, 'CindyInstallerProbe');
  const normMultiL2 = path.join(normMultiL1, 'CindyInstallerProbe');
  const normMultiL3 = path.join(normMultiL2, 'CindyInstallerProbe');
  const normMultiL4 = path.join(normMultiL3, 'CindyInstallerProbe');
  const normUpdatedCustom = path.join(normRoot, 'custom-upgrade-dir');

  await fs.mkdir(normEmpty, { recursive: true });
  await fs.mkdir(normExistingExe, { recursive: true });
  await fs.writeFile(path.join(normExistingExe, 'CindyInstallerProbe.exe'), 'exe fixture');
  await fs.writeFile(path.join(normExistingExe, 'extra.txt'), 'extra');
  await fs.mkdir(normExistingUninst, { recursive: true });
  await fs.writeFile(
    path.join(normExistingUninst, 'Uninstall CindyInstallerProbe.exe'),
    'uninstaller fixture',
  );
  await fs.mkdir(normUserOwned, { recursive: true });
  await fs.writeFile(path.join(normUserOwned, 'photo.jpg'), 'user file');
  await fs.mkdir(normParentContains, { recursive: true });
  await fs.mkdir(normSubstring, { recursive: true });
  await fs.mkdir(normAppsDir, { recursive: true });
  await fs.mkdir(normNestedChild, { recursive: true });
  await fs.writeFile(path.join(normNestedChild, 'notes.txt'), 'user notes');
  await fs.mkdir(normFileParent, { recursive: true });
  await fs.writeFile(normFileChild, 'file colliding with app folder name');
  await fs.mkdir(normMultiL3, { recursive: true });
  await fs.writeFile(path.join(normMultiL1, 'u1.txt'), 'user 1');
  await fs.writeFile(path.join(normMultiL2, 'u2.txt'), 'user 2');
  await fs.writeFile(path.join(normMultiL3, 'u3.txt'), 'user 3');
  await fs.mkdir(normUpdatedCustom, { recursive: true });
  await fs.writeFile(path.join(normUpdatedCustom, 'existing.txt'), 'existing');

  const normalizeAssertions = [
    [normFresh, normFresh],
    [normFresh.replaceAll('\\', '/'), normFresh],
    [normEmpty, normEmpty],
    [normEmpty.replaceAll('\\', '/'), normEmpty],
    [`${normEmpty}\\`, normEmpty],
    [`${normEmpty}/`, normEmpty],
    [normExistingExe, normExistingExe],
    [normExistingUninst, normExistingUninst],
    [normUserOwned, path.join(normUserOwned, 'CindyInstallerProbe')],
    [normUserOwned.replaceAll('\\', '/'), path.join(normUserOwned, 'CindyInstallerProbe')],
    [`${normUserOwned}\\`, path.join(normUserOwned, 'CindyInstallerProbe')],
    [normParentContains, path.join(normParentContains, 'CindyInstallerProbe')],
    [normSubstring, path.join(normSubstring, 'CindyInstallerProbe')],
    [`${normAppsDir}\\`, path.join(normAppsDir, 'CindyInstallerProbe')],
    [`${normAppsDir}/`, path.join(normAppsDir, 'CindyInstallerProbe')],
    [normAppsDir.replaceAll('\\', '/'), path.join(normAppsDir, 'CindyInstallerProbe')],
    [normNestedParent, path.join(normNestedChild, 'CindyInstallerProbe')],
    [normNestedChild, path.join(normNestedChild, 'CindyInstallerProbe')],
    [normMultiRoot, normMultiL4],
    ['C:\\', 'C:\\CindyInstallerProbe'],
    ['C:/', 'C:\\CindyInstallerProbe'],
  ];
  for (const [inputDir, expectedDir] of normalizeAssertions) {
    const normalized = await runCase('normalize', { directory: inputDir });
    assert.equal(normalized.failed, '0', `normalize failed for ${inputDir}`);
    assert.equal(normalized.directory, expectedDir, `normalize mismatch for ${inputDir}`);
    const repeated = await runCase('normalize', { directory: expectedDir });
    assert.equal(repeated.failed, '0', `repeated normalize failed for ${expectedDir}`);
    assert.equal(repeated.directory, expectedDir, `repeated normalize drifted for ${expectedDir}`);
  }

  for (const fileCollisionInput of [normFileParent, normFileChild]) {
    const fileResult = await runCase('normalize', { directory: fileCollisionInput });
    assert.equal(fileResult.failed, '1', `file collision must fail for ${fileCollisionInput}`);
    assert.equal(fileResult.error, '267', `file collision error code for ${fileCollisionInput}`);
  }

  await fs.mkdir(normMultiL4, { recursive: true });
  await fs.writeFile(path.join(normMultiL4, 'u4.txt'), 'user 4');
  const exhaustedNorm = await runCase('normalize', { directory: normMultiRoot });
  assert.equal(exhaustedNorm.failed, '1');
  assert.equal(exhaustedNorm.error, '183');
  assert.equal(exhaustedNorm.directory, normMultiRoot);
  const exhaustedBeforeInstall = await runCase('before-install', { directory: normMultiRoot });
  assert.equal(exhaustedBeforeInstall.exit, 5);

  const normNestedSafeTarget = path.join(normNestedChild, 'CindyInstallerProbe');
  for (const stableDir of [normEmpty, normExistingExe, normNestedSafeTarget]) {
    const firstPass = await runCase('before-install', { directory: stableDir });
    assert.equal(firstPass.exit, 0);
    assert.equal(firstPass.failed, '0');
    assert.equal(firstPass.directory, stableDir);
    const secondPass = await runCase('before-install', { directory: stableDir });
    assert.equal(secondPass.exit, 0);
    assert.equal(secondPass.failed, '0');
    assert.equal(secondPass.directory, stableDir);
  }
  assert.deepEqual(await fs.readdir(normEmpty), []);
  await assert.rejects(fs.stat(normNestedSafeTarget), { code: 'ENOENT' });

  const driveRootDir = path.join(root, 'drive-root');
  const driveRootCollision = path.join(driveRootDir, 'CindyInstallerProbe');
  await fs.mkdir(driveRootCollision, { recursive: true });
  await fs.writeFile(path.join(driveRootCollision, 'drive-user.txt'), 'drive root user file');
  let mappedDrive = null;
  for (const letter of ['Z', 'Y', 'X', 'W', 'V', 'U', 'T', 'S', 'R', 'Q', 'P', 'O', 'N', 'M']) {
    const driveExists = await fs.access(`${letter}:\\`).then(
      () => true,
      () => false,
    );
    if (driveExists) continue;
    const mapped = spawnSync('subst.exe', [`${letter}:`, driveRootDir], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (mapped.status === 0) {
      mappedDrive = letter;
      break;
    }
  }
  assert.ok(mappedDrive, 'Expected an available drive letter for subst.exe drive-root check');
  try {
    const expectedDriveTarget = `${mappedDrive}:\\CindyInstallerProbe\\CindyInstallerProbe`;
    for (const rootInput of [`${mappedDrive}:\\`, `${mappedDrive}:/`]) {
      const driveResult = await runCase('normalize', { directory: rootInput });
      assert.equal(driveResult.failed, '0', `drive-root normalize failed for ${rootInput}`);
      assert.equal(
        driveResult.directory,
        expectedDriveTarget,
        `drive-root normalize mismatch for ${rootInput}`,
      );
    }
    const repeatedDrive = await runCase('normalize', { directory: expectedDriveTarget });
    assert.equal(repeatedDrive.failed, '0');
    assert.equal(repeatedDrive.directory, expectedDriveTarget);
  } finally {
    const unmapped = spawnSync('subst.exe', [`${mappedDrive}:`, '/D'], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(
      unmapped.status,
      0,
      unmapped.error?.message ?? unmapped.stdout + unmapped.stderr,
    );
  }

  const updatedCustomResult = await runCase('before-install-updated', {
    directory: normUpdatedCustom,
  });
  assert.equal(updatedCustomResult.failed, '0');
  assert.equal(updatedCustomResult.directory, normUpdatedCustom);
  console.log(
    'PASS: directory normalization protects user folders while preserving default, empty, existing, and --updated paths',
  );

  const { getBinFromUrl } = require('app-builder-lib/out/binDownload');
  const nsisResources = await getBinFromUrl(
    'nsis-resources',
    '3.4.1',
    'Dqd6g+2buwwvoG1Vyf6BHR1b+25QMmPcwZx40atOT57gH27rkjOei1L0JTldxZu4NFoEmW4kJgZ3DlSWVON3+Q==',
  );
  const compileHostStop = spawnSync(
    path.join(nsis, 'Bin', 'makensis.exe'),
    [
      '/WX',
      '/V2',
      '/INPUTCHARSET',
      'UTF8',
      `/DTEST_ROOT=${root}`,
      `/DBUILD_RESOURCES_DIR=${resources}`,
      `/X!addincludedir "${resources}"`,
      `/X!addincludedir "${path.join(nsisTemplatesDir, 'include')}"`,
      `/X!addplugindir /x86-unicode "${path.join(nsisResources, 'plugins', 'x86-unicode')}"`,
      path.join(desktop, 'scripts', 'fixtures', 'installer-host-stop-check.nsi'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 30_000 },
  );
  assert.equal(
    compileHostStop.status,
    0,
    compileHostStop.error?.message ?? compileHostStop.stdout + compileHostStop.stderr,
  );

  async function runHostStopCase(name, directory) {
    const ini = `[input]\r\ncase=${name}\r\ndirectory=${directory}\r\n`;
    await fs.writeFile(path.join(root, 'host-stop-case.ini'), '\ufeff' + ini, 'utf16le');
    await fs.writeFile(path.join(root, 'host-stop-result.ini'), '\ufeff', 'utf16le');
    const processResult = spawnSync(path.join(root, 'host-stop-check.exe'), [], {
      windowsHide: true,
      timeout: 15_000,
      encoding: 'utf8',
    });
    assert.ifError(processResult.error);
    const resultText = await fs.readFile(path.join(root, 'host-stop-result.ini'), 'utf16le');
    const result = Object.fromEntries(
      resultText
        .split(/\r?\n/)
        .filter((line) => line.includes('='))
        .map((line) => {
          const split = line.indexOf('=');
          return [line.slice(0, split), line.slice(split + 1)];
        }),
    );
    console.log(`Native host-stop case: ${name} (exit ${processResult.status})`);
    return { ...result, exit: processResult.status };
  }

  const legacyDir = path.join(root, 'legacy-no-host');
  await fs.mkdir(legacyDir, { recursive: true });
  const legacyRes = await runHostStopCase('legacy-no-host', legacyDir);
  assert.equal(legacyRes.exit, 0);
  assert.equal(legacyRes.clean, '1');
  assert.equal(legacyRes.checkedDir, legacyDir);

  const lockedHostDir = path.join(root, 'locked-host-no-script');
  await fs.mkdir(path.join(lockedHostDir, 'resources', 'cindy-host', 'bin'), { recursive: true });
  await fs.writeFile(
    path.join(lockedHostDir, 'resources', 'cindy-host', 'bin', 'node.exe'),
    'locked host exe fixture',
  );

  const lockedWithoutScript = await runHostStopCase('locked-without-script', lockedHostDir);
  assert.equal(lockedWithoutScript.exit, 1602);
  assert.equal(lockedWithoutScript.clean, undefined);
  assert.equal(lockedWithoutScript.hostExit, 'missing_script');
  assert.equal(lockedWithoutScript.probeErr, '32');
  assert.equal(lockedWithoutScript.messageKey, 'cindyHostRestartRequired');

  const recheckAfterUninstall = await runHostStopCase('recheck-after-uninstall', lockedHostDir);
  assert.equal(recheckAfterUninstall.exit, 1602);
  assert.equal(recheckAfterUninstall.clean, undefined);
  assert.equal(recheckAfterUninstall.hostExit, 'reopened');
  assert.equal(recheckAfterUninstall.probeErr, '32');
  assert.equal(recheckAfterUninstall.messageKey, 'cindyHostRestartReinstall');

  const recheckLaunchFailed = await runHostStopCase('recheck-launch-failed', lockedHostDir);
  assert.equal(recheckLaunchFailed.exit, 1602);
  assert.equal(recheckLaunchFailed.clean, undefined);
  assert.equal(recheckLaunchFailed.hostExit, 'reopened');
  assert.equal(recheckLaunchFailed.probeErr, '32');
  assert.equal(recheckLaunchFailed.messageKey, 'cindyHostRestartRequired');
  console.log(
    'PASS: locked Host without host.mjs aborts safely and post-uninstall recheck selects the right recovery message',
  );
  } finally {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('cindy-installer-check-'));
    await fs.rm(root, { recursive: true, force: true });
  }
}

if (isMainModule()) {
  await main();
}

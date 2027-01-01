import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHandoverSwitch, isMacOutsideApplicationsFolder, type PackagedHandover } from '../hostHandoverSwitchCore.js';
import { linuxCutoverPaths } from '../linuxCutoverBinding.js';
import { managedHandoverStarted } from '../profileHandoverLauncher.js';

const ARGUMENT = '--handover-to-host';
let appData: string;
beforeEach(() => { appData = mkdtempSync(join(tmpdir(), 'handover-switch-')); });
afterEach(() => { rmSync(appData, { recursive: true, force: true }); });

const saved = (region = 'global') => join(appData, `.cindy-handover-switch-${region}.json`);
const start = (
  packaged: PackagedHandover | null,
  argv: string[] = [],
  region = 'global',
  started = () => false,
  beta?: () => boolean,
) => createHandoverSwitch({ packaged, appData, region, argv, started, beta });

describe('the switch that lets this computer move to the Host', () => {
  it.each([
    ['off', undefined, false], ['off', false, false], ['off', true, true],
    ['on', undefined, true], ['on', false, false], ['on', true, true],
    ['stop', undefined, false], ['stop', false, false], ['stop', true, false],
    [null, undefined, false], [null, true, false],
  ] as const)('packaged %s with a saved choice of %s is open: %s', (packaged, choice, open) => {
    if (choice !== undefined) start('off').choose(choice);
    expect(start(packaged).open()).toBe(open);
    expect(start(packaged).offered).toBe(packaged === 'off' || packaged === 'on');
  });

  it.each(['', '{', 'null', '[]', '{"enabled":"true"}', '{"enabled":1}'])('treats an unreadable choice %j as off', contents => {
    writeFileSync(saved(), contents);
    expect(start('on').open()).toBe(false);
  });

  it('stays off when the saved choice cannot be read at all', () => {
    mkdirSync(saved());
    expect(start('on').open()).toBe(false);
  });

  it.each(['off', 'on', 'stop'] as const)('the launch argument opens a %s package for this start only', packaged => {
    start('off').choose(false);
    const argv = ['/app/Cindy', ARGUMENT, 'cindy://session/1', ARGUMENT];
    expect(start(packaged, argv).open()).toBe(true);
    expect(argv).toEqual(['/app/Cindy', 'cindy://session/1']);
    expect(JSON.parse(readFileSync(saved(), 'utf8'))).toEqual({ enabled: false });
    expect(start(packaged, argv).open()).toBe(false);
  });

  it('leaves the arguments of a package without a Host alone', () => {
    const argv = ['/app/Cindy', ARGUMENT];
    expect(start(null, argv).open()).toBe(false);
    expect(argv).toEqual(['/app/Cindy', ARGUMENT]);
  });

  it('turning it off also stops a switch this start was about to begin', () => {
    const current = start('off', [ARGUMENT]);
    expect(current.withdrawn()).toBe(false);
    current.choose(false);
    expect([current.open(), current.withdrawn()]).toEqual([false, true]);
    current.choose(true);
    expect([current.open(), current.withdrawn()]).toEqual([true, false]);
  });

  it('turns itself off when switching could not begin, and says so until the next choice', () => {
    start('off').choose(true);
    const current = start('off');
    expect(current.failed()).toBe(false);
    expect(current.abandon()).toBe('off');
    expect([current.open(), current.withdrawn(), current.failed()]).toEqual([false, true, true]);
    for (const packaged of ['off', 'on', 'stop'] as const) expect(start(packaged).open()).toBe(false);
    expect(start('off').failed()).toBe(true);
    start('off').choose(true);
    expect([start('off').open(), start('off').failed()]).toEqual([true, false]);
  });

  it('stays off for this start even when that cannot be saved', () => {
    rmSync(appData, { recursive: true });
    writeFileSync(appData, '');
    const current = start('off', [ARGUMENT]);
    expect(current.open()).toBe(true);
    expect(current.abandon()).toBe('unsaved');
    expect([current.open(), current.withdrawn()]).toEqual([false, true]);
  });

  it('does not call a switch the user turned off a failure', () => {
    const current = start('off', [ARGUMENT]);
    current.choose(false);
    expect(current.abandon()).toBe('off');
    expect(current.failed()).toBe(false);
  });

  it('no longer pretends to stop a switch that has begun', () => {
    start('off').choose(true);
    let begun = false;
    const current = start('off', [], 'global', () => begun);
    begun = true;
    expect(() => current.choose(false)).toThrow('already begun');
    expect(current.abandon()).toBe('refused');
    expect([current.open(), current.withdrawn(), current.failed()]).toEqual([true, false, false]);
    expect(start(null).abandon()).toBe('refused');
  });

  it('keeps each region apart and writes nothing inside the profile', () => {
    const { source } = linuxCutoverPaths(appData, 'global');
    mkdirSync(source);
    start('off').choose(true);
    expect(start('off', [], 'cn').open()).toBe(false);
    expect(readdirSync(source)).toEqual([]);
    expect(readdirSync(appData).filter(name => name.startsWith('.cindy'))).toEqual(['.cindy-handover-switch-global.json']);
  });

  it('does not open or count a packaged default-on switch as chosen when beta updates are off or unreadable', () => {
    const nonBeta = start('on', [], 'global', () => false, () => false);
    expect([nonBeta.open(), nonBeta.chosen(), nonBeta.started()]).toEqual([false, false, false]);
    const unreadable = start('on', [], 'global', () => false, () => { throw new Error('unreadable'); });
    expect([unreadable.open(), unreadable.chosen()]).toEqual([false, false]);
    const betaOn = start('on', [], 'global', () => false, () => true);
    expect([betaOn.open(), betaOn.chosen()]).toEqual([true, false]);
    start('off').choose(true);
    expect([nonBeta.open(), nonBeta.chosen()]).toEqual([true, true]);
    expect([unreadable.open(), unreadable.chosen()]).toEqual([true, true]);
    start('off').choose(false);
    expect([nonBeta.open(), nonBeta.chosen()]).toEqual([false, false]);
    expect(start('off', [], 'global', () => true, () => false).started()).toBe(true);
  });

  it('reads beta state once per launch so turning beta off mid-session keeps a default-on switch visible and withdrawable until relaunch', () => {
    let betaOn = true;
    const readBeta = vi.fn(() => betaOn);
    const first = start('on', [], 'global', () => false, readBeta);
    expect(first.open()).toBe(true);
    expect(first.beta()).toBe(true);
    betaOn = false;
    expect(first.open()).toBe(true);
    expect(first.beta()).toBe(true);
    expect(readBeta).toHaveBeenCalledOnce();
    first.choose(false);
    expect([first.open(), first.withdrawn()]).toEqual([false, true]);
    const relaunchAppData = mkdtempSync(join(tmpdir(), 'handover-switch-relaunch-'));
    try {
      const nextWithoutSave = createHandoverSwitch({
        packaged: 'on', appData: relaunchAppData, region: 'global', argv: [],
        started: () => false, beta: () => betaOn,
      });
      expect([nextWithoutSave.beta(), nextWithoutSave.open(), nextWithoutSave.chosen()]).toEqual([false, false, false]);
    } finally {
      rmSync(relaunchAppData, { recursive: true, force: true });
    }
  });

  it.each(['off', 'on', 'stop'] as const)('keeps --handover-to-host working for %s packages even when beta updates are off or unreadable', packaged => {
    expect(start(packaged, ['/app/Cindy', ARGUMENT], 'global', () => false, () => false).open()).toBe(true);
    expect(start(packaged, ['/app/Cindy', ARGUMENT], 'global', () => false, () => { throw new Error('unreadable'); }).open()).toBe(true);
    expect(start(packaged, ['/app/Cindy', ARGUMENT], 'global', () => false, () => false).chosen()).toBe(false);
  });

  it('detects packaged macOS runs outside Applications while allowing ~/Applications, dev, isolated, Windows and Linux', () => {
    expect(isMacOutsideApplicationsFolder({ platform: 'darwin', packaged: true, inApplicationsFolder: () => false })).toBe(true);
    expect(isMacOutsideApplicationsFolder({ platform: 'darwin', packaged: true, inApplicationsFolder: () => true })).toBe(false);
    expect(isMacOutsideApplicationsFolder({ platform: 'darwin', packaged: false, inApplicationsFolder: () => false })).toBe(false);
    expect(isMacOutsideApplicationsFolder({ platform: 'darwin', packaged: true, isolated: true, inApplicationsFolder: () => false })).toBe(false);
    expect(isMacOutsideApplicationsFolder({ platform: 'win32', packaged: true, inApplicationsFolder: () => false })).toBe(false);
    expect(isMacOutsideApplicationsFolder({ platform: 'linux', packaged: true, inApplicationsFolder: () => false })).toBe(false);
    expect(isMacOutsideApplicationsFolder({ platform: 'darwin', packaged: true })).toBe(false);
    expect(start('off').outsideApplications()).toBe(false);
    expect(createHandoverSwitch({
      packaged: 'off', appData, region: 'global', argv: [], started: () => false, outsideApplications: () => true,
    }).outsideApplications()).toBe(true);
  });
});

describe('a computer that already began switching', () => {
  it.each(['darwin', 'win32', 'linux'] as const)('is recognized from its receipt on %s', platform => {
    const { source, receipt } = linuxCutoverPaths(appData, 'global');
    const input = { source, appData, region: 'global', platform };
    mkdirSync(source);
    start('off').choose(true);
    expect(managedHandoverStarted(input)).toBe(false);
    if (platform === 'linux') mkdirSync(receipt, { recursive: true });
    else writeFileSync(join(source, 'handover-reboot.sqlite'), '');
    expect(managedHandoverStarted(input)).toBe(true);
  });

  it.each(['darwin', 'win32'] as const)('is recognized once the Host owns the profile on %s, even without a receipt', platform => {
    const { source } = linuxCutoverPaths(appData, 'global');
    mkdirSync(source);
    writeFileSync(join(source, WRITER_ADMISSION_LEDGER_FILE), 'owned by the Host');
    expect(managedHandoverStarted({ source, appData, region: 'global', platform })).toBe(true);
  });

  it('is not confused on Linux by a Host that was set up on its own', () => {
    const { source, target } = linuxCutoverPaths(appData, 'global');
    mkdirSync(source);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, WRITER_ADMISSION_LEDGER_FILE), 'owned by the Host');
    expect(managedHandoverStarted({ source, appData, region: 'global', platform: 'linux' })).toBe(false);
  });

  it.skipIf(process.platform === 'win32').each(['darwin', 'linux'] as const)('counts as begun on %s when its receipt cannot be checked', platform => {
    const diagnostic = vi.fn();
    const file = join(appData, 'not-a-directory');
    writeFileSync(file, '');
    expect(managedHandoverStarted({ source: file, appData: file, region: 'global', platform }, diagnostic)).toBe(true);
    expect(diagnostic).toHaveBeenCalledOnce();
  });

  it('is recognized while Windows is still replacing the app', () => {
    const { source } = linuxCutoverPaths(appData, 'global');
    const lock = join(source, 'updates', '.updating');
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, `updating ${process.pid}`);
    expect(managedHandoverStarted({ source, appData, region: 'global', platform: 'win32' })).toBe(true);
    expect(managedHandoverStarted({ source, appData, region: 'global', platform: 'darwin' })).toBe(false);
  });
});

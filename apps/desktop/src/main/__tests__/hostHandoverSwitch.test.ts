import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHandoverSwitch, type PackagedHandover } from '../hostHandoverSwitchCore.js';
import { linuxCutoverPaths } from '../linuxCutoverBinding.js';
import { managedHandoverStarted } from '../profileHandoverLauncher.js';

const ARGUMENT = '--handover-to-host';
let appData: string;
beforeEach(() => { appData = mkdtempSync(join(tmpdir(), 'handover-switch-')); });
afterEach(() => { rmSync(appData, { recursive: true, force: true }); });

const saved = (region = 'global') => join(appData, `.cindy-handover-switch-${region}.json`);
const start = (packaged: PackagedHandover | null, argv: string[] = [], region = 'global') =>
  createHandoverSwitch({ packaged, appData, region, argv });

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

  it('keeps each region apart and writes nothing inside the profile', () => {
    const { source } = linuxCutoverPaths(appData, 'global');
    mkdirSync(source);
    start('off').choose(true);
    expect(start('off', [], 'cn').open()).toBe(false);
    expect(readdirSync(source)).toEqual([]);
    expect(readdirSync(appData).filter(name => name.startsWith('.cindy'))).toEqual(['.cindy-handover-switch-global.json']);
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

  it('is recognized while Windows is still replacing the app', () => {
    const { source } = linuxCutoverPaths(appData, 'global');
    const lock = join(source, 'updates', '.updating');
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, `updating ${process.pid}`);
    expect(managedHandoverStarted({ source, appData, region: 'global', platform: 'win32' })).toBe(true);
    expect(managedHandoverStarted({ source, appData, region: 'global', platform: 'darwin' })).toBe(false);
  });
});

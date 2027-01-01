import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { macDmgWorkingSizeKb, verifyMacDMG } from './lib.mjs';

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-dmg-test-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it.skipIf(process.platform === 'win32')('leaves room in the temporary disk image for an app with many small files', () => {
  for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(root, `${i}.js`), 'x'.repeat(4096));
  expect(macDmgWorkingSizeKb(root)).toBeGreaterThanOrEqual(500 * 4 * 2 + 256 * 1024);
  expect(() => macDmgWorkingSizeKb(path.join(root, 'missing'))).toThrow();
});

describe('verifyMacDMG', () => {
  function setup({ change = () => {}, fail = () => false } = {}) {
    const app = path.join(root, 'Cindy.app');
    fs.mkdirSync(path.join(app, 'Contents', 'en.lproj'), { recursive: true });
    fs.writeFileSync(path.join(app, 'Contents', 'main'), 'main');
    fs.writeFileSync(path.join(app, 'Contents', 'en.lproj', 'locale.pak'), 'locale');
    const calls = [];
    let mounted;
    const execute = (command, args) => {
      const step = path.posix.basename(command) === 'codesign' ? 'codesign' : args.filter((arg) => ['attach', 'detach', '-force'].includes(arg)).join(' ');
      calls.push(step);
      if (fail(step)) throw new Error(`${step} failed`);
      if (step === 'attach') {
        mounted = args[args.indexOf('-mountpoint') + 1];
        fs.cpSync(app, path.join(mounted, 'Cindy.app'), { recursive: true });
        change(path.join(mounted, 'Cindy.app', 'Contents'));
      } else if (step === 'codesign') {
        expect(args).toEqual(['--verify', '--deep', '--strict', path.join(mounted, 'Cindy.app')]);
      } else {
        fs.rmSync(path.join(mounted, 'Cindy.app'), { recursive: true });
      }
    };
    return { calls, mountDir: () => mounted, verify: () => verifyMacDMG(app, path.join(root, 'Cindy.dmg'), execute) };
  }

  it('checks the app inside the finished image and unmounts it', () => {
    const dmg = setup();
    dmg.verify();
    expect(dmg.calls).toEqual(['attach', 'codesign', 'detach']);
    expect(fs.existsSync(dmg.mountDir())).toBe(false);
  });

  it.each([
    ['missing', (contents) => fs.rmSync(path.join(contents, 'en.lproj', 'locale.pak'))],
    ['cut short', (contents) => fs.truncateSync(path.join(contents, 'en.lproj', 'locale.pak'), 1)],
  ])('stops and unmounts when a file is %s', (_, change) => {
    const dmg = setup({ change });
    expect(dmg.verify).toThrow(/缺 1 项或大小不对.*locale\.pak/);
    expect(dmg.calls).toEqual(['attach', 'detach']);
    expect(fs.existsSync(dmg.mountDir())).toBe(false);
  });

  it('stops and unmounts when the signature does not match', () => {
    const dmg = setup({ fail: (step) => step === 'codesign' });
    expect(dmg.verify).toThrow('codesign failed');
    expect(dmg.calls).toEqual(['attach', 'codesign', 'detach']);
    expect(fs.existsSync(dmg.mountDir())).toBe(false);
  });

  it('forces a busy image out, and a failed unmount does not fail the build', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const busy = setup({ fail: (step) => step === 'detach' });
    busy.verify();
    expect(busy.calls).toEqual(['attach', 'codesign', 'detach', 'detach -force']);
    expect(fs.existsSync(busy.mountDir())).toBe(false);

    const stuck = setup({ fail: (step) => step.startsWith('detach') });
    stuck.verify();
    expect(stuck.calls).toEqual(['attach', 'codesign', 'detach', 'detach -force']);
    expect(warn).toHaveBeenCalled();
    fs.rmSync(stuck.mountDir(), { recursive: true });
  });
});

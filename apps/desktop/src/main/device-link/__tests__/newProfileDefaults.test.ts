import { afterAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let userDataDir = '';
const created: string[] = [];

vi.mock('electron', () => ({ app: { getPath: () => userDataDir } }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'new-profile-test-owner',
  isAppSessionBoundaryPending: () => false,
  peekCommittedAppSession: () => null,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(userDataDir, ...parts),
}));
vi.mock('../providerShareAvailabilityTransport.js', () => ({ disableShareAvailability: vi.fn() }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { isUnusedProfileDir, seedNewProfileDeviceLinkSettings } from '../newProfileDefaults';
import { readDeviceLinkSettings } from '../settings-store.desktop';

const KNOWN_PROFILE_DIRS = [...Object.values(BRAND_IDENTITY.userDataDirNameByRegion), ...BRAND_IDENTITY.legacyUserDataDirNames];

function profile(files: Record<string, string> | null, siblings: readonly string[] = []): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-new-profile-'));
  created.push(root);
  for (const sibling of siblings) fs.mkdirSync(path.join(root, sibling));
  const dir = path.join(root, BRAND_IDENTITY.userDataDirNameByRegion.cn);
  if (files) {
    fs.mkdirSync(dir);
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  }
  userDataDir = dir;
  return dir;
}

function launch(dir: string): boolean {
  return isUnusedProfileDir(dir, KNOWN_PROFILE_DIRS) && seedNewProfileDeviceLinkSettings(dir);
}

afterAll(() => {
  for (const root of created) fs.rmSync(root, { recursive: true, force: true });
});

describe('same-account control default for a new profile', () => {
  it.each([
    ['no profile folder yet', null],
    ['only the single-instance lock files', { SingletonLock: '', SingletonSocket: '', SingletonCookie: '' }],
  ] as const)('turns it on for a first launch (%s)', (_case, files) => {
    const dir = profile(files);
    expect(launch(dir)).toBe(true);
    expect(readDeviceLinkSettings().remoteControlEnabled).toBe(true);
  });

  it.each([
    ['a profile that never saved device settings', { 'settings.json': '{}' }],
    ['saved settings without the switch', { 'device-link-settings.json': JSON.stringify({ keepAwake: true }) }],
    ['the switch turned off', { 'device-link-settings.json': JSON.stringify({ remoteControlEnabled: false }) }],
  ] as const)('leaves an existing profile off (%s)', (_case, files) => {
    const dir = profile(files);
    const before = fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name), 'utf-8')]);
    expect(launch(dir)).toBe(false);
    expect(fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name), 'utf-8')])).toEqual(before);
    expect(readDeviceLinkSettings().remoteControlEnabled).toBe(false);
  });

  it.each([
    ['a profile from the previous brand', BRAND_IDENTITY.legacyUserDataDirNames[0]!],
    ['a profile from another region', BRAND_IDENTITY.userDataDirNameByRegion.global],
  ])('leaves a new folder off when this computer already has %s', (_case, sibling) => {
    const dir = profile(null, [sibling]);
    expect(launch(dir)).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
    expect(readDeviceLinkSettings().remoteControlEnabled).toBe(false);
  });

  it('never overwrites a settings file written between the check and the seed', () => {
    const dir = profile(null);
    expect(isUnusedProfileDir(dir, KNOWN_PROFILE_DIRS)).toBe(true);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'device-link-settings.json'), JSON.stringify({ remoteControlEnabled: false }));
    expect(seedNewProfileDeviceLinkSettings(dir)).toBe(false);
    expect(readDeviceLinkSettings().remoteControlEnabled).toBe(false);
  });
});

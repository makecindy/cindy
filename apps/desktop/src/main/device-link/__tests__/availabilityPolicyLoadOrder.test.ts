import '../providerShareAvailabilityPolicy.js';
import { writeDeviceLinkSetting } from '../settings-store.desktop.js';
import { remoteModelAccess } from '../remoteModelAccess.js';
import { ownerScopedUserDataPath } from '../../appSessionState.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { app } from 'electron';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

let profile: string | undefined;
let previousProfile: string;

beforeAll(async () => {
  previousProfile = getUserDataDir();
  const tempProfile = await mkdtemp(path.join(os.tmpdir(), 'cindy-availability-policy-'));
  profile = tempProfile;
  const originalGetPath = app.getPath.bind(app);
  vi.spyOn(app, 'getPath').mockImplementation((name) =>
    name === 'userData' ? tempProfile : originalGetPath(name));
  configureUserDataDir(tempProfile);
  vi.spyOn(os, 'tmpdir').mockReturnValue(tempProfile);

  const registry = ownerScopedUserDataPath('provider-share-availability.json');
  await mkdir(path.dirname(registry), { recursive: true });
  await writeFile(registry, 'invalid JSON');
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (profile) {
    configureUserDataDir(previousProfile);
    await rm(profile, { recursive: true, force: true });
  }
});

it('checks the share registry before saving a remote-control setting', async () => {
  await expect(writeDeviceLinkSetting('remoteControlEnabled', false))
    .rejects.toThrow('Shared standby registrations could not be read');
});

it('checks the share registry before saving remote-model permissions', async () => {
  await expect(remoteModelAccess.set('openai', [], undefined, () => {}))
    .rejects.toThrow('Shared standby registrations could not be read');
});

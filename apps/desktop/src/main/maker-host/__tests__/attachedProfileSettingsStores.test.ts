import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collaborationPortableSettings } from '../collaboration-settings-store.js';
import { goalPortableSettings } from '../goal-settings-store.js';
import { readSilentStopAutoResumeSettings, silentStopAutoResumePortableSettings } from '../silent-stop-auto-resume-store.js';
import { configureUserDataDir } from '../../userDataPath.js';

const paths = vi.hoisted(() => ({ profile: '', isolated: '' }));
vi.mock('electron', () => ({ app: { getPath: () => paths.isolated } }));

beforeEach(() => {
  paths.profile = fs.mkdtempSync(path.join(os.tmpdir(), 'attached-profile-'));
  paths.isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'attached-electron-'));
  configureUserDataDir(paths.profile);
});

afterEach(() => {
  for (const dir of [paths.profile, paths.isolated]) fs.rmSync(dir, { recursive: true, force: true });
});

it('reads collaboration, goal and silent stop settings from the business profile when Electron userData is isolated', () => {
  const write = (dir: string, file: string, value: unknown) => fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
  write(paths.profile, 'collaboration-settings.json', { workerHardLimit: 9 });
  write(paths.profile, 'goal-settings.json', { noProgressLimit: 6 });
  write(paths.profile, 'silent-stop-auto-resume-settings.json', { enabled: false });
  write(paths.isolated, 'collaboration-settings.json', { workerHardLimit: 2 });
  write(paths.isolated, 'goal-settings.json', { noProgressLimit: 1 });
  write(paths.isolated, 'silent-stop-auto-resume-settings.json', { enabled: true });
  expect(collaborationPortableSettings.readCustomized()).toEqual({ workerHardLimit: 9 });
  expect(goalPortableSettings.readCustomized()).toEqual({ noProgressLimit: 6 });
  expect(silentStopAutoResumePortableSettings.readCustomized()).toEqual({ enabled: false });
  expect(readSilentStopAutoResumeSettings().enabled).toBe(false);
});

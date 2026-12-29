import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readHostCollaborationSettings } from '../collaborationSettingsCore.js';
import { readCollaborationSettingsState } from '../collaboration-settings-store.js';
import { configureUserDataDir } from '../../userDataPath.js';

const paths = vi.hoisted(() => ({ profile: '' }));
vi.mock('electron', () => ({ app: { getPath: () => paths.profile } }));

afterEach(async () => { await fs.rm(paths.profile, { recursive: true, force: true }); });

it.each([{}, { workerHardLimit: 8 }, { workerHardLimit: 3, futureOption: 1 }, { workerSoftLimit: 9.5, workerHardLimit: 3, workerIdleReleaseMinutes: 200 }])(
  'returns the Desktop effective values, explicit override keys and defaults for %j', async overrides => {
    paths.profile = await fs.mkdtemp(path.join(os.tmpdir(), 'collaboration-read-'));
    configureUserDataDir(paths.profile);
    await fs.writeFile(path.join(paths.profile, 'collaboration-settings.json'), JSON.stringify(overrides));
    const { value, customizedKeys, isCustomized, defaults } = readCollaborationSettingsState();
    expect(await readHostCollaborationSettings(paths.profile)).toEqual({ ...value, customizedKeys, isCustomized, defaults });
  },
);

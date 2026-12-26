import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const context = vi.hoisted(() => ({
  root: '',
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  readCatalog: async () => ({ providers: [], agents: [], assertCurrent() {} }) as unknown,
}));

vi.mock('electron', () => ({ app: { getPath: () => context.root } }));
vi.mock('../../logger.js', () => ({ createLogger: () => context.log }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => context.log },
  createMakerLogger: () => context.log,
}));
vi.mock('../catalog.js', () => ({
  readSettingsModelCatalog: () => context.readCatalog(),
}));
vi.mock('../../cindy-brain/index.js', () => ({ getHostPluginPreferenceContext: () => [] }));
vi.mock('../additionalModels.js', () => ({ captureSettingsModelGuard: () => () => {} }));
vi.mock('../readKnownWorkspaces.js', () => ({ readKnownWorkspaces: () => ({ knownWorkspaces: [] }) }));
vi.mock('../../maker-host/model-visibility-mirror.js', () => ({ getModelVisibilityOverride: () => null }));
vi.mock('../../sidebarSettingsStore.js', () => ({
  inspectHostSidebarSettings: () => ({ status: 'unavailable', revision: null }),
  commitHostSidebarHidden: async () => {},
}));

import { configureUserDataDir } from '../../userDataPath.js';
import { commitVolatileAppSession } from '../../appSessionState.js';
import { readPluginTaskConfig, writePluginTaskConfig } from '../../cindy-brain/pluginTaskPrefsStore.js';
import { desktopTaskWriter } from '../../maker-ipc/pluginTaskWriterCore.js';
import { nativePluginSettings } from '../additionalPlugins.js';

beforeEach(() => {
  context.root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-errand-drain-'));
  configureUserDataDir(context.root);
  commitVolatileAppSession('cloud', 'A', true);
});
afterEach(() => fs.rmSync(context.root, { recursive: true, force: true }));

describe('plugin errand settings writes', () => {
  it('does not write plugin task preferences after the desktop writer has retired', async () => {
    let catalogStarted!: () => void;
    let releaseCatalog!: () => void;
    const started = new Promise<void>(resolve => { catalogStarted = resolve; });
    const held = new Promise<void>(resolve => { releaseCatalog = resolve; });
    context.readCatalog = async () => {
      catalogStarted();
      await held;
      return { providers: [], agents: [], assertCurrent() {} };
    };
    writePluginTaskConfig('plugin', { permissionMode: 'acceptEdits' });
    const committing = nativePluginSettings.commit('pluginErrand', { set: {}, clear: ['permissions'] }, { assertCurrent: () => {} });
    await started;
    await desktopTaskWriter.retire();
    releaseCatalog();
    await expect(committing).rejects.toThrow(/retired/);
    expect(readPluginTaskConfig('plugin', { allowMigrate: false })).toEqual({ permissionMode: 'acceptEdits' });
  });
});

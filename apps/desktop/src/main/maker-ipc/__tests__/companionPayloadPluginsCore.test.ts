import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { companionPayloadPlugins } from '../companionPayloadPluginsCore.js';
import { createOverrideSettingsFile } from '../../maker-host/override-settings-file.js';

it('preserves the preferences file if installation, account or hold changes before the locked write', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'payload-grants-'));
  const file = path.join(dir, 'runtime-plugin-prefs.json');
  const original = '{"grants":[]}';
  const store = createOverrideSettingsFile({
    filePath: () => file, defaults: { grants: [] as string[] },
    normalize: raw => raw as { grants: string[] }, label: 'test-grants', log: { warn() { }, info() { } }
  });
  try {
    for (const change of ['install', 'owner', 'hold', 'valid']) {
      fs.writeFileSync(file, original);
      let target = 'install-1', owner = 'A', hold = 0, writes = 0;
      const call = companionPayloadPlugins({
        assertCurrent: () => { if (owner !== 'A' || hold !== 0) throw Error('changed'); },
        capturePluginTarget: () => target, resolvePlugin: id => id,
        botExists: async () => true, read: () => ({}),
        async set(_bot, plugin, _enabled, guard) {
          await Promise.resolve();
          if (change === 'install') target = 'install-2';
          if (change === 'owner') owner = 'B';
          if (change === 'hold') hold++;
          await store.updateAtomic(() => { guard(); writes++; return { grants: [plugin] }; });
        },
      }, 'bot', 'plugin', true);
      if (change === 'valid') { await call; expect(writes).toBe(1); expect(JSON.parse(fs.readFileSync(file, 'utf8')).grants).toEqual(['plugin']); }
      else { await expect(call).rejects.toThrow(); expect(fs.readFileSync(file, 'utf8')).toBe(original); expect(writes).toBe(0); }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

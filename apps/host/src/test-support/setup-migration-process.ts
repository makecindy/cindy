import assert from 'node:assert/strict';
import { once } from 'node:events';
import path from 'node:path';
import { createOverrideSettingsFile, portableOverrideSettings } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import { captureSetupExecution } from '../../../desktop/src/main/setup-migration/setupExecutionCore.js';

const account = process.argv[2];
assert.ok(process.send && path.isAbsolute(account));
const store = portableOverrideSettings(createOverrideSettingsFile({
  filePath: () => path.join(account, 'portable.json'),
  label: 'setup-readback',
  defaults: { limit: 1 },
  normalize: raw => ({ limit: (raw as { limit: number }).limit }),
  log: { info() {}, warn() {} },
}));
const execute = await captureSetupExecution(() => account, () => {});
await execute('peer', async () => async finish => finish?.(), async execution => {
  await execution.effect('settings:collaboration', async writer => {
    const values = { limit: 3 };
    assert.ok(await store.applyPatch(() => values, writer.assertCurrent, writer.publishLocked));
    const disconnected = once(process, 'disconnect');
    process.send!('published');
    await disconnected;
    process.exit(0);
  }, JSON.stringify({ limit: 3 }));
});

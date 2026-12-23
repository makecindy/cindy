import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { writeGhostErrandSessionId, writePluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { desktopTaskWriter } from '../../../desktop/src/main/maker-ipc/pluginTaskWriterCore.js';

const root = process.argv[2];
configureUserDataDir(root);
commitVolatileAppSession('cloud', 'A', true);
writePluginTaskConfig('plugin', { model: 'kept', permissionMode: 'ask' });
const release = desktopTaskWriter.enter();
const owner = { dataOwnerId: 'A', generation: 8 };
const receipt = join(root, 'handover-reboot.sqlite');
const retire = retireDesktopTransports(root, () => owner, () => true, async () => {
  assert.throws(() => desktopTaskWriter.enter(), /retired/);
  assert.throws(() => writePluginTaskConfig('plugin', null), /retired/);
  assert.throws(() => writeGhostErrandSessionId('plugin', 'late'), /retired/);
  assert.equal(existsSync(receipt), false);
  if (process.argv[3] === 'replace') owner.generation++;
  release();
});
if (process.argv[3] === 'replace') {
  await assert.rejects(retire, /HANDOVER_UNVERIFIED/);
  assert.equal(existsSync(receipt), false);
} else {
  await retire;
  assert.equal(existsSync(receipt), true);
}
assert.throws(() => writePluginTaskConfig('plugin', null), /retired/);

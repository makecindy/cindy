import { tryAcquirePluginStorageLock, type PluginStorageResources, type PluginStorageWriter } from '../../../desktop/src/main/cindy-brain/pluginStorageLock.ts';

const writer: PluginStorageWriter = JSON.parse(process.argv[2]!);
const resources: PluginStorageResources = JSON.parse(process.argv[3]!);
function acquire() {
  const lock = tryAcquirePluginStorageLock(writer, () => writer, resources);
  process.once('message', () => {
    lock?.release();
    process.disconnect!();
  });
  process.send!(lock ? 'held' : 'busy');
}

if (process.argv[4] === 'wait') {
  process.once('message', acquire);
  process.send!('ready');
} else acquire();

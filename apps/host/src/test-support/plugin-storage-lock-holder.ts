import { tryAcquirePluginStorageLock, type PluginStorageResources, type PluginStorageWriter } from '../../../desktop/src/main/cindy-brain/pluginStorageLock.ts';

const writer: PluginStorageWriter = JSON.parse(process.argv[2]!);
const resources: PluginStorageResources = JSON.parse(process.argv[3]!);
const lock = tryAcquirePluginStorageLock(writer, () => writer, resources);
if (!lock) throw new Error('Fixture could not acquire plugin storage lock');
process.once('message', () => {
  lock.release();
  process.disconnect!();
});
process.send!('held');

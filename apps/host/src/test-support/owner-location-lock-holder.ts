import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';

await withCrossProcessLock(process.argv[2]!, { label: 'owner-location-test' }, async lock => {
  if (!lock.held) throw new Error('The fixture could not acquire the settings lock');
  const release = new Promise<void>(resolve => {
    process.once('message', () => resolve());
    process.once('disconnect', () => resolve());
  });
  process.send?.('held');
  await release;
});
if (process.connected) process.disconnect?.();

import { createMaintenanceEvidenceStore, type MaintenanceGeneration } from '../src/maintenance-exit-proof.js';

process.on('message', async ({ directory, stamp }: { directory: string; stamp: MaintenanceGeneration }) => {
  const store = createMaintenanceEvidenceStore(directory, async () => {}, process.platform === 'win32' ? async () => {} : undefined);
  try {
    await store.requireExit(stamp);
    process.send?.('verified');
  } catch {
    process.send?.('deferred');
  }
});

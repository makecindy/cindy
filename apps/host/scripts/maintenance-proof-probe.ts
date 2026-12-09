import { createMaintenanceEvidenceStore, type MaintenanceGeneration } from '../src/maintenance-exit-proof.js';

process.on('message', async ({ directory, stamp }: { directory: string; stamp: MaintenanceGeneration }) => {
  const store = createMaintenanceEvidenceStore(directory, async () => {});
  try {
    await store.requireExit(stamp);
    process.send?.('verified');
  } catch {
    process.send?.('deferred');
  }
});

import { resolveHostDataDir } from './profile-path.mjs';
import { openHostBrowser } from './browser-open.mjs';

try {
  await openHostBrowser(resolveHostDataDir());
  console.log('Opened Cindy Host in your browser.');
} catch {
  console.error('Cannot open Cindy Host. Start it first and use the same CINDY_HOST_DATA_DIR.');
  process.exitCode = 1;
}

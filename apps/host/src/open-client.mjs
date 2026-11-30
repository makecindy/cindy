import { resolveHostDataDir } from './profile-path.mjs';
import { openHostBrowser } from './browser-open.mjs';

// Pair through the owner-only profile token. Neither the token nor the temporary
// browser code goes to stdout, disk, query parameters or the referrer header.
try {
  const args = process.argv.slice(2);
  let remoteUrl;
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--url') throw new Error('usage: pnpm host:open [--url https://host.example]');
    remoteUrl = args[1];
  }
  const link = await openHostBrowser(resolveHostDataDir(), { url: remoteUrl, print: Boolean(remoteUrl) });
  if (link) console.log(link);
  else console.log('Opened Cindy Host in your browser.');
} catch {
  console.error('Cannot open Cindy Host. Check the URL, start Host, and use the same CINDY_HOST_DATA_DIR.');
  process.exitCode = 1;
}

import { resolveHostDataDir } from './profile-path.mjs';
import { openHostBrowser, validateRemoteWebUrl } from './browser-open.mjs';

// Only explicit --url mode prints the one-use link. The profile token never
// leaves the local pairing request; the code is in a fragment, not a query.
const args = process.argv.slice(2);
let remoteUrl;
if (args.length) {
  const flags = args[0] === '--' ? args.slice(1) : args;
  if (flags.length !== 2 || flags[0] !== '--url') {
    console.error('Usage: pnpm host:open [--url https://host.example]');
    process.exitCode = 1;
  } else {
    try { remoteUrl = validateRemoteWebUrl(flags[1]); }
    catch {
      console.error('Remote URL must be an HTTPS origin.');
      process.exitCode = 1;
    }
  }
}
if (!process.exitCode) {
  try {
    const link = await openHostBrowser(resolveHostDataDir(), { url: remoteUrl, print: Boolean(remoteUrl) });
    if (link) console.log(link);
    else console.log('Opened Cindy Host in your browser.');
  } catch {
    console.error('Cannot open Cindy Host. Start Host and use the same CINDY_HOST_DATA_DIR.');
    process.exitCode = 1;
  }
}

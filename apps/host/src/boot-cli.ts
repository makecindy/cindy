import { writeFileSync } from 'node:fs';
import { formatHostHelp, resolveHelpRequest } from './cli-help.ts';
import { resolveHostRegion } from './profile-path.mjs';

const helpRequest = resolveHelpRequest(process.argv.slice(2));

if (helpRequest) {
  const help = formatHostHelp(helpRequest.topic);
  writeFileSync(help.exitCode === 0 ? 1 : 2, help.text + '\n');
  process.exit(help.exitCode);
}

try {
  resolveHostRegion();
} catch (error) {
  writeFileSync(2, `cindy-host: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

import { writeFileSync } from 'node:fs';
import { formatHostHelp, resolveHelpRequest } from './cli-help.ts';
import { resolveHostRegion } from './profile-path.mjs';
import { hostReleaseRegion } from './runtime-layout.mjs';
import { configureUnattended } from './unattended/cli.ts';

const helpRequest = resolveHelpRequest(process.argv.slice(2));

if (helpRequest) {
  const help = formatHostHelp(helpRequest.topic);
  writeFileSync(help.exitCode === 0 ? 1 : 2, help.text + '\n');
  process.exit(help.exitCode);
}

export let unattended: ReturnType<typeof configureUnattended> | undefined;
try {
  resolveHostRegion();
  if (process.argv[2] === 'unattended') unattended = configureUnattended(hostReleaseRegion());
} catch (error) {
  writeFileSync(2, `cindy-host: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

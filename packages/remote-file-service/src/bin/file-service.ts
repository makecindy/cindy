import {
  FILE_SERVICE_BUNDLE_VERSION,
  FILE_SERVICE_SCHEMA_VERSION,
} from '../protocol.js';
import { runFileService } from '../server.js';

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return undefined;
}

if (process.argv.includes('--version')) {
  process.stdout.write(
    `${JSON.stringify({
      bundleVersion: FILE_SERVICE_BUNDLE_VERSION,
      schemaVersion: FILE_SERVICE_SCHEMA_VERSION,
    })}\n`,
  );
  process.exit(0);
}

void runFileService(process.stdin, process.stdout, {
  rgPath: argValue('--rg'),
}).then(() => {
  process.exit(0);
});

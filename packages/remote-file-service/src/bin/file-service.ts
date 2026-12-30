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

process.stderr.on('error', () => {});

const shutdownController = new AbortController();
let signaled = false;
const onSignal = (sig: NodeJS.Signals): void => {
  if (signaled) {
    process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143);
  }
  signaled = true;
  shutdownController.abort();
};
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.once(sig, () => onSignal(sig));
}

void runFileService(process.stdin, process.stdout, {
  rgPath: argValue('--rg'),
  signal: shutdownController.signal,
}).then(() => {
  if (
    process.stdout.destroyed ||
    process.stdout.writableEnded ||
    process.stdout.writableLength === 0
  ) {
    process.exit(0);
  }
  process.stdout.once('error', () => process.exit(0));
  process.stdout.end(() => process.exit(0));
});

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
const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
const onSignal = (): void => {
  for (const sig of signals) process.removeListener(sig, onSignal);
  shutdownController.abort();
};
for (const sig of signals) process.on(sig, onSignal);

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

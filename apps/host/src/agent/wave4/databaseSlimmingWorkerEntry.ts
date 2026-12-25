import fs from 'node:fs';
import { runDbSlimmingMaintenance } from '../../../../desktop/src/main/localDb/dbSlimmingMaintenance.js';
import type {
  DbSlimmingProcessCommand,
  DbSlimmingProcessInput,
  DbSlimmingProcessMessage,
} from '../../../../desktop/src/main/localDb/dbSlimmingProcessProtocol.js';

if (typeof process.send !== 'function') {
  throw new Error('host database cleanup worker requires a Node IPC channel');
}

const send = process.send.bind(process);
let started = false;
let releaseCommit: (() => void) | null = null;

function post(message: DbSlimmingProcessMessage): void {
  send(message);
}

function postTerminal(message: DbSlimmingProcessMessage): void {
  send(message, () => {
    process.exit(0);
  });
}

function postLog(level: 'info' | 'warn' | 'error', message: string, meta?: unknown): void {
  try {
    post({ type: 'log', level, message, meta });
  } catch {
    post({ type: 'log', level, message });
  }
}

async function run(input: DbSlimmingProcessInput): Promise<void> {
  await runDbSlimmingMaintenance({
    ...input,
    loadVectorExtension: (db) => {
      if (!input.sqliteVecExtensionPath || !fs.existsSync(input.sqliteVecExtensionPath)) {
        return false;
      }
      try {
        db.loadExtension(input.sqliteVecExtensionPath);
        return true;
      } catch (error) {
        postLog('warn', 'host database cleanup worker could not load sqlite-vec', {
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    onProgress: (progress) => post({ type: 'progress', progress }),
    beforeReplacement: () =>
      new Promise<void>((resolve) => {
        releaseCommit = resolve;
        post({ type: 'commit-ready' });
      }),
    log: {
      info: (message, meta) => postLog('info', message, meta),
      warn: (message, meta) => postLog('warn', message, meta),
      error: (message, meta) => postLog('error', message, meta),
    },
  }).then(
    (outcome) => postTerminal({ type: 'result', outcome }),
    (error) =>
      postTerminal({
        type: 'error',
        error: {
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
      }),
  );
}

process.on('message', (raw: unknown) => {
  const command = raw as Partial<DbSlimmingProcessCommand> | undefined;
  if (command?.type === 'commit') {
    const resolve = releaseCommit;
    releaseCommit = null;
    resolve?.();
    return;
  }
  if (command?.type !== 'start' || started || !command.input) return;
  started = true;
  void run(command.input);
});

process.once('disconnect', () => process.exit(0));
post({ type: 'ready' });

import { fork, type Serializable } from 'node:child_process';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

export function startHostImportProbe(entry: string = hostRuntimeLayout().sessionImportProbe) {
  const child = fork(entry, [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: entry.endsWith('.cjs') ? [] : process.execArgv,
    env: { ...process.env, CINDY_SESSION_IMPORT_PROBE: '1' },
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  return Object.assign(child, { closed, postMessage: (data: Serializable) => child.send(data) });
}

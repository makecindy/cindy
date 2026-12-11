import { createRequire } from 'node:module';

import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from 'node-pty';

const requireFromHere = createRequire(import.meta.url);

let cached: typeof import('node-pty') | null = null;

function loadNodePty(): typeof import('node-pty') {
  if (cached) return cached;
  cached = requireFromHere('node-pty') as typeof import('node-pty');
  return cached;
}

export type PtySpawnFn = (
  command: string,
  args: string[],
  options: IPtyForkOptions | IWindowsPtyForkOptions,
) => IPty;

export const defaultPtySpawn: PtySpawnFn = (command, args, options) => {
  return loadNodePty().spawn(command, args, options);
};

interface SystemConptyAgent {
  _useConpty: boolean;
  _useConptyDll: boolean;
  inSocket: { destroy(): void };
  _conoutSocketWorker: { dispose(): void };
}

export function releaseWindowsPtyOnExit(pty: IPty): void {
  const agent = (pty as IPty & { _agent?: SystemConptyAgent })._agent;
  if (!agent?._useConpty || agent._useConptyDll !== false) return;
  const subscription = pty.onExit(() => {
    subscription.dispose();
    agent.inSocket.destroy();
    agent._conoutSocketWorker.dispose();
  });
}

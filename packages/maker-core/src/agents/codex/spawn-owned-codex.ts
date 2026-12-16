import {
  spawn,
  type ChildProcess,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
  type SpawnOptionsWithStdioTuple,
  type StdioNull,
  type StdioPipe,
} from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Duplex, Readable, Writable } from 'node:stream';

const WATCH_OWNER_AND_EXEC = `
set +m
(
  IFS= read -r owner_finished <&3
  command kill -KILL 0
) </dev/null >/dev/null 2>&1 &
printf '%s\\n' "$!" >&3
exec "$@" 3<&-
`;

export interface OwnedCodexInvocation {
  readonly binary: string;
  readonly firstArg: string | undefined;
}

const ownerGuards = new WeakMap<ChildProcess, { pid?: number; invocation: OwnedCodexInvocation }>();

export function getCodexOwnerGuard(child: ChildProcess): Readonly<{ pid?: number }> | undefined {
  return ownerGuards.get(child);
}

export function getOwnedCodexInvocation(child: ChildProcess): OwnedCodexInvocation | undefined {
  return ownerGuards.get(child)?.invocation;
}

export function spawnOwnedCodex(
  binary: string, args: string[], options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe>,
): ChildProcessWithoutNullStreams;
export function spawnOwnedCodex(
  binary: string, args: string[], options: SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioNull>,
): ChildProcessByStdio<Writable, Readable, null>;
export function spawnOwnedCodex(binary: string, args: string[], options: SpawnOptions): ChildProcess;
export function spawnOwnedCodex(binary: string, args: string[], options: SpawnOptions): ChildProcess {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return spawn(binary, args, options);
  }

  const stdio = Array.isArray(options.stdio)
    ? options.stdio.slice(0, 3)
    : Array(3).fill(options.stdio ?? 'pipe');
  const child = spawn('/bin/sh', ['-c', WATCH_OWNER_AND_EXEC, 'cindy-codex', binary, ...args], {
    ...options,
    detached: true,
    shell: false,
    stdio: [...stdio, 'pipe'],
  });
  const ownerChannel = child.stdio[3] as Duplex;
  const guard: { pid?: number; invocation: OwnedCodexInvocation } = { invocation: { binary, firstArg: args[0] } };
  ownerGuards.set(child, guard);
  const handshake = createInterface({ input: ownerChannel });
  handshake.on('error', () => handshake.close());
  ownerChannel.on('error', () => {});
  handshake.once('line', line => {
    const pid = Number(line);
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== child.pid) guard.pid = pid;
    handshake.close();
  });
  child.once('exit', () => ownerChannel.end());
  return child;
}

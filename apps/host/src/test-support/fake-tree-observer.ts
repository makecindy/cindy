import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const FAKE_TREE_OBSERVER_HELPER = `#!/bin/sh
ctrl() { printf '%s' "$1" >&4; }
nl='
'
helper=$$
case "$FAKE_MODE" in
  exit-first-split)
    "$@" & root=$!
    ctrl "{\\"event\\":\\"spawned\\",\\"pid\\":$root}$nl"
    wait $root
    ctrl "{\\"event\\":\\"root_exited\\",\\"code\\":0}$nl"
    ( while kill -0 $helper 2>/dev/null; do sleep 0.2; done
      ctrl '{"event":"tree_'
      ctrl "empty\\"}$nl" ) &
    exit 0 ;;
  no-newline)
    "$@" & root=$!
    ctrl "{\\"event\\":\\"spawned\\",\\"pid\\":$root}$nl"
    wait $root
    ctrl "{\\"event\\":\\"root_exited\\",\\"code\\":0}$nl"
    ctrl '{"event":"tree_empty"}'
    exit 0 ;;
  missing-tail)
    "$@" & root=$!
    ctrl "{\\"event\\":\\"spawned\\",\\"pid\\":$root}$nl"
    wait $root
    ctrl "{\\"event\\":\\"root_exited\\",\\"code\\":0}$nl"
    exit 0 ;;
  null-tail)
    "$@" & root=$!
    ctrl "{\\"event\\":\\"spawned\\",\\"pid\\":$root}$nl"
    wait $root
    ctrl "{\\"event\\":\\"root_exited\\",\\"code\\":0}$nl"
    ctrl "null$nl"
    exit 0 ;;
  corrupt-tail)
    "$@" & root=$!
    ctrl "{\\"event\\":\\"spawned\\",\\"pid\\":$root}$nl"
    wait $root
    ctrl "{\\"event\\":\\"root_exited\\",\\"code\\":0}$nl"
    ctrl "{\\"event\\":\\"tree_em$nl"
    exit 0 ;;
  never-closes)
    "$@" & root=$!
    ctrl "{\\"event\\":\\"spawned\\",\\"pid\\":$root}$nl"
    wait $root
    ctrl "{\\"event\\":\\"root_exited\\",\\"code\\":0}$nl"
    ( while [ -d "$FAKE_HOLD" ]; do sleep 0.2; done ) 2>/dev/null &
    exit 0 ;;
  wrong-pid)
    "$@" & root=$!
    /usr/bin/true & ghost=$!
    wait $ghost
    ctrl "{\\"event\\":\\"spawned\\",\\"pid\\":$ghost}$nl"
    wait $root
    ctrl "{\\"event\\":\\"root_exited\\",\\"code\\":1}$nl"
    ctrl "{\\"event\\":\\"tree_empty\\"}$nl"
    exit 0 ;;
  lost-before-spawn)
    "$@" & root=$!
    ctrl "{\\"event\\":\\"lost\\",\\"reason\\":\\"fake_lost\\"}$nl"
    wait $root ;;
  silent)
    "$@" & root=$!
    wait $root ;;
esac
`;

export function writeFakeTreeObserverHelper(dir: string): string {
  const helperBin = path.join(dir, 'fake-tree-observer.sh');
  fs.writeFileSync(helperBin, FAKE_TREE_OBSERVER_HELPER, { mode: 0o700 });
  return helperBin;
}

export async function watchReleaseProbe() {
  const connected = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<void>();
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      received += chunk;
      if (received.includes('\n')) connected.resolve(received.trim());
    });
    socket.on('error', () => {});
    socket.once('close', () => closed.resolve());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Probe watch failed to bind');
  return {
    port: String(address.port),
    async exited(markerDir: string, boundMs: number): Promise<{ nonce: string; exit: unknown } | null> {
      const signal = AbortSignal.timeout(boundMs);
      const timedOut = once(signal, 'abort').then(() => null);
      const nonce = await Promise.race([connected.promise, timedOut]);
      if (nonce === null) return null;
      if (await Promise.race([closed.promise.then(() => true), timedOut]) === null) return null;
      const marker = path.join(markerDir, `${nonce}.exit`);
      return { nonce, exit: fs.existsSync(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')) : null };
    },
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      for (const socket of sockets) socket.destroy();
    }),
  };
}

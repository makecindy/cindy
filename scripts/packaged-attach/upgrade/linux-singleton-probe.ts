import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { until } from '../run-dir.mts';
import { inside } from './linux-sources.ts';

const holder = String.raw`
import json, os, selectors, shutil, socket, struct, sys, tempfile
lock, cookie, scratch = sys.argv[1:4]
tmp = tempfile.mkdtemp(dir=scratch)
server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
server.bind(os.path.join(tmp, 'S'))
server.listen(8)
os.symlink(cookie, os.path.join(tmp, 'SingletonCookie'))
links = {'SingletonLock': '%s-%d' % (socket.gethostname(), os.getpid()), 'SingletonCookie': cookie, 'SingletonSocket': os.path.join(tmp, 'S')}
for name, target in links.items(): os.symlink(target, os.path.join(lock, name))
print(json.dumps({'holder': os.getpid()}), flush=True)
events = selectors.DefaultSelector()
for source in (server, sys.stdin): events.register(source, selectors.EVENT_READ)
while True:
    ready = [key.fileobj for key, _ in events.select()]
    if sys.stdin in ready and not sys.stdin.readline(): break
    if server not in ready: continue
    conn, _ = server.accept()
    peer = struct.unpack('3i', conn.getsockopt(socket.SOL_SOCKET, 17, 12))[0] if sys.platform.startswith('linux') else struct.unpack('i', conn.getsockopt(0, 2, 4))[0]
    conn.settimeout(5); data = b''
    try:
        while len(data) < 1 << 20 and (chunk := conn.recv(65536)): data += chunk
    except OSError: pass
    print(json.dumps({'peer': peer, 'message': data.decode('utf-8', 'replace').split('\0')}), flush=True)
    try: conn.sendall(b'ACK')
    except OSError: pass
    conn.close()
for name, target in links.items():
    own = os.path.join(lock, name)
    if os.path.islink(own) and os.readlink(own) == target: os.unlink(own)
shutil.rmtree(tmp)
`;

export async function holdSingleton(lockDir: string, scratch: string, image = 'python3') {
  const [lock, tmp] = await Promise.all([realpath(lockDir), realpath(scratch)]);
  assert.ok(lock !== tmp && !inside(lock, tmp) && !inside(tmp, lock), 'probe scratch overlaps the lock scope');
  const child = spawn(image, ['-I', '-c', holder, lock, 'cindy-probe-' + process.pid, tmp], { stdio: ['pipe', 'pipe', 'ignore'] });
  const hits: { peer: number; message: string[] }[] = [], live = () => child.exitCode === null && child.signalCode === null;
  let pid = 0, failed = false;
  child.once('error', () => { failed = true; });
  createInterface({ input: child.stdout! }).on('line', line => {
    const value = JSON.parse(line);
    if (Number.isSafeInteger(value.holder)) pid = value.holder;
    else if (Number.isSafeInteger(value.peer) && value.peer > 0 && Array.isArray(value.message)) hits.push(value);
  });
  await until('singleton holder', Date.now() + 10_000, () => { assert.ok(!failed && live(), 'singleton holder exited'); return pid || undefined; }, 20);
  assert.equal(pid, child.pid);
  return {
    pid, hits,
    next: (count: number, deadline: number) => until('singleton hit', deadline, () => hits[count - 1], 20),
    async release() {
      child.stdin!.end();
      assert.equal(await until('singleton cleanup', Date.now() + 10_000, () => live() ? undefined : child.exitCode, 20), 0, 'singleton cleanup failed');
    },
  };
}

export async function probeSingleton(hold: Awaited<ReturnType<typeof holdSingleton>>, launch: () => ChildProcess) {
  const seen = hold.hits.length, started = performance.now(), child = launch();
  const exited = await until('probe exit', Date.now() + 10_000, () => child.exitCode ?? child.signalCode ?? undefined, 20).then(() => true, () => false);
  const alive = exited ? (performance.now() - started) / 1000 : Infinity;
  if (!exited) child.kill('SIGKILL');
  const hit = await hold.next(seen + 1, Date.now() + 1000).catch(() => undefined);
  return { peer: hit?.peer ?? 0, attempt: child.pid!, alive };
}

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { bufferedHelperScript } from './windows-working-set-buffer.mjs';

export async function createBufferClient(outDir) {
  if (process.platform !== 'win32') throw Error('unsupported-platform');
  const script = bufferedHelperScript(), scratch = path.join(outDir, 'highfreq-scratch');
  await mkdir(scratch);
  await writeFile(path.join(outDir, 'highfreq-helper.ps1'), script, { flag: 'wx' });
  const basics = new Set(['PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROCESSOR_ARCHITECTURE']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => basics.has(key.toUpperCase())));
  Object.assign(env, { HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch, TEMP: scratch, TMP: scratch });
  const launchedAt = performance.now();
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  let queue = [], waiters = [], exited = false, stderrBytes = 0;
  const stderrHash = createHash('sha256');
  child.stderr.on('data', b => { stderrBytes += b.length; stderrHash.update(b); });
  const exit = new Promise(resolve => {
    child.once('error', () => { exited = true; while (waiters.length) waiters.shift().reject(Error('helper-spawn-failed')); resolve({ code: null, spawnFailed: true }); });
    child.once('exit', (code, signal) => {
      exited = true; while (waiters.length) waiters.shift().reject(Error('helper-exited'));
      resolve({ code, signal });
    });
  });
  createInterface({ input: child.stdout }).on('line', line => {
    let value;
    try { if (line.length > 16 * 1024 * 1024) throw Error(); value = JSON.parse(line); }
    catch { value = { protocolError: true }; }
    if (waiters.length) waiters.shift().resolve(value); else queue.push(value);
  });
  const next = () => {
    if (queue.length) return Promise.resolve(queue.shift());
    if (exited) return Promise.reject(Error('helper-exited'));
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  };
  async function bound(promise) {
    let timer; try { return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('helper-timeout')), 10000);
    })]); } finally { clearTimeout(timer); }
  }
  let chain = Promise.resolve();
  const receipt = { pid: child.pid, scriptSha256: createHash('sha256').update(script).digest('hex') };
  let closePromise;
  async function closeOnce() {
    if (!exited) { child.stdin.end(JSON.stringify({ op: 'shutdown' }) + '\n'); }
    let result;
    try { result = await bound(exit); }
    catch { child.kill(); result = await bound(exit); receipt.forcedTermination = true; }
    return { ...receipt, ...result, stderrBytes, stderrSha256: stderrHash.digest('hex'), exited };
  }
  const close = () => closePromise ??= closeOnce();
  try {
    receipt.ready = await bound(next()); receipt.startupWallMs = performance.now() - launchedAt;
    if (receipt.ready.type !== 'ready') throw Error('helper-protocol-invalid');
  } catch (error) { await close(); throw error; }
  return { receipt, close,
    query(request) {
      const operation = chain.then(async () => {
        if (exited) throw Error('helper-exited');
        const beforeMs = performance.now();
        child.stdin.write(JSON.stringify(request) + '\n');
        const result = await bound(next()); const afterMs = performance.now();
        if (result.protocolError) throw Error('helper-protocol-invalid');
        return { result, beforeMs, afterMs };
      });
      // A failed RPC cannot leave later requests reading a stale response.
      chain = operation.catch(error => { child.kill(); throw error; });
      chain.catch(() => {});
      return operation;
    },
  };
}

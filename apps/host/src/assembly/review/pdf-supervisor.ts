import { execFile, fork, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { createPdfWorkspace, pdfEnvironment, pdfWorkspace } from './pdf-workspace.ts';
import { Worker } from 'node:worker_threads';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const workerFile = new URL(import.meta.url.endsWith('.ts') ? './pdf-worker.ts' : './review-pdf-worker.mjs', import.meta.url);
if (process.argv[2] === '--parser') {
  serveParser();
} else {
  await supervise();
}

function serveParser() {
  const exit = () => process.kill(process.pid, 'SIGKILL');
  process.once('disconnect', exit);
  if (!process.connected) { exit(); return; }
  process.once('message', request => {
    const parser = new Worker(workerFile, {
      workerData: request, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 24 },
    });
    parser.once('message', reply => {
      if (process.connected) process.send?.(reply);
    });
    parser.once('error', exit);
    parser.once('exit', code => { if (code !== 0) exit(); });
  });
}

async function supervise() {
  const deadline = Number(process.argv[2]);
  const { cwd, recordWorker, remove, recordCleanupFailure } = process.argv[3]
    ? pdfWorkspace(process.argv[3], JSON.parse(process.argv[4]!))
    : await createPdfWorkspace();
  const worker = fork(new URL(import.meta.url), ['--parser'], {
    cwd, env: { ...pdfEnvironment(cwd), DISABLE_SYSTEM_FONTS_LOAD: '1' }, execArgv: ['--max-old-space-size=128', '--max-semi-space-size=8'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced',
  });
  let finished = false;
  let delivered = false;
  let ready = false;
  let stopSampler: (() => void) | undefined;
  let samplerClosed: Promise<void> | undefined;
  let recorded: Promise<void> | undefined;
  let reply: unknown;
  const timeout = setTimeout(() => stop('PDF extraction timed out'), Math.max(1, deadline - Date.now()));
  let next: NodeJS.Timeout | undefined;

  function stop(reason?: string) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    clearTimeout(next);
    if (reason) reply = { ok: false, error: reason };
    stopSampler?.();
    worker.kill('SIGKILL');
  }

  process.on('disconnect', () => stop('Review owner exited'));
  process.on('message', request => {
    if (finished || delivered || !ready || !worker.connected) return;
    if (!request || typeof request !== 'object') { stop('Invalid PDF request'); return; }
    delivered = true;
    worker.send(request, error => { if (error) stop('PDF input delivery failed'); });
  });
  worker.on('error', () => stop('PDF worker failed'));
  worker.once('message', value => {
    if (finished) return;
    reply = value;
    stop();
  });
  worker.on('close', async () => {
    stop('PDF worker exited');
    await Promise.all([samplerClosed, recorded]);
    try {
      await remove();
    } catch (error) {
      await recordCleanupFailure(worker.pid, error).catch(() => {});
      reply = { ok: false, error: 'PDF workspace cleanup failed' };
    }
    if (process.connected) process.send?.(reply, () => { if (process.connected) process.disconnect?.(); });
  });

  function acceptSample(bytes: number) {
    if (finished) return;
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > 256 * 1024 * 1024) {
      stop('PDF worker memory limit or invalid reading');
      return;
    }
    if (!ready && process.connected) {
      ready = true;
      process.send?.({ ready: true, parserPid: worker.pid }, (error: Error | null) => { if (error) stop('Review owner exited'); });
    }
  }

  function sampleWindows(pid: number) {
    const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = "$ErrorActionPreference='Stop'; $parser=[Diagnostics.Process]::GetProcessById(" + pid +
      '); $null=$parser.Handle; while(!$parser.HasExited){$parser.Refresh(); [Console]::WriteLine($parser.WorkingSet64); [Threading.Thread]::Sleep(100)}';
    const sampler = spawn(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
    stopSampler = () => { sampler.kill('SIGKILL'); };
    samplerClosed = new Promise(resolve => sampler.once('close', () => { resolve(); stop('PDF memory sampler exited'); }));
    sampler.once('error', () => stop('PDF worker memory is unavailable'));
    const unavailable = () => stop('PDF worker memory sampling timed out');
    createInterface({ input: sampler.stdout }).on('line', line => {
      if (finished) return;
      clearTimeout(next);
      next = setTimeout(unavailable, 500);
      acceptSample(Number(line));
    });
  }

  async function sample() {
    const started = performance.now();
    try {
      const pid = worker.pid;
      if (!pid) throw new Error('No PDF worker');
      let bytes: number;
      if (process.platform === 'linux') {
        const status = await readFile('/proc/' + pid + '/status', 'utf8');
        bytes = Number(/^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1]) * 1024;
      } else if (process.platform === 'win32') {
        sampleWindows(pid);
        return;
      } else if (process.platform === 'darwin') {
        bytes = Number((await exec('/bin/ps', ['-p', String(pid), '-o', 'rss='], { timeout: 500 })).stdout.trim()) * 1024;
      } else throw new Error('Unsupported platform');
      acceptSample(bytes);
      if (!finished) next = setTimeout(sample, Math.max(0, 100 - (performance.now() - started)));
    } catch {
      stop('PDF worker memory is unavailable');
    }
  }

  if (!process.connected) stop('Review owner exited');
  else worker.once('spawn', () => {
    recorded = recordWorker(worker.pid!).then(() => { if (!finished) void sample(); }, () => stop('PDF worker identity unavailable'));
  });
}

import { execFile, fork, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createPdfWorkspace, pdfEnvironment, pdfWorkspace } from './pdf-workspace.ts';
import { pdfWindowsCommand, pdfWindowsProcessScript, readPdfParserState, sampleWindowsPdfParser } from './pdf-process.ts';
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
  let creationId: string | undefined;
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
      if (!creationId) { stop('PDF worker identity unavailable'); return; }
      ready = true;
      process.send?.({ ready: true, parserPid: worker.pid, creationId }, (error: Error | null) => { if (error) stop('Review owner exited'); });
    }
  }

  function sampleWindows(pid: number) {
    const { shell, args } = pdfWindowsCommand(pdfWindowsProcessScript(pid) +
      'while(!$parser.HasExited){$parser.Refresh(); [Console]::WriteLine("$created " + $parser.WorkingSet64); [Threading.Thread]::Sleep(100)}');
    const sampler = spawn(shell, args, {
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
      const match = /^(\d{1,19}) (\d+)$/.exec(line);
      if (!match || (creationId && match[1] !== creationId)) { stop('PDF worker identity unavailable'); return; }
      creationId = match[1];
      acceptSample(Number(match[2]));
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
        if (/^State:\s+Z(?:\s|$)/m.test(status)) return;
        const rss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
        if (!rss) {
          const state = await readPdfParserState(pid);
          if (state === 'gone' || state?.stopped || state?.exiting) return;
        }
        const rssKb = Number(rss?.[1]);
        if (!Number.isSafeInteger(rssKb) || rssKb <= 0) return;
        bytes = rssKb * 1024;
      } else if (process.platform === 'win32') {
        const sampled = sampleWindowsPdfParser(pid);
        if (sampled === 'unavailable') {
          sampleWindows(pid);
          return;
        }
        if (sampled === 'exited') return;
        if (sampled === 'unreadable') throw new Error('PDF worker memory is unavailable');
        if (creationId && sampled.creationId !== creationId) {
          stop('PDF worker identity unavailable');
          return;
        }
        creationId = sampled.creationId;
        bytes = sampled.workingSetBytes;
      } else if (process.platform === 'darwin') {
        const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'stat=,rss='], { timeout: 500 });
        const row = /^([?DIRSTUZ][+<>AELNSsVWX]*)[ \t]+(\d+)$/.exec(stdout.trim());
        const state = row?.[1];
        if (state?.includes('E') || state?.startsWith('Z') || state?.startsWith('?')) return;
        bytes = Number(row?.[2]) * 1024;
      } else throw new Error('Unsupported platform');
      if (worker.exitCode !== null || worker.signalCode !== null) return;
      acceptSample(bytes);
      if (!finished) next = setTimeout(sample, Math.max(0, 100 - (performance.now() - started)));
    } catch {
      if (worker.exitCode !== null || worker.signalCode !== null) return;
      try { if (worker.pid) process.kill(worker.pid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      }
      stop('PDF worker memory is unavailable');
    }
  }

  if (!process.connected) stop('Review owner exited');
  else worker.once('spawn', () => {
    recorded = recordWorker(worker.pid!).then(async () => {
      if (process.platform === 'darwin' || process.platform === 'linux') {
        const state = await readPdfParserState(worker.pid!);
        if (!state || state === 'gone' || state.stopped) { stop('PDF worker identity unavailable'); return; }
        creationId = state.creationId;
      }
      if (!finished) void sample();
    }).catch(() => stop('PDF worker identity unavailable'));
  });
}

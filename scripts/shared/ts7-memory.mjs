import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { isWorkBudgetCI } from './local-work-budget.mjs';

const exec = promisify(execFile);
const MiB = 1024 ** 2;

export function checkBudgetMb(args, env, memory, platform = process.platform) {
  if (platform !== 'darwin' || isWorkBudgetCI(env) || !memory) return 0;
  const noEmit = args.indexOf('--noEmit');
  if (noEmit < 0 || args[noEmit + 1] === 'false' || args.some(arg => ['--watch', '-w'].includes(arg))) return 0;
  const override = env.CINDY_TYPECHECK_FOOTPRINT_MB;
  if (/^\d+$/.test(override) && Number.isSafeInteger(Number(override))) return Number(override);
  return memory <= 16 * 1024 * MiB ? Math.floor(memory / (2 * MiB)) : 0;
}

export function parseTopMemoryMb(output, pid) {
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+(?:\.\d+)?)([BKMG])?[-+]?\s*$/.exec(line);
    if (match && Number(match[1]) === pid) {
      const factor = { B: 1 / MiB, K: 1 / 1024, M: 1, G: 1024 }[match[3] ?? 'B'];
      return Number(match[2]) * factor;
    }
  }
  return null;
}

async function readFootprint(pid, signal) {
  const { stdout } = await exec('/usr/bin/top', ['-l', '1', '-pid', String(pid), '-stats', 'pid,mem'], {
    timeout: 5000, signal, env: { LC_ALL: 'C' },
  });
  return parseTopMemoryMb(stdout, pid);
}

export async function runGuardedCheck(exe, args, {
  cwd, env, captureStdout, budgetMb, read = readFootprint, intervalMs = 2500, report = console.error,
}) {
  const child = spawn(exe, args, { cwd, env, stdio: ['ignore', captureStdout ? 'pipe' : 'inherit', 'inherit'] });
  const controller = new AbortController();
  let timer;
  let failures = 0;
  let stopped = false;
  let outputBytes = 0;
  let stdout = '';
  const stop = reason => {
    if (stopped || child.exitCode !== null || child.signalCode !== null) return;
    stopped = true;
    report(`[typecheck] ${reason}，已停止本次检查。请缩小检查范围或移至 CI。`);
    child.kill('SIGKILL');
  };
  child.stdout?.setEncoding('utf8').on('data', chunk => {
    if (stopped) return;
    outputBytes += Buffer.byteLength(chunk);
    if (outputBytes > 256 * MiB) return stop('检查输出过大');
    stdout += chunk;
  });
  const sample = async () => {
    const mb = await read(child.pid, controller.signal).catch(() => null);
    if (controller.signal.aborted || stopped || child.exitCode !== null || child.signalCode !== null) return;
    failures = mb === null ? failures + 1 : 0;
    if (failures >= 2) return stop('连续两次无法读取 macOS 进程内存');
    if (mb !== null && mb >= budgetMb) return stop(`tsc 占用 ${Math.ceil(mb)} MiB，达到预算 ${budgetMb} MiB`);
    timer = setTimeout(sample, intervalMs);
  };
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    timer = setTimeout(sample, intervalMs);
    const [status, signal] = await once(child, 'close');
    return { status: stopped ? 1 : status, signal: stopped ? null : signal, stdout };
  } finally {
    clearTimeout(timer);
    controller.abort();
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

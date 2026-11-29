// Temporary, Windows-CI-only follow-up for the companion fixture. Node's
// full native report produced heap-corruption failures in otherwise passing
// files, so observe these resources without calling the report API.
import { ChildProcess, execFileSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import { MessageChannel } from 'node:worker_threads';

const { stop: stopEsbuild } = createRequire(import.meta.url)('esbuild');

function line(phase, extra = {}) {
  writeSync(2, '[host-ci-handles] ' + JSON.stringify({ phase, pid: process.pid, ...extra }) + '\n');
}

export function initialize({ port }) {
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    const result = spawn.call(this, options);
    if (!this.pid || !/esbuild\.exe$/i.test(this.spawnfile)
        || !this.spawnargs.some(arg => /^--service=\d+\.\d+\.\d+$/.test(arg))) return result;
    const childPid = this.pid;
    line('loader-esbuild-spawned', { childPid });
    this.once('exit', (exitCode, signal) => line('loader-esbuild-exited', { childPid, exitCode, signal }));
    this.once('close', () => line('loader-esbuild-closed', { childPid }));
    return result;
  };

  port.once('message', async () => {
    await stopEsbuild();
    line('loader-esbuild-stop-returned');
  });
  port.unref();
}

function observe(phase) {
  const command = '$rows = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = ' + process.pid
    + '" -Property ProcessId,Name | Where-Object { $_.ProcessId -ne $PID }); '
    + '$rows | Select-Object ProcessId,Name | ConvertTo-Json -Compress';
  let children;
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 4096, windowsHide: true }).trim();
    children = output ? [JSON.parse(output)].flat() : [];
  } catch (error) {
    children = { error: typeof error.code === 'string' ? error.code : 'probe failed' };
  }
  line(phase, { children, resources: process.getActiveResourcesInfo() });
}

export async function installFileDiagnostics() {
  const { after } = await import('node:test');
  const { port1, port2 } = new MessageChannel();
  register(import.meta.url, { data: { port: port2 }, transferList: [port2] });
  port1.unref();
  const later = (fn, delay = 6_000) => setTimeout(fn, delay).unref();

  after(() => {
    line('file-end');
    later(() => {
      observe('stalled');
      port1.postMessage('stop-loader-esbuild');
      later(async () => {
        observe('after-loader-stop');
        await stopEsbuild();
        line('test-esbuild-stop-returned');
        later(() => {
          observe('after-test-esbuild-stop');
          const input = process.stdin;
          if (!input.destroyed) {
            input.once('close', () => line('stdin-closed'));
            line('stdin-close-requested', { flowing: input.readableFlowing });
            input.destroy();
          }
          later(() => observe('after-stdin-close'));
        });
      });
    }, 45_000);
  });
  process.once('beforeExit', exitCode => line('before-exit', { exitCode }));
}

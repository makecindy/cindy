import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const addon = process.env.CINDY_TEST_UTILITY_JOB_ADDON ?? resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node');

it.skipIf(process.platform !== 'win32')('assigns a worker only after the host acknowledges its open handle', async () => {
  const requireNative = createRequire(resolve('package.json'));
  const { UtilityJob } = requireNative(addon) as { UtilityJob: new () => {
    handle: string; activeProcesses(): number; containsOnlyProcess(pid: number): boolean; terminate(code: number): void; release(): boolean;
  } };
  const job = new UtilityJob();
  const source = `
    const { UtilityJobHost } = require(process.env.ADDON);
    const host = new UtilityJobHost(Number(process.env.HOST_PID));
    process.send('opened');
    process.on('message', message => {
      if (message.type === 'ack') {
        host.join(message.handle);
        process.send('joined');
      }
    });
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['-e', source], {
    env: { ...process.env, ADDON: addon, HOST_PID: String(process.pid) },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const messages: unknown[] = [];
  child.on('message', message => messages.push(message));
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  try {
    await expect.poll(() => messages.includes('opened'), { timeout: 5000 }).toBe(true);
    expect(job.activeProcesses()).toBe(0);
    child.send({ type: 'ack', handle: job.handle });
    await expect.poll(() => messages.includes('joined'), { timeout: 5000 }).toBe(true);
    expect(job.activeProcesses()).toBe(1);
    expect(job.containsOnlyProcess(child.pid!)).toBe(true);
    expect(job.containsOnlyProcess(process.pid)).toBe(false);
    expect(job.release()).toBe(false);
    job.terminate(1);
    await exited;
    await expect.poll(() => job.activeProcesses(), { timeout: 5000 }).toBe(0);
    expect(job.release()).toBe(true);
  } finally {
    child.kill();
    await exited;
    job.release();
  }
}, 15000);

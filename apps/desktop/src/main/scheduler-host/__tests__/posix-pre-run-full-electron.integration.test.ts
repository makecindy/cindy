import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { expect, it, vi } from 'vitest';

it.skipIf((process.platform !== 'linux' && process.platform !== 'darwin') || process.env.CINDY_POSIX_ELECTRON_INTEGRATION !== '1')('runs POSIX hook process group lifecycle in Electron', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-posix-hook-'));
  const nativeDir = join(dir, 'native/posix-process-group/dist', `${process.platform}-${process.arch}`);
  const addon = resolve('native/posix-process-group/dist', `${process.platform}-${process.arch}`, 'cindy-posix-process-group.node');
  const launcherDir = join(dir, 'native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`);
  const launcher = resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher');
  const pidFile = join(dir, 'pid');
  const marker = join(dir, 'marker');
  const resultFile = join(dir, 'result.json');
  const hook = join(dir, 'hook.cjs');
  const entry = join(dir, 'main.ts');
  try {
    mkdirSync(nativeDir, { recursive: true });
    copyFileSync(addon, join(nativeDir, 'cindy-posix-process-group.node'));
    mkdirSync(launcherDir, { recursive: true });
    copyFileSync(launcher, join(launcherDir, 'cindy-posix-scope-launcher'));
    chmodSync(join(launcherDir, 'cindy-posix-scope-launcher'), 0o755);
    writeFileSync(entry, `
      import { app, utilityProcess } from 'electron';
      import { existsSync, writeFileSync } from 'node:fs';
      import ${JSON.stringify(resolve('src/main/scheduler-host/pre-run-hook.desktop.ts'))};
      import { executePreRunHook } from ${JSON.stringify(resolve('src/main/scheduler-host/pre-run-hook.ts'))};
      app.whenReady().then(async () => {
        if (process.env.TEST_FAIL_HANDSHAKE) {
          const fork = utilityProcess.fork;
          utilityProcess.fork = (...args: Parameters<typeof fork>) => {
            const child = fork(...args);
            const post = child.postMessage.bind(child);
            child.postMessage = (message, ...rest) => post(message?.type === 'group-ack' ? { ...message, nonce: 'invalid' } : message, ...rest);
            return child;
          };
        }
        const controller = new AbortController();
        const timer = process.env.TEST_CANCEL || process.env.TEST_CRASH ? setInterval(() => {
          if (existsSync(${JSON.stringify(pidFile)})) {
            clearInterval(timer);
            if (process.env.TEST_CRASH) process.kill(process.pid, 'SIGKILL');
            else controller.abort();
          }
        }, 10) : undefined;
        const result = await executePreRunHook({ command: ${JSON.stringify(`cindy-node-script "${hook}"`)},
          timeoutMs: 8000, signal: controller.signal,
          stdinPayload: { event: 'schedule-pre-run', scheduleId: 's', scheduleName: 's', runId: 'r', firedAt: 1 } });
        clearInterval(timer);
        writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(result));
        app.exit(0);
      }).catch(error => { console.error(error); app.exit(41); });
      setTimeout(() => app.exit(42), 20000);
    `);
    await build({ entryPoints: [resolve('src/main/cindy-brain/nodeRuntimeWorkerProcess.desktop.ts')], outfile: join(dir, 'nodeRuntimeWorkerProcess.desktop.js'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
    await build({ entryPoints: [entry], outfile: join(dir, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
    const electron = createRequire(resolve('package.json'))('electron') as string;
    const run = (mode: string) => new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
      const child = spawn(electron, [join(dir, 'main.cjs')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined,
        TEST_CANCEL: mode === 'cancel' ? '1' : '', TEST_FAIL_HANDSHAKE: mode === 'failure' ? '1' : '',
        TEST_CRASH: mode === 'crash' ? '1' : '' }, stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', (code, signal) => done({ code, signal }));
    });
    const result = () => JSON.parse(readFileSync(resultFile, 'utf8')) as { status: string; decision: string };
    writeFileSync(hook, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);
    expect(await run('failure')).toEqual({ code: 0, signal: null });
    expect(result().decision).toBe('block');
    expect(existsSync(marker)).toBe(false);
    for (const stdio of ['inherit', 'file']) {
      for (const mode of ['success', 'cancel']) {
        const descendant = 'printf %s "$$" > "$1"; exec /bin/sleep 60';
        const descriptor = stdio === 'file' ? `['ignore',fs.openSync(${JSON.stringify(join(dir, 'output.log'))},'w'),fs.openSync(${JSON.stringify(join(dir, 'error.log'))},'w')]` : JSON.stringify(stdio);
        writeFileSync(hook, `const fs=require('fs');require('child_process').spawn('/bin/sh',['-c',${JSON.stringify(descendant)},'sh',${JSON.stringify(pidFile)}],{stdio:${descriptor}}).unref();const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(pidFile)})){clearInterval(timer);${mode === 'success' ? 'process.exit(0)' : 'setInterval(()=>{},1000)'}}},10)`);
        expect(await run(mode)).toEqual({ code: 0, signal: null });
        expect(result().status).toBe(mode === 'success' ? 'passed' : 'aborted');
        const pid = Number(readFileSync(pidFile, 'utf8'));
        expect(() => process.kill(pid, 0)).toThrow();
        rmSync(pidFile);
      }
    }
    const descendant = 'printf %s "$$" > "$1"; exec /bin/sleep 60';
    writeFileSync(hook, `require('child_process').spawn('/bin/sh',['-c',${JSON.stringify(descendant)},'sh',${JSON.stringify(pidFile)}],{stdio:'ignore'}).unref();setInterval(()=>{},1000)`);
    expect(await run('crash')).toEqual({ code: null, signal: 'SIGKILL' });
    const orphanPid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(orphanPid, 0)).toThrow(), { timeout: 5_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120000);

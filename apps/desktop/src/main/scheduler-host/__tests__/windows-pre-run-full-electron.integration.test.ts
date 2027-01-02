import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it.skipIf(process.platform !== 'win32')('runs actual pre-run registration and execution in Electron with Job cleanup and failed handshake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-pre-run-full-'));
  const addon = process.env.CINDY_TEST_UTILITY_JOB_ADDON ?? resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node');
  const nativeDir = join(dir, 'native/windows-process-job/dist', process.arch);
  const marker = join(dir, 'marker');
  const descendantPid = join(dir, 'descendant-pid');
  const resultFile = join(dir, 'result.json');
  const hook = join(dir, 'hook.cjs');
  const entry = join(dir, 'main.ts');
  try {
    mkdirSync(nativeDir, { recursive: true });
    copyFileSync(addon, join(nativeDir, 'cindy-windows-process-job.node'));
    writeFileSync(entry, `
      import { app, utilityProcess } from 'electron';
      import { createRequire } from 'node:module';
      import { writeFileSync } from 'node:fs';
      import ${JSON.stringify(resolve('src/main/scheduler-host/pre-run-hook.desktop.ts'))};
      import { executePreRunHook } from ${JSON.stringify(resolve('src/main/scheduler-host/pre-run-hook.ts'))};
      app.whenReady().then(async () => {
        if (process.env.TEST_DELAY_OUTPUT) {
          const fork = utilityProcess.fork;
          utilityProcess.fork = (...args: Parameters<typeof fork>) => {
            const child = fork(...args);
            const output = child.stdout;
            output?.pause();
            child.once('exit', () => setTimeout(() => output?.resume(), process.env.TEST_DELAY_OUTPUT === 'long' ? 900 : 300));
            return child;
          };
        }
        if (process.env.TEST_FAIL_HANDSHAKE) {
          const file = ${JSON.stringify(join(nativeDir, 'cindy-windows-process-job.node'))};
          const requireNative = createRequire(__filename);
          const native = requireNative(file);
          const Original = native.UtilityJob;
          native.UtilityJob = class extends Original { containsOnlyProcess() { return false; } };
        }
        const controller = new AbortController();
        if (process.env.TEST_CANCEL) controller.abort();
        const result = await executePreRunHook({ command: ${JSON.stringify(`cindy-node-script "${hook}"`)},
          timeoutMs: 8000, signal: controller.signal,
          stdinPayload: { event: 'schedule-pre-run', scheduleId: 's', scheduleName: process.env.TEST_LARGE ? '界'.repeat(800000) : 's', runId: 'r', firedAt: 1 } });
        writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(result));
        app.exit(0);
      }).catch(error => { console.error(error); app.exit(41); });
      setTimeout(() => app.exit(42), 20000);
    `);
    await build({ entryPoints: [resolve('src/main/cindy-brain/nodeRuntimeWorkerProcess.desktop.ts')],
      outfile: join(dir, 'nodeRuntimeWorkerProcess.desktop.js'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
    await build({ entryPoints: [entry], outfile: join(dir, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
    const electron = createRequire(resolve('package.json'))('electron') as string;
    const run = (mode: string) => new Promise<number | null>((done, reject) => {
      const child = spawn(electron, [join(dir, 'main.cjs')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined,
        TEST_CANCEL: mode === 'cancel' ? '1' : '', TEST_FAIL_HANDSHAKE: mode === 'failure' ? '1' : '',
        TEST_LARGE: mode === 'large' ? '1' : '', TEST_DELAY_OUTPUT: mode === 'delay' ? 'short' : mode === 'drain-timeout' ? 'long' : '' }, stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', done);
    });
    const result = () => JSON.parse(readFileSync(resultFile, 'utf8')) as { status: string; decision: string; stderr: string; checkSucceeded?: boolean };
    writeFileSync(hook, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');process.exit(0)`);
    expect(await run('cancel')).toBe(0);
    expect(result().status).toBe('aborted');
    expect(existsSync(marker)).toBe(false);
    expect(await run('failure')).toBe(0);
    expect(result().decision).toBe('block');
    expect(existsSync(marker)).toBe(false);
    expect(await run('normal')).toBe(0);
    expect(result().status).toBe('passed');
    expect(existsSync(marker)).toBe(true);
    writeFileSync(hook, `let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',x=>input+=x);process.stdin.on('end',()=>{const data=JSON.parse(input);require('fs').writeFileSync(${JSON.stringify(marker)},String(data.scheduleName.length));process.exit(0)})`);
    expect(await run('large')).toBe(0);
    expect(result().status).toBe('passed');
    expect(readFileSync(marker, 'utf8')).toBe('800000');
    writeFileSync(hook, `process.stdout.write('CINDY_PRECHECK_OK\\n',()=>process.exit(0))`);
    expect(await run('delay')).toBe(0);
    expect(result().status).toBe('passed');
    expect(result().checkSucceeded).toBe(true);
    expect(await run('drain-timeout')).toBe(0);
    expect(result().decision).toBe('block');
    expect(result().stderr).toContain('output may be truncated');
    expect(result().checkSucceeded).toBeUndefined();
    for (const stdio of ['inherit', 'file']) {
      const descendant = `require('fs').writeFileSync(${JSON.stringify(descendantPid)},String(process.pid));setInterval(()=>{},1000)`;
      const descriptor = stdio === 'file' ? `['ignore',fs.openSync(${JSON.stringify(join(dir, 'output.log'))},'w'),fs.openSync(${JSON.stringify(join(dir, 'error.log'))},'w')]` : JSON.stringify(stdio);
      writeFileSync(hook, `const fs=require('fs');require('child_process').spawn(${JSON.stringify(process.execPath)},['-e',${JSON.stringify(descendant)}],{stdio:${descriptor},detached:true}).unref();const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(descendantPid)})){clearInterval(timer);process.exit(0)}},10)`);
      expect(await run('descendant')).toBe(0);
      expect(result().status).toBe('passed');
      const pid = Number(readFileSync(descendantPid, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
      rmSync(descendantPid);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90000);

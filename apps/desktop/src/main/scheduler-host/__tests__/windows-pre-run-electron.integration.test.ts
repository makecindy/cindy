import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

it.skipIf(process.platform !== 'win32')('runs the production pre-run utility bootstrap after Job verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cindy-pre-run-electron-'));
  const addon = process.env.CINDY_TEST_UTILITY_JOB_ADDON ?? resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node');
  const nativeDir = join(dir, 'native/windows-process-job/dist', process.arch);
  const marker = join(dir, 'marker');
  const entry = join(dir, 'main.ts');
  try {
    mkdirSync(nativeDir, { recursive: true });
    copyFileSync(addon, join(nativeDir, 'cindy-windows-process-job.node'));
    writeFileSync(join(dir, 'hook.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok'); process.exit(0)`);
    writeFileSync(entry, `
      import { app } from 'electron';
      import ${JSON.stringify(resolve('src/main/scheduler-host/pre-run-hook.desktop.ts'))};
      app.whenReady().then(() => {
        const hook = (globalThis as any).__testPreRunSpawner(${JSON.stringify(join(dir, 'hook.cjs'))}, ${JSON.stringify(dir)});
        if (!hook.child) return app.exit(31);
        hook.child.stdout.resume(); hook.child.stderr.resume();
        if (process.env.TEST_CANCEL) {
          hook.child.on('error', () => {});
          hook.terminate((confirmed: boolean) => app.exit(confirmed ? 0 : 36));
          return;
        }
        hook.child.stdin.end();
        hook.child.on('error', () => app.exit(32));
        hook.child.once('close', (code: number | null) => {
          if (code !== 0) return app.exit(33);
          const deadline = Date.now() + 5000;
          const poll = () => {
            if (hook.scopeEmpty()) app.exit(0);
            else if (Date.now() > deadline) app.exit(34);
            else setTimeout(poll, 20);
          };
          poll();
        });
        setTimeout(() => app.exit(35), 12000);
      });
    `);
    await build({ entryPoints: [resolve('src/main/cindy-brain/nodeRuntimeWorkerProcess.desktop.ts')],
      outfile: join(dir, 'nodeRuntimeWorkerProcess.desktop.js'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'] });
    await build({ entryPoints: [entry], outfile: join(dir, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
      plugins: [{ name: 'pre-run-spawner', setup(builder) {
        builder.onResolve({ filter: /^\.\/pre-run-hook\.js$/ }, () => ({ path: 'spawner', namespace: 'test' }));
        builder.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export function configurePreRunNodeScriptSpawner(fn) { globalThis.__testPreRunSpawner = fn; }', loader: 'js' }));
      } }] });
    const electron = createRequire(resolve('package.json'))('electron') as string;
    const run = (cancel: boolean) => new Promise<number | null>((done, reject) => {
      const child = spawn(electron, [join(dir, 'main.cjs')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, TEST_CANCEL: cancel ? '1' : '' }, stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', done);
    });
    expect(await run(true)).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(await run(false)).toBe(0);
    expect(existsSync(marker)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

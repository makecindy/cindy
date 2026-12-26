import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, type Plugin } from 'esbuild';

export interface TaskCopyPeerPool {
  acquire(url: string, mode: string): Promise<{ child: ChildProcess; exit: Promise<[number | null, NodeJS.Signals | null]> }>;
  dispose(): Promise<void>;
}

interface BundledPeer {
  outDir: string;
  peerPath: string;
  slowFsUrl: string | null;
  hostDir: string;
  nodePath: string;
}

interface StandbyPeer {
  child: ChildProcess;
  exit: Promise<[number | null, NodeJS.Signals | null]>;
  standbyReady: Promise<void>;
}

const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const repoDir = path.resolve(hostDir, '../..');
const hostPkgUrl = pathToFileURL(path.join(hostDir, 'package.json')).href;

function createPeerBundlePlugin(): Plugin {
  return {
    name: 'cindy-task-copy-peer-bundle',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /\?raw$/ }, args => ({
        path: path.resolve(args.resolveDir, args.path.slice(0, -4)),
        namespace: 'cindy-raw',
      }));
      pluginBuild.onResolve({ filter: /\.md$/ }, args => {
        if (args.path.startsWith('.') || args.path.startsWith('/')) {
          return { path: path.resolve(args.resolveDir, args.path), namespace: 'cindy-raw' };
        }
        return null;
      });
      pluginBuild.onLoad({ filter: /.*/, namespace: 'cindy-raw' }, args => ({
        contents: readFileSync(args.path, 'utf8'),
        loader: 'text',
      }));
      pluginBuild.onResolve({ filter: /^[^./]/ }, async args => {
        if (args.kind === 'entry-point' || args.pluginData?.skipExternal) return null;
        if (isBuiltin(args.path)) return { path: args.path, external: true };
        const resolved = await pluginBuild.resolve(args.path, {
          resolveDir: args.resolveDir,
          kind: args.kind,
          pluginData: { skipExternal: true },
        });
        if (resolved.errors.length > 0) return { path: args.path, external: true };
        const normalized = resolved.path.split(path.sep).join('/');
        if (normalized.includes('/node_modules/')) {
          const extPath = args.kind === 'require-call' || args.kind === 'require-resolve'
            ? resolved.path
            : pathToFileURL(resolved.path).href;
          return { path: extPath, external: true };
        }
        return null;
      });
    },
  };
}

async function bundleTaskCopyPeer(): Promise<BundledPeer> {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-task-copy-peer-bundle-'));
  const slowFs = process.env.CINDY_TEST_SLOW_FS === '1';
  const entryPoints: Record<string, string> = {
    peer: path.join(hostDir, 'src/test-support/task-copy-peer.ts'),
    ...(slowFs ? { 'slow-fs': path.join(hostDir, 'src/loaders/test-slow-fs.ts') } : {}),
  };
  try {
    await build({
      entryPoints,
      outdir: outDir,
      outExtension: { '.js': '.mjs' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      logLevel: 'error',
      define: { 'import.meta.env.VITE_CINDY_AUTH_REGION': 'process.env.CINDY_HOST_REGION' },
      banner: {
        js: `import { createRequire as __cindyHostReq } from "node:module"; const require = __cindyHostReq(${JSON.stringify(hostPkgUrl)});`,
      },
      plugins: [createPeerBundlePlugin()],
    });
  } catch (error) {
    await fs.rm(outDir, { recursive: true, force: true });
    throw error;
  }
  const nodePath = [
    path.join(hostDir, 'node_modules'),
    path.join(repoDir, 'apps/desktop/node_modules'),
    path.join(repoDir, 'node_modules'),
    ...(process.env.NODE_PATH ? [process.env.NODE_PATH] : []),
  ].join(path.delimiter);
  return {
    outDir,
    peerPath: path.join(outDir, 'peer.mjs'),
    slowFsUrl: slowFs ? pathToFileURL(path.join(outDir, 'slow-fs.mjs')).href : null,
    hostDir,
    nodePath,
  };
}

function forkStandbyPeer(bundle: BundledPeer): StandbyPeer {
  const { CINDY_HOST_APP_DATA_DIR: _ignored, ...cleanEnv } = process.env;
  const child = fork(bundle.peerPath, ['--standby'], {
    cwd: bundle.hostDir,
    env: { ...cleanEnv, NODE_PATH: bundle.nodePath },
    execArgv: [
      ...(bundle.slowFsUrl ? ['--import', bundle.slowFsUrl] : []),
      '--import', './src/loaders/test-region.mjs',
    ],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exit = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  const standbyReady = new Promise<void>((resolve, reject) => {
    const onMessage = (message: { op?: string } | null) => {
      cleanup();
      if (message?.op === 'standby') resolve();
      else reject(new Error('unexpected standby handshake: ' + JSON.stringify(message)));
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`standby peer exited before handshake (${code}, ${signal})`));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    child.on('message', onMessage);
    child.on('exit', onExit);
    child.on('error', onError);
  });
  exit.catch(() => {});
  standbyReady.catch(() => {});
  return { child, exit, standbyReady };
}

async function stopStandbyPeer(peer: StandbyPeer, assertClean: boolean): Promise<void> {
  if (peer.child.connected) peer.child.disconnect();
  else if (peer.child.exitCode === null) peer.child.kill('SIGKILL');
  // real-wait: bound the standby peer Host's shutdown so a stuck child is killed instead of orphaned
  const timer = setTimeout(() => peer.child.kill('SIGKILL'), 20000);
  try {
    const outcome = await peer.exit;
    if (assertClean) assert.deepEqual(outcome, [0, null]);
  } finally {
    clearTimeout(timer);
  }
}

export function createTaskCopyPeerPool(): TaskCopyPeerPool {
  let bundlePromise: Promise<BundledPeer> | null = null;
  let standby: StandbyPeer | null = null;
  let disposed = false;

  const ensureBundle = () => {
    bundlePromise ??= bundleTaskCopyPeer();
    return bundlePromise;
  };

  return {
    async acquire(url: string, mode: string) {
      const bundle = await ensureBundle();
      if (disposed) throw new Error('task-copy peer pool already disposed');
      let entry: StandbyPeer;
      if (standby && standby.child.exitCode === null && standby.child.connected) {
        entry = standby;
        standby = null;
      } else {
        const stale = standby;
        standby = null;
        if (stale && stale.child.exitCode === null) await stopStandbyPeer(stale, false);
        entry = forkStandbyPeer(bundle);
      }
      try {
        await entry.standbyReady;
        if (disposed) throw new Error('task-copy peer pool already disposed');
        entry.child.send({ op: 'boot', url, mode });
      } catch (error) {
        await stopStandbyPeer(entry, false);
        throw error;
      }
      if (!disposed && !standby) standby = forkStandbyPeer(bundle);
      return { child: entry.child, exit: entry.exit };
    },
    async dispose() {
      disposed = true;
      const unused = standby;
      standby = null;
      try {
        if (unused) await stopStandbyPeer(unused, true);
      } finally {
        if (bundlePromise) {
          const bundle = await bundlePromise.catch(() => null);
          bundlePromise = null;
          if (bundle) await fs.rm(bundle.outDir, { recursive: true, force: true });
        }
      }
    },
  };
}

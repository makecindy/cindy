// Integration tier: the production Vite worker build must retain the launch-time
// opt-in. Source-only adapter tests miss Vite replacing global process.env by {}.
import { afterEach, expect, it, vi } from 'vitest';
import { build, mergeConfig, type UserConfig } from 'vite';
import { builtinModules, createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type Database from 'better-sqlite3';
import workerConfig from '../../../../../vite.db-worker.config';

afterEach(() => vi.unstubAllEnvs());
it('honors runtime opt-in after production Vite bundling without baking build-time settings', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cindy-memory-vite-'));
  try {
    vi.stubEnv('CINDY_PERFORMANCE_PRIVATE_MEMORY', '0');
    await build(mergeConfig(workerConfig as UserConfig, {root:process.cwd(),configFile:false,logLevel:'silent',
      build:{copyPublicDir:false,emptyOutDir:false,outDir:directory,
        rollupOptions:{input:path.resolve('src/main/localDb/worker/privateMemory.ts'),preserveEntrySignatures:'strict',
          output:{entryFileNames:'reader.cjs',format:'cjs',inlineDynamicImports:true},
          external:[...builtinModules,...builtinModules.map(name=>'node:'+name)]}}}));
    const require = createRequire(import.meta.url);
    const {createPrivateWorkerMemoryReader} = require(path.join(directory,'reader.cjs')) as typeof import('../../worker/privateMemory');
    const db = {} as Database.Database;
    expect(createPrivateWorkerMemoryReader({enabled:true})(db).status).toBe('disabled');
    vi.stubEnv('CINDY_PERFORMANCE_PRIVATE_MEMORY', '1');
    expect(createPrivateWorkerMemoryReader({enabled:true})(db).status).toBe('extension-unavailable');
    expect(createPrivateWorkerMemoryReader({enabled:false})(db).status).toBe('disabled');
  } finally { await rm(directory,{recursive:true,force:true}); }
},30_000);

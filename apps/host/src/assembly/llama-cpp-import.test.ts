import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

function forbiddenModule(name: string) {
  return /(?:^|\/)(?:electron|keytar)$/.test(name) ||
    /(?:downloader\/index|transport\.desktop|outbound-fetch\.desktop|credentials\/(?:store|native-codec|oscrypt|electron-codec)|secrets\/providerSecretStore)\.[cm]?[jt]s$/.test(name);
}

test('lazy imports in the Host family and Pi preflight keep the Node transport and credential boundary', async () => {
  const { metafile } = await build({
    absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
    entryPoints: ['./llama-cpp.ts', '../agent/pi-native-providers.ts'],
    bundle: true, write: false, outdir: 'unused', platform: 'node', format: 'esm', packages: 'external', metafile: true,
  });
  const modules = Object.entries(metafile.inputs).flatMap(([name, input]) => [name, ...input.imports.map(edge => edge.path)]);
  assert.deepEqual(modules.filter(forbiddenModule), []);
});

test('the Node model family loads without Desktop transport and downloads through its supplied ports', async t => {
  const forbidden: string[] = [];
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (forbiddenModule(specifier)) {
        forbidden.push(specifier);
        throw Error('Desktop-only import');
      }
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());
  await import('./llama-cpp.js');
  const { downloadLlamaCppAsset, resolveHfRepository, resolveLlamaCppRelease, llamaCppPlatform } =
    await import('../../../desktop/src/main/local-model-runtime/llamaCppDownloads.js');
  const data = Buffer.from('fixture');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const sha = '0'.repeat(40);
  const suffix = llamaCppPlatform(process.platform, process.arch);
  const name = `llama-b123-bin-${suffix}`;
  const url = `https://github.com/ggml-org/llama.cpp/releases/download/b123/${name}`;
  const requested: string[] = [];
  const ports: NonNullable<Parameters<typeof downloadLlamaCppAsset>[7]> = {
    fetch: async input => {
      requested.push(String(input));
      if (String(input).includes('/api/models/')) return Response.json({ sha, siblings: [
        { rfilename: 'test.gguf', lfs: { size: data.length, sha256 } },
      ] });
      if (String(input).startsWith('https://api.github.com/')) return Response.json([{ tag_name: 'b123',
        assets: [{ name, size: data.length, digest: 'sha256:' + sha256, browser_download_url: url }] }]);
      assert.equal(input, url);
      return new Response(data);
    },
    transfer: async options => {
      const { response } = await options.request!(options.url, { signal: options.signal });
      await writeFile(options.targetPath, new Uint8Array(await response.arrayBuffer()));
      return { path: options.targetPath, size: data.length, sha256, fromCache: false, durationMs: 0, resumedFromBytes: 0 };
    },
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'host-llama-assets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  assert.equal((await resolveHfRepository('test/repo', signal, ports)).files[0]?.sha256, sha256);
  const asset = await resolveLlamaCppRelease(signal, ports);
  const file = path.join(dir, name);
  await downloadLlamaCppAsset(asset, file, 'github', signal, () => {}, false, {}, ports);
  assert.deepEqual(await readFile(file), data);
  assert.equal(requested.length, 3);
  assert.deepEqual(forbidden, []);
});

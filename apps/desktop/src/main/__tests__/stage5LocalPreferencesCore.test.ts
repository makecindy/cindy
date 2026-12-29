import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { acceptLegalTerms, createLspPreferences, developerConnection, listLlamaRepositoryFiles } from '../stage5LocalPreferencesCore.js';
import { createLlamaCppService } from '../local-model-runtime/llamaCppService.js';
import { resolveHfRepository } from '../local-model-runtime/llamaCppDownloads.js';

const roots: string[] = [];
async function directory() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'local-preferences-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it.each(['ready','navigated','stopped'] as const)('only the original document receives a ready developer code: %s', async scenario => {
  let current = true;
  const read = vi.fn(async () => {
    await Promise.resolve();
    if (scenario === 'navigated') current = false;
    return { development: true, ownerAvailable: true, started: scenario !== 'stopped',
      ready: { port: 34123, instance: 'f'.repeat(43) } };
  });
  const result = developerConnection(read, () => { if (!current) throw new Error('navigated'); });
  if (scenario === 'navigated') await expect(result).rejects.toThrow('navigated');
  else if (scenario === 'ready') await expect(result).resolves.toMatchObject({ state: 'ready', code: expect.stringContaining('34123') });
  else await expect(result).resolves.toEqual({ state: 'stopped' });
  expect(read).toHaveBeenCalledOnce();
});

it.each(['headers', 'body'])('reports the lookup deadline while waiting for %s', async stage => {
  const deadline = new AbortController();
  const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  try {
    const pending = listLlamaRepositoryFiles('owner/model', (repo, signal) => resolveHfRepository(repo, signal, {
      fetch: async (_, init) => {
        const request = init!.signal!;
        if (stage === 'headers') return new Promise<Response>((_, reject) => {
          request.addEventListener('abort', () => reject(request.reason));
        });
        return new Response(new ReadableStream({
          start(controller) { request.addEventListener('abort', () => controller.error(request.reason)); },
        }));
      },
      transfer: vi.fn(),
    }), () => {});
    await Promise.resolve();
    deadline.abort(new DOMException('deadline expired', 'TimeoutError'));
    await expect(pending).rejects.toThrow('DOWNLOAD_TIMEOUT');
  } finally {
    timer.mockRestore();
  }
});

it.each([
  [new TypeError('terminated'), 'DOWNLOAD_NETWORK'],
  [new DOMException('timed out', 'TimeoutError'), 'DOWNLOAD_TIMEOUT'],
  [new SyntaxError('invalid JSON'), 'MODEL_NOT_FOUND'],
] as const)('preserves metadata body failures during lookup and download: %s', async (error, reason) => {
  const service = createLlamaCppService(await directory());
  const input = { repo: 'owner/model', file: 'Qwen4-35B-A3B-Q8_0.gguf' };
  const ports = {
    fetch: async () => error instanceof SyntaxError
      ? new Response('{')
      : new Response(new ReadableStream({ start(controller) { controller.error(error); } })),
    transfer: vi.fn(),
  };
  await expect.soft(service.download(input, ports)).rejects.toThrow(reason);
  await expect(listLlamaRepositoryFiles(input.repo,
    (repo, signal) => resolveHfRepository(repo, signal, ports), () => {})).rejects.toThrow(reason);
  expect(ports.transfer).not.toHaveBeenCalled();
});

it.each([true, false])('model metadata follows only the approved source and sums shards, approved=%s', async approved => {
  const dir = await directory();
  const transfer = vi.fn(async () => { throw new Error('unexpected transfer'); });
  const names = ['test-00001-of-00002.gguf', 'test-00002-of-00002.gguf'];
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(new Response(null, { status: 302,
    headers: { location: approved ? '/api/models/owner/moved' : 'https://example.invalid/api/models/owner/moved' } }))
    .mockResolvedValueOnce(Response.json({ sha: 'a'.repeat(40), siblings: names.map((rfilename, i) =>
      ({ rfilename, lfs: { size: i + 2, sha256: 'a'.repeat(64) } })) }));
  const result = listLlamaRepositoryFiles('owner/model', (repo, signal) => resolveHfRepository(repo, signal, { fetch, transfer }), () => {});
  if (approved) await expect(result).resolves.toEqual([{ name: names[0], size: 5 }]);
  else await expect(result).rejects.toThrow('DOWNLOAD_BLOCKED');
  expect(fetch).toHaveBeenCalledTimes(approved ? 2 : 1);
  expect(transfer).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
});

it.each([true, false])('LSP preserves damaged bytes when the writer loses admission, revoked=%s', async revoked => {
  const file = path.join(await directory(), 'lsp.json');
  await writeFile(file, 'damaged');
  const prefs = createLspPreferences(() => file, { info: vi.fn(), warn: vi.fn() });
  expect(prefs.read()).toEqual({ enabled: false });
  expect(await readFile(file, 'utf8')).toBe('damaged');
  let admitted = true;
  const write = Promise.resolve().then(() => prefs.write(true, () => { if (!admitted) throw new Error('retired'); }));
  admitted = !revoked;
  if (revoked) {
    await expect(write).rejects.toThrow('retired');
    expect(await readFile(file, 'utf8')).toBe('damaged');
  } else {
    await write;
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ enabled: true });
  }
});

it.each([true, false])('legal terms retain session acceptance when persistence fails, writable=%s', async writable => {
  const dir = await directory();
  const dest = writable ? path.join(dir, 'terms.json') : dir;
  const privacy = path.join(dir, 'privacy.json');
  await writeFile(privacy, '{"consent":false}');
  let accepted: string | null = null;
  const saved = vi.fn(), persistFailed = vi.fn();
  acceptLegalTerms('current', { acceptSession: version => { accepted = version; }, alreadySaved: () => false,
    save: version => fs.writeFileSync(dest, version), saved, persistFailed }, () => {});
  expect(accepted).toBe('current');
  expect(saved).toHaveBeenCalledTimes(writable ? 1 : 0);
  expect(persistFailed).toHaveBeenCalledTimes(writable ? 0 : 1);
  expect(await readFile(privacy, 'utf8')).toBe('{"consent":false}');
  if (writable) expect(await readFile(dest, 'utf8')).toBe('current');
});

it('requires the original writer immediately before repairing a damaged LSP file', async () => {
  const file = path.join(await directory(), 'lsp.json');
  await writeFile(file, 'damaged');
  let admitted = true;
  const prefs = createLspPreferences(() => file, { info() {}, warn() { admitted = false; } });
  expect(() => prefs.write(true, () => { if (!admitted) throw new Error('retired'); })).toThrow('retired');
  expect(await readFile(file, 'utf8')).toBe('damaged');
});

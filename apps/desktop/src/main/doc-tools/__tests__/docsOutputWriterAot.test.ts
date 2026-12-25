import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { spawnTypeScriptHelper } from '../../../test/aotHelperChild';
import type { DocsOutputWriteRequest, DocsOutputWriteResult } from '../docsOutputWriterProtocol';

function nextMessage(child: ReturnType<typeof spawnTypeScriptHelper>): Promise<unknown> {
  return new Promise(resolve => child.once('message', resolve));
}

async function request(root: string, targetName: string, data: string): Promise<DocsOutputWriteRequest> {
  const rootStat = await lstat(root, { bigint: true });
  const rootRealPath = await realpath(root);
  return {
    expectedRoot: { realPath: rootRealPath, dev: rootStat.dev, ino: rootStat.ino },
    expectedParent: null,
    parentRelativePath: '',
    targetName,
    data: new Uint8Array(Buffer.from(data)),
    overwrite: false,
  };
}

it('writes a doc output file through the stdio JSONL protocol with bigint identities', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-aot-docs-'));
  const child = spawnTypeScriptHelper('src/main/doc-tools/docsOutputWriterUtilityProcess.ts', { cwd: root });
  try {
    expect(await nextMessage(child)).toEqual({ type: 'ready' });
    const result = nextMessage(child);
    child.postMessage({ type: 'write', request: await request(root, 'report.bin', 'hello-aot') });
    expect(await result).toEqual<DocsOutputWriteResult>({ ok: true });
    expect(await readFile(path.join(root, 'report.bin'), 'utf8')).toBe('hello-aot');
  } finally {
    child.kill();
    await child.closed;
    await rm(root, { recursive: true, force: true });
  }
});

it('returns the FILE_EXISTS error result for an existing target', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-aot-docs-'));
  await writeFile(path.join(root, 'report.bin'), 'existing');
  const child = spawnTypeScriptHelper('src/main/doc-tools/docsOutputWriterUtilityProcess.ts', { cwd: root });
  try {
    expect(await nextMessage(child)).toEqual({ type: 'ready' });
    const result = nextMessage(child);
    child.postMessage({ type: 'write', request: await request(root, 'report.bin', 'next') });
    expect(await result).toMatchObject({ ok: false, errorCode: 'FILE_EXISTS' });
    expect(await readFile(path.join(root, 'report.bin'), 'utf8')).toBe('existing');
  } finally {
    child.kill();
    await child.closed;
    await rm(root, { recursive: true, force: true });
  }
});

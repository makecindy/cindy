import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { spawnTypeScriptHelper } from '../../../test/aotHelperChild';
import type { ForgeIconConversionResponse } from '../forgeIconConversionProtocol';

function nextMessage(child: ReturnType<typeof spawnTypeScriptHelper>): Promise<unknown> {
  return new Promise(resolve => child.once('message', resolve));
}

it('converts an icon file and returns PNG bytes over the stdio JSONL protocol', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-aot-icon-'));
  const input = path.join(root, 'input.png');
  await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } } })
    .png()
    .toFile(input);
  const child = spawnTypeScriptHelper('src/main/mcp-integrations/forgeIconConversionProcess.ts');
  try {
    const response = nextMessage(child);
    child.postMessage({ kind: 'convert', id: 'icon-1', absPath: input, timeoutSeconds: 5 });
    const result = await response as ForgeIconConversionResponse;
    expect(result).toMatchObject({ kind: 'result', id: 'icon-1', ok: true });
    if (!result.ok) throw new Error(result.error);
    expect(result.png).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(result.png.subarray(1, 4)).toString('ascii')).toBe('PNG');
  } finally {
    child.kill();
    await child.closed;
    await rm(root, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { TestContext } from 'node:test';

export async function initializeOrcaAcrossDesktopRelease(
  context: TestContext,
  preferencePath: string,
  initialize: () => Promise<void>,
  releaseHold: () => Promise<boolean>,
): Promise<void> {
  await fs.writeFile(preferencePath, '"bypassPermissions"\n');
  const sampled = Promise.withResolvers<void>();
  const finishRead = Promise.withResolvers<void>();
  const open = fs.open;
  const readLatch = context.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] !== preferencePath) return handle;
    const readFile = handle.readFile.bind(handle) as (encoding: BufferEncoding) => Promise<string>;
    Object.defineProperty(handle, 'readFile', { value: async (encoding: BufferEncoding) => {
      const text = await readFile(encoding);
      sampled.resolve();
      await finishRead.promise;
      return text;
    } });
    return handle;
  });

  const initializing = initialize();
  try {
    await Promise.race([sampled.promise, initializing.then(() => assert.fail('Initialization finished without reading the preference'))]);
    await fs.writeFile(preferencePath, '"auto"\n');
    assert.equal(await releaseHold(), true);
  } finally {
    finishRead.resolve();
    await initializing.finally(() => readLatch.mock.restore());
  }
}

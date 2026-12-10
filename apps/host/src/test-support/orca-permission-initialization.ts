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
  const readFile = fs.readFile;
  const readLatch = context.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
    const text = await readFile(...args);
    if (args[0] === preferencePath) {
      sampled.resolve();
      await finishRead.promise;
    }
    return text;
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

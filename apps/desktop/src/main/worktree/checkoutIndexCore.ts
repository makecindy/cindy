import fs from 'node:fs/promises';
import path from 'node:path';
import { gitExec, GitExecError, type GitExecOpts } from './gitExec';
import { isConfirmedLongPathCheckoutFailure } from './longPathCheckout';

export async function withCheckoutIndex(
  cwd: string,
  options: GitExecOpts,
  assertCurrent: () => void,
  checkout: (options: GitExecOpts) => Promise<void>,
): Promise<void> {
  const { stdout } = await gitExec(['rev-parse', '--path-format=absolute', '--git-path', 'index'], cwd, options);
  const index = stdout.trimEnd();
  if (!path.isAbsolute(index)) throw new Error('Unable to resolve checkout index');
  assertCurrent();
  const lockPath = index + '.lock';
  const lock = await fs.open(lockPath, 'wx', 0o666);
  let scratch: string | undefined;
  let cleanup = true;
  let published = false;
  const identity = await lock.stat({ bigint: true });
  const assertOwned = async () => {
    assertCurrent();
    const current = await fs.lstat(lockPath, { bigint: true });
    assertCurrent();
    if (!current.isFile() || current.isSymbolicLink() || identity.ino === 0n
      || current.dev !== identity.dev || current.ino !== identity.ino || current.birthtimeNs !== identity.birthtimeNs) {
      throw new Error('Checkout index lock ownership changed');
    }
  };
  try {
    await assertOwned();
    scratch = await fs.mkdtemp(path.join(path.dirname(index), 'cindy-checkout-'));
    await assertOwned();
    const privateIndex = path.join(scratch, 'index');
    try { await fs.copyFile(index, privateIndex); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await assertOwned();
    let checkoutFailure: GitExecError | undefined;
    try {
      await checkout({ ...options, extraEnv: { ...options.extraEnv, GIT_INDEX_FILE: privateIndex } });
    } catch (error) {
      if (!isConfirmedLongPathCheckoutFailure(error)) throw error;
      checkoutFailure = error;
    }
    options.signal?.throwIfAborted();
    await assertOwned();
    await lock.writeFile(await fs.readFile(privateIndex));
    await lock.sync();
    await assertOwned();
    await lock.close();
    await assertOwned();
    await fs.rename(lockPath, index);
    published = true;
    if (checkoutFailure) throw checkoutFailure;
  } catch (error) {
    if (error instanceof GitExecError && error.cleanupUnconfirmed) cleanup = false;
    throw error;
  } finally {
    await lock.close();
    if (cleanup) {
      if (!published) {
        await assertOwned();
        await fs.unlink(lockPath);
      }
      if (scratch) {
        assertCurrent();
        await fs.rm(scratch, { recursive: true, force: true });
      }
    }
  }
}

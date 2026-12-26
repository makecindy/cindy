import { constants, promises as fs, type BigIntStats } from 'node:fs';

export async function syncPublishedMaintenanceLedger(file: string, expected: BigIntStats): Promise<void> {
  const verify = (entry: BigIntStats) => {
    if (!entry.isFile() || entry.nlink !== 1n || entry.dev !== expected.dev ||
        entry.ino !== expected.ino || entry.size !== expected.size) {
      throw new Error('Maintenance proof file changed');
    }
  };
  verify(await fs.lstat(file, { bigint: true }));
  const handle = await fs.open(file, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    verify(await handle.stat({ bigint: true }));
    await handle.sync();
    verify(await fs.lstat(file, { bigint: true }));
  } finally {
    await handle.close();
  }
}

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

export async function defaultBotWasOffered(ownerRoot: string): Promise<boolean> {
  try {
    await fs.access(path.join(ownerRoot, 'bots', '.initial-companion'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}

export async function markDefaultBotOffered(ownerRoot: string, assertOwner: () => void = () => {}): Promise<void> {
  const receipt = path.join(ownerRoot, 'bots', '.initial-companion');
  assertOwner();
  fsSync.mkdirSync(path.dirname(receipt), { recursive: true });
  assertOwner();
  try { fsSync.writeFileSync(receipt, '1\n', { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}

export async function withDefaultBotProvisioningLock<T>(
  ownerRoot: string,
  assertOwner: () => void,
  action: () => Promise<T>,
): Promise<T> {
  assertOwner();
  const receipt = path.join(ownerRoot, 'bots', '.initial-companion');
  fsSync.mkdirSync(path.dirname(receipt), { recursive: true });
  assertOwner();
  return withCrossProcessLock(`${receipt}.lock`, { label: 'initial-companion', beforeAttempt: assertOwner }, async lock => {
    if (!lock.held) throw new Error(`Default buddy initialization lock ${lock.reason}`);
    assertOwner();
    return action();
  });
}

export async function provisionDefaultBot(input: {
  ownerRoot: string;
  assertOwner: () => void;
  hasBotHistory: () => Promise<boolean>;
  create: () => Promise<unknown>;
}): Promise<void> {
  input.assertOwner();
  if (await defaultBotWasOffered(input.ownerRoot)) return;
  await withDefaultBotProvisioningLock(input.ownerRoot, input.assertOwner, async () => {
    if (await defaultBotWasOffered(input.ownerRoot)) return;
    const existing = await input.hasBotHistory();
    input.assertOwner();
    if (!existing) await input.create();
    input.assertOwner();
    await markDefaultBotOffered(input.ownerRoot, input.assertOwner);
  });
}

import fs from 'node:fs/promises';

export async function companionHasLocalData(input: {
  hasProfile: () => Promise<boolean>;
  hasTaskLink: () => Promise<boolean>;
  directory: string;
  owner: () => string;
  lstat?: (target: string) => Promise<unknown>;
}): Promise<boolean> {
  const owner = input.owner();
  if (await input.hasProfile() || await input.hasTaskLink()) return true;
  try {
    await (input.lstat ?? fs.lstat)(input.directory);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (input.owner() !== owner) throw new Error('OWNER_CHANGED');
    return false;
  }
}

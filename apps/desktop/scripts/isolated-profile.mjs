import { mkdir } from 'node:fs/promises';
import path from 'node:path';

export async function createIsolatedProfile(profilePath) {
  await mkdir(path.dirname(profilePath), { recursive: true, mode: 0o700 });
  await mkdir(profilePath, { mode: 0o700 });
}

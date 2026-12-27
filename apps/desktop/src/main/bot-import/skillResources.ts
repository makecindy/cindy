import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CompanionEnvironment } from './environment.js';
import { writeImportFiles } from './files.js';
import { materializeSkillArchive } from './skillArchive.js';

export async function withImportedSkillResources<T>(environment: CompanionEnvironment, assertOwner: () => void,
  run: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const skills = Object.entries(environment.skillFiles ?? {});
  const archives = Object.entries(environment.skillArchives ?? {});
  if (!skills.length && !archives.length) return run(environment.env);
  assertOwner();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-import-skills-'));
  try {
    assertOwner();
    for (const [slug, files] of skills) for (const file of files) {
      assertOwner();
      await writeImportFiles(directory, [{ ...file, name: `${slug}/${file.name}`, bytes: Buffer.from(file.bytes, 'base64') }]);
    }
    if (archives.length) {
      const { companionEnvironmentStore } = await import('./runtime.js');
      for (const [slug, ref] of archives) {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error('Invalid imported skill');
        const root = path.join(directory, slug);
        await fs.mkdir(root, { mode: 0o700 });
        await materializeSkillArchive(ref, root, companionEnvironmentStore, {}, assertOwner, false);
      }
    }
    assertOwner();
    return await run({ ...environment.env, CINDY_IMPORTED_SKILLS: directory });
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

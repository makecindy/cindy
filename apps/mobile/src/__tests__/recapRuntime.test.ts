import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';

it('ships the current desktop recap themes, story, and export pipeline on mobile', () => {
  const build = fileURLToPath(new URL('../../scripts/recap/build.mjs', import.meta.url));
  execFileSync(process.execPath, ['--import', 'tsx', build, '--check'], { encoding: 'utf8' });
}, 60_000);

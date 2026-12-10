import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import path from 'node:path';
import type { Recipe, SiteGuide } from '@cindy/mcps';

import { createLogger } from '../logger.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';


export interface WriteUserRecipeResult {
  ok: boolean;
  path?: string;
  message?: string;
}
export function createUserRecipeWriter(ports: { userRecipesDir(): string; openPath(path: string): Promise<unknown> }) {
const { userRecipesDir } = ports;
const shell = ports;


const log = createLogger('browser-recipes');

function safeSiteSegment(site: string): string | null {
  const trimmed = site.trim();
  if (!trimmed || trimmed.length > 253) return null;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(trimmed)) return null;
  return trimmed;
}

async function writeUserRecipe(
  input: { site: string; recipe: Recipe; siteGuide?: SiteGuide },
  dir = userRecipesDir(),
): Promise<WriteUserRecipeResult> {
  const seg = safeSiteSegment(input.site);
  if (!seg) return { ok: false, message: `invalid site "${input.site}" (expected a host like "news.ycombinator.com")` };
  const siteDir = path.join(dir, seg);
  try {
    await fs.mkdir(siteDir, { recursive: true });
    const name = crypto.createHash('sha256').update(input.recipe.id).digest('hex');
    const recipePath = path.join(siteDir, 'recipes', `${name}.json`);
    atomicWriteFileSync(recipePath, `${JSON.stringify(input.recipe, null, 2)}\n`);
    if (input.siteGuide) {
      atomicWriteFileSync(
        path.join(siteDir, 'siteguide.json'),
        `${JSON.stringify(input.siteGuide, null, 2)}\n`,
      );
    }
    return { ok: true, path: recipePath };
  } catch (err) {
    log.warn('failed to write user recipe', { site: input.site, error: String(err) });
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function resetSiteRecipe(site: string, dir = userRecipesDir()): Promise<{ ok: boolean; message?: string }> {
  const seg = safeSiteSegment(site);
  if (!seg) return { ok: false, message: `invalid site "${site}"` };
  try {
    await fs.rm(path.join(dir, seg), { recursive: true, force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function openUserRecipesDir(dir = userRecipesDir()): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await shell.openPath(dir);
}
return { writeUserRecipe, resetSiteRecipe, openUserRecipesDir };
}

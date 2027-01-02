import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { configureHostOwner } from './claude-auth.mjs';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-fav-mig-'));
configureUserDataDir(profile);
configureAppDataDir(profile);
configureHostOwner({ userDataDir: profile, ownerId: 'owner-alpha' });

import {
  applyHostModelFavorite,
  getHostModelFavorites,
  importHostModelFavoritesFromWindow,
  resetHostModelFavoritesForTest,
} from './model-favorites.ts';
import { makerModelFavoritesIpcBindings } from '../ipc-bindings/maker-model-favorites.ts';

function readJson(fileName: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(ownerScopedPath(fileName), 'utf8')) as Record<string, unknown>;
}

async function resetOwner(ownerId: string): Promise<void> {
  configureHostOwner({ userDataDir: profile, ownerId });
  await resetHostModelFavoritesForTest();
}

test('empty Host adopts Window favorites once and persists windowImported marker', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const favImport = await importHostModelFavoritesFromWindow([
    { uid: 'fav-7', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high', fast: true },
    { uid: 'fav-9', providerId: 'openai', modelId: 'gpt-5-4', agent: 'codex', effort: 'medium' },
  ]);
  assert.equal(favImport.changed, true);
  assert.deepEqual(favImport.items, [
    { uid: 'fav-7', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high', fast: true },
    { uid: 'fav-9', providerId: 'openai', modelId: 'gpt-5-4', agent: 'codex', effort: 'medium' },
  ]);
  const persistedFavs = readJson('host-model-favorites.json');
  assert.equal(persistedFavs.windowImported, true);
  assert.equal(persistedFavs.uidSeq, 10);
});

test('both sides populated merges favorites with Host first and deduplicates by config', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  await applyHostModelFavorite({
    kind: 'add',
    item: { providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high' },
  });
  await applyHostModelFavorite({
    kind: 'add',
    item: { providerId: 'moonshot', modelId: 'kimi-k3', agent: 'pi' },
  });

  const mergedFavs = await importHostModelFavoritesFromWindow([
    { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high' },
    { uid: 'fav-2', providerId: 'openai', modelId: 'gpt-5-4', agent: 'codex', effort: 'low' },
  ]);
  assert.equal(mergedFavs.changed, true);
  assert.deepEqual(
    mergedFavs.items.map(item => `${item.providerId}:${item.modelId}`),
    ['anthropic:claude-opus-4-8', 'moonshot:kimi-k3', 'openai:gpt-5-4'],
  );
  assert.equal(new Set(mergedFavs.items.map(item => item.uid)).size, 3);
});

test('deleting favorite after import survives restart without re-importing old Window data', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const initialWindowFavs = [
    { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high' },
    { uid: 'fav-2', providerId: 'openai', modelId: 'gpt-5-4', agent: 'codex' },
  ];
  const firstFav = await importHostModelFavoritesFromWindow(initialWindowFavs);
  assert.equal(firstFav.items.length, 2);
  await applyHostModelFavorite({ kind: 'remove', expected: firstFav.items[0]! });
  assert.deepEqual((await getHostModelFavorites()).map(i => i.modelId), ['gpt-5-4']);

  const secondFav = await importHostModelFavoritesFromWindow(initialWindowFavs);
  assert.equal(secondFav.changed, false);
  assert.deepEqual(secondFav.items.map(i => i.modelId), ['gpt-5-4']);
});

test('mid-import failure leaves no marker and retrying later yields identical merged output', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const favPath = ownerScopedPath('host-model-favorites.json');
  const realOpen = fsp.open;
  let failOnceFav = true;
  t.mock.method(fsp, 'open', async (target: Parameters<typeof fsp.open>[0], ...rest: unknown[]) => {
    const fileStr = String(target);
    if (failOnceFav && fileStr.includes('host-model-favorites.json.') && fileStr.endsWith('.tmp')) {
      failOnceFav = false;
      throw Object.assign(new Error('Simulated disk failure'), { code: 'EIO' });
    }
    return (realOpen as (...args: unknown[]) => ReturnType<typeof fsp.open>)(target, ...rest);
  });

  const windowFavs = [
    { uid: 'fav-3', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high' },
  ];
  await assert.rejects(importHostModelFavoritesFromWindow(windowFavs), /Simulated disk failure/);
  assert.equal(fs.existsSync(favPath), false);

  const retryFav = await importHostModelFavoritesFromWindow(windowFavs);
  assert.equal(retryFav.changed, true);
  assert.deepEqual(retryFav.items, windowFavs);
  assert.equal(readJson('host-model-favorites.json').windowImported, true);
});

test('long provider-share favorites survive local desktop IPC while device-link default keeps 512-char wire cap', async t => {
  t.after(async () => {
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const longProviderId = `share:${'a'.repeat(700)}`;
  const bindings = makerModelFavoritesIpcBindings({
    assertWritable: () => {},
    broadcastModelFavoritesChanged: () => {},
  });
  const imported = await bindings['maker:model-favorites:import-window']!([[
    { uid: 'fav-1', providerId: longProviderId, modelId: 'claude-opus-4-8', agent: 'cc', effort: 'high' },
    { uid: 'fav-2', providerId: 'anthropic', modelId: 'claude-sonnet-4-6', agent: 'cc' },
  ]], {} as never) as Array<{ providerId: string }>;
  assert.equal(imported.length, 2);
  assert.equal(imported[0]?.providerId, longProviderId);

  const localGet = await bindings['maker:model-favorites:get']!([], {} as never) as Array<{ providerId: string }>;
  assert.equal(localGet.length, 2);
  assert.equal(localGet[0]?.providerId, longProviderId);

  const wireGet = await getHostModelFavorites();
  assert.deepEqual(wireGet.map(item => item.providerId), ['anthropic']);
});

test('switching accounts isolates favorites with zero cross-account leakage', async t => {
  t.after(async () => {
    await resetOwner('owner-beta');
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');
  await resetOwner('owner-beta');

  configureHostOwner({ userDataDir: profile, ownerId: 'owner-alpha' });
  await importHostModelFavoritesFromWindow([
    { uid: 'fav-1', providerId: 'anthropic', modelId: 'alpha-only-model', agent: 'cc' },
  ]);

  configureHostOwner({ userDataDir: profile, ownerId: 'owner-beta' });
  assert.deepEqual(await getHostModelFavorites(), []);

  const betaFavs = await importHostModelFavoritesFromWindow([
    { uid: 'fav-1', providerId: 'openai', modelId: 'beta-only-model', agent: 'codex' },
  ]);
  assert.deepEqual(betaFavs.items.map(i => i.modelId), ['beta-only-model']);

  configureHostOwner({ userDataDir: profile, ownerId: 'owner-alpha' });
  assert.deepEqual((await getHostModelFavorites()).map(i => i.modelId), ['alpha-only-model']);
});

test('write hold and pending owner boundary refuse favorite import without writing files or markers', async t => {
  let endBoundary: (() => void) | null = null;
  t.after(async () => {
    endBoundary?.();
    endBoundary = null;
    await resetOwner('owner-alpha');
  });
  await resetOwner('owner-alpha');

  const favPath = ownerScopedPath('host-model-favorites.json');
  const refuseWrite = () => throwIpcError('PRECONDITION_FAILED', 'Host writes are held');
  let broadcasts = 0;
  const bindings = makerModelFavoritesIpcBindings({
    assertWritable: refuseWrite,
    broadcastModelFavoritesChanged: () => { broadcasts += 1; },
  });

  await assert.rejects(
    async () => {
      await bindings['maker:model-favorites:import-window']!([[
        { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' },
      ]], {} as never);
    },
    /Host writes are held/,
  );
  assert.equal(fs.existsSync(favPath), false);
  assert.equal(broadcasts, 0);

  endBoundary = beginAppSessionBoundary();
  await assert.rejects(
    importHostModelFavoritesFromWindow([
      { uid: 'fav-1', providerId: 'anthropic', modelId: 'claude-opus-4-8', agent: 'cc' },
    ]),
    /PRECONDITION_FAILED/,
  );
  assert.equal(fs.existsSync(favPath), false);
  endBoundary();
  endBoundary = null;
});

test.after(() => {
  fs.rmSync(profile, { recursive: true, force: true });
});

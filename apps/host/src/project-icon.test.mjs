/*
 * Test value
 * - Production entry and observable result: the handler `/api/project-info/auto-icon` serves
 *   (resolveAutomaticProjectIcon, handed over by main.ts), after the startup binding bindHostProjectIconRuntime.
 *   The website request of a known project shows up in the Host outbound proxy decisions
 *   (getHostOutboundPathSnapshotFor), which only the Host outbound transport (outbound.mjs) records.
 * - Rule, and which side is right: the desktop binds its guarded fetch for these requests
 *   (projectAutomaticIcon.desktop.ts); the Host binds its own (release table section 二, item 项目自动图标的出站请求,
 *   甲, aligned). Without it the module used a transport that reads proxy environment variables only.
 * - Coverage gap: no test reached the icon fetch through the Host; the setter guard listed the setter as unbound.
 * - Minimal failing input: a project whose package.json homepage is https://203.0.113.9/ (a documentation
 *   address the guard refuses, so nothing leaves the machine) leaves no Host proxy decision for that origin.
 * - Tier: unit (node:test, in-memory SQL, a temporary profile and project; no account, network or engine).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';

import { bindHostProjectIconRuntime } from './project-icon.ts';
import { getHostOutboundPathSnapshotFor } from './outbound-proxy.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { resolveAutomaticProjectIcon } from '../../desktop/src/main/projectAutomaticIcon.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { sessions, recentWorkdirs } from '../../desktop/src/main/localDb/schema.ts';
import { lifoCleanup } from './test-support/cleanup.mjs';

test('the Host fetches project icon websites through its own outbound transport', async t => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-icon-profile-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-icon-project-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const website = 'https://203.0.113.9/';
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'icon-fixture', homepage: website }));

  configureHostOwner({ userDataDir: profile, ownerId: 'icon-owner' });
  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  for (const table of [sessions, recentWorkdirs]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
      .map(column => `"${column.name}" ${column.getSQLType()}`).join(',')})`);
  }
  sqlite.prepare("INSERT INTO sessions(id,status,working_dir,created_at,updated_at) VALUES ('task','active',?,0,1)").run(project);
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(client, 'icon-owner');
  t.after(() => clearCurrentDbClient(client));

  bindHostProjectIconRuntime();
  const icon = await resolveAutomaticProjectIcon({ projectKey: `local:${project}` });
  assert.equal(icon.image, null, 'the refused website gives no icon');
  const decision = getHostOutboundPathSnapshotFor([website]);
  assert.ok(decision, 'the icon request went through the Host outbound transport');
  assert.equal(decision.upstream, 'https://203.0.113.9');
});

test('the Host delivers compact WebP project icons on opt-in while preserving default PNG', async t => {
  t = lifoCleanup(t);
  const { getSharp } = await import('../../desktop/src/main/utils/lazySharp.js');
  const { readProjectIconImage } = await import('../../desktop/src/main/projectInfoCore.js');
  const { setProjectIcon } = await import('../../desktop/src/main/projectIconStore.js');
  const { importProjectIcon, clearProjectIconVariantCache } = await import('../../desktop/src/main/projectIconMedia.js');
  const { ownerScopedUserDataPath } = await import('../../desktop/src/main/appSessionState.js');
  const { projectAliases, mediaBlobs, mediaRefs } = await import('../../desktop/src/main/localDb/schema.ts');

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-icon-webp-profile-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-icon-webp-project-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  clearProjectIconVariantCache();
  t.after(() => clearProjectIconVariantCache());

  const sharp = getSharp();
  const raw = Buffer.alloc(256 * 256 * 4);
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const idx = (y * 256 + x) * 4;
      raw[idx] = x;
      raw[idx + 1] = y;
      raw[idx + 2] = (x + y) >> 1;
      raw[idx + 3] = 255;
    }
  }
  const png256 = await sharp(raw, { raw: { width: 256, height: 256, channels: 4 } }).png().toBuffer();
  fs.mkdirSync(path.join(project, 'public'), { recursive: true });
  fs.writeFileSync(path.join(project, 'public', 'icon.png'), png256);

  configureHostOwner({ userDataDir: profile, ownerId: 'icon-webp-owner' });
  fs.mkdirSync(path.dirname(ownerScopedUserDataPath('project-auto-icons.json')), { recursive: true });
  const sqlite = new Database(':memory:');
  t.after(() => sqlite.close());
  for (const table of [sessions, recentWorkdirs, projectAliases, mediaBlobs, mediaRefs]) {
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
      .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`).join(',')})`);
  }
  sqlite.prepare("INSERT INTO sessions(id,status,working_dir,created_at,updated_at) VALUES ('task','active',?,0,1)").run(project);
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(client, 'icon-webp-owner');
  t.after(() => clearCurrentDbClient(client));

  bindHostProjectIconRuntime();
  const projectKey = `local:${project}`;

  // Auto icon: default PNG vs opt-in 96px WebP
  const autoPng = await resolveAutomaticProjectIcon({ projectKey });
  assert.ok(autoPng.image?.startsWith('data:image/png;base64,'), 'default auto-icon stays PNG');
  const autoWebp = await resolveAutomaticProjectIcon({ projectKey, format: 'webp', maxSize: 96 });
  assert.ok(autoWebp.image?.startsWith('data:image/webp;base64,'), 'opt-in auto-icon returns WebP');
  const autoWebpBytes = Buffer.from(autoWebp.image.slice('data:image/webp;base64,'.length), 'base64');
  const autoMeta = await sharp(autoWebpBytes).metadata();
  assert.equal(autoMeta.format, 'webp');
  assert.equal(autoMeta.width, 96);
  assert.equal(autoMeta.height, 96);
  assert.ok(autoWebp.image.length < autoPng.image.length, '96px WebP must be smaller than 256px PNG');

  // Manual project icon image: default PNG vs opt-in 96px WebP
  const blobUrl = await importProjectIcon(`data:image/png;base64,${png256.toString('base64')}`, projectKey, () => {});
  await setProjectIcon(projectKey, blobUrl, () => {});
  const manualPng = await readProjectIconImage({ projectKey });
  assert.ok(manualPng?.startsWith('data:image/png;base64,'), 'default icon-image stays PNG');
  const manualWebp = await readProjectIconImage({ projectKey, format: 'webp', maxSize: 96 });
  assert.ok(manualWebp?.startsWith('data:image/webp;base64,'), 'opt-in icon-image returns WebP');
  const manualMeta = await sharp(Buffer.from(manualWebp.slice('data:image/webp;base64,'.length), 'base64')).metadata();
  assert.equal(manualMeta.format, 'webp');
  assert.equal(manualMeta.width, 96);
  assert.equal(manualMeta.height, 96);
});

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { readDisabledSkillPaths } from '../../../desktop/src/main/skillhub/activationPreferences.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { skillhubIpcBindings } from '../ipc-bindings/skillhub.js';

test('Host SkillHub scan awaits shared Skill preparation before listing projected Skills', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-skillhub-scan-preparation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  t.mock.method(os, 'homedir', () => home);
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  commitVolatileAppSession('cloud', 'scan-owner');
  const owner = getActiveDataOwnerPushStamp();
  const name = 'prepared';
  const projected = path.join(home, '.agents', 'skills', name);
  let prepared = false;
  const order: string[] = [];
  const bindings = skillhubIpcBindings({ skillhub: {
    assertWritable() {},
    profileHoldGeneration: () => 0,
    fetch: () => { throw new Error('Market fetch is unused in this scan'); },
    prepareSharedSkills: async () => {
      await Promise.resolve();
      fs.mkdirSync(projected, { recursive: true });
      fs.writeFileSync(path.join(projected, 'SKILL.md'),
        '---\nname: prepared\ndescription: Prepared by shared Skill preparation\n---\n');
      prepared = true;
      order.push('prepared');
    },
    getMaker: () => ({ listCustomizations: async () => {
      const mdPath = path.join(projected, 'SKILL.md');
      if (!fs.existsSync(mdPath)) return { errors: [], items: [] };
      return { errors: [], items: [{ kind: 'skill', engine: 'claude-code', scope: 'global', name,
        absolutePath: projected, mdPath }] };
    } }),
    getManagedSkillRoots: () => [],
    getBuiltInSkills: () => {
      assert.equal(prepared, true, 'Built-in Skill descriptors must be read after shared Skill preparation');
      order.push('built-ins');
      return [];
    },
    getProjectRoots: async () => [],
    getProjectRootsSync: () => [],
    isOwnerCurrent: stamp => stamp.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration,
    isOwnerBoundaryPending: () => false,
    onLocalStateChanged() {},
    onUsageRefreshed() {},
  } });
  const ctx = { owner, callerDocument: 'doc-a', signal: new AbortController().signal };
  const result = await bindings['skillhub:scan']!([{ projects: [] }], ctx as never) as {
    success: boolean; skills: Array<{ name: string }>;
  };
  assert.deepEqual(order, ['prepared', 'built-ins']);
  assert.equal(result.success, true);
  assert.ok(result.skills.some(skill => skill.name === name));
  await t.test('isolates native picker activation from global state and other caller documents', async () => {
    const db = new Database(':memory:');
    const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
    db.exec('CREATE TABLE recent_workdirs(path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
    setCurrentDbClient(client, 'scan-owner');
    try {
      const directory = path.join(root, 'selected');
      fs.mkdirSync(directory);
      const selection = { directory, view: 'project' };
      const picked = { ...ctx, pickedProject: await captureProjectRoot(directory) };
      const read = bindings['skillhub:project-skills']!;
      await assert.rejects(async () => read([selection], ctx as never));
      const list = await read([selection], picked as never) as { contextId: string; skills: { id: string; name: string }[] };
      const row = list.skills.find(skill => skill.name === name);
      assert.ok(row);
      assert.equal('absolutePath' in row, false);
      const update = { id: row.id, contextId: list.contextId, disabled: true };
      const set = bindings['skillhub:project-skills:set']!;
      await assert.rejects(async () => set([update], { ...ctx, callerDocument: 'other' } as never));
      await set([update], ctx as never);
      assert.deepEqual(readDisabledSkillPaths([], directory), [projected]);
      assert.deepEqual(readDisabledSkillPaths([], path.join(root, 'other')), []);
      assert.deepEqual(readDisabledSkillPaths([]), []);
      await set([{ ...update, disabled: false }], ctx as never);
      assert.deepEqual(readDisabledSkillPaths([], directory), []);
    } finally {
      clearCurrentDbClient(client);
      db.close();
    }
  });
});

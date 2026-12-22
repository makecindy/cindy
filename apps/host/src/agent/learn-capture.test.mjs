import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { setCindySkillEnabled } from '../../../desktop/src/main/skillhub/activationPreferences.ts';
import { learnFixture as fixture, learnDescriptor, inside } from './learn-fixture.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;

test('Claude and Pi get the published built-in learn', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await fixture(t);
  const descriptor = learnDescriptor(f);
  assert.ok(descriptor, 'the bundled learn Skill was published into the fixture');

  for (const [kind, list] of [
    ['claude-code', () => f.graph.maker.listAgentRuntimeSkills('claude-code', { workingDir: f.project, runtimeConfigDir: process.env.CLAUDE_CONFIG_DIR })],
    ['pi', () => f.graph.maker.listAgentSkills('pi', { workingDir: f.project })],
  ]) {
    const listed = await list();
    for (const skill of listed.skills) if (skill.path) assert.ok(inside(f.root, skill.path), `${kind}: root=${f.root}; file=${fs.realpathSync.native(skill.path)}`);
  }
  const expect = async (id, kind, text) => {
    const s = f.session(id, kind);
    return f.capture(s, text, text);
  };
  for (const [id, kind, text] of [
    ['claude-qualified', 'claude-code', '/cindy:learn how we deploy'],
    ['claude-plain', 'claude-code', '/learn how we deploy'],
    ['pi-native', 'pi', '/skill:learn how we deploy'],
    ['pi-qualified', 'pi', '/cindy:learn how we deploy'],
  ]) {
    const grant = await expect(id, kind, text);
    assert.ok(grant, `${kind} ${text}`);
    assert.equal(grant.version, 1);
    assert.equal(grant.sessionInstanceId, `instance-${id}`);
    assert.ok(inside(f.root, grant.resolvedSkillPath), `root=${f.root}; file=${fs.realpathSync.native(grant.resolvedSkillPath)}`);
    assert.ok(fs.realpathSync.native(grant.resolvedSkillPath).startsWith(fs.realpathSync.native(descriptor.absolutePath)),
      `${kind}: root=${fs.realpathSync.native(descriptor.absolutePath)}; file=${fs.realpathSync.native(grant.resolvedSkillPath)}`);
  }
  assert.equal(await expect('claude-other', 'claude-code', 'please learn how we deploy'), null);
});

test('Codex gets no snapshot: its own Skill listing has no learn', {
  timeout: TEST_TIMEOUT_MS,
  skip: process.platform === 'win32' && 'the Codex transport spawns its binary without a shell; the fixture\'s fake Codex is a script',
}, async t => {
  const f = await fixture(t);
  assert.ok(learnDescriptor(f), 'the bundled learn Skill was published into the fixture');
  const listed = await f.graph.maker.listAgentSkills('codex', { workingDir: f.project });
  assert.deepEqual(listed.skills, []);
  for (const [id, text] of [['codex-plain', '/learn how we deploy'], ['codex-qualified', '/cindy:learn how we deploy']]) {
    assert.equal(await f.capture(f.session(id, 'codex'), text, text), null, text);
  }
  const requests = f.readCodexRequests();
  assert.ok(requests.some(r => r.method === 'skills/list'), JSON.stringify(requests));
  for (const r of requests) {
    assert.equal(r.codexHome, path.join(f.profile, 'codex-home'));
    assert.equal(r.home, f.home);
  }
});

test('no snapshot when the turn, the session or the Skill does not qualify', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await fixture(t);
  const descriptor = learnDescriptor(f);
  const qualified = '/cindy:learn how we deploy';
  assert.equal(await f.capture(f.session('mismatch', 'claude-code'), qualified, '/cindy:learn something else'), null);
  const replaced = f.session('replaced', 'claude-code');
  f.session('replaced', 'claude-code');
  assert.equal(await f.capture(replaced, qualified, qualified), null);
  assert.equal(await f.capture(f.session('closed', 'claude-code', { getStatus: () => 'closed' }), qualified, qualified), null);
  assert.equal(await f.capture(f.session('remote', 'claude-code', { remoteHostId: 'ssh-fixture' }), qualified, qualified), null);
  f.sqlite.prepare('INSERT INTO bot_session_links(id, session_id) VALUES (?, ?)').run('link-1', 'bot-task');
  assert.equal(await f.capture(f.session('bot-task', 'claude-code'), '/learn x', '/learn x'), null);
  assert.ok(await f.capture(f.session('bot-task', 'claude-code'), '/cindy:learn x', '/cindy:learn x'));
  const userLearn = path.join(process.env.CLAUDE_CONFIG_DIR, 'skills', 'learn');
  fs.mkdirSync(userLearn, { recursive: true });
  fs.writeFileSync(path.join(userLearn, 'SKILL.md'), '---\nname: learn\ndescription: A user Skill with the same name\n---\n\nUser body\n');
  assert.equal(await f.capture(f.session('two-candidates', 'claude-code'), '/learn x', '/learn x'), null);
  assert.ok(await f.capture(f.session('two-candidates', 'claude-code'), qualified, qualified));
  fs.rmSync(userLearn, { recursive: true, force: true });
  await setCindySkillEnabled(descriptor.absolutePath, false);
  for (const kind of ['claude-code', 'pi']) assert.equal(await f.capture(f.session(`disabled-${kind}`, kind), qualified, qualified), null, kind);
  await setCindySkillEnabled(descriptor.absolutePath, true);
  assert.ok(await f.capture(f.session('enabled-again', 'claude-code'), qualified, qualified));
});

test('no snapshot when the desktop never published the built-in Skills', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await fixture(t, { publish: false });
  assert.equal(learnDescriptor(f), undefined);
  for (const kind of ['claude-code', 'pi', 'codex']) {
    assert.equal(await f.capture(f.session(`unpublished-${kind}`, kind), '/cindy:learn x', '/cindy:learn x'), null, kind);
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cases = [
  ['subscription-account-facts', 'a linked OpenAI login that switched account', {
    '.codex/config.toml': 'model = "fixture"\n',
    '.codex/sessions/x': 'existing session\n',
  }],
  ['wave4-device-ops', 'setup apply from the original window hands one local Skill to Host', {
    '.agents/skills/notes/SKILL.md': 'existing skill\n',
  }],
  ['ollama-window', 'a competing Ollama file writer preserves the busy code', {
    '.cindy-ollama-writer.lock': 'existing lock\n',
  }],
];

for (const [suite, name, sentinels] of cases) {
  test(`${suite} preserves existing files in the caller's home`, { timeout: 150_000 }, t => {
    const home = mkdtempSync(join(tmpdir(), 'host-caller-home-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    for (const [relative, contents] of Object.entries(sentinels)) {
      const file = join(home, relative);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents);
    }

    const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: tmpdir(), TMP: tmpdir(), TEMP: tmpdir() };
    delete env.NODE_TEST_CONTEXT;
    const cwd = fileURLToPath(new URL('../..', import.meta.url));
    const probe = spawnSync(process.execPath, ['-p', 'require("node:os").homedir()'], { cwd, env, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), home);

    const result = spawnSync(process.execPath, [
      '--import', './src/loaders/test-region.mjs', '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
      '--test', '--test-reporter=tap', '--test-name-pattern', name, `src/assembly/${suite}.test.ts`,
    ], { cwd, env, encoding: 'utf8', timeout: 120_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`^ok [0-9]+ - ${name}`, 'm'));
    const retained = Object.fromEntries(Object.keys(sentinels).map(relative => {
      try {
        return [relative, readFileSync(join(home, relative), 'utf8')];
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return [relative, null];
      }
    }));
    assert.deepEqual(retained, sentinels);
  });
}

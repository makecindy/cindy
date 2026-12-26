import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Runner tier: exercise the real CLI's exit status and output using temporary templates.
// Regression: appending a required heading to a valid template was accepted because
// the CLI only checked membership. No existing test covered this behavior.
const script = fileURLToPath(new URL('../check-pr-template-rules.mjs', import.meta.url));
const sections = ['这次改了什么', '怎么验证的', '风险'];
const template = readFileSync(new URL('../../.github/PULL_REQUEST_TEMPLATE.md', import.meta.url), 'utf8');

function runGuard(contents) {
  const root = mkdtempSync(join(tmpdir(), 'cindy-pr-template-'));
  try {
    mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, '.github'));
    const entry = join(root, 'scripts', 'check-pr-template-rules.mjs');
    copyFileSync(script, entry);
    writeFileSync(join(root, '.github', 'PULL_REQUEST_TEMPLATE.md'), contents);
    const result = spawnSync(process.execPath, [entry], { encoding: 'utf8' });
    if (result.error) throw result.error;
    return result;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('accepts the three required headings with the existing success output', () => {
  const result = runGuard(template);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'PR 模板结构符合公开贡献契约');
  assert.equal(result.stderr, '');
});

test('continues to accept the required headings in a different order', () => {
  const result = runGuard([...sections].reverse().map((section) => `## ${section}\n`).join('\n'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'PR 模板结构符合公开贡献契约');
});

for (const section of sections) {
  test(`rejects a duplicate required heading: ${section}`, () => {
    const result = runGuard(`${template}\n\n## ${section}\n`);
    assert.equal(result.status, 1, `stdout: ${result.stdout}; stderr: ${result.stderr}`);
    assert.match(result.stderr, new RegExp(`存在重复的二级标题「${section}」`));
    assert.equal(result.stdout, '');
  });
}

test('retains the missing heading diagnostic', () => {
  const result = runGuard(template.replace(/^## 风险[ \t]*\r?$/m, '### 风险'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /缺少二级标题「风险」/);
});

test('retains the unknown heading diagnostic', () => {
  const result = runGuard(`${template}\n\n## 额外标题\n`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /存在未声明的二级标题「额外标题」/);
});

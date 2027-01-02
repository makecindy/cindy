import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const guard = fileURLToPath(new URL('../brand-terminology-guard.mjs', import.meta.url));

function runGuard(mode) {
  const producer = "process.stdout.write(('virtual-' + 'a'.repeat(200) + '\\0').repeat(6000) + 'tail.txt\\0')";
  const preload = [
    "import cp from 'node:child_process';",
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const originalSpawn = cp.spawnSync;',
    'const originalRead = fs.readFileSync;',
    'const mode = ' + JSON.stringify(mode) + ';',
    'cp.spawnSync = (_command, _args, options) => {',
    "  if (mode === 'spawn-error') return { status: 0, error: Object.assign(new Error('synthetic buffer failure'), { code: 'ENOBUFS' }), stdout: Buffer.alloc(0) };",
    "  if (mode === 'git-error') return { status: 128, stderr: Buffer.from('not a git repository') };",
    '  return originalSpawn(process.execPath, ["-e", ' + JSON.stringify(producer) + '], options);',
    '};',
    "fs.readFileSync = (file, ...args) => String(file).startsWith('virtual-') || file === 'tail.txt' ? Buffer.from(file === 'tail.txt' && mode === 'violation' ? 'XDT' + ' Maker' : '') : originalRead(file, ...args);",
    'syncBuiltinESMExports();',
  ].join('\n');
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), guard], {
    encoding: 'utf8',
  });
}

test('brand CLI scans a Git listing larger than 1 MiB, including the last file', () => {
  const clean = runGuard('clean');
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /PASS/);
  const violation = runGuard('violation');
  assert.equal(violation.status, 1);
  assert.match(violation.stderr, /tail\.txt:1:1/);
});

test('brand CLI rejects spawn errors even when the exit status is zero', () => {
  const result = runGuard('spawn-error');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENOBUFS/);
  assert.doesNotMatch(result.stdout, /PASS/);
});

test('brand CLI preserves Git failure diagnostics', () => {
  const result = runGuard('git-error');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exit 128/);
  assert.match(result.stderr, /not a git repository/);
});

function runGuardWithFiles(virtualFiles) {
  const names = Object.keys(virtualFiles);
  const producer = `process.stdout.write(${JSON.stringify(names.join('\0') + '\0')})`;
  const preload = [
    "import cp from 'node:child_process';",
    "import fs from 'node:fs';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const originalSpawn = cp.spawnSync;',
    'const originalRead = fs.readFileSync;',
    'const files = ' + JSON.stringify(virtualFiles) + ';',
    'cp.spawnSync = (_command, _args, options) => originalSpawn(process.execPath, ["-e", ' + JSON.stringify(producer) + '], options);',
    'fs.readFileSync = (file, ...args) => Object.prototype.hasOwnProperty.call(files, String(file)) ? Buffer.from(files[String(file)]) : originalRead(file, ...args);',
    'syncBuiltinESMExports();',
  ].join('\n');
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), guard], {
    encoding: 'utf8',
  });
}

test('brand CLI blocks master-servant relationship terms in source, locales, and runtime prompts', () => {
  const zhViolation = runGuardWithFiles({
    'docs/example.md': '这里是' + '主' + '人说明',
  });
  assert.equal(zhViolation.status, 1);
  assert.match(zhViolation.stderr, /docs\/example\.md:1/);

  const koLocaleViolation = runGuardWithFiles({
    'apps/desktop/src/renderer/i18n/locales/ko/common.json': JSON.stringify({ msg: '주' + '인 전용' }),
  });
  assert.equal(koLocaleViolation.status, 1);
  assert.match(koLocaleViolation.stderr, /key "msg"/);

  const lzhLocaleViolation = runGuardWithFiles({
    'apps/desktop/src/renderer/i18n/locales/zh-Hans-x-lzh/common.json': JSON.stringify({ ownerOf: '{{name}} ' + '之' + '主' }),
  });
  assert.equal(lzhLocaleViolation.status, 1);
  assert.match(lzhLocaleViolation.stderr, /key "ownerOf"/);

  const promptOwnerViolation = runGuardWithFiles({
    'packages/maker-core/src/examplePrompt.ts': 'const p = "Reply to " + "your " + "owner";\nconst q = "your ' + 'owner";',
  });
  assert.equal(promptOwnerViolation.status, 1);
  assert.match(promptOwnerViolation.stderr, /examplePrompt\.ts:2/);

  const allowedTechnical = runGuardWithFiles({
    'apps/desktop/src/main/db.ts': "const sql = 'SELECT name FROM sqlite_master';",
    'apps/desktop/src/renderer/i18n/locales/zh-Hans-x-lzh/common.json': JSON.stringify({ topic: '群之主题', host: '此机之主机' }),
  });
  assert.equal(allowedTechnical.status, 0, allowedTechnical.stderr);
  assert.match(allowedTechnical.stdout, /PASS/);
});

test('brand CLI checks shipped Skill instructions and packaged partner prompts', () => {
  const skill = 'apps/desktop/resources/system-skills/test-skill/SKILL.md';
  const reference = 'apps/desktop/resources/system-skills/test-skill/references/workflow.md';
  const partner = 'apps/desktop/resources/bot-packages/test-partner/1.0.0/manifest.json';
  const cloudSkill = 'deploy/linux-desktop/runtime-skills/test-skill/SKILL.md';
  const locale = 'apps/mobile/src/i18n/locales/en/common.json';
  const result = runGuardWithFiles({
    [skill]: 'Address your owner by title.',
    [reference]: '* Ask my master before continuing.',
    [partner]: JSON.stringify({ profile: { identitySource: 'Start here.\nYour master expects updates.' } }),
    [locale]: JSON.stringify({ sample: 'Contact your owner.' }),
    [cloudSkill]: 'Wait for your owner to answer.',
  });

  assert.equal(result.status, 1, result.stdout);
  for (const path of [skill, reference, cloudSkill]) {
    assert.ok(result.stderr.includes(path + ':1'), result.stderr);
  }
  assert.ok(result.stderr.includes(partner + ':key "profile.identitySource"'), result.stderr);
  assert.ok(result.stderr.includes(locale + ':key "sample"'), result.stderr);
});

test('brand CLI requires model-facing text to name the user instead of an unqualified owner', () => {
  const tool = 'packages/lizi-mcps/src/xdt-helper/example.ts';
  const reviewer = 'apps/desktop/src/main/maker-host/auto-permission-reviewer.ts';
  const skill = 'apps/desktop/resources/system-skills/test-skill/SKILL.md';
  const violation = runGuardWithFiles({
    [tool]: "const a = 'Ask the user.';\nconst b = 'Tell the owner what is blocked.';",
    [reviewer]: '"once the",\n"owner\'s words already authorize it.",',
    [skill]: 'The owner answers in the page.',
  });
  assert.equal(violation.status, 1, violation.stdout);
  assert.ok(violation.stderr.includes(tool + ':2 uses "the owner"'), violation.stderr);
  assert.ok(violation.stderr.includes(reviewer + ':2'), violation.stderr);
  assert.ok(violation.stderr.includes(skill + ':1'), violation.stderr);

  const clean = runGuardWithFiles({
    [tool]: "const a = 'Ask the task owner to allow guests.';\nconst b = 'the owner-scoped store';",
    'apps/desktop/src/main/localDb/example.ts': "throw new Error('retry after the owner boundary settles');",
  });
  assert.equal(clean.status, 0, clean.stderr);
});

test('brand CLI permits technical key and branch phrases without masking later violations', () => {
  const source = 'packages/maker-core/src/examplePrompt.ts';
  const skill = 'apps/desktop/resources/system-skills/test-skill/SKILL.md';
  const clean = runGuardWithFiles({
    [source]: 'const example = "Rotate your master key and push to my master branch.";',
    [skill]: '* Rotate my master keys and compare your master branches.',
  });
  assert.equal(clean.status, 0, clean.stderr);

  const violation = runGuardWithFiles({
    [source]: 'const example = "Rotate your master key, then ask my master.";',
    [skill]: '* Compare your master branches, then notify your owner.',
  });
  assert.equal(violation.status, 1, violation.stdout);
  assert.ok(violation.stderr.includes(source + ':1 uses "my master"'), violation.stderr);
  assert.ok(violation.stderr.includes(skill + ':1 uses "your owner"'), violation.stderr);
});

test('brand CLI only permits the exact immutable historical bundle entry', () => {
  const folder = 'apps/desktop/resources/system-skills/_versions/';
  const old = folder + '2026-11-16-provider-sharing-shared-task-authority.md';
  const wording = '明确共享任务中的 Agent 沿任务原权限管理主' + '人的供应商分享成员，不新增访客工具权限门。';
  const clean = runGuardWithFiles({ [old]: wording });
  assert.equal(clean.status, 0, clean.stderr);

  const violation = runGuardWithFiles({
    [old]: wording + '\n新增：主' + '人',
    [folder + '2026-12-06-sample.md']: wording,
  });
  assert.equal(violation.status, 1, violation.stdout);
  assert.ok(violation.stderr.includes(old + ':2'), violation.stderr);
  assert.ok(violation.stderr.includes(folder + '2026-12-06-sample.md:1'), violation.stderr);
});

test('brand CLI rejects obsolete interactive view wording across user and model surfaces', () => {
  const paths = {
    'README.en.md': 'Browse MCP Apps',
    'docs/example.md': 'Old name: mCp\nApp',
    'docs/product-rules/plugin-views.md': 'Open MCP App here',
    'apps/desktop/src/renderer/i18n/locales/en/common.json': JSON.stringify({ value: 'MCP\tApp' }),
    'apps/mobile/src/i18n/locales/en/permissions.json': JSON.stringify({ value: 'MCP Apps' }),
    'apps/desktop/src/main/approvals.ts': 'export const label = "MCP App";',
    'packages/example/src/prompt.mts': 'export const prompt = "MCP Apps";',
    'apps/desktop/resources/system-skills/example/SKILL.md': 'Use MCP Apps',
    'apps/desktop/resources/system-skills/example/files/page.html': '<h1>MCP APP</h1>',
    'apps/desktop/resources/bot-packages/example/1.0.0/manifest.json': '{"description":"MCP apps"}',
    'deploy/linux-desktop/runtime-skills/example/SKILL.md': 'Create an MCP App',
  };
  const result = runGuardWithFiles(paths);
  assert.equal(result.status, 1, result.stdout);
  for (const path of Object.keys(paths)) assert.ok(result.stderr.includes(path + ':'), result.stderr);
});

test('brand CLI permits stable protocol identifiers and narrow terminology exemptions', () => {
  const legacy = 'MCP Apps';
  const result = runGuardWithFiles({
    'README.md': 'See mcpApps, mcp-apps, text/html;profile=mcp-app, @modelcontextprotocol/ext-apps, Cindy-MCP-Apps-Manual and Cindy-MCP-Apps-Manual-Sha256.',
    'docs/product-rules/plugin-views.md': '面向用户的文案不得使用「MCP App / MCP Apps」。',
    'apps/desktop/resources/system-skills/_versions/2026-12-03-record.md': legacy,
    'apps/desktop/src/main/__tests__/fixture.html': legacy,
    'apps/host/src/sample.test.mjs': legacy,
    'packages/example/src/nested.spec.tsx': legacy,
    'apps/desktop/src/vendor/generated.ts': legacy,
    'packages/plugin-protocol/author/v3.0.0/ghost.schema.json': legacy,
  });
  assert.equal(result.status, 0, result.stderr);
});

for (const [file, content, location] of [
  ['apps/mobile/locales/en.json', '{"NSPhotoLibraryUsageDescription":"Browse MCP Apps"}', 'key "NSPhotoLibraryUsageDescription"'],
  ['apps/desktop/help-knowledge/plugins.md', '打开 MCP App。', '1'],
  ['apps/desktop/README.md', 'Open an MCP App', '1'],
  ['packages/example/README.zh-CN.md', '使用 MCP Apps', '1'],
  ['packages/plugin-protocol/author/README.md', 'Build MCP Apps', '1'],
  ['apps/desktop/resources/bot-packages/example/1.0.0/manifest.json', String.raw`{"description":"MCP\u0020Apps"}`, 'key "description"'],
  ['apps/desktop/resources/bot-packages/example/1.0.0/manifest.json', String.raw`{"description":"MCP\nApp"}`, 'key "description"'],
  ['docs/example.md', '打开 MCP 应用。', '1'],
  ['apps/desktop/src/main/prompt.ts', 'export const title = "MCP应用";', '1'],
]) {
  test(`brand CLI rejects obsolete wording in ${file}: ${content}`, () => {
    const result = runGuardWithFiles({ [file]: content });
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(`${file}:${location}`), result.stderr);
  });
}

test('brand CLI exempts only the quoted ban and reports later occurrences on the same line', () => {
  const file = 'docs/product-rules/plugin-views.md';
  const result = runGuardWithFiles({ [file]: '不得使用「MCP App / MCP Apps」。打开 MCP App。' });
  assert.equal(result.status, 1, result.stdout);
  const hits = result.stderr.split('\n').filter(line => line.includes(`${file}:1 uses`));
  assert.equal(hits.length, 1, result.stderr);
  assert.match(hits[0], /uses "MCP App"/);
});

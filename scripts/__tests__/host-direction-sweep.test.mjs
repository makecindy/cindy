import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { CONFIG_REL_PATH } from '../check-host-migration-direction.mjs';
import { firstParentCommits, renderSweep, sweep } from '../host-direction-sweep.mjs';

const created = [];
after(() => { for (const dir of created) fs.rmSync(dir, { recursive: true, force: true }); });

const IPC = 'apps/desktop/src/main/demo/ipc.ts';
const CORE = 'apps/desktop/src/main/demo/demoCore.ts';
const STORE = 'apps/desktop/src/main/demo/store.ts';

const handler = (body) => [
  "import { ipcMain, app } from 'electron';",
  "import path from 'node:path';",
  "import { saveDemo } from './demoCore.js';",
  '',
  'export function registerDemoIpc(db: any) {',
  "  ipcMain.handle('demo:save', async (_event, raw: { name: string }) => {",
  ...body.map((line) => `    ${line}`),
  '  });',
  "  ipcMain.handle('demo:window', () => app.getName());",
  '}',
  '',
].join('\n');

const coverageFixture = (category, windowLine) => `${JSON.stringify({
  rows: [
    { channel: 'demo:save', kind: 'invoke', category, file: IPC, line: 6, sites: [`${IPC}:6`] },
    { channel: 'demo:window', kind: 'invoke', category: 'B', file: IPC, line: windowLine, sites: [`${IPC}:${windowLine}`] },
  ],
})}\n`;

const fakeCoverage = [
  "import fs from 'node:fs';",
  "fs.appendFileSync(process.env.HOST_DIRECTION_SWEEP_TEST_COUNTER, 'x');",
  "fs.copyFileSync('coverage-fixture.json', process.argv[process.argv.indexOf('--json') + 1]);",
  '',
].join('\n');

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hds-'));
  created.push(dir);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  const change = (files, message) => {
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const base = change({
    'apps/host/src/main.ts': "import { saveDemo } from '../../desktop/src/main/demo/demoCore.js';\nimport { registerDemoIpc } from '../../desktop/src/main/demo/ipc.js';\nexport const run = [saveDemo, registerDemoIpc];\n",
    [CORE]: 'export async function saveDemo(db: any, name: string) {\n  return db.insert(demoRows).values({ name });\n}\nconst demoRows = {};\n',
    [IPC]: handler(['return saveDemo(db, raw.name);']),
    [STORE]: 'export const placeholder = 1;\n',
    [CONFIG_REL_PATH]: `${JSON.stringify({ allowanceLines: 0, exemptions: [] })}\n`,
    'scripts/host-channel-coverage.mjs': fakeCoverage,
    'coverage-fixture.json': coverageFixture('A', 9),
  }, 'base');
  return { dir, git, change, base };
}

test('a sweep between two commits lists the PRs the gate would block and the Host-served handlers that grew on the desktop side', async () => {
  const r = repo();
  r.change({ 'README.md': 'docs\n' }, 'docs: readme (#101)');
  r.change({ [STORE]: "import { app } from 'electron';\nimport fs from 'node:fs';\nimport path from 'node:path';\nexport function save(value: string) {\n  fs.writeFileSync(path.join(app.getPath('userData'), 'demo.json'), value);\n}\n" }, 'fix: keep demo draft (#102)');
  const grown = ['if (!raw.name.trim()) throw new Error("empty");', 'const name = raw.name.trim().slice(0, 64);', 'const existing = await db.select().from({}).limit(1);', 'if (existing.length) return existing[0];', 'const audit = { at: Date.now(), name };', 'void audit;', 'return saveDemo(db, name);'];
  r.change({ [IPC]: handler(grown), 'coverage-fixture.json': coverageFixture('contract', 15) }, 'feat: dedupe demo names (#103)');
  const head = r.git('rev-parse', 'HEAD');
  const counter = path.join(r.dir, '..', `${path.basename(r.dir)}-coverage-runs`);
  created.push(counter);
  process.env.HOST_DIRECTION_SWEEP_TEST_COUNTER = counter;
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hds-out-'));
  created.push(out);
  assert.deepEqual(firstParentCommits(r.dir, r.base, head).map((commit) => commit.pr), [101, 102, 103]);
  const first = await sweep({ repo: r.dir, from: r.base, to: head, jobs: 2, out, log: () => {} });
  assert.deepEqual(first.records.map((record) => [record.pr, record.status]), [[101, 'skip'], [102, 'blocked'], [103, 'blocked']]);
  assert.match(first.records[1].violations[0].text, /新增profile 目录写入 1 处：apps\/desktop\/src\/main\/demo\/store\.ts 第 5 行/);
  assert.deepEqual(first.records[2].gaps.map((gap) => [gap.channels, gap.delta]), [[['invoke:demo:save'], 6]]);
  assert.match(first.report, /方向检查会拦：2 个/);
  assert.match(first.records[2].violations[0].text, /Host 已接管的通道只改了桌面那份 \+6 行：apps\/desktop\/src\/main\/demo\/ipc\.ts（3→9）/);
  assert.match(first.report, /\| #102 \| fix: keep demo draft \(#102\) \| test \| 新增profile 目录写入/);
  assert.match(first.report, /\| #103 \| feat: dedupe demo names \(#103\) \| invoke:demo:save \+6（apps\/desktop\/src\/main\/demo\/ipc\.ts:6） \| 没有 \|/);
  assert.equal(fs.readFileSync(path.join(out, 'report.md'), 'utf8'), first.report);
  assert.equal(fs.readFileSync(counter, 'utf8').length, 2);
  assert.deepEqual(r.git('worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
  const again = await sweep({ repo: r.dir, from: r.base, to: head, jobs: 2, out, log: () => {} });
  assert.equal(again.report, first.report);
  assert.equal(fs.readFileSync(counter, 'utf8').length, 2);
  await assert.rejects(sweep({ repo: r.dir, from: head, to: r.base, out, log: () => {} }), /不是 .* 的祖先/);
});

test('a commit whose coverage run fails is reported as unfinished instead of compliant', async () => {
  const r = repo();
  r.change({ [STORE]: 'export const placeholder = 2;\n', 'scripts/host-channel-coverage.mjs': 'process.exit(3);\n' }, 'refactor: store (#201)');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hds-out-'));
  created.push(out);
  const result = await sweep({ repo: r.dir, from: r.base, to: 'HEAD', jobs: 1, out, log: () => {} });
  assert.equal(result.records[0].status, 'incomplete');
  assert.match(result.records[0].incomplete[0], /覆盖清单没生成（退出码 3）/);
  assert.match(renderSweep(result.records, { from: r.base, to: r.base }), /分析没跑完：1 个[\s\S]*#201 refactor: store \(#201\)：覆盖清单没生成/);
});

test('backslashes and pipes in commit subjects stay inside their table cell', () => {
  const record = { sha: 'a'.repeat(40), pr: 301, subject: 'fix: path C:\\tmp\\|pipe', author: 'dev', status: 'blocked', violations: [{ text: 'x' }], incomplete: [], gaps: [], hostChanges: [] };
  const row = renderSweep([record], { from: 'a', to: 'b' }).split('\n').find((line) => line.startsWith('| #301 '));
  const cells = row.replace(/\\\\/g, '').split(/(?<!\\)\|/).slice(1, -1);
  assert.equal(cells.length, 4, row);
  assert.ok(row.includes(String.raw`C:\\tmp\\\|pipe`), row);
});

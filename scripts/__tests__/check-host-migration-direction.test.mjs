import { historicalDebt, readInventoryAt as readDebtTree, shardPath } from '../host-channel-shards.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { analyze, CONFIG_REL_PATH, fsSource, hostSharedModules, renderReport } from '../check-host-migration-direction.mjs';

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

const coverage = (lines, saveLine = 6) => ({
  rows: [
    { channel: 'demo:save', kind: 'invoke', category: 'A', file: IPC, line: saveLine, sites: [`${IPC}:${saveLine}`] },
    { channel: 'demo:window', kind: 'invoke', category: 'B', file: IPC, line: lines, sites: [`${IPC}:${lines}`] },
  ],
});

function repo(config = { allowanceLines: 0, exemptions: [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hmd-'));
  created.push(dir);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write('apps/host/src/main.ts', "import { saveDemo } from '../../desktop/src/main/demo/demoCore.js';\nimport { registerDemoIpc } from '../../desktop/src/main/demo/ipc.js';\nexport const run = [saveDemo, registerDemoIpc];\n");
  write(CORE, 'export async function saveDemo(db: any, name: string) {\n  return db.insert(demoRows).values({ name });\n}\nconst demoRows = {};\n');
  write(IPC, handler(['return saveDemo(db, raw.name);']));
  write(STORE, "export const placeholder = 1;\n");
  write(CONFIG_REL_PATH, `${JSON.stringify(config)}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  const change = (files, message = 'change') => {
    for (const [rel, text] of Object.entries(files)) write(rel, text);
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  return { dir, base, git, change };
}

const run = (r, head, lines = 9, saveLine = 6) => analyze({ repo: r.dir, base: r.base, head, coverage: coverage(lines, saveLine) });

test('a bug fix that adds business logic to a desktop-only Host channel handler is stopped with a concrete fix', () => {
  const r = repo();
  const body = ['if (!raw.name.trim()) throw new Error("empty");', 'const name = raw.name.trim().slice(0, 64);', 'const existing = await db.select().from({}).limit(1);', 'if (existing.length) return existing[0];', 'return saveDemo(db, name);'];
  const head = r.change({ [IPC]: handler(body) });
  const result = run(r, head, 13);
  assert.equal(result.aImpl.net, 4);
  assert.deepEqual(result.violations.map((v) => v.check), ['a-impl']);
  const report = renderReport(result);
  assert.match(report, /demo\/ipc\.ts：3 → 7 行/);
  assert.match(report, /invoke:demo:save/);
  assert.match(report, /\*Core\.ts/);
});

test('moving the same logic into the shared core passes and lowers the desktop count', () => {
  const r = repo();
  const core = 'export async function saveDemo(db: any, rawName: string) {\n  if (!rawName.trim()) throw new Error("empty");\n  const name = rawName.trim().slice(0, 64);\n  return db.insert(demoRows).values({ name });\n}\nconst demoRows = {};\n';
  const head = r.change({ [CORE]: core, [IPC]: handler(['return saveDemo(db, raw.name);']) });
  const result = run(r, head);
  assert.equal(result.aImpl.net, 0);
  assert.deepEqual(result.violations, []);
});

test('copy-only edits, test-only PRs and window channels do not trigger', () => {
  const r = repo();
  const copy = r.change({ [IPC]: handler(['return saveDemo(db, raw.name + " (copy)");']) });
  assert.deepEqual(run(r, copy).violations, []);
  const r2 = repo();
  const onlyTest = r2.change({ 'apps/desktop/src/main/demo/__tests__/ipc.test.ts': 'export {};\n' });
  assert.equal(run(r2, onlyTest).triggered, false);
  const r3 = repo();
  const windowOnly = r3.change({ [IPC]: handler(['return saveDemo(db, raw.name);']).replace("() => app.getName());", "() => {\n    const name = app.getName();\n    return name.trim();\n  });") });
  assert.deepEqual(run(r3, windowOnly).violations, []);
  const r4 = repo();
  const confirm = "import { dialog } from 'electron';\nexport async function confirmSave(name: string) {\n  const title = `Save ${name}?`;\n  const detail = name.length > 20 ? 'long' : 'short';\n  const { response } = await dialog.showMessageBox({ message: title, detail, buttons: ['OK', 'Cancel'] });\n  return response === 0;\n}\n";
  const withConfirm = handler(['if (!(await confirmSave(raw.name))) return null;', 'return saveDemo(db, raw.name);']).replace("import { saveDemo } from './demoCore.js';", "import { saveDemo } from './demoCore.js';\nimport { confirmSave } from './confirm.js';");
  const confirmed = run(r4, r4.change({ 'apps/desktop/src/main/demo/confirm.ts': confirm, [IPC]: withConfirm }), 11, 7);
  assert.deepEqual(confirmed.aImpl.files.map((file) => [file.file, file.delta]), [[IPC, 1]]);
  const r7 = repo();
  const flow = "import { shell } from 'electron';\nimport { confirmSave } from './confirm.js';\nexport const openDocs = () => shell.openExternal('https://example.invalid');\nexport async function askBeforeSave(name: string) {\n  const label = name.trim();\n  const ok = await confirmSave(label);\n  return ok ? label : null;\n}\n";
  const viaFlow = handler(['const name = await askBeforeSave(raw.name);', 'return name && saveDemo(db, name);']).replace("import { saveDemo } from './demoCore.js';", "import { saveDemo } from './demoCore.js';\nimport { askBeforeSave } from './flow.js';");
  const flowed = run(r7, r7.change({ 'apps/desktop/src/main/demo/confirm.ts': confirm, 'apps/desktop/src/main/demo/flow.ts': flow, [IPC]: viaFlow }), 11, 7);
  assert.deepEqual(flowed.aImpl.files.map((file) => [file.file, file.delta]), [[IPC, 1]]);
});

test('a second SQLite writer in a desktop-only file is stopped, the same write in a shared core is not', () => {
  const r = repo();
  const head = r.change({ [STORE]: "import { app } from 'electron';\nexport function mark(db: any) {\n  return db.insert(demoRows).values({ name: app.getName() });\n}\nconst demoRows = {};\n" });
  const result = run(r, head);
  assert.deepEqual(result.violations.map((v) => v.check), ['sqlite']);
  assert.match(renderReport(result), /demoRows: apps\/desktop\/src\/main\/demo\/demoCore\.ts/);
  const r2 = repo();
  const shared = r2.change({ 'apps/desktop/src/main/demo/markCore.ts': 'export function mark(db: any) {\n  return db.insert(demoRows).values({ name: "x" });\n}\nconst demoRows = {};\n' });
  assert.deepEqual(run(r2, shared).violations, []);
  const r3 = repo();
  const raw = r3.change({ [STORE]: "import { app } from 'electron';\nexport function mark(sqlite: any) {\n  sqlite.prepare('INSERT INTO demo_rows (name) VALUES (?)').run(app.getName());\n  return sqlite.prepare('SELECT name FROM demo_rows').all();\n}\n" });
  const rawResult = run(r3, raw);
  assert.deepEqual(rawResult.violations.map((v) => [v.check, v.delta]), [['sqlite', 1]]);
});

test('a new profile file write in a desktop-only file is stopped and exemptions are honoured', () => {
  const store = "import { app } from 'electron';\nimport fs from 'node:fs';\nimport path from 'node:path';\nexport function save(value: string) {\n  fs.writeFileSync(path.join(app.getPath('userData'), 'demo.json'), value);\n}\n";
  const r = repo();
  const result = run(r, r.change({ [STORE]: store }));
  assert.deepEqual(result.violations.map((v) => v.check), ['profile']);
  const scratch = store.replace("path.join(app.getPath('userData'), 'demo.json')", "path.join(os.tmpdir(), 'demo.json')").replace("import path from 'node:path';", "import path from 'node:path';\nimport os from 'node:os';") + "export const dataDir = () => app.getPath('userData');\n";
  const r3 = repo();
  assert.deepEqual(run(r3, r3.change({ [STORE]: scratch })).violations, []);
  const r6 = repo();
  const workspace = "import { app } from 'electron';\nimport fs from 'node:fs';\nexport async function writeWorkspaceFile(absPath: string, content: string) {\n  await fs.promises.writeFile(absPath, content);\n  return app.getName();\n}\n";
  assert.deepEqual(run(r6, r6.change({ [STORE]: workspace })).violations, []);
  const r5 = repo();
  const helper = "import { app } from 'electron';\nimport path from 'node:path';\nexport function demoDataPath(name: string) {\n  return path.join(app.getPath('userData'), 'demo', name);\n}\n";
  const indirect = "import { app } from 'electron';\nimport fs from 'node:fs';\nimport { demoDataPath } from './paths.js';\nconst state = { file: '' };\nexport function load() {\n  state.file = demoDataPath(app.getName());\n}\nexport function save(value: string) {\n  fs.renameSync(state.file, `${state.file}.bak`);\n  fs.writeFileSync(state.file, value);\n}\n";
  const viaHelper = run(r5, r5.change({ 'apps/desktop/src/main/demo/paths.ts': helper, [STORE]: indirect }));
  assert.deepEqual(viaHelper.violations.map((v) => [v.check, v.delta]), [['profile', 2]]);
  const r2 = repo({ allowanceLines: 0, exemptions: [{ file: STORE, check: 'profile', reason: 'window bounds' }] });
  const exempted = run(r2, r2.change({ [STORE]: store }));
  assert.deepEqual(exempted.violations, []);
  assert.equal(exempted.notices.length, 1);
});

test('the allowance lets a small fix through and still stops larger growth', () => {
  const body = ['const name = raw.name.trim();', 'return saveDemo(db, name);'];
  const r = repo({ allowanceLines: 2, exemptions: [] });
  assert.deepEqual(run(r, r.change({ [IPC]: handler(body) }), 10).violations, []);
  const r2 = repo({ allowanceLines: 2, exemptions: [] });
  const big = ['const name = raw.name.trim();', 'if (!name) throw new Error("empty");', 'if (name.length > 64) throw new Error("long");', 'return saveDemo(db, name);'];
  assert.deepEqual(run(r2, r2.change({ [IPC]: handler(big) }), 12).violations.map((v) => v.check), ['a-impl']);
});

test('a green-light channel listed in the baseline gets a migrate-it-now hint, other channels do not', () => {
  const r = repo({ allowanceLines: 0, exemptions: [], adoptable: [{ channel: 'demo:save', access: 'read', conditions: '读完复核 owner。' }] });
  const head = r.change({ [IPC]: handler(['const name = raw.name.trim();', 'return saveDemo(db, name);']) });
  const result = run(r, head, 10);
  assert.deepEqual(result.adoptable.map((entry) => entry.channel), ['demo:save']);
  assert.match(renderReport(result), /绿灯：demo:save 可以整条迁到 Host（只读）。准入：读完复核 owner。/);
  const r3 = repo({ allowanceLines: 0, exemptions: [], pending: [{ channel: 'demo:save', conditions: '先交接写权。' }] });
  const held = run(r3, r3.change({ [IPC]: handler(['const name = raw.name.trim();', 'return saveDemo(db, name);']) }), 10);
  assert.match(renderReport(held), /黄灯：demo:save 只抽核心，暂不整条迁到 Host。解封前提：先交接写权。/);
  const r2 = repo();
  const plain = run(r2, r2.change({ [IPC]: handler(['const name = raw.name.trim();', 'return saveDemo(db, name);']) }), 10);
  assert.deepEqual(plain.adoptable, []);
  assert.match(renderReport(plain), /不要顺手改 Host 路由/);
});

test('logic that merely broadcasts to windows still counts; only ask-the-user helpers are window logic', () => {
  const r = repo();
  const broadcast = "import { BrowserWindow } from 'electron';\nexport function broadcastSaved(name: string) {\n  for (const win of BrowserWindow.getAllWindows()) win.webContents.send('demo:saved', name);\n}\n";
  const flow = "import { shell } from 'electron';\nimport { broadcastSaved } from './broadcast.js';\nexport const openDocs = () => shell.openExternal('https://example.invalid');\nexport async function normalizeAndAnnounce(name: string) {\n  const label = name.trim().slice(0, 64);\n  if (!label) throw new Error('empty');\n  broadcastSaved(label);\n  return label;\n}\n";
  const ipc = handler(['const name = await normalizeAndAnnounce(raw.name);', 'return saveDemo(db, name);']).replace("import { saveDemo } from './demoCore.js';", "import { saveDemo } from './demoCore.js';\nimport { normalizeAndAnnounce } from './flow.js';");
  const result = run(r, r.change({ 'apps/desktop/src/main/demo/broadcast.ts': broadcast, 'apps/desktop/src/main/demo/flow.ts': flow, [IPC]: ipc }), 11, 7);
  assert.deepEqual(result.aImpl.files.map((file) => [file.file, file.delta]), [['apps/desktop/src/main/demo/flow.ts', 6], [IPC, 1]]);
  assert.deepEqual(result.violations.map((v) => v.check), ['a-impl']);
});

const covOf = (rows) => ({ rows: rows.map(([channel, line, category = 'A']) => ({ channel, kind: 'invoke', category, file: IPC, line, sites: [`${IPC}:${line}`] })) });
const between = (r, base, head, rows) => analyze({ repo: r.dir, base, head, coverage: covOf(rows) });
const lineOfText = (text, needle) => text.split('\n').findIndex((line) => line.includes(needle)) + 1;

test('equal-length SQL edits are re-parsed, and writes are compared by verb and table', () => {
  const pad = `// ${'x'.repeat(80)}\n`;
  const sql = (statement) => `${pad}import { app } from 'electron';\nexport function sweep(sqlite: any) {\n  sqlite.prepare('${statement}').run();\n  return app.getName();\n}\n${pad}`;
  const r = repo();
  const selectHead = r.change({ [STORE]: sql('SELECT * FROM demo_rows') });
  const deleteHead = r.change({ [STORE]: sql('DELETE   FROM demo_rows') });
  assert.deepEqual(between(r, selectHead, deleteHead, []).violations.map((v) => [v.check, v.delta, v.sites[0].verb, v.sites[0].table]), [['sqlite', 1, 'delete', 'demo_rows']]);
  const drizzle = (table) => `import { app } from 'electron';\nexport function mark(db: any) {\n  return db.update(${table}).set({ name: app.getName() });\n}\nconst prior = {};\nconst live = {};\n`;
  const r2 = repo();
  const prior = r2.change({ [STORE]: drizzle('prior') });
  const moved = between(r2, prior, r2.change({ [STORE]: drizzle('live') }), []);
  assert.deepEqual(moved.violations.map((v) => [v.check, v.delta, v.sites[0].table]), [['sqlite', 1, 'live']]);
  const r3 = repo();
  const quoted = r3.change({ [STORE]: sql("SELECT \\'delete from demo_rows\\' AS note FROM demo_rows") });
  assert.deepEqual(run(r3, quoted).writes, []);
});

test('profile writes are judged by each call target, not by the enclosing function', () => {
  const mixed = "import { app } from 'electron';\nimport fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nexport function save(value: string) {\n  fs.writeFileSync(path.join(os.tmpdir(), 'draft.json'), value);\n  fs.writeFileSync(path.join(app.getPath('userData'), 'demo.json'), value);\n}\n";
  const r = repo();
  assert.deepEqual(run(r, r.change({ [STORE]: mixed })).violations.map((v) => [v.check, v.delta]), [['profile', 1]]);
  const either = "import { app } from 'electron';\nimport fs from 'node:fs';\nimport os from 'node:os';\nimport path from 'node:path';\nexport function save(value: string, draft: boolean) {\n  const scratch = os.tmpdir();\n  const home = app.getPath('userData');\n  fs.writeFileSync(path.join(draft ? scratch : home, 'demo.json'), value);\n}\n";
  const r3 = repo();
  assert.deepEqual(run(r3, r3.change({ [STORE]: either })).violations.map((v) => [v.check, v.delta]), [['profile', 1]]);
  const inline = either.replace("  const scratch = os.tmpdir();\n  const home = app.getPath('userData');\n", '').replace('draft ? scratch : home', "draft ? os.tmpdir() : app.getPath('userData')");
  const r4 = repo();
  assert.deepEqual(run(r4, r4.change({ [STORE]: inline })).violations.map((v) => [v.check, v.delta]), [['profile', 1]]);
  const readOnly = "import { app } from 'electron';\nimport fs from 'node:fs';\nimport path from 'node:path';\nexport function load() {\n  return fs.readFileSync(path.join(app.getPath('userData'), 'demo.json'), 'utf8');\n}\nexport function writeInto(target: string, value: string) {\n  fs.writeFileSync(target, value);\n}\n";
  const r2 = repo();
  assert.deepEqual(run(r2, r2.change({ [STORE]: readOnly })).writes, []);
});

test('paths with spaces or Chinese are analysed, undecodable paths are reported as incomplete', () => {
  const r = repo();
  const named = 'apps/desktop/src/main/demo/存储 文件.ts';
  const result = run(r, r.change({ [named]: "import { app } from 'electron';\nexport function mark(db: any) {\n  return db.insert(rows).values({ name: app.getName() });\n}\nconst rows = {};\n" }));
  assert.deepEqual(result.violations.map((v) => [v.check, v.file]), [['sqlite', named]]);
  const r2 = repo();
  const blob = execFileSync('git', ['-C', r2.dir, 'hash-object', '-w', '--stdin'], { input: 'export const x = 1;\n' }).toString().trim();
  const entry = Buffer.concat([Buffer.from(`100644 ${blob}\t${'apps/desktop/src/main/demo/bad'}`), Buffer.from([0xff]), Buffer.from('.ts'), Buffer.from([0])]);
  execFileSync('git', ['-C', r2.dir, 'update-index', '-z', '--index-info'], { input: entry });
  r2.git('commit', '-q', '-m', 'bad path');
  const broken = run(r2, r2.git('rev-parse', 'HEAD'));
  assert.match(broken.incomplete.join('\n'), /不是合法 UTF-8/);
  assert.doesNotMatch(renderReport(broken), /方向正确/);
});

test('base and head are measured symmetrically, so deleting an old handler offsets a new one', () => {
  const body = (n) => Array.from({ length: n }, (_, i) => `    const step${i} = raw.name.slice(${i});`);
  const ipc = (channel, n) => ["import { ipcMain } from 'electron';", "import { saveDemo } from './demoCore.js';", '', 'export function registerDemoIpc(db: any) {',
    "  ipcMain.handle('demo:save', async (_event, raw: { name: string }) => saveDemo(db, raw.name));",
    `  ipcMain.handle('${channel}', async (_event, raw: { name: string }) => {`, ...body(n), '    return saveDemo(db, raw.name);', '  });', '}', ''].join('\n');
  const r = repo();
  const old = r.change({ [IPC]: ipc('demo:old', 25), 'docs/host/channel-debt-baseline.json': '{"channels":["invoke:demo:old","invoke:demo:save"]}\n' });
  const text = ipc('demo:new', 24);
  const head = r.change({ [IPC]: text, 'docs/host/channel-debt-baseline.json': '{"channels":["invoke:demo:new","invoke:demo:save"]}\n' });
  const result = between(r, old, head, [['demo:save', 5], ['demo:new', lineOfText(text, "'demo:new'")]]);
  assert.equal(result.aImpl.net, -1);
  assert.deepEqual(result.violations, []);
});

test('business code that sits next to a window broadcast in the same helper still counts', () => {
  const flow = "import { BrowserWindow } from 'electron';\nexport async function saveAndAnnounce(name: string) {\n  const label = name.trim().slice(0, 64);\n  if (!label) throw new Error('empty');\n  const stamp = Date.now();\n  for (const win of BrowserWindow.getAllWindows()) win.webContents.send('demo:saved', label);\n  return { label, stamp };\n}\n";
  const ipc = handler(['const saved = await saveAndAnnounce(raw.name);', 'return saveDemo(db, saved.label);']).replace("import { saveDemo } from './demoCore.js';", "import { saveDemo } from './demoCore.js';\nimport { saveAndAnnounce } from './flow.js';");
  const r = repo();
  const result = run(r, r.change({ 'apps/desktop/src/main/demo/flow.ts': flow, [IPC]: ipc }), 11, 7);
  assert.deepEqual(result.aImpl.files.map((file) => [file.file, file.delta]), [['apps/desktop/src/main/demo/flow.ts', 6], [IPC, 1]]);
});

test('a desktop module imported by a Host .mjs entry counts as shared', () => {
  const marker = "export function markerName(db: any) {\n  return db.insert(markers).values({});\n}\nconst markers = {};\n";
  const markerRel = 'apps/desktop/src/main/demo/markerIo.ts';
  const r = repo();
  const linked = r.change({
    'apps/host/src/native.mjs': "import { markerName } from '../../desktop/src/main/demo/markerIo.js';\nexport const name = markerName;\n",
    'apps/host/src/main.ts': "import './native.mjs';\nimport { saveDemo } from '../../desktop/src/main/demo/demoCore.js';\nimport { registerDemoIpc } from '../../desktop/src/main/demo/ipc.js';\nexport const run = [saveDemo, registerDemoIpc];\n",
    [markerRel]: marker,
  });
  assert.ok(hostSharedModules(fsSource(r.dir)).has(markerRel));
  assert.deepEqual(run(r, linked).violations, []);
  const r2 = repo();
  assert.deepEqual(run(r2, r2.change({ [markerRel]: marker })).violations.map((v) => v.check), ['sqlite']);
});

test('a failed coverage run or an unresolved site marks the analysis incomplete instead of green', () => {
  const r = repo();
  const head = r.change({ [IPC]: handler(['return saveDemo(db, raw.name + " (copy)");']) });
  const failed = analyze({ repo: r.dir, base: r.base, head, coverage: coverage(9), coverageError: '覆盖清单脚本退出码 1' });
  assert.doesNotMatch(renderReport(failed), /方向正确/);
  assert.match(renderReport(failed), /分析未完成[\s\S]*退出码 1/);
  const lost = between(r, r.base, head, [['demo:save', 4]]);
  assert.match(lost.incomplete.join('\n'), /找不到注册调用：apps\/desktop\/src\/main\/demo\/ipc\.ts:4/);
  r.change({ 'scripts/host-channel-coverage.mjs': "import fs from 'node:fs';\nfs.writeFileSync(process.argv[process.argv.indexOf('--json') + 1], JSON.stringify({ rows: [] }));\nprocess.exit(1);\n" });
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, '../check-host-migration-direction.mjs'), '--repo', r.dir, '--base', r.base, '--head', 'HEAD', '--report-only'], { encoding: 'utf8' });
  assert.equal(cli.status, 2);
  assert.match(cli.stdout, /分析未完成[\s\S]*退出码 1/);
  assert.doesNotMatch(cli.stdout, /方向正确/);
  r.change({ 'scripts/host-channel-coverage.mjs': 'process.abort();\n' });
  const aborted = spawnSync(process.execPath, [path.join(import.meta.dirname, '../check-host-migration-direction.mjs'), '--repo', r.dir, '--base', r.base, '--head', 'HEAD', '--report-only'], { encoding: 'utf8', cwd: r.dir });
  assert.equal(aborted.status, 2);
  assert.match(aborted.stdout, /分析未完成：覆盖清单脚本被信号 SIGABRT 终止（多半是内存不够）。本 PR 没改覆盖清单脚本时先重跑一次/);
  assert.doesNotMatch(aborted.stdout, /方向正确/);
  r.change({ 'scripts/host-channel-coverage.mjs': "import fs from 'node:fs';\nimport v8 from 'node:v8';\nif (v8.getHeapStatistics().heap_size_limit < 8000 * 1024 * 1024) process.abort();\nfs.writeFileSync(process.argv[process.argv.indexOf('--json') + 1], JSON.stringify({ rows: [] }));\n" });
  const roomy = spawnSync(process.execPath, [path.join(import.meta.dirname, '../check-host-migration-direction.mjs'), '--repo', r.dir, '--base', r.base, '--head', 'HEAD', '--report-only'], { encoding: 'utf8', cwd: r.dir, env: { ...process.env, NODE_OPTIONS: '' } });
  assert.doesNotMatch(roomy.stdout, /SIGABRT/);
  const broken = spawnSync(process.execPath, [path.join(import.meta.dirname, '../check-host-migration-direction.mjs'), '--repo', r.dir, '--base', 'no-such-base', '--head', 'HEAD', '--report-only'], { encoding: 'utf8', cwd: r.dir });
  assert.equal(broken.status, 2);
  assert.match(broken.stdout, /分析未完成：检查器出错（.+）。先把分支和主干同步一次再推/);
});

test('deleting an old desktop file offsets the smaller replacement, whether the handler or only its helper moved', () => {
  const steps = (n, make) => Array.from({ length: n }, (_, i) => `  ${make(i)}`);
  const OLD = 'apps/desktop/src/main/demo/oldNormalize.ts';
  const NEW = 'apps/desktop/src/main/demo/tidyName.ts';
  const desktopHelper = (fn, n, make) => ["import { app } from 'electron';", 'export const appName = () => app.getName();', `export function ${fn}(name: string) {`, ...steps(n, make), '  return name;', '}', ''].join('\n');
  const oldHelper = desktopHelper('normalizeOld', 77, (i) => `const step${i} = name.slice(${i});`);
  const newHelper = desktopHelper('tidyName', 27, (i) => `const part${i} = name.charAt(${i * 3}).toUpperCase();`);
  const via = (fn, spec) => handler([`const name = ${fn}(raw.name);`, 'return saveDemo(db, name);']).replace("import { saveDemo } from './demoCore.js';", `import { saveDemo } from './demoCore.js';\nimport { ${fn} } from './${spec}.js';`);
  const r = repo();
  const old = r.change({ [OLD]: oldHelper, [IPC]: via('normalizeOld', 'oldNormalize') });
  fs.rmSync(path.join(r.dir, OLD));
  const head = r.change({ [NEW]: newHelper, [IPC]: via('tidyName', 'tidyName') });
  const helperMoved = between(r, old, head, [['demo:save', 7], ['demo:window', 11, 'B']]);
  assert.deepEqual(helperMoved.aImpl.files.map((file) => [file.file, file.before, file.after]), [[IPC, 4, 4], [NEW, 0, 30], [OLD, 80, 0]]);
  assert.equal(helperMoved.aImpl.net, -50);
  assert.deepEqual(helperMoved.violations, []);
  const LEGACY = 'apps/desktop/src/main/demo/legacyIpc.ts';
  const MODERN = 'apps/desktop/src/main/demo/modernIpc.ts';
  const register = (fn, n, make) => ["import { ipcMain } from 'electron';", '', `export function ${fn}() {`, "  ipcMain.handle('demo:legacy', async (_event, raw: { name: string }) => {",
    ...steps(n, make).map((line) => `  ${line}`), '    return raw.name;', '  });', '}', ''].join('\n');
  const r2 = repo();
  const before = r2.change({ [LEGACY]: register('registerLegacy', 40, (i) => `const step${i} = raw.name.slice(${i});`) });
  fs.rmSync(path.join(r2.dir, LEGACY));
  const modern = register('registerModern', 10, (i) => `const bit${i} = raw.name.codePointAt(${i * 7}) ?? 0;`);
  const after = r2.change({ [MODERN]: modern });
  const handlerMoved = analyze({ repo: r2.dir, base: before, head: after, coverage: { rows: [{ channel: 'demo:legacy', kind: 'invoke', category: 'A', file: MODERN, line: 4, sites: [`${MODERN}:4`] }] } });
  assert.deepEqual(handlerMoved.aImpl.files.map((file) => [file.file, file.before, file.after]), [[MODERN, 0, 13], [LEGACY, 43, 0]]);
  assert.equal(handlerMoved.aImpl.net, -30);
  assert.deepEqual(handlerMoved.aImpl.channels.map((entry) => entry.delta), [-30]);
  assert.deepEqual(handlerMoved.violations, []);
});

test('an ask-the-user helper that also validates or queries counts its business lines and keeps tracing its callees', () => {
  const CONFIRM = 'apps/desktop/src/main/demo/confirm.ts';
  const confirm = [
    "import { dialog } from 'electron';",
    'function cleanName(name: string) {',
    '  const trimmed = name.trim();',
    "  if (!trimmed) throw new Error('empty');",
    '  return trimmed.slice(0, 64);',
    '}',
    'export async function confirmSave(db: any, name: string) {',
    '  const label = cleanName(name);',
    '  const existing = await db.select().from({}).limit(1);',
    '  if (existing.length) return false;',
    "  const { response } = await dialog.showMessageBox({ message: `Save ${label}?`, buttons: ['OK', 'Cancel'] });",
    '  return response === 0;',
    '}',
    '',
  ].join('\n');
  const ipc = handler(['if (!(await confirmSave(db, raw.name))) return null;', 'return saveDemo(db, raw.name);']).replace("import { saveDemo } from './demoCore.js';", "import { saveDemo } from './demoCore.js';\nimport { confirmSave } from './confirm.js';");
  const r = repo();
  const result = run(r, r.change({ [CONFIRM]: confirm, [IPC]: ipc }), 11, 7);
  assert.deepEqual(result.aImpl.files.map((file) => [file.file, file.delta]), [[CONFIRM, 11], [IPC, 1]]);
  assert.deepEqual(result.violations.map((v) => v.check), ['a-impl']);
});

test('SQL is split on semicolons outside quotes and comments, so quoted text is not a write but a chained write is', () => {
  const store = (statement) => `import { app } from 'electron';\nexport function peek(sqlite: any) {\n  app.getName();\n  return sqlite.prepare(${JSON.stringify(statement)}).all();\n}\n`;
  const r = repo();
  assert.deepEqual(run(r, r.change({ [STORE]: store("SELECT 'note; DELETE FROM demo_rows' AS note") })).writes, []);
  const r2 = repo();
  assert.deepEqual(run(r2, r2.change({ [STORE]: store("SELECT 'it''s; fine' -- trailing; DELETE FROM demo_rows\n/* ; UPDATE demo_rows SET x = 1 */ FROM demo_rows") })).writes, []);
  const r3 = repo();
  const chained = run(r3, r3.change({ [STORE]: store("SELECT 'a;b' AS x; DELETE FROM demo_rows") }));
  assert.deepEqual(chained.violations.map((v) => [v.check, v.delta, v.sites[0].verb, v.sites[0].table]), [['sqlite', 1, 'delete', 'demo_rows']]);
});

const servedCoverage = (lines, saveLine = 6) => ({
  rows: [
    { channel: 'demo:save', kind: 'invoke', category: 'contract', file: IPC, line: saveLine, sites: [`${IPC}:${saveLine}`, 'apps/desktop/src/main/bootstrap-electron.ts:10'] },
    { channel: 'demo:window', kind: 'invoke', category: 'B', file: IPC, line: lines, sites: [`${IPC}:${lines}`] },
  ],
});
const HOST_ROUTES = 'apps/host/src/demo-routes.ts';
const HOST_BIND = 'apps/host/src/demo-bind.ts';
const ENTRIES = 'packages/maker-shared/src/demoEntries.ts';
const grownBody = ['if (!raw.name.trim()) throw new Error("empty");', 'const name = raw.name.trim().slice(0, 64);', 'const existing = await db.select().from({}).limit(1);', 'if (existing.length) return existing[0];', 'return saveDemo(db, name);'];

function servedRepo(config) {
  const r = repo(config);
  r.change({
    [HOST_ROUTES]: "import { saveDemo } from '../../desktop/src/main/demo/demoCore.js';\nexport const routes = { 'demo:save': (db: any, name: string) => saveDemo(db, name) };\n",
    [ENTRIES]: "export const DEMO_SAVE = 'demo:save';\n",
    [HOST_BIND]: "import { DEMO_SAVE } from '../../../packages/maker-shared/src/demoEntries.js';\nexport const bound = [DEMO_SAVE];\n",
  });
  r.base = r.git('rev-parse', 'HEAD');
  return r;
}

test('logic added only to the desktop copy of a channel Host already serves is stopped and points at the Host handler', () => {
  const r = servedRepo();
  const result = analyze({ repo: r.dir, base: r.base, head: r.change({ [IPC]: handler(grownBody) }), coverage: servedCoverage(13) });
  assert.deepEqual(result.violations.map((v) => v.check), ['host-served']);
  assert.equal(result.violations[0].net, 4);
  assert.deepEqual(result.aImpl.files, []);
  const report = renderReport(result);
  assert.match(report, /✗ Host 已经接管的通道，本 PR 只在桌面那份实现里净增 4 行，Host 那份没有跟着改。/);
  assert.match(report, /demo\/ipc\.ts：3 → 7 行[\s\S]*invoke:demo:save/);
  assert.match(report, /Host 处理这些通道的代码在 apps\/host\/src\/demo-(routes|bind)\.ts/);
  assert.match(report, /check: "host-served"/);
});

test('the same desktop growth passes with a reviewer note when the PR also changes the Host handler, found by string or by exported constant', () => {
  for (const hostFile of [HOST_ROUTES, HOST_BIND]) {
    const r = servedRepo();
    const extra = hostFile === HOST_ROUTES
      ? "import { saveDemo } from '../../desktop/src/main/demo/demoCore.js';\nexport const routes = { 'demo:save': (db: any, name: string) => saveDemo(db, name.trim().slice(0, 64)) };\n"
      : "import { DEMO_SAVE } from '../../../packages/maker-shared/src/demoEntries.js';\nexport const bound = [DEMO_SAVE, 'trimmed'];\n";
    const result = analyze({ repo: r.dir, base: r.base, head: r.change({ [IPC]: handler(grownBody), [hostFile]: extra }), coverage: servedCoverage(13) });
    assert.deepEqual(result.violations, [], hostFile);
    assert.deepEqual(result.served.hostChanges, [hostFile]);
    assert.match(renderReport(result), new RegExp(`本 PR 同时改了 Host 那份（${hostFile.replace(/[./]/g, '\\$&')}）`));
  }
});

test('single-line log statements added to a Host-served handler are diagnostics, not logic', () => {
  const r = servedRepo();
  const logs = Array.from({ length: 24 }, (_, i) => `log.info('save step ${i}', { at: Date.now() });`);
  const result = analyze({ repo: r.dir, base: r.base, head: r.change({ [IPC]: handler([...logs, 'return saveDemo(db, raw.name);']) }), coverage: servedCoverage(8 + logs.length + 1) });
  assert.deepEqual(result.violations, []);
  assert.equal(result.served.net, 0);
});

test('touching a shared module the Host handler imports does not count as updating Host when the new logic stays in the desktop copy', () => {
  const r = servedRepo();
  const result = analyze({ repo: r.dir, base: r.base, head: r.change({
    [IPC]: handler(grownBody),
    [CORE]: 'export async function saveDemo(db: any, name: string) {\n  return db.insert(demoRows).values({ name: name.normalize() });\n}\nconst demoRows = {};\n',
  }), coverage: servedCoverage(13) });
  assert.deepEqual(result.violations.map((v) => v.check), ['host-served']);
  assert.deepEqual(result.served.hostChanges, []);
});

test('writing the new logic into the shared core, or registering a window-only exemption, passes the Host-served check', () => {
  const r = servedRepo();
  const shared = analyze({ repo: r.dir, base: r.base, head: r.change({
    [CORE]: 'export async function saveDemo(db: any, raw: string) {\n  const name = raw.trim().slice(0, 64);\n  if (!name) throw new Error("empty");\n  const existing = await db.select().from({}).limit(1);\n  if (existing.length) return existing[0];\n  return db.insert(demoRows).values({ name });\n}\nconst demoRows = {};\n',
  }), coverage: servedCoverage(9) });
  assert.deepEqual(shared.violations, []);
  const exempted = servedRepo({ allowanceLines: 0, exemptions: [{ file: IPC, check: 'host-served', reason: 'window-only preview' }] });
  const result = analyze({ repo: exempted.dir, base: exempted.base, head: exempted.change({ [IPC]: handler(grownBody) }), coverage: servedCoverage(13) });
  assert.deepEqual(result.violations, []);
});

test('an exemption added by the PR itself is not honoured, and the report asks an approver to confirm it once', () => {
  const store = "import { app } from 'electron';\nimport fs from 'node:fs';\nimport path from 'node:path';\nexport function save(value: string) {\n  fs.writeFileSync(path.join(app.getPath('userData'), 'demo.json'), value);\n}\n";
  const r = repo();
  const selfExempt = { allowanceLines: 0, exemptions: [{ file: STORE, check: 'profile', reason: 'window bounds' }] };
  const result = run(r, r.change({ [STORE]: store, [CONFIG_REL_PATH]: `${JSON.stringify(selfExempt)}\n` }));
  assert.deepEqual(result.violations.map((v) => [v.file, v.check]), [[STORE, 'profile']]);
  assert.deepEqual(result.proposedExemptions.map((entry) => [entry.file, entry.check]), [[STORE, 'profile']]);
  assert.match(renderReport(result), /新增了 apps\/desktop\/src\/main\/demo\/store\.ts 的 profile 豁免[\s\S]*MagicLizi 或 zqchris/);
  const r2 = repo();
  r2.change({ [CONFIG_REL_PATH]: `${JSON.stringify(selfExempt)}\n` });
  r2.base = r2.git('rev-parse', 'HEAD');
  const later = run(r2, r2.change({ [STORE]: store }));
  assert.deepEqual(later.violations, []);
  assert.deepEqual(later.proposedExemptions, []);
});

const RENAME_HOST = 'apps/host/src/demo-rename.ts';
const twoChannelIpc = (saveBody, renameBody) => [
  "import { ipcMain, app } from 'electron';",
  "import { saveDemo } from './demoCore.js';",
  '',
  'export function registerDemoIpc(db: any) {',
  "  ipcMain.handle('demo:save', async (_event, raw: { name: string }) => {",
  ...saveBody.map((line) => `    ${line}`),
  '  });',
  "  ipcMain.handle('demo:rename', async (_event, raw: { name: string }) => {",
  ...renameBody.map((line) => `    ${line}`),
  '  });',
  "  ipcMain.handle('demo:window', () => app.getName());",
  '}',
  '',
].join('\n');
const twoChannelCoverage = (saveBody, renameBody) => {
  const save = 5;
  const rename = save + saveBody.length + 2;
  const windowLine = rename + renameBody.length + 2;
  return {
    rows: [
      { channel: 'demo:save', kind: 'invoke', category: 'contract', file: IPC, line: save, sites: [`${IPC}:${save}`] },
      { channel: 'demo:rename', kind: 'invoke', category: 'contract', file: IPC, line: rename, sites: [`${IPC}:${rename}`] },
      { channel: 'demo:window', kind: 'invoke', category: 'B', file: IPC, line: windowLine, sites: [`${IPC}:${windowLine}`] },
    ],
  };
};
const plainBody = ['return saveDemo(db, raw.name);'];
const renameHostRoutes = (body) => `export const renameRoutes = { 'demo:rename': (name: string) => ${body} };\n`;
const savedHostRoutes = "import { saveDemo } from '../../desktop/src/main/demo/demoCore.js';\nexport const routes = { 'demo:save': (db: any, name: string) => saveDemo(db, name.trim().slice(0, 64)) };\n";

function twoChannelRepo(config) {
  const r = servedRepo(config);
  r.change({ [IPC]: twoChannelIpc(plainBody, plainBody), [RENAME_HOST]: renameHostRoutes('name') });
  r.base = r.git('rev-parse', 'HEAD');
  return r;
}

test('changing the Host handler of one Host-served channel does not excuse desktop-only growth in another channel', () => {
  const r = twoChannelRepo();
  const result = analyze({ repo: r.dir, base: r.base, head: r.change({ [IPC]: twoChannelIpc(grownBody, grownBody), [HOST_ROUTES]: savedHostRoutes }), coverage: twoChannelCoverage(grownBody, grownBody) });
  assert.deepEqual(result.violations.map((v) => [v.check, v.net, v.channels.flatMap((entry) => entry.channels)]), [['host-served', 4, ['invoke:demo:rename']]]);
  assert.deepEqual(result.violations[0].hostFiles, [RENAME_HOST]);
  assert.deepEqual(result.notices.map((n) => [n.check, n.net, n.channels.flatMap((entry) => entry.channels), n.hostChanges]), [['host-served', 4, ['invoke:demo:save'], [HOST_ROUTES]]]);
  const report = renderReport(result);
  assert.match(report, /✗ Host 已经接管的通道，本 PR 只在桌面那份实现里净增 4 行，Host 那份没有跟着改。\n[^\n]*\n    · invoke:demo:rename/);
  assert.match(report, /本 PR 改到的 Host 代码（apps\/host\/src\/demo-routes\.ts）只对应别的通道/);
  assert.match(report, /· Host 已接管的通道（invoke:demo:save），桌面那份净增 4 行；本 PR 同时改了 Host 那份（apps\/host\/src\/demo-routes\.ts）/);

  const small = twoChannelRepo({ allowanceLines: 2, exemptions: [] });
  const fewLines = ['const name = raw.name.trim();', 'return saveDemo(db, name);'];
  const tolerated = analyze({ repo: small.dir, base: small.base, head: small.change({ [IPC]: twoChannelIpc(grownBody, fewLines), [HOST_ROUTES]: savedHostRoutes }), coverage: twoChannelCoverage(grownBody, fewLines) });
  assert.deepEqual(tolerated.violations, []);
  assert.deepEqual(tolerated.notices.map((n) => [n.check, n.hostChanges]), [['host-served', [HOST_ROUTES]]]);
});

test('desktop growth in two Host-served channels passes with one reviewer note when the PR updates both Host handlers', () => {
  const r = twoChannelRepo();
  const result = analyze({ repo: r.dir, base: r.base, head: r.change({ [IPC]: twoChannelIpc(grownBody, grownBody), [HOST_ROUTES]: savedHostRoutes, [RENAME_HOST]: renameHostRoutes('name.trim()') }), coverage: twoChannelCoverage(grownBody, grownBody) });
  assert.deepEqual(result.violations, []);
  assert.deepEqual([...result.served.hostChanges].sort(), [RENAME_HOST, HOST_ROUTES]);
  assert.deepEqual(result.notices.map((n) => [n.check, n.net]), [['host-served', 8]]);
});

test('a Host-served exemption added by the PR itself is listed for an approver to confirm', () => {
  const r = servedRepo();
  const selfExempt = { allowanceLines: 0, exemptions: [{ file: IPC, check: 'host-served', reason: 'window-only preview' }] };
  const result = analyze({ repo: r.dir, base: r.base, head: r.change({ [IPC]: handler(grownBody), [CONFIG_REL_PATH]: `${JSON.stringify(selfExempt)}\n` }), coverage: servedCoverage(13) });
  assert.deepEqual(result.violations.map((v) => v.check), ['host-served']);
  assert.deepEqual(result.proposedExemptions.map((entry) => [entry.file, entry.check]), [[IPC, 'host-served']]);
  assert.match(renderReport(result), /新增了 apps\/desktop\/src\/main\/demo\/ipc\.ts 的 host-served 豁免[\s\S]*MagicLizi 或 zqchris/);
});

test('the CLI skips without building the coverage inventory when no desktop main source changed', () => {
  const r = repo();
  r.change({ 'scripts/host-channel-coverage.mjs': 'process.exit(3);\n' });
  const base = r.git('rev-parse', 'HEAD');
  r.change({ 'apps/desktop/src/renderer/page.ts': 'export const page = 1;\n', 'apps/desktop/src/main/demo/__tests__/ipc.test.ts': 'export {};\n' });
  const cli = spawnSync(process.execPath, [path.join(import.meta.dirname, '../check-host-migration-direction.mjs'), '--repo', r.dir, '--base', base, '--head', 'HEAD'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /未改动桌面主进程源码，跳过/);
});

test('the production baseline exempts only the SQLite probe, leaving the outbox writer visible', () => {
  const r = repo(JSON.parse(fs.readFileSync(new URL('../../' + CONFIG_REL_PATH, import.meta.url), 'utf8')));
  const probe = 'apps/desktop/src/main/localDb/nativeAbiProbe.ts';
  const outbox = 'apps/desktop/src/main/cindy-media/outboxProtection.ts';
  const writer = "import { app } from 'electron';\nexport const write = db => db.insert(demoRows).values({ name: app.getName() });\n";
  const result = run(r, r.change({ [probe]: writer, [outbox]: writer }));
  assert.deepEqual(result.violations.map(v => [v.file, v.check]), [[outbox, 'sqlite']]);
  assert.deepEqual(result.notices.filter(n => n.exempted).map(n => [n.file, n.check]), [[probe, 'sqlite']]);
});

test('direction reads historical retirements from the selected commit', () => {
  const r = repo();
  const key = 'invoke:demo:old';
  const legacy = r.change({ 'docs/host/channel-debt-baseline.json': JSON.stringify({ channels: [key] }) });
  const retired = r.change({
    'docs/host/debt-shards/format.json': '{"version":2}',
    [shardPath('invoke', 'demo:old')]: JSON.stringify({ channel: 'demo:old', kind: 'invoke', row: null, retiredDebt: true }),
  });
  assert.deepEqual(historicalDebt(readDebtTree(r.dir, legacy)), [key]);
  assert.deepEqual(historicalDebt(readDebtTree(r.dir, retired)), []);
});

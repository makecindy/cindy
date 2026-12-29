const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const build = path.join(root, '.vite/build');
const electronModules = new Set(['electron', 'electron/main', 'electron/common', 'original-fs']);

function loadDesktop(directory) {
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, isReady: () => false, whenReady: () => new Promise(() => {}),
    getAppPath: () => root, getVersion: () => '1.0.0', getName: () => 'Cindy',
    getPath: key => path.join(os.homedir(), key), setPath() {}, setName() {}, setDesktopName() {},
    setAsDefaultProtocolClient: () => true, setAppUserModelId() {}, getLocale: () => 'en-US',
    getPreferredSystemLanguages: () => ['en-US'], hasSingleInstanceLock: () => true, requestSingleInstanceLock: () => true, disableHardwareAcceleration() {},
    commandLine: { appendSwitch() {}, getSwitchValue: () => '', hasSwitch: () => false },
  });
  const electron = { app, ipcMain: Object.assign(new EventEmitter(), { handle() {}, removeHandler() {} }),
    protocol: { registerSchemesAsPrivileged() {} }, nativeTheme: new EventEmitter(),
    BrowserWindow: { getAllWindows: () => [] }, webContents: { getAllWebContents: () => [] } };
  process.resourcesPath = os.homedir();
  const load = Module._load;
  Module._load = function (id, parent, main) {
    if (id === 'original-fs') return fs;
    if (electronModules.has(id)) return electron;
    return load.call(this, id, parent, main);
  };
  require(path.join(directory, 'index.js'));
  const chunks = fs.readdirSync(directory).filter(name => /^bootstrap-electron-[\w-]+\.js$/.test(name));
  assert.equal(chunks.length, 1, 'expected exactly one production bootstrap chunk');
  require(path.join(directory, chunks[0]));
  fs.writeSync(1, 'main and bootstrap loaded\n');
}

if (process.argv[2] === '--probe') {
  try {
    loadDesktop(process.argv[3]);
    process.exit(0);
  } catch (error) {
    fs.writeSync(2, String(error.stack) + '\n');
    process.exit(1);
  }
} else {
  test('every production main chunk resolves its load-time CommonJS imports', async () => {
    const { parseAst } = require('rollup/parseAst');
    const { loadConfigFromFile } = await import('vite');
    const externals = new Set();
    for (const name of fs.readdirSync(root).filter(file => /^vite\..+\.config\.ts$/.test(file) && file !== 'vite.renderer.config.ts')) {
      const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, name));
      for (const id of config.build?.rollupOptions?.external ?? []) externals.add(id);
    }
    const files = fs.readdirSync(build).filter(name => name.endsWith('.js'));
    assert.ok(files.includes('index.js'));
    for (const name of files) {
      const file = path.join(build, name);
      const resolve = Module.createRequire(file).resolve;
      function visit(node) {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
          const id = node.arguments[0]?.value;
          if (typeof id === 'string' && !Module.isBuiltin(id) && !electronModules.has(id)) {
            assert.ok(id.startsWith('.') || externals.has(id), name + ': undeclared external ' + id);
            resolve(id);
          }
        }
        if (node.type === 'CallExpression' && ['FunctionExpression', 'ArrowFunctionExpression'].includes(node.callee.type)) {
          visit(node.callee.body);
        }
        if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression' || node.type === 'FunctionDeclaration') return;
        for (const child of Object.values(node)) {
          if (Array.isArray(child)) child.forEach(visit);
          else visit(child);
        }
      }
      visit(parseAst(fs.readFileSync(file, 'utf8')));
    }
  });
  test('Node can load the production entry and bootstrap with Electron unready', t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-main-load-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home,
      XDT_DEVICE_ID_OVERRIDE: 'cindy-bundle-probe', PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
    const probe = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + home,
      __filename, '--probe', build], { env, cwd: home, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, (probe.stderr || '').split('\n').map(line => line.slice(0, 500)).join('\n'));
    assert.match(probe.stdout, /main and bootstrap loaded/);
  });
}

const { app, protocol } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const root = process.argv[2];
if (!root || !path.isAbsolute(root) || !fs.existsSync(path.join(root, 'isolation.json'))) throw Error('isolation receipt required');
for (const key of ['appData', 'userData', 'sessionData', 'logs', 'crashDumps', 'temp']) {
  const dir = path.join(root, 'profile', key);
  fs.mkdirSync(dir, { recursive: true }); app.setPath(key, dir);
}
app.setName('Cindy Anonymous Retirement Verification');
protocol.registerSchemesAsPrivileged([{ scheme: 'cindy-ghost', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: false, stream: false, corsEnabled: false } }]);
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  app.dock?.hide(); await require(path.join(root, 'bundle', 'main.cjs')).run(root); app.exit(0);
}).catch(error => { fs.writeFileSync(path.join(root, 'failure.txt'), String(error.stack || error)); app.exit(1); });

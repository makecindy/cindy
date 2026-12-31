import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const source = process.argv[2];
const root = mkdtempSync(path.join(tmpdir(), 'types-'));
writeFileSync(path.join(root, 'app.cjs'), `const { app } = require('electron');
if (process.argv[2] === 'hide') app.dock.hide(); else app.setActivationPolicy('prohibited');
app.setPath('userData', process.argv[3]); setTimeout(() => app.exit(0), 4000);`);
for (const [name, mode, plist] of [['hide', 'hide', []], ['prohibited', 'prohibited', []], ['prohibited+LSUIElement', 'prohibited', ['LSUIElement']], ['hide+LSUIElement', 'hide', ['LSUIElement']]]) {
  const bundle = path.join(root, name, 'Electron.app');
  cpSync(source, bundle, { recursive: true, verbatimSymlinks: true });
  for (const key of plist) execFileSync('/usr/bin/plutil', ['-replace', key, '-bool', 'YES', path.join(bundle, 'Contents/Info.plist')]);
  for (let round = 1; round <= 2; round++) {
    const child = spawn(path.join(bundle, 'Contents/MacOS/Electron'), [path.join(root, 'app.cjs'), mode, path.join(root, name, 'data')], { stdio: 'ignore' });
    const began = Date.now(), seen = [];
    while (Date.now() - began < 3000) {
      let type = 'not registered';
      try { type = execFileSync('/usr/bin/lsappinfo', ['info', '-only', 'ApplicationType', String(child.pid)], { encoding: 'utf8' }).trim().replace(/.*=/, '') || type; } catch {}
      if (seen.at(-1)?.type !== type) seen.push({ type, at: Date.now() - began });
      await delay(5);
    }
    console.log('TYPES', name, 'round', round, seen.map(row => row.type + '@' + row.at + 'ms').join(' -> '));
    child.kill('SIGKILL');
  }
}

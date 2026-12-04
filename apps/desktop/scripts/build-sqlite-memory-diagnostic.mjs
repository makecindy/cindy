import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Explicit developer/candidate build. No downloads, no ordinary release dependency.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const out = process.argv[2];
if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('This build adapter requires Windows x64 MSVC');
if (!out || !path.isAbsolute(out)) throw Error('Usage: build-sqlite-memory-diagnostic.mjs NEW_ABSOLUTE_DIRECTORY');
fs.mkdirSync(out, { recursive: false });
const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Microsoft Visual Studio/Installer/vswhere.exe');
const vs = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8', windowsHide: true }).trim();
const latest = dir => fs.readdirSync(dir).filter(n => /^\d+(\.\d+)+$/.test(n)).sort((a,b) => b.localeCompare(a, undefined, {numeric:true}))[0];
const vcRoot = path.join(vs, 'VC/Tools/MSVC'), vc = path.join(vcRoot, latest(vcRoot));
const kits = path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Windows Kits/10');
const sdk = latest(path.join(kits, 'Include')), bin = path.join(vc, 'bin/Hostx64/x64');
const include = [path.join(vc,'include'), ...['ucrt','shared','um'].map(d => path.join(kits,'Include',sdk,d))].join(';');
const lib = [path.join(vc,'lib/x64'), ...['ucrt','um'].map(d => path.join(kits,'Lib',sdk,d,'x64'))].join(';');
const file = path.join(out,'sqlite-memory.dll');
const source = path.join(root,'apps/desktop/native/sqlite-memory/sqlite-memory.c');
execFileSync(path.join(bin,'cl.exe'), ['/nologo','/LD','/O2','/MT', '/I'+path.join(root,'node_modules/better-sqlite3/deps/sqlite3'), source,
  '/Fo'+path.join(out,'sqlite-memory.obj'), '/link', '/OUT:'+file], { cwd:out, windowsHide:true, stdio:'inherit',
  env:{...process.env, INCLUDE:include, LIB:lib, PATH:bin+';'+process.env.PATH} });
const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const manifest = {schema:'cindy-sqlite-memory-extension-v1', platform:process.platform, arch:process.arch, file:'sqlite-memory.dll', sha256,
  sourceSha256:createHash('sha256').update(fs.readFileSync(source)).digest('hex'), scope:'private-opt-in; same-library sqlite3_db_status and sqlite3_status64'};
fs.writeFileSync(path.join(out,'sqlite-memory.json'), JSON.stringify(manifest,null,2)+'\n', {flag:'wx'});
console.log(JSON.stringify({directory:out,...manifest}));

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const source = path.dirname(fileURLToPath(import.meta.url));
const [output] = process.argv.slice(2);
if (!output || !path.isAbsolute(output)) throw new Error('Absolute output directory required');
fs.mkdirSync(output, { recursive: true });
function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60000 });
  if (result.error || result.status !== 0)
    throw new Error(`Linux input build failed: ${command}: ${result.stderr || result.error}`);
  return result.stdout.trim();
}
const protocols = {
  'virtual-keyboard-unstable-v1': source,
  'wlr-virtual-pointer-unstable-v1': source,
  'kde-output-order-v1': source,
  'ext-data-control-v1': path.join(source, '..', 'linux-clipboard'),
};
for (const [name, directory] of Object.entries(protocols)) {
  const xml = path.join(directory, name + '.xml');
  run('wayland-scanner', ['client-header', xml, path.join(output, name + '.h')]);
  run('wayland-scanner', ['private-code', xml, path.join(output, name + '.c')]);
}
const flags = run('pkg-config', [
  '--cflags',
  '--libs',
  'wayland-client',
  'xkbcommon',
  'json-c',
  'x11',
  'xtst',
]).split(/\s+/);
const gio = spawnSync('pkg-config', ['--cflags', '--libs', 'gio-unix-2.0'], {
  encoding: 'utf8',
  timeout: 60000,
});
const gnome = gio.status === 0 ? gio.stdout.trim().split(/\s+/).filter(Boolean) : null;
if (!gnome) console.warn('Linux input: GNOME and KDE backends skipped (gio-unix-2.0 missing)');
const binary = path.join(output, 'cindy-linux-desktop-input');
run('cc', [
  '-std=c11',
  '-Wall',
  '-Wextra',
  '-Werror',
  '-O2',
  ...(gnome ? ['-DCINDY_GNOME'] : []),
  path.join(source, 'main.c'),
  ...Object.keys(protocols).map((name) => path.join(output, name + '.c')),
  '-I',
  output,
  ...flags,
  ...(gnome ?? []),
  '-lm',
  '-o',
  binary + '.tmp',
]);
fs.renameSync(binary + '.tmp', binary);

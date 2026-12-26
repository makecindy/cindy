import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import electron from 'electron';
import { buildSync } from 'esbuild';
import { buildDesktopBlur } from '../native/desktop-blur/build.mjs';
import { buildMacAddon } from '../native/build-mac-addon.mjs';

const { values } = parseArgs({
  options: {
    focus: { type: 'boolean' },
    uhd: { type: 'boolean' },
    rounds: { type: 'string', default: '3' },
    seconds: { type: 'string', default: '5' },
  },
});
if (process.platform !== 'darwin') throw new Error('Requires macOS');
const rounds = Number(values.rounds);
const seconds = Number(values.seconds);
if (!Number.isInteger(rounds) || rounds < 1 || !Number.isInteger(seconds) || seconds < 1)
  throw new Error('Expected positive integer rounds and seconds');

const fixture = join(import.meta.dirname, 'fixtures/wallpaper-video');
const renderer = join(import.meta.dirname, '../src/renderer');
const temp = mkdtempSync(join(tmpdir(), 'cindy-wallpaper-'));
const env = { ...process.env, HOME: temp, CFFIXED_USER_HOME: temp, TMPDIR: temp };
delete env.ELECTRON_RUN_AS_NODE;
function run(binary, args, timeout) {
  const result = spawnSync(binary, args, { env, timeout, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (binary === electron && result.status === 2) process.exitCode = 2;
  else if (result.status !== 0) throw new Error(`Fixture exited ${result.signal ?? result.status}`);
}

try {
  buildDesktopBlur(join(temp, 'resources/tools/desktop-blur/cindy-desktop-blur.node'));
  buildMacAddon(join(fixture, 'metrics.mm'), join(temp, 'metrics.node'), process.arch, ['AppKit']);
  for (const file of ['cindy-studio.mp4', 'cindy-studio.webp'])
    copyFileSync(join(renderer, 'assets/wallpapers', file), join(temp, file));
  if (values.uhd) {
    run(
      'swift',
      [
        '-module-cache-path',
        join(temp, 'modules'),
        '-suppress-warnings',
        join(fixture, 'make-4k.swift'),
        join(temp, 'cindy-studio.mp4'),
        join(temp, '4k.mp4'),
      ],
      120000,
    );
  }
  for (const file of ['main.cjs', 'preload.cjs', 'renderer.jsx']) {
    const browser = file === 'renderer.jsx';
    buildSync({
      entryPoints: [join(fixture, file)],
      bundle: true,
      platform: browser ? 'browser' : 'node',
      external: ['electron'],
      jsx: 'automatic',
      loader: { '.webp': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.PROD': 'true' },
      outfile: join(temp, browser ? 'renderer.js' : file),
    });
  }
  const css = readFileSync(join(renderer, 'styles/globals.css'), 'utf8').replace(
    /^@import.*$/gm,
    '',
  );
  writeFileSync(
    join(temp, 'index.html'),
    `<!DOCTYPE html><html data-wallpaper-active="true">
    <meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'unsafe-inline'">
    <style>${css}</style><style>html,body{margin:0;height:100%}:root{
    --motion-fast:150ms;--motion-ease-move:linear;--surface:#181818;
    --app-wallpaper-image:url("cindy-studio.webp");--app-wallpaper-veil:55%}
    </style><body><div id="root"></div><script src="renderer.js"></script></body></html>`,
  );
  writeFileSync(join(temp, 'options.json'), JSON.stringify({ ...values, rounds, seconds }));
  run(
    electron,
    [`--user-data-dir=${temp}`, join(temp, 'main.cjs')],
    (60 + rounds * (seconds + 3) * 60) * 1000,
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}

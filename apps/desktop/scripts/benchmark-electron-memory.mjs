import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { summarizeMemory, checkTiming } from './lib/electron-memory-report.mjs';
import sessionSwitch from './fixtures/session-switch/ui-page.mjs';
import { buildPage } from './ui-page/build.mjs';
import { origin, pageResponse } from './ui-page/run.mjs';

const { values } = parseArgs({
  options: {
    'text-only': { type: 'boolean', default: false },
    'paused-seconds': { type: 'string', default: '5' },
    'active-seconds': { type: 'string', default: '30' },
    'idle-seconds': { type: 'string', default: '60' },
  },
});
const seconds = (name) => {
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value < 1 || value > 86400)
    throw new Error('Invalid ' + name);
  return value;
};
const config = {
  active: seconds('active-seconds'),
  paused: seconds('paused-seconds'),
  idle: seconds('idle-seconds'),
  taskCount: 9,
  turns: 24,
  largeTurns: 500,
  imageCount: values['text-only'] ? 0 : 8,
  imageSize: 1536,
  batches: 3,
};
const viewport = sessionSwitch.viewport;
const dir = fileURLToPath(new URL('./fixtures/electron-memory/', import.meta.url));
const bundle = await buildPage({ dir, entry: './fixture.tsx', stubs: sessionSwitch.stubs });
const scratch = await mkdtemp(path.join(os.tmpdir(), 'cindy-electron-memory-'));
const bundleDir = path.join(scratch, 'bundle');
try {
  const context = {
    page: 'electron-memory',
    case: 'default',
    theme: 'light',
    locale: 'zh-CN',
    platform: process.platform,
    viewport,
    data: config,
  };
  for (const [key, { body }] of bundle.files) {
    const relative = key.startsWith('/assets/')
      ? key
      : '/b/' + bundle.bundleDigest.slice(0, 16) + key;
    const file = path.join(bundleDir, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }
  await writeFile(path.join(bundleDir, 'index.html'), pageResponse(origin, bundle, context).body);
  for (let batch = 1; batch <= config.batches; batch++) {
    for (let i = 0; i < config.imageCount; i++) {
      await sharp({
        create: {
          width: config.imageSize,
          height: config.imageSize,
          channels: 3,
          background: { r: i * 30, g: batch * 60, b: 170 },
        },
      })
        .png()
        .toFile(path.join(bundleDir, 'assets', 'sample-images-' + batch + '-' + i + '.png'));
    }
  }
  const profile = path.join(scratch, 'profile');
  await mkdir(path.join(scratch, 'evidence'));
  const child = spawn(
    createRequire(import.meta.url)('electron'),
    [
      '--user-data-dir=' + profile,
      fileURLToPath(new URL('./benchmark-electron-memory.cjs', import.meta.url)),
    ],
    {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            /^(PATH|SYSTEMROOT|WINDIR|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|LANG|LC_ALL)$/i.test(
              key,
            ),
          ),
        ),
        HOME: scratch,
        USERPROFILE: scratch,
        TMPDIR: scratch,
        TEMP: scratch,
        TMP: scratch,
        CINDY_UI_PROFILE: profile,
        CINDY_UI_BUNDLE_DIR: bundleDir,
        CINDY_UI_EVIDENCE_DIR: path.join(scratch, 'evidence'),
        CINDY_UI_WIDTH: String(viewport.width),
        CINDY_UI_HEIGHT: String(viewport.height),
        CINDY_UI_OWNER_PID: String(process.pid),
        MEMORY_CONFIG: JSON.stringify(config),
      },
    },
  );
  const stop = () => child.kill();
  const watchdog = setTimeout(stop, (config.active + config.paused + config.idle + 300) * 1000);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) =>
        code === 0 ? resolve() : reject(new Error('Electron exited ' + code)),
      );
    });
  } finally {
    clearTimeout(watchdog);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  const rows = (await readFile(path.join(scratch, 'evidence', 'samples.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const end = rows.pop();
  if (!end?.complete) throw new Error('Incomplete memory run');
  const timing = checkTiming(rows, end);
  if (!timing.valid) process.exitCode = 1;
  process.stdout.write(
    JSON.stringify({
      ...end,
      timing,
      config,
      viewport,
      sourceDigest: bundle.sourceDigest,
      scope:
        'Hidden Electron UI harness, synthetic history and live store events. No desktop bootstrap, real agents, database, or external network.',
      units:
        'MiB. Sampled process working sets and V8 used heap. GC checkpoints do not flush Chromium caches.',
      phases: summarizeMemory(rows),
      rows,
    }) + '\n',
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}

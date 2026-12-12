import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { build, type BuildOptions, type Metafile } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';
import { isElectronPackage } from '../../../../../host/scripts/host-package-inputs.js';

const repo = path.resolve(__dirname, '../../../../../..');
const orchestration = 'apps/desktop/src/main/maker-orchestration';
const DESKTOP_ONLY_MODULES = [
  'apps/desktop/src/main/maker-host/index.ts',
  'apps/desktop/src/main/maker-host/model-context-settings.ts',
  'apps/desktop/src/main/device-link/index.ts',
  'apps/desktop/src/main/localDb/ipc/messages.ts',
  'apps/desktop/src/main/messagePersistBroadcaster.desktop.ts',
];

async function importClosure(input: Pick<BuildOptions, 'entryPoints' | 'stdin'>): Promise<Metafile> {
  const result = await build({
    absWorkingDir: repo, bundle: true, write: false, metafile: true, splitting: true, platform: 'node', format: 'esm',
    target: 'node22', outdir: path.join(os.tmpdir(), 'cindy-orchestration-graph-unused'), logLevel: 'silent',
    ...input,
    plugins: [{ name: 'orchestration-graph', setup(builder) {
      builder.onResolve({ filter: /\?(?:raw|inline|url)$/ }, args => ({ path: args.path, namespace: 'vite-asset' }));
      builder.onLoad({ filter: /.*/, namespace: 'vite-asset' }, () => ({ contents: '', loader: 'text' }));
      builder.onResolve({ filter: /^[^./]/ }, args => (isBuiltin(args.path)
        || !(args.path.startsWith('@cindy/') || /^cindy-tools(\/|$)/.test(args.path) || args.path.startsWith('#'))
        ? { path: args.path, external: true } : undefined));
    } }],
  });
  return result.metafile;
}

function electronImporters(metafile: Metafile): string[] {
  return Object.entries(metafile.inputs)
    .filter(([, input]) => input.imports.some(item => item.external && (isElectronPackage(item.path) || item.path === 'original-fs')))
    .map(([file]) => file);
}

describe.each(['fork.ts', 'rewind.ts'])('%s import closure', (entry) => {
  let metafile: Metafile;
  beforeAll(async () => { metafile = await importClosure({ entryPoints: [`${orchestration}/${entry}`] }); }, 60_000);

  it('bundles the orchestration core itself', () => {
    expect(Object.keys(metafile.inputs)).toContain(`${orchestration}/${entry}`);
  });

  it('loads under plain Node without Electron', () => {
    expect(electronImporters(metafile)).toEqual([]);
  });

  it('reaches no Desktop assembly or Desktop-only runtime module', () => {
    const inputs = Object.keys(metafile.inputs);
    expect(inputs.filter(file => file.endsWith('.desktop.ts'))).toEqual([]);
    expect(inputs.filter(file => DESKTOP_ONLY_MODULES.includes(file))).toEqual([]);
  });
});

it.each([
  "import 'electron/main';",
  "export { app } from 'electron/common';",
  "export const load = () => import('electron/renderer');",
  "export const api = require('electron/main');",
])('identifies the importing source for %s', async (contents) => {
  const sourcefile = 'electron-subpath-fixture.ts';
  const metafile = await importClosure({ stdin: { contents, sourcefile, resolveDir: repo, loader: 'ts' } });
  expect(electronImporters(metafile)).toEqual([sourcefile]);
});

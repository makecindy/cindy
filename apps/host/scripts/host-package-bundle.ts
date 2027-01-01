import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { build, type BuildOptions, type Plugin } from 'esbuild';
import { HOST_PACKAGE_MAIN, isElectronPackage } from './host-package-inputs.js';
import { runtimeDependencyPlugin } from './runtime-dependency-plugin.mjs';

export const SEPARATE_HOST_WORKSPACES = new Set(['@cindy/browser-control-runtime']);

export const HOST_ENTRY_BANNER = {
  js: 'import { createRequire as hostCreateRequire } from "node:module"; const require = hostCreateRequire(import.meta.url);',
} as const;

export function packageName(specifier: string): string {
  return specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
}

export function packageRoot(name: string, requireFn: NodeRequire, specifier = name): string {
  for (const parent of requireFn.resolve.paths(name) ?? []) {
    const candidate = path.join(parent, name, 'package.json');
    if (syncFs.existsSync(candidate)) return path.dirname(syncFs.realpathSync(candidate));
  }
  let resolved: string;
  try { resolved = requireFn.resolve(`${name}/package.json`); }
  catch { resolved = requireFn.resolve(specifier); }
  let dir = path.dirname(syncFs.realpathSync(resolved));
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (syncFs.existsSync(manifest) && JSON.parse(syncFs.readFileSync(manifest, 'utf8')).name === name) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`Cannot locate runtime package ${name}`);
    dir = parent;
  }
}

export function createHostNodePlugins(
  repo: string,
  host: string,
  dependencies: Map<string, string>,
  separateWorkspaces: ReadonlySet<string> = SEPARATE_HOST_WORKSPACES,
): Plugin[] {
  return [
    runtimeDependencyPlugin(args => {
      if (args.path.endsWith('?raw') || args.pluginData?.hostRawAsset) return;
      if (isBuiltin(args.path)) return { path: args.path, external: true };
      if (isElectronPackage(args.path)) {
        throw new Error(`Node runtime imports Electron: ${path.relative(repo, args.importer)}`);
      }
      const name = packageName(args.path);
      if ((args.path.startsWith('@cindy/') && !separateWorkspaces.has(name)) || args.path.startsWith('#')) return;
      if (name === 'esbuild') return { path: args.path, external: true };
      const source = packageRoot(name, createRequire(args.importer || path.join(host, 'package.json')), args.path);
      if (!separateWorkspaces.has(name) && source.startsWith(path.join(repo, 'packages') + path.sep)
          && !source.split(path.sep).includes('node_modules')) return;
      if (dependencies.has(name) && dependencies.get(name) !== source) throw new Error(`Multiple entry versions of ${name}`);
      dependencies.set(name, source);
      return { path: args.path, external: true };
    }),
    {
      name: 'raw-assets',
      setup(builder) {
        builder.onResolve({ filter: /\?raw$/ }, async args => {
          const bare = args.path.slice(0, -4);
          const resolved = bare.startsWith('.') || path.isAbsolute(bare)
            ? { path: path.resolve(args.resolveDir, bare) }
            : await builder.resolve(bare, {
              resolveDir: args.resolveDir,
              kind: args.kind,
              pluginData: { hostRawAsset: true },
            });
          return { ...resolved, namespace: 'raw' };
        });
        builder.onLoad({ filter: /.*/, namespace: 'raw' }, async args => ({
          contents: await fs.readFile(args.path, 'utf8'),
          loader: 'text',
        }));
      },
    },
  ];
}

export function createHostCommonBuildOptions({
  repo,
  plugins,
  metadata,
  region,
}: {
  repo: string;
  plugins: Plugin[];
  metadata: unknown;
  region: string;
}): BuildOptions {
  return {
    absWorkingDir: repo,
    bundle: true,
    platform: 'node',
    target: 'node22',
    plugins,
    logLevel: 'warning',
    define: {
      __CINDY_HOST_RELEASE__: JSON.stringify(metadata),
      'import.meta.env.VITE_CINDY_AUTH_REGION': JSON.stringify(region),
    },
  };
}

export function createHostMainBuildOptions(
  common: BuildOptions,
  outfile: string,
  extraOptions: BuildOptions = {},
): BuildOptions {
  return {
    ...common,
    ...extraOptions,
    entryPoints: [HOST_PACKAGE_MAIN],
    outfile,
    format: 'esm',
    banner: HOST_ENTRY_BANNER,
  };
}

export async function buildSeparateWorkspacePackage({
  repo,
  host,
  source,
  destination,
  manifest,
  separateWorkspaces = SEPARATE_HOST_WORKSPACES,
}: {
  repo: string;
  host: string;
  source: string;
  destination: string;
  manifest: Record<string, unknown> & { name: string; exports: Record<string, unknown> };
  separateWorkspaces?: ReadonlySet<string>;
}): Promise<Map<string, string>> {
  const entries: Record<string, string> = {};
  const exportsMap: Record<string, string> = {};
  for (const [key, value] of Object.entries(manifest.exports)) {
    if (typeof value !== 'string') throw new Error(`Unsupported Host workspace export: ${manifest.name} ${key}`);
    const entry = key === '.' ? 'index' : key.slice(2);
    entries[entry] = path.resolve(source, value);
    exportsMap[key] = `./dist/${entry}.js`;
  }
  const dependencies = new Map<string, string>();
  await fs.mkdir(destination, { recursive: true });
  await build({
    entryPoints: entries,
    outdir: path.join(destination, 'dist'),
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    plugins: createHostNodePlugins(repo, host, dependencies, separateWorkspaces),
    banner: HOST_ENTRY_BANNER,
  });
  await fs.writeFile(path.join(destination, 'package.json'), JSON.stringify({
    ...manifest,
    exports: exportsMap,
    main: './dist/index.js',
    scripts: undefined,
    devDependencies: undefined,
  }, null, 2) + '\n');
  for (const name of ['LICENSE', 'NOTICE']) {
    if (syncFs.existsSync(path.join(source, name))) await fs.copyFile(path.join(source, name), path.join(destination, name));
  }
  return dependencies;
}

export function addImplicitHostRuntimePackages(
  packages: Map<string, string>,
  repo: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const hostRequire = createRequire(path.join(repo, 'apps/host/package.json'));
  const desktopRequire = createRequire(path.join(repo, 'apps/desktop/package.json'));
  const imRequire = createRequire(path.join(repo, 'packages/lizi-im/package.json'));
  packages.set('discord.js', packageRoot('discord.js', imRequire));
  packages.set('node-machine-id', packageRoot('node-machine-id', hostRequire));
  packages.set('node-pty', packageRoot('node-pty', desktopRequire));
  packages.set('sharp', packageRoot('sharp', desktopRequire));
  packages.set('playwright-core', packageRoot('playwright-core', hostRequire));
  packages.set('semver', packageRoot('semver', desktopRequire));
  packages.set('picomatch', packageRoot('picomatch', desktopRequire));
  if (platform === 'win32') {
    packages.set('koffi', packageRoot('koffi', desktopRequire));
  }
}

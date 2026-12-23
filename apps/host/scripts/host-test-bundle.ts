import { build, transform, type Plugin } from 'esbuild';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const hostBundleNotes = {
  why: 'Most Host regression time is spent loading modules: every test file runs in its own process and tsx transforms thousands of modules again. Each shard bundles its test files once with shared chunks, then still runs one process per file.',
  meta: 'Each bundled source file gets a one-line preamble with its own import.meta url, dirname, filename, resolve and main, and define points import.meta at it in code only, so strings stay untouched and line numbers do not move. Fixtures, source reads and forked .ts children resolve exactly as before, a literal import.meta.resolve of a package is resolved from the source file at build time, and import.meta.main is true only in the test file that the process runs, so script entry blocks in imported modules stay inactive. Tests still run with the tsx and raw loaders, which children inherit through execArgv.',
  require: 'An ES module has no require, but esbuild turns a free require into its own helper. ES module sources that use a free require get it shadowed as undefined, so checks such as typeof require fall back to createRequire(import.meta.url) as they do from source.',
  loaders: 'Desktop .ts and .tsx files are compiled with the same esbuild options and region define as loaders/raw-hook.mjs. Other ?query imports such as ?inline stay external at their source file URL, so they behave as they do when run from source.',
  externals: 'Dependencies under node_modules stay external and are imported by their resolved path, so their singletons, native addons and CommonJS loading are unchanged. Workspace sources are bundled. Resolution uses only the conditions and main field that Node itself uses.',
  fidelity: 'keepNames keeps function and class names, and ignoreAnnotations keeps side-effect-only imports that a sideEffects flag would let esbuild drop.',
  plain: 'Files listed in host-bundle-plain-tests.txt keep running from source because their per-file test, pass and skip counts differ once bundled.',
} as const;

export function bundledPathFor(outDir: string, file: string) {
  return join(outDir, `${file}.bundle.mjs`);
}

const desktopSource = /[\\/]apps[\\/]desktop[\\/].*\.tsx?$/;
const urlLike = /^(?:\.{0,2}\/|[A-Za-z][A-Za-z\d+.-]*:)/;
const declaresRequire = /\b(?:const|let|var|function|class)\s+require\b|\bas\s+require\b/;
const metaBindings = {
  'import.meta.url': '__cindyMetaUrl', 'import.meta.dirname': '__cindyMetaDirname',
  'import.meta.filename': '__cindyMetaFilename', 'import.meta.resolve': '__cindyMetaResolve',
  'import.meta.main': '__cindyMetaMain',
};

const packageTypes = new Map<string, string>();
function packageTypeOf(directory: string): string {
  const cached = packageTypes.get(directory);
  if (cached !== undefined) return cached;
  const manifest = join(directory, 'package.json');
  const parent = dirname(directory);
  const type = existsSync(manifest) ? String(JSON.parse(readFileSync(manifest, 'utf8')).type ?? '')
    : parent === directory ? '' : packageTypeOf(parent);
  packageTypes.set(directory, type);
  return type;
}

const esModuleSource = (file: string, source: string) => {
  if (desktopSource.test(file) || /\.m[jt]s$/.test(file)) return true;
  if (/\.c[jt]s$/.test(file)) return false;
  const type = packageTypeOf(dirname(file));
  return type === 'module' || (type === '' && /^\s*(?:import|export)\b/m.test(source));
};

const withPreamble = (source: string, preamble: string) => {
  if (!source.startsWith('#!')) return preamble + source;
  const newline = source.indexOf('\n');
  return newline < 0 ? `${source}\n${preamble}` : source.slice(0, newline + 1) + preamble + source.slice(newline + 1);
};

const sourceLoader = (file: string) => {
  const extension = extname(file);
  return extension === '.tsx' ? 'tsx' as const
    : extension === '.jsx' ? 'jsx' as const
    : /^\.[cm]?ts$/.test(extension) ? 'ts' as const : 'js' as const;
};

function hostTestPlugin(hostRoot: string, outDir: string): Plugin {
  const realRoot = realpathSync(hostRoot);
  return {
    name: 'cindy-host-tests',
    setup(context) {
      context.onResolve({ filter: /\?raw$/ }, async args => {
        const target = await context.resolve(args.path.slice(0, -'?raw'.length), {
          importer: args.importer, resolveDir: args.resolveDir, kind: args.kind, pluginData: 'resolved',
        });
        if (target.errors.length) return { errors: target.errors };
        return { path: target.path, namespace: 'cindy-raw' };
      });
      context.onLoad({ filter: /.*/, namespace: 'cindy-raw' }, args => ({
        contents: readFileSync(args.path, 'utf8'), loader: 'text',
      }));
      context.onResolve({ filter: /\?/ }, async args => {
        const query = args.path.indexOf('?');
        const target = await context.resolve(args.path.slice(0, query), {
          importer: args.importer, resolveDir: args.resolveDir, kind: args.kind, pluginData: 'resolved',
        });
        if (target.errors.length) return { path: args.path, external: true };
        return { path: pathToFileURL(target.path).href + args.path.slice(query), external: true };
      });
      context.onResolve({ filter: /^\.\.?\/.*\.js$/ }, args => {
        const target = resolve(args.resolveDir, args.path);
        const typed = `${target.slice(0, -3)}.ts`;
        return !existsSync(target) && existsSync(typed) ? { path: typed } : undefined;
      });
      context.onResolve({ filter: /^[^./]/ }, async args => {
        if (args.pluginData === 'resolved' || isBuiltin(args.path) || isAbsolute(args.path)) return undefined;
        const target = await context.resolve(args.path, {
          importer: args.importer, resolveDir: args.resolveDir, kind: args.kind, pluginData: 'resolved',
        });
        if (target.errors.length) return { path: args.path, external: true };
        if (!/[\\/]node_modules[\\/]/.test(target.path)) return undefined;
        return {
          path: args.kind === 'require-call' || args.kind === 'require-resolve' ? target.path : pathToFileURL(target.path).href,
          external: true,
        };
      });
      context.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, async args => {
        if (args.namespace !== 'file') return undefined;
        const desktop = desktopSource.test(args.path);
        let source = readFileSync(args.path, 'utf8');
        const meta = source.includes('import.meta');
        const shadowRequire = /\brequire\b/.test(source) && !declaresRequire.test(source) && esModuleSource(args.path, source);
        if (!desktop && !meta && !shadowRequire) return undefined;
        let loader: ReturnType<typeof sourceLoader> = sourceLoader(args.path);
        if (desktop) {
          source = (await transform(source, {
            loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts', format: 'esm', target: 'node22', sourcefile: args.path,
            define: { 'import.meta.env.VITE_CINDY_AUTH_REGION': 'process.env.CINDY_HOST_REGION' },
          })).code;
          loader = 'js';
        }
        let preamble = shadowRequire ? 'const require = void 0; ' : '';
        if (meta) {
          const url = JSON.stringify(pathToFileURL(args.path).href);
          const packages: Record<string, string> = {};
          for (const [, , specifier] of source.matchAll(/import\.meta\.resolve\(\s*(['"])([^'"]+)\1\s*\)/g)) {
            if (urlLike.test(specifier) || specifier in packages) continue;
            const target = await context.resolve(specifier, {
              importer: args.path, resolveDir: dirname(args.path), kind: 'import-statement', pluginData: 'resolved',
            });
            if (!target.errors.length && target.path) packages[specifier] = pathToFileURL(target.path).href;
          }
          preamble += `const __cindyMetaUrl = ${url}, __cindyMetaDirname = ${JSON.stringify(dirname(args.path))}, `
            + `__cindyMetaFilename = ${JSON.stringify(args.path)}, __cindyMetaResolve = specifier => `
            + `(${JSON.stringify(packages)})[specifier] ?? (${urlLike}.test(specifier) ? new URL(specifier, ${url}).href `
            + `: (() => { throw Object.assign(new Error(\`Cannot find package '\${specifier}' imported from \${__cindyMetaFilename}\`), { code: 'ERR_MODULE_NOT_FOUND' }); })()), `
            + `__cindyMetaMain = 'main' in import.meta ? process.argv[1] === ${JSON.stringify(bundledPathFor(outDir, relative(realRoot, args.path)))} : undefined; `;
        }
        return { contents: withPreamble(source, preamble), loader };
      });
    },
  };
}

export async function bundleHostTests(hostRoot: string, outDir: string, files: string[]) {
  const started = performance.now();
  await build({
    absWorkingDir: hostRoot,
    entryPoints: files.map(file => ({ in: file, out: `${file}.bundle` })),
    outdir: outDir,
    outExtension: { '.js': '.mjs' },
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    conditions: [],
    define: metaBindings,
    mainFields: ['main'],
    keepNames: true,
    ignoreAnnotations: true,
    charset: 'utf8',
    legalComments: 'none',
    sourcemap: true,
    logLevel: 'silent',
    loader: { '.md': 'text', '.sql': 'text', '.html': 'text', '.node': 'file', '.png': 'file' },
    banner: { js: "import { createRequire as __cindyCreateRequire } from 'node:module'; const require = __cindyCreateRequire(import.meta.url);" },
    plugins: [hostTestPlugin(hostRoot, outDir)],
  });
  return { outputs: new Map(files.map(file => [file, bundledPathFor(outDir, file)])), ms: Math.round(performance.now() - started) };
}

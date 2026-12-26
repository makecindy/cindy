import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { existsSync, globSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createHash } from 'node:crypto';
import esbuild from 'esbuild';
import postcss from 'postcss';
import tailwind from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig.js';
import picomatch from 'picomatch';

export const desktop = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
export const root = path.resolve(desktop, '../..');
const renderer = path.join(desktop, 'src/renderer');
const harness = fileURLToPath(new URL('./harness/', import.meta.url));
const outdir = path.join(root, 'artifacts/ui-check/.bundle');
const assetLoaders = Object.fromEntries(
  ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'glb', 'woff', 'woff2', 'ttf', 'otf'].map((ext) => [
    `.${ext}`,
    'file',
  ]),
);
const SOURCE = /\.[cm]?[jt]sx?$/;
const ASSET = new RegExp(`(?:${Object.keys(assetLoaders).join('|').replaceAll('.', '\\.')})$`);
const OVERLAY = /\.(?:[cm]?[jt]sx?|css|json|png|jpe?g|gif|webp|avif|svg|glb|woff2?|ttf|otf)$/;
const loaderFor = (file) =>
  ASSET.test(file)
    ? 'file'
    : file.endsWith('.css')
      ? 'css'
      : file.endsWith('.json')
        ? 'json'
        : /x$/.test(file)
          ? 'tsx'
          : 'ts';
const CONTENT_TYPES = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const withoutExtension = (file) =>
  file.replace(/\.(?:[cm]?[jt]sx?)$/, '').replace(/[\\/]index$/, '');

function sourceFile(base) {
  const file = ['.ts', '.tsx', '.js', '/index.ts', '/index.tsx']
    .map((suffix) => base + suffix)
    .find((candidate) => existsSync(candidate));
  if (!file) throw new Error(`Stub target not found: ${path.relative(desktop, base)}`);
  return file;
}

function stubTable(definition) {
  return new Map(
    Object.entries(definition.stubs ?? {}).map(([key, value]) => {
      const target = path.join(desktop, key);
      const real = sourceFile(target);
      if (typeof value === 'object') {
        if (typeof value?.partial !== 'string') throw new Error(`Stub ${key}: { partial: 'code' }`);
        return [
          withoutExtension(real),
          {
            key,
            kind: 'partial',
            code: `export * from ${JSON.stringify(real)};\n${value.partial}`,
          },
        ];
      }
      const file = /^\.\.?\//.test(value) ? path.resolve(definition.dir, value) : null;
      if (file && !existsSync(file)) throw new Error(`Stub file not found: ${file}`);
      return [
        withoutExtension(real),
        { key, kind: file ? 'file' : 'replace', file, code: file ? null : value },
      ];
    }),
  );
}

function boundaries(stubs, replaced, overlay) {
  return {
    name: 'ui-page-boundaries',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === 'ui-stub') return undefined;
        if (args.kind === 'entry-point' && overlay?.has(args.path)) return { path: args.path };
        let candidate;
        if (args.path.startsWith('@/')) candidate = path.join(renderer, args.path.slice(2));
        else if (/^\.\.?\//.test(args.path) && args.resolveDir)
          candidate = path.resolve(args.resolveDir, args.path);
        if (!candidate) return undefined;
        const stub = stubs.get(withoutExtension(candidate));
        if (!stub) {
          const old = overlay?.resolve(candidate);
          return old ? { path: old } : undefined;
        }
        const importers = (replaced[stub.key] ??= { kind: stub.kind, importers: [] }).importers;
        const importer = path.relative(desktop, args.importer);
        if (!importers.includes(importer)) importers.push(importer);
        return { path: stub.key, namespace: 'ui-stub', pluginData: stub };
      });
      build.onLoad({ filter: /.*/, namespace: 'ui-stub' }, async (args) => {
        const stub = args.pluginData;
        return stub.file
          ? {
              contents: await readFile(stub.file, 'utf8'),
              loader: 'tsx',
              resolveDir: path.dirname(stub.file),
              watchFiles: [stub.file],
            }
          : { contents: stub.code, loader: 'tsx', resolveDir: desktop };
      });
      if (overlay)
        build.onLoad({ filter: OVERLAY }, (args) => {
          const contents = overlay.get(args.path);
          return contents === undefined
            ? undefined
            : { contents, loader: loaderFor(args.path), resolveDir: path.dirname(args.path) };
        });
    },
  };
}

const isPageSource = (file) =>
  !file.startsWith('(disabled):') && !file.startsWith('ui-stub:') &&
  !file.startsWith('ui-worker:') && file !== 'ui-page-entry.ts';

const sourcePath = (file) =>
  path.resolve(root, file.replace(/^ui-(?:url|inline):/, '').replace(/ with \{[^}]*\}$/, ''));

export function urlAssets(overlay) {
  return {
    name: 'ui-page-url-assets',
    setup(build) {
      build.onResolve({ filter: /\?(?:url|inline)$/ }, async (args) => {
        const inline = args.path.endsWith('?inline');
        const resolved = await build.resolve(args.path.replace(/\?(?:url|inline)$/, ''), {
          kind: args.kind,
          importer: args.importer,
          resolveDir: args.resolveDir,
        });
        return resolved.errors.length || resolved.external
          ? resolved
          : { path: resolved.path, namespace: inline ? 'ui-inline' : 'ui-url', warnings: resolved.warnings };
      });
      build.onLoad({ filter: /.*/, namespace: 'ui-inline' }, async (args) => ({
        contents: overlay?.get(args.path) ?? await readFile(args.path),
        loader: 'text',
        watchFiles: [args.path],
      }));
      build.onLoad({ filter: /.*/, namespace: 'ui-url' }, async (args) => ({
        contents: overlay?.get(args.path) ?? await readFile(args.path),
        loader: 'file',
        watchFiles: [args.path],
      }));
    },
  };
}

function workerModules(definition, overlay, inputs, outputs) {
  return {
    name: 'ui-page-workers',
    setup(build) {
      build.onResolve({ filter: /\?worker(?:&inline)?$/ }, args => ({
        path: path.resolve(args.resolveDir, args.path.replace(/\?worker(?:&inline)?$/, '')), namespace: 'ui-worker',
      }));
      build.onLoad({ filter: /.*/, namespace: 'ui-worker' }, async args => {
        const result = await esbuild.build({
          ...common(definition, [boundaries(new Map(), {}, overlay)], overlay),
          entryPoints: [args.path], entryNames: 'worker-[hash]',
        });
        for (const file of Object.keys(result.metafile.inputs).filter(isPageSource)) inputs.add(sourcePath(file));
        outputs.push(...result.outputFiles);
        const script = result.outputFiles.find(file => file.path.endsWith('.js'));
        if (!script) throw new Error(`Worker did not emit JavaScript: ${args.path}`);
        const url = `./${path.relative(outdir, script.path).split(path.sep).join('/')}`;
        return { contents: `export default class extends Worker { constructor(options) { super(new URL(${JSON.stringify(url)}, import.meta.url), { ...options, type: 'module' }); } }`, loader: 'js' };
      });
    },
  };
}

function entryContents(definition) {
  const entry = path.resolve(definition.dir, definition.entry);
  return {
    entry,
    contents: `import ${JSON.stringify(path.join(harness, 'preamble.ts'))};\nimport ${JSON.stringify(entry)};\n`,
  };
}

async function rewriteWorkerUrls(file, contents, imports, overlay) {
  const { default: ts } = await import('typescript');
  const source = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest);
  const compilerOptions = { allowJs: true, noResolve: true, noLib: true, types: [] };
  const checker = ts.createProgram([file], compilerOptions, {
    ...ts.createCompilerHost(compilerOptions),
    getSourceFile: name => path.resolve(name) === file ? source : undefined,
  }).getTypeChecker();
  const dir = path.dirname(file);
  const base = [renderer, realpathSync(renderer)].find(root => file.startsWith(root + path.sep)) ?? dir;
  const edits = [];
  function visit(node) {
    if (!ts.isNewExpression(node) || node.expression.getText(source) !== 'Worker') {
      ts.forEachChild(node, visit);
      return;
    }
    const [url, options] = node.arguments ?? [];
    if (node.arguments?.length !== 2 || !ts.isNewExpression(url) || url.expression.getText(source) !== 'URL'
      || url.arguments?.length !== 2 || url.arguments[1].getText(source) !== 'import.meta.url'
      || !ts.isObjectLiteralExpression(options) || options.properties.length !== 1) return;
    const [type] = options.properties;
    const [specifier] = url.arguments;
    if (!ts.isPropertyAssignment(type) || type.name.text !== 'type' || !ts.isStringLiteral(type.initializer)
      || type.initializer.text !== 'module' || !ts.isStringLiteral(specifier)
      || !/^(?:\.{1,2}\/)+(?:[\w-]+\/)*[\w.-]+\.worker\.[jt]s$/.test(specifier.text)) return;
    if (checker.getSymbolAtLocation(node.expression) || checker.getSymbolAtLocation(url.expression)) return;
    const target = path.resolve(dir, specifier.text);
    if (!target.startsWith(base + path.sep)) return;
    if (!overlay?.has(target) && (!statSync(target, { throwIfNoEntry: false })?.isFile()
      || !realpathSync(target).startsWith(realpathSync(base) + path.sep))) return;
    let binding = `__ui_worker_${imports.length}`;
    while (contents.includes(binding)) binding += '_';
    imports.push(`import ${binding} from ${JSON.stringify(specifier.text + '?worker')};`);
    edits.push({ start: node.expression.getStart(source), end: options.getStart(source), binding });
  }
  visit(source);
  for (const { start, end, binding } of edits.reverse())
    contents = contents.slice(0, start) + binding + '(' + contents.slice(end);
  return contents;
}

function viteSourceModules(overlay) {
  return {
    name: 'ui-page-vite-source',
    setup(build) {
      build.onLoad({ filter: /\.[jt]sx?$/, namespace: 'file' }, async ({ path: file }) => {
        if (file.includes(`${path.sep}node_modules${path.sep}`)) return;
        let contents = overlay?.get(file) ?? await readFile(file, 'utf8');
        const hasAssetUrl = /new URL\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*,\s*import\.meta\.url\s*\)(\.href)?/.test(contents);
        const hasDynamicAssetUrl = /new URL\(\s*(['"])([^'"]*)\1\s*\+\s*[A-Za-z_$][\w$]*\s*\+\s*(['"])([^'"]*)\3\s*,\s*import\.meta\.url\s*\)(\.href)?/.test(contents);
        if (!contents.includes('import.meta.glob') && !contents.includes('.worker.') && !hasAssetUrl && !hasDynamicAssetUrl) return;
        const imports = [];
        if (contents.includes('.worker.') && contents.includes('import.meta.url'))
          contents = await rewriteWorkerUrls(file, contents, imports, overlay);
        if (hasAssetUrl) {
          const dir = path.dirname(file);
          contents = contents.replace(
            /new URL\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*,\s*import\.meta\.url\s*\)(\.href)?/g,
            (match, _quote, specifier, href) => {
              const target = path.resolve(dir, specifier);
              if (!ASSET.test(target) || (!overlay?.has(target) && !statSync(target, { throwIfNoEntry: false })?.isFile()))
                return match;
              let binding = '__ui_asset_url_' + imports.length;
              while (contents.includes(binding)) binding += '_';
              imports.push('import ' + binding + ' from ' + JSON.stringify(specifier + '?url') + ';');
              return href ? binding : 'new URL(' + binding + ', import.meta.url)';
            },
          );
        }
        if (hasDynamicAssetUrl) {
          const dir = path.dirname(file);
          contents = contents.replace(
            /new URL\(\s*(['"])([^'"]*)\1\s*\+\s*([A-Za-z_$][\w$]*)\s*\+\s*(['"])([^'"]*)\4\s*,\s*import\.meta\.url\s*\)(\.href)?/g,
            (match, _prefixQuote, prefix, variable, _suffixQuote, suffix, href) => {
              const files = globSync(prefix + '*' + suffix, { cwd: dir })
                .map((candidate) => path.resolve(dir, candidate))
                .filter((candidate) => ASSET.test(candidate) && (overlay?.has(candidate) || statSync(candidate, { throwIfNoEntry: false })?.isFile()));
              if (!files.length) return match;
              let mapBinding = '__ui_asset_map_' + imports.length;
              while (contents.includes(mapBinding)) mapBinding += '_';
              const entries = files.sort().map((candidate) => {
                const relative = './' + path.relative(dir, candidate).split(path.sep).join('/');
                const key = relative.slice(prefix.length, relative.length - suffix.length);
                const binding = '__ui_asset_url_' + imports.length;
                imports.push('import ' + binding + ' from ' + JSON.stringify(relative + '?url') + ';');
                return JSON.stringify(key) + ': ' + binding;
              });
              imports.push('const ' + mapBinding + ' = {' + entries.join(',') + '};');
              return href ? mapBinding + '[' + variable + ']' : 'new URL(' + mapBinding + '[' + variable + '], import.meta.url)';
            },
          );
        }
        if (!imports.length && !contents.includes('import.meta.glob')) return;
        const dir = path.dirname(file);
        const watchDirs = [];
        contents = contents.replace(
          /import\.meta\.glob(?:<\w+>)?\(\s*(['"])(\.{1,2}\/[^'"]+)\1\s*,\s*\{\s*eager:\s*true\s*,\s*(?:query:\s*(['"])\?url\3\s*,\s*)?import:\s*(['"])default\4\s*,?\s*\}\s*\)/g,
          (_, _quote, pattern) => {
            const matches = picomatch(pattern.startsWith('./') ? pattern.slice(2) : pattern);
            const files = overlay?.atRef
              ? [...overlay.atRef].filter(candidate => matches(path.relative(dir, candidate).split(path.sep).join('/')))
              : globSync(pattern, { cwd: dir }).map(candidate => path.resolve(dir, candidate));
            watchDirs.push(dir);
            return `{${files.sort().map(candidate => {
              const relative = path.relative(dir, candidate).split(path.sep).join('/');
              const key = pattern.startsWith('./') ? './' + relative : relative;
              const binding = `__ui_eager_glob_${imports.length}`;
              imports.push(`import ${binding} from ${JSON.stringify(key)};`);
              return `${JSON.stringify(key)}: ${binding}`;
            }).join(',')}}`;
          },
        );
        if (contents.includes('import.meta.glob')) throw new Error(`Unsupported UI page glob in ${file}; use a literal relative eager default-export glob`);
        return { contents: imports.join('\n') + '\n' + contents, loader: loaderFor(file), resolveDir: dir, watchDirs };
      });
    },
  };
}

const common = (definition, plugins, overlay) => ({
  absWorkingDir: root,
  bundle: true,
  write: false,
  metafile: true,
  outdir,
  format: 'esm',
  platform: 'browser',
  jsx: 'automatic',
  tsconfig: path.join(desktop, 'tsconfig.json'),
  nodePaths: [path.join(desktop, 'node_modules'), path.join(root, 'node_modules')],
  loader: assetLoaders,
  assetNames: 'assets/[name]-[hash]',
  publicPath: '/',
  define: {
    'import.meta.env.PROD': 'true',
    'import.meta.env.DEV': 'false',
    'import.meta.env.MODE': '"production"',
    'import.meta.env.VITE_CINDY_AUTH_REGION': JSON.stringify(definition.authRegion ?? 'global'),
    'import.meta.env.VITE_ENDPOINT_MANIFEST_BASE_URL': 'undefined',
    'import.meta.env.VITE_ENDPOINT_MANIFEST_PEER_BASE_URL': 'undefined',
    'import.meta.env.VITE_CINDY_ORCA_TEAM_MODE': definition.orcaTeamMode === undefined
      ? 'undefined' : JSON.stringify(definition.orcaTeamMode ? '1' : '0'),
    'process.env.NODE_ENV': '"production"',
  },
  logLevel: 'silent',
  plugins: [urlAssets(overlay), ...plugins],
});

const globalsPath = path.join(renderer, 'styles/globals.css');
const configPath = path.join(desktop, 'tailwind.config.ts');

let sharedStyles;
async function sharedStyleInputs() {
  sharedStyles ??= esbuild
    .build({
      absWorkingDir: root,
      bundle: true,
      write: false,
      metafile: true,
      outdir,
      loader: assetLoaders,
      logLevel: 'silent',
      stdin: {
        contents: await readFile(globalsPath, 'utf8'),
        loader: 'css',
        resolveDir: path.dirname(globalsPath),
      },
    })
    .then((result) => [
      globalsPath,
      configPath,
      ...Object.keys(result.metafile.inputs)
        .filter((file) => file !== '<stdin>')
        .map(sourcePath),
    ]);
  return sharedStyles;
}

export async function scanPage(definition) {
  const replaced = {};
  const workerInputs = new Set();
  const { contents } = entryContents(definition);
  const result = await esbuild.build({
    ...common(definition, [workerModules(definition, undefined, workerInputs, []), viteSourceModules(), boundaries(stubTable(definition), replaced)]),
    stdin: { contents, resolveDir: root, sourcefile: 'ui-page-entry.ts', loader: 'ts' },
    entryNames: 'page',
  });
  return {
    inputs: [
      ...Object.keys(result.metafile.inputs)
        .filter(isPageSource)
        .map(sourcePath),
      ...workerInputs,
      ...(await sharedStyleInputs()),
    ],
    replaced,
  };
}

export async function buildPage(definition, overlay, engine = 'electron') {
  const replaced = {};
  const workerInputs = new Set();
  const workerOutputs = [];
  const { contents, entry } = entryContents(definition);
  const result = await esbuild.build({
    ...common(definition, [workerModules(definition, overlay, workerInputs, workerOutputs), viteSourceModules(overlay), boundaries(stubTable(definition), replaced, overlay)], overlay),
    stdin: { contents, resolveDir: root, sourcefile: 'ui-page-entry.ts', loader: 'ts' },
    entryNames: 'page',
    minifyWhitespace: engine === 'chromium',
  });
  const inputs = [...new Set([...Object.keys(result.metafile.inputs)
    .filter(isPageSource)
    .map(sourcePath), ...workerInputs])];
  const config = loadConfig(configPath);
  const scanned = inputs.filter(
    (file) => !file.includes(`${path.sep}node_modules${path.sep}`) && SOURCE.test(file),
  );
  config.content = [
    ...scanned.filter((file) => !overlay?.has(file)),
    ...scanned
      .filter((file) => overlay?.has(file))
      .map((file) => ({ raw: overlay.get(file), extension: path.extname(file).slice(1) })),
  ];
  const globals = await postcss([tailwind(config)]).process(
    overlay?.get(globalsPath) ?? (await readFile(globalsPath, 'utf8')),
    { from: globalsPath },
  );
  const styles = await esbuild.build({
    ...common(definition, overlay ? [boundaries(new Map(), {}, overlay)] : [], overlay),
    stdin: { contents: globals.css, loader: 'css', resolveDir: path.dirname(globalsPath) },
    entryNames: 'styles',
  });
  const files = new Map();
  for (const output of [...result.outputFiles, ...styles.outputFiles, ...workerOutputs]) {
    const url = `/${path.relative(outdir, output.path).split(path.sep).join('/')}`;
    files.set(url, {
      contentType: CONTENT_TYPES[path.extname(output.path)] ?? 'application/octet-stream',
      body: Buffer.from(output.contents),
    });
  }
  const styleInputs = Object.keys(styles.metafile.inputs)
    .filter((file) => file !== '<stdin>')
    .map(sourcePath);
  const watched = [
    ...new Set(
      [
        ...inputs,
        ...styleInputs,
        ...Object.values(definition.stubs ?? {})
          .filter((value) => typeof value === 'string' && /^\.\.?\//.test(value))
          .map((value) => path.resolve(definition.dir, value)),
        globalsPath,
        configPath,
        definition.file,
        path.join(root, 'pnpm-lock.yaml'),
      ].filter(Boolean),
    ),
  ].sort();
  const digest = createHash('sha256');
  const fingerprints = new Map();
  for (const file of watched) {
    const content = overlay?.get(file) ?? (await readFile(file));
    const hash = createHash('sha256').update(content).digest('hex');
    fingerprints.set(file, hash);
    digest.update(path.relative(root, file)).update('\0').update(hash);
  }
  const bundle = createHash('sha256');
  for (const [url, file] of [...files].sort()) bundle.update(url).update(file.body);
  return {
    entry,
    files,
    styles: ['/styles.css', ...(files.has('/page.css') ? ['/page.css'] : [])],
    inputs,
    styleInputs: [globalsPath, ...styleInputs],
    replaced,
    fingerprints,
    sourceDigest: digest.digest('hex'),
    bundleDigest: bundle.digest('hex'),
    inputCount: watched.length,
  };
}

export async function inputsChanged(fingerprints) {
  for (const [file, previous] of fingerprints) {
    try {
      if (
        createHash('sha256')
          .update(await readFile(file))
          .digest('hex') !== previous
      )
        return true;
    } catch {
      return true;
    }
  }
  return false;
}

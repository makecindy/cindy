import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { mainAsciiPlugin } from './main-ascii';
import { zodLocaleSideEffectsPlugin } from './zod-locale-side-effects';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import crypto from 'node:crypto';

const TIPTAP_AND_PROSEMIRROR_PACKAGES = [
  '@tiptap/core',
  '@tiptap/react',
  '@tiptap/extension-document',
  '@tiptap/extension-hard-break',
  '@tiptap/extension-history',
  '@tiptap/extension-paragraph',
  '@tiptap/extension-placeholder',
  '@tiptap/extension-text',
  '@tiptap/pm',
  '@tiptap/pm/model',
  '@tiptap/pm/state',
  '@tiptap/pm/view',
  'prosemirror-model',
  'prosemirror-state',
  'prosemirror-transform',
  'prosemirror-view',
];

const TIPTAP_AND_PROSEMIRROR_OPTIMIZE_EXCLUDES = TIPTAP_AND_PROSEMIRROR_PACKAGES.filter(
  (pkg) => pkg !== '@tiptap/react',
);

const CODEMIRROR_RUNTIME_PACKAGES = [
  '@codemirror/autocomplete',
  '@codemirror/commands',
  '@codemirror/lang-cpp',
  '@codemirror/lang-css',
  '@codemirror/lang-go',
  '@codemirror/lang-html',
  '@codemirror/lang-java',
  '@codemirror/lang-javascript',
  '@codemirror/lang-json',
  '@codemirror/lang-markdown',
  '@codemirror/lang-php',
  '@codemirror/lang-python',
  '@codemirror/lang-rust',
  '@codemirror/lang-sql',
  '@codemirror/lang-xml',
  '@codemirror/lang-yaml',
  '@codemirror/language',
  '@codemirror/legacy-modes',
  '@codemirror/lint',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/view',
  'codemirror',
  '@lezer/common',
  '@lezer/highlight',
  '@lezer/lr',
  '@lezer/css',
  '@lezer/html',
  '@lezer/java',
  '@lezer/javascript',
  '@lezer/json',
  '@lezer/markdown',
  '@lezer/php',
  '@lezer/python',
  '@lezer/rust',
  '@lezer/xml',
  '@lezer/yaml',
  '@replit/codemirror-lang-csharp',
  'cm6-theme-basic-light',
];

const CODEMIRROR_OPTIMIZE_EXCLUDES = [
  ...CODEMIRROR_RUNTIME_PACKAGES,
  '@codemirror/legacy-modes/mode/clike',
  '@codemirror/legacy-modes/mode/diff',
  '@codemirror/legacy-modes/mode/dockerfile',
  '@codemirror/legacy-modes/mode/groovy',
  '@codemirror/legacy-modes/mode/haskell',
  '@codemirror/legacy-modes/mode/lua',
  '@codemirror/legacy-modes/mode/perl',
  '@codemirror/legacy-modes/mode/powershell',
  '@codemirror/legacy-modes/mode/properties',
  '@codemirror/legacy-modes/mode/protobuf',
  '@codemirror/legacy-modes/mode/r',
  '@codemirror/legacy-modes/mode/ruby',
  '@codemirror/legacy-modes/mode/shell',
  '@codemirror/legacy-modes/mode/swift',
  '@codemirror/legacy-modes/mode/toml',
];

function pdfjsAssetsPlugin(): Plugin {
  const pdfjsRoot = path.resolve(__dirname, '../../node_modules/pdfjs-dist');
  const assets = ['cmaps', 'standard_fonts'] as const;

  return {
    name: 'xdt-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (!req.url) return next();
        const m = req.url.match(/^\/pdfjs\/(cmaps|standard_fonts)\/([^?#]+)/);
        if (!m) return next();
        const abs = path.join(pdfjsRoot, m[1], m[2]);
        if (!abs.startsWith(path.join(pdfjsRoot, m[1]))) {
          res.statusCode = 403;
          res.end();
          return;
        }
        fs.stat(abs, (err, stat) => {
          if (err || !stat.isFile()) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.setHeader('Content-Length', stat.size);
          fs.createReadStream(abs).pipe(res);
        });
      });
    },
    async closeBundle() {
      const outDir = path.resolve(__dirname, '.vite/renderer/main_window/pdfjs');
      await fsp.mkdir(outDir, { recursive: true });
      for (const dir of assets) {
        const src = path.join(pdfjsRoot, dir);
        const dst = path.join(outDir, dir);
        await fsp.cp(src, dst, { recursive: true });
      }
    },
  };
}

function discoverPureInternalPackages(): { specifiers: string[]; names: string[] } {
  const packagesDir = path.resolve(__dirname, '../../packages');
  const specifiers: string[] = [];
  const names: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return { specifiers, names };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgJsonPath = path.join(packagesDir, entry.name, 'package.json');
    if (!fs.existsSync(pkgJsonPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
        name?: string;
        dependencies?: Record<string, string>;
        exports?: Record<string, unknown> | string;
      };
      const name = pkg.name;
      if (typeof name !== 'string' || name.length === 0) continue;
      if (Object.keys(pkg.dependencies ?? {}).length !== 0) continue;
      names.push(name);
      const exportsField = pkg.exports;
      if (exportsField && typeof exportsField === 'object') {
        for (const key of Object.keys(exportsField)) {
          specifiers.push(key === '.' ? name : `${name}/${key.replace(/^\.\//, '')}`);
        }
      } else {
        specifiers.push(name);
      }
    } catch {
    }
  }
  return { specifiers, names };
}

const { specifiers: INTERNAL_PURE_PACKAGE_EXCLUDES, names: INTERNAL_PURE_PACKAGE_NAMES } =
  discoverPureInternalPackages();

function collectPrebundledInternalPackageDirs(): string[] {
  const packagesDir = path.resolve(__dirname, '../../packages');
  const dirs: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(packagesDir, { withFileTypes: true });
  } catch {
    return dirs;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(packagesDir, entry.name);
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
      };
      if (Object.keys(pkg.dependencies ?? {}).length === 0) continue;
      dirs.push(pkgDir);
    } catch {
    }
  }
  return dirs;
}

function computeInternalSrcDigest(dirs: string[]): string {
  const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.turbo', 'coverage']);
  const entries: string[] = [];
  const walk = (dir: string, base: string): void => {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        walk(path.join(dir, d.name), base);
      } else if (d.isFile()) {
        const abs = path.join(dir, d.name);
        try {
          const st = fs.statSync(abs);
          entries.push(`${path.relative(base, abs).split(path.sep).join('/')}:${st.mtimeMs}:${st.size}`);
        } catch {
        }
      }
    }
  };
  for (const dir of dirs) walk(dir, path.dirname(dir));
  entries.sort();
  return crypto.createHash('sha1').update(entries.join('\n')).digest('hex');
}

function invalidateStalePrebundleCache(): void {
  const cacheRoot = path.resolve(__dirname, 'node_modules/.vite');
  const markerPath = path.join(cacheRoot, 'internal-src-digest.json');
  const digest = computeInternalSrcDigest(collectPrebundledInternalPackageDirs());
  let prev: string | null = null;
  try {
    prev = (JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { digest?: string }).digest ?? null;
  } catch {
  }
  if (prev === digest) return;
  fs.rmSync(path.join(cacheRoot, 'deps'), { recursive: true, force: true });
  fs.mkdirSync(cacheRoot, { recursive: true });
  fs.writeFileSync(markerPath, JSON.stringify({ digest, updatedAt: new Date().toISOString() }, null, 2));
  // eslint-disable-next-line no-console -- vite config 运行在构建工具进程,无应用 logger 可用
  console.log('[vite.renderer] internal package sources changed — cleared dep prebundle cache (will re-optimize)');
}

function requestedTargetPlatform(): string {
  const args = process.argv;
  const index = args.indexOf('--platform');
  return (
    process.env.ELECTRON_FORGE_PLATFORM ||
    (index !== -1 ? args[index + 1] : undefined) ||
    args.find((arg) => arg.startsWith('--platform='))?.slice('--platform='.length) ||
    process.platform
  );
}

function omitDockPreviewAssetsPlugin(): Plugin {
  const resource = (file: string) => path.resolve(__dirname, 'resources', file).replace(/\\/g, '/');
  const builtInIcon = resource('icon-dock.png');
  const artworkDir = `${resource('app-icons')}/`;

  return {
    name: 'cindy-omit-dock-preview-assets',
    enforce: 'pre',
    load(id) {
      const file = id.split('?')[0].replace(/\\/g, '/');
      if (file === builtInIcon || (file.startsWith(artworkDir) && file.endsWith('.png'))) {
        return 'export default "";';
      }
      return null;
    },
  };
}

export default defineConfig(({ command, mode }) => {
  if (command === 'serve') invalidateStalePrebundleCache();
  if (command !== 'build') return rendererConfig;
  return {
    ...rendererConfig,
    plugins: [
      ...rendererConfig.plugins,
      mode === 'production' && mainAsciiPlugin('renderer'),
      ...(['darwin', 'mas'].includes(requestedTargetPlatform())
        ? []
        : [omitDockPreviewAssetsPlugin()]),
    ],
    resolve: {
      ...rendererConfig.resolve,
      alias: {
        ...rendererConfig.resolve.alias,
        '@cindy/auth-client/fixtures': path.resolve(
          __dirname,
          '../../packages/auth-client/fixtures/loginScenarios.production-stub.ts',
        ),
      },
    },
  };
});

const rendererConfig = {
  root: path.resolve(__dirname, 'src/renderer'),
  envDir: __dirname,
  plugins: [react(), pdfjsAssetsPlugin(), zodLocaleSideEffectsPlugin()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src/renderer'),
    },
    dedupe: [...TIPTAP_AND_PROSEMIRROR_PACKAGES, ...CODEMIRROR_RUNTIME_PACKAGES],
  },
  optimizeDeps: {
    exclude: [
      ...TIPTAP_AND_PROSEMIRROR_OPTIMIZE_EXCLUDES,
      ...CODEMIRROR_OPTIMIZE_EXCLUDES,
      ...INTERNAL_PURE_PACKAGE_EXCLUDES,
    ],
    include: ['@tiptap/react', 'highlight.js'],
  },
  server: {
    watch: {
      ignored: INTERNAL_PURE_PACKAGE_NAMES.map((name) => `!**/node_modules/${name}/**`),
    },
  },
  build: {
    outDir: path.resolve(__dirname, '.vite/renderer/main_window'),
    emptyOutDir: true,
    assetsInlineLimit: (filePath: string) =>
      /-worklet\.js$/.test(filePath) ? false : undefined,
  },
};

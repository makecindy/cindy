import * as esbuild from 'esbuild';
import { readFile } from 'node:fs/promises';

const normalizeEolPlugin = {
  name: 'normalize-eol-lf',
  setup(build) {
    build.onLoad({ filter: /\.(ts|js|mjs|cjs|json)$/ }, async (args) => {
      const raw = await readFile(args.path, 'utf8');
      const normalized = raw.replace(/\r\n/g, '\n');
      const ext = args.path.slice(args.path.lastIndexOf('.') + 1);
      const loader = ext === 'ts' ? 'ts' : ext === 'json' ? 'json' : 'js';
      return { contents: normalized, loader };
    });
  },
};

await esbuild.build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outfile: 'dist/relay.mjs',
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cindyCreateRequire } from 'node:module';\nconst require = __cindyCreateRequire(import.meta.url);" },
  external: ['bufferutil', 'utf-8-validate'],
  legalComments: 'none',
  minify: false,
  sourcemap: false,
  plugins: [normalizeEolPlugin],
});

console.log('built dist/relay.mjs');

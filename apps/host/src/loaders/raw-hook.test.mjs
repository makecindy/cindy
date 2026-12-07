import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test, { before } from 'node:test';

const exec = promisify(execFile);
const loader = new URL('./register-raw.mjs', import.meta.url).href;
let results;

// Architecture §5: run Node's real loader against synthetic assets and Desktop
// module aliases. Asset-only cases miss shared owner/userData identities and
// require() companions. The frozen companion below must keep CommonJS resolution
// and run (database-and-migrations.md). No real profile/database is opened.
// A quoted typed NODE_OPTIONS preload covers #14564's missed import parsing
// branch: the real default registrar must choose compatibility mode. Custom
// import/require conditions also exercise ESM and createRequire without allowing
// a user condition to change the loader kind. Unit tier:
// one shared fixture, one child per hook API, no source-string checks.
before(async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy raw-'));
  try {
    const desktop = path.join(root, 'apps', 'desktop');
    await mkdir(desktop, { recursive: true });
    const asset = path.join(root, '提示 #100%.md');
    const html = path.join(root, 'page.html');
    const markdown = path.join(root, 'prompt.md');
    const preload = path.join(root, 'pre load.ts');
    await Promise.all([
      writeFile(asset, 'Synthetic prompt\nLiteral # and % stay intact.\n'),
      writeFile(html, '<p>example</p>\n'),
      writeFile(markdown, '# Example\n'),
      writeFile(preload, 'const loaded: boolean = true; globalThis.cindyLoaderPreloaded = loaded;'),
      writeFile(path.join(desktop, 'fact.ts'), `export const identity: object = {};
        export const region = import.meta.env.VITE_CINDY_AUTH_REGION;`),
    ]);
    const assetUrl = pathToFileURL(asset);
    assetUrl.search = 'raw';
    const htmlUrl = pathToFileURL(html);
    htmlUrl.search = 'raw';
    const ts = pathToFileURL(path.join(desktop, 'fact.ts')).href;
    const js = pathToFileURL(path.join(desktop, 'fact.js')).href;
    const companion = fileURLToPath(new URL('../../../desktop/drizzle/scripts/0156_schedule_primary_host.ts', import.meta.url));
    const script = `import raw from ${JSON.stringify(assetUrl.href)};
      import html from ${JSON.stringify(htmlUrl.href)};
      import markdown from ${JSON.stringify(pathToFileURL(markdown).href)};
      import { identity, region } from ${JSON.stringify(ts)};
      import { identity as alias, region as aliasRegion } from ${JSON.stringify(js)};
      import Database from 'better-sqlite3';
      import assert from 'node:assert/strict';
      import * as nodeModule from 'node:module';
      import { useSynchronousHooks } from ${JSON.stringify(new URL('./hook-mode.mjs', import.meta.url).href)};
      const companionPath = ${JSON.stringify(companion)};
      if (useSynchronousHooks) nodeModule.registerHooks({ resolve(specifier, context, next) {
        const result = next(specifier, context);
        if (specifier === companionPath) assert.ok(!['module', 'module-typescript'].includes(result.format), result.format);
        return result;
      } });
      const companion = nodeModule.createRequire(import.meta.url)(companionPath);
      companion.run({ prepare: () => ({ all: () => [] }) });
      process.stdout.write(JSON.stringify({ raw, html, markdown,
        facts: [identity === alias, region, aliasRegion, typeof Database, typeof companion.run] }));`;
    results = [];
    for (const optionsPreload of [false, true]) {
      const preloadedScript = optionsPreload ? script + `
        assert.equal(useSynchronousHooks, false);
        assert.equal(globalThis.cindyLoaderPreloaded, true);` : script;
      const env = { ...process.env, CINDY_HOST_REGION: 'cn',
        ...(optionsPreload && { NODE_OPTIONS: '--import tsx --import ' + JSON.stringify(pathToFileURL(preload).href.replaceAll('%20', ' ')) }) };
      const { stdout } = await exec(process.execPath, ['--conditions=require', '-C', 'import', '--import', 'tsx', '--import', loader, '--input-type=module', '-e', preloadedScript], { env });
      results.push(JSON.parse(stdout));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('raw asset imports preserve spaces, Unicode and URL delimiters through the Node loader', () => {
  for (const result of results) assert.equal(result.raw, 'Synthetic prompt\nLiteral # and % stay intact.\n');
});

test('the Host loader chain imports HTML with ?raw and plain Markdown as text', () => {
  for (const result of results) assert.deepEqual([result.html, result.markdown], ['<p>example</p>\n', '# Example\n']);
});

test('both source hook APIs preserve Desktop facts and CommonJS migration exports', () => {
  for (const result of results) assert.deepEqual(result.facts, [true, 'cn', 'cn', 'function', 'function']);
});

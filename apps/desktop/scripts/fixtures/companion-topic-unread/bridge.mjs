import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const hosts = new WeakMap();
let loaded;

async function loadHost() {
  const outfile = fileURLToPath(new URL(`../../../node_modules/.cache/companion-topic-unread/${process.pid}.cjs`, import.meta.url));
  try {
    await build({
      entryPoints: [fileURLToPath(new URL('./host.ts', import.meta.url))], outfile,
      bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', external: ['better-sqlite3', 'electron'], loader: { '.md': 'text' },
      define: { 'import.meta.url': '__hostUrl' }, banner: { js: `const __hostUrl = ${JSON.stringify(import.meta.url)};` },
    });
    return createRequire(import.meta.url)(outfile);
  } finally {
    await rm(outfile, { force: true });
  }
}

export async function connectCompanionHost(page) {
  const { createCompanionHost } = await (loaded ??= loadHost());
  const scenario = await page.evaluate(() => window.__uiPage.ctx.case);
  const push = (name, payload) => page.evaluate(([event, value]) => window.__uiPage.emit(event, value), [name, payload]).catch(() => {});
  const previous = hosts.get(page);
  hosts.set(page, createCompanionHost(scenario, push));
  if (previous) previous.dispose();
  else {
    await page.exposeFunction('__companionHost', (name, args) => hosts.get(page).invoke(name, args));
    page.once('close', () => hosts.get(page).dispose());
  }
  await page.evaluate(() => window.__companionHostReady());
}

export const companionHost = page => hosts.get(page);

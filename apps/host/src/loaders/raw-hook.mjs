/**
 * Resolve Vite-style `?raw` asset imports for Node.
 *
 * maker-core's agents import prompt files as `./x.md?raw`; Node has no notion of
 * query specifiers. This hook turns them into a module whose default export is
 * the file's text, so the host can load the real agent classes from source
 * without a bundler (the migration runner needs real `.ts` require at runtime).
 */

import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { transform, transformSync } from 'esbuild';
import { fileURLToPath } from 'node:url';

// Node's synchronous and legacy asynchronous hook APIs share the same resolution
// and module identity rules. The next hook decides whether its result is a Promise.
function mapResult(result, project) {
  return typeof result?.then === 'function' ? result.then(project) : project(result);
}

export function resolve(specifier, context, nextResolve) {
  // createRequire (including frozen CommonJS migration companions) must stay
  // on tsx's require path, rather than acquiring the ESM identity used below.
  // Node prepends its built-in loader kind before user --conditions. A user
  // condition named require/import must not change which path this hook takes.
  const loaderKind = context.conditions?.find(condition => condition === 'require' || condition === 'import');
  if (loaderKind === 'require') return nextResolve(specifier, context);
  if (specifier.startsWith('.') && /\.(?:ts|tsx|js)$/.test(specifier)) {
    const target = new URL(specifier, context.parentURL);
    if (target.protocol === 'file:' && target.pathname.includes('/apps/desktop/')) {
      if (target.pathname.endsWith('.js')) target.pathname = target.pathname.slice(0, -3) + '.ts';
      if (existsSync(fileURLToPath(target))) return { url: target.href, format: 'module', shortCircuit: true };
    }
  }
  const wantsRaw = specifier.endsWith('?raw');
  if (!wantsRaw && !specifier.endsWith('.md')) {
    // Desktop's package is CommonJS, but Host imports its TS services as ESM.
    // Force a single module identity for .ts and .js aliases; otherwise tsx
    // installs owner/userData facts in an ESM copy while stores read a CJS copy.
    return mapResult(nextResolve(specifier, context), resolved => {
      if (resolved.url.includes('/apps/desktop/') && /\.tsx?(?:\?|$)/.test(resolved.url)) {
        return { ...resolved, format: 'module' };
      }
      return resolved;
    });
  }
  const bare = wantsRaw ? specifier.slice(0, -'?raw'.length) : specifier;
  const asRaw = target => target.protocol === 'file:'
    ? { url: `cindy-raw:${target.href}`, shortCircuit: true }
    : nextResolve(specifier, context);
  return bare.startsWith('.') || bare.startsWith('/')
    ? asRaw(new URL(bare, context.parentURL))
    : mapResult(nextResolve(bare, context), resolved => asRaw(new URL(resolved.url)));
}

function loadTarget(url) {
  const resolvedRaw = url.startsWith('cindy-raw:');
  const file = resolvedRaw ? new URL(url.slice('cindy-raw:'.length)) : new URL(url);
  // tsx's synchronous resolve hook can remove the query before calling our resolve
  // and restore it on the final file URL. At load time the original intent is visible.
  return { file, raw: file.protocol === 'file:' && (resolvedRaw || file.searchParams.has('raw') || file.pathname.endsWith('.md')),
    desktop: url.includes('/apps/desktop/') && /\.tsx?(?:\?|$)/.test(url) };
}

const rawModule = text => ({ format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(text)};` });

function desktopModule(source, filename, compile) {
  return mapResult(compile(source, { loader: filename.endsWith('.tsx') ? 'tsx' : 'ts', format: 'esm', target: 'node22', sourcefile: filename, sourcemap: 'inline',
      // The desktop modules' build region (shared/brandRegion.ts). A release bakes its --region here
      // (scripts/build.mjs); from source it follows CINDY_HOST_REGION, global when unset, for development
      // only, the same value profile-path.mjs resolveHostRegion answers.
      define: { 'import.meta.env.VITE_CINDY_AUTH_REGION': 'process.env.CINDY_HOST_REGION' } }),
    result => ({ format: 'module', shortCircuit: true, source: result.code }));
}

export async function load(url, context, nextLoad) {
  const target = loadTarget(url);
  if (target.raw) return rawModule(await readFile(target.file, 'utf8'));
  if (target.desktop) return desktopModule(await readFile(target.file, 'utf8'), fileURLToPath(url), transform);
  return nextLoad(url, context);
}

export function loadSync(url, context, nextLoad) {
  if (context.format === 'commonjs' || context.format === 'commonjs-typescript') return nextLoad(url, context);
  const target = loadTarget(url);
  if (target.raw) return rawModule(readFileSync(target.file, 'utf8'));
  if (target.desktop) return desktopModule(readFileSync(target.file, 'utf8'), fileURLToPath(url), transformSync);
  return nextLoad(url, context);
}

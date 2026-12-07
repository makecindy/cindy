// Module resolve hook for check-e2e-imports.mjs: an import of electron fails with the chain of
// importers that reached it. Registered by that script's child process, after tsx and the raw
// loader, so it sees every specifier first.
// Covers ESM imports (static and dynamic) and CommonJS loads, including createRequire.

import { Module } from 'node:module';
import { pathToFileURL } from 'node:url';

const root = new URL('../../../', import.meta.url).href;
/** First importer seen for each resolved module URL. */
const parents = new Map();
const short = (url) => (url.startsWith(root) ? url.slice(root.length) : url);

function isElectron(specifier) {
  return typeof specifier === 'string' && (specifier === 'electron' || specifier.startsWith('electron/'));
}

function refuseElectron(specifier, parentURL) {
  const chain = [specifier];
  const seen = new Set();
  for (let at = parentURL; at && !seen.has(at); at = parents.get(at)) {
    seen.add(at);
    chain.push(short(at));
  }
  throw new Error(`ELECTRON_IMPORT: ${chain.reverse().join(' -> ')}`);
}

export function registerCommonJsGuard() {
  const require = Module.prototype.require;
  Module.prototype.require = function (specifier) {
    if (isElectron(specifier)) refuseElectron(specifier, this.filename ? pathToFileURL(this.filename).href : undefined);
    return require.apply(this, arguments);
  };
}

export async function resolve(specifier, context, next) {
  if (isElectron(specifier)) refuseElectron(specifier, context.parentURL);
  const result = await next(specifier, context);
  if (context.parentURL && !parents.has(result.url)) parents.set(result.url, context.parentURL);
  return result;
}

import { Module } from 'node:module';
import { pathToFileURL } from 'node:url';

const root = new URL('../../../', import.meta.url).href;
const parents = new Map();
let refusedError = null;
const short = (url) => (url.startsWith(root) ? url.slice(root.length) : url);

function isElectron(specifier) {
  return typeof specifier === 'string' && (specifier === 'electron' || specifier.startsWith('electron/'));
}

function refuseElectronImport(specifier, parentURL) {
  const chain = [specifier];
  const seen = new Set();
  for (let at = parentURL; at && !seen.has(at); at = parents.get(at)) {
    seen.add(at);
    chain.push(short(at));
  }
  refusedError = new Error(`ELECTRON_IMPORT: ${chain.reverse().join(' -> ')}`);
  throw refusedError;
}

export function registerCommonJsGuard() {
  const require = Module.prototype.require;
  Module.prototype.require = function (specifier) {
    if (refusedError) throw refusedError;
    if (isElectron(specifier)) refuseElectronImport(specifier, this.filename ? pathToFileURL(this.filename).href : undefined);
    return require.apply(this, arguments);
  };
}

function rememberParent(result, parentURL) {
  if (parentURL && !parents.has(result.url)) parents.set(result.url, parentURL);
  return result;
}

export function resolve(specifier, context, next) {
  if (refusedError) throw refusedError;
  if (isElectron(specifier)) refuseElectronImport(specifier, context.parentURL);
  const result = next(specifier, context);
  return typeof result.then === 'function'
    ? result.then(resolved => rememberParent(resolved, context.parentURL))
    : rememberParent(result, context.parentURL);
}

export function load(url, context, next) {
  if (refusedError) throw refusedError;
  return next(url, context);
}

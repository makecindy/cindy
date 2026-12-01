import * as nodeModule from 'node:module';

// Match the synchronous-hook support boundary of locked tsx 4.23.1. Merely
// exposing registerHooks is insufficient (e.g. Node 22.22.2 still uses async tsx).
const [major, minor, patch] = process.versions.node.split('.').map(Number);
const synchronousTsx = major === 22 ? minor > 22 || (minor === 22 && patch >= 3)
  : major === 24 ? minor > 11 || (minor === 11 && patch >= 1)
  : major === 25 ? minor >= 1 : major >= 26;

// Typed preloads can make tsx retain its asynchronous registration. Source
// entrypoints are not preloads. NODE_OPTIONS is a quoted command line, so keep
// any --import there on the compatibility path without parsing its value.
const imports = process.execArgv.flatMap((arg, index, argv) => arg === '--import'
  ? [argv[index + 1] ?? ''] : arg.startsWith('--import=') ? [arg.slice(9)] : []);
const typedImport = /\.(?:[cm]?ts|tsx)(?:[?#].*)?$/;
const optionsPreload = (process.env.NODE_OPTIONS ?? '').includes('--import');
const typedPreload = imports.some(specifier => typedImport.test(specifier))
  || optionsPreload;

export const useSynchronousHooks = typeof nodeModule.registerHooks === 'function' && synchronousTsx && !typedPreload;

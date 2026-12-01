import * as nodeModule from 'node:module';

// Match the synchronous-hook support boundary of locked tsx 4.23.1. Merely
// exposing registerHooks is insufficient (e.g. Node 22.22.2 still uses async tsx).
const [major, minor, patch] = process.versions.node.split('.').map(Number);
const synchronousTsx = major === 22 ? minor > 22 || (minor === 22 && patch >= 3)
  : major === 24 ? minor > 11 || (minor === 11 && patch >= 1)
  : major === 25 ? minor >= 1 : major >= 26;

// Typed preloads can make tsx retain its asynchronous registration. Keep that
// path rather than mixing loader APIs; source entrypoints are not preloads.
const imports = process.execArgv.flatMap((arg, index, argv) => arg === '--import'
  ? [argv[index + 1] ?? ''] : arg.startsWith('--import=') ? [arg.slice(9)] : []);
const typedImport = /\.(?:[cm]?ts|tsx)(?:[?#].*)?$/;
const optionsImports = [...(process.env.NODE_OPTIONS ?? '').matchAll(/(?:^|\s)--import(?:=|\s+)(\S+)/g)];
const typedPreload = imports.some(specifier => typedImport.test(specifier))
  || optionsImports.some(([, specifier]) => typedImport.test(specifier.replace(/^['"]|['"]$/g, '')));

export const useSynchronousHooks = typeof nodeModule.registerHooks === 'function' && synchronousTsx && !typedPreload;

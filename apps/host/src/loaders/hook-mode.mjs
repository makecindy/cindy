import * as nodeModule from 'node:module';

const [major, minor, patch] = process.versions.node.split('.').map(Number);
const synchronousTsx = major === 22 ? minor > 22 || (minor === 22 && patch >= 3)
  : major === 24 ? minor > 11 || (minor === 11 && patch >= 1)
  : major === 25 ? minor >= 1 : major >= 26;

const imports = process.execArgv.flatMap((arg, index, argv) => arg === '--import'
  ? [argv[index + 1] ?? ''] : arg.startsWith('--import=') ? [arg.slice(9)] : []);
const typedImport = /\.(?:[cm]?ts|tsx)(?:[?#].*)?$/;
const optionsPreload = (process.env.NODE_OPTIONS ?? '').includes('--import');
const typedPreload = imports.some(specifier => typedImport.test(specifier))
  || optionsPreload;

export const useSynchronousHooks = typeof nodeModule.registerHooks === 'function' && synchronousTsx && !typedPreload;
